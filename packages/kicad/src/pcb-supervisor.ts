/**
 * Shared non-Electron PCB bridge configuration, identity verification, and process supervision.
 *
 * Used by both headless `fabdesk-core` sessions (running `fabdesk-core bridge`) and
 * `apps/desktop` (with rollback support for separate `fp-pcb-bridge` binaries via
 * `FABDESK_SEPARATE_PCB_BRIDGE=1`).
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { resolveProjectsDirectory } from "@fabdesk/auth-client";

const APPIMAGE_RUNTIME_ENV = ["APPDIR", "APPIMAGE", "ARGV0", "OWD"] as const;

function sanitizeSidecarEnv(
  base: NodeJS.ProcessEnv,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...extra };
  for (const key of APPIMAGE_RUNTIME_ENV) delete env[key];
  delete env.ELECTRON_RUN_AS_NODE;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete env[key];
  }
  return env;
}

function spawnBridgeProcess(
  command: string,
  args: readonly string[],
  options: SpawnOptions,
): ChildProcess {
  return spawn(command, [...args], {
    ...options,
    env: sanitizeSidecarEnv((options.env as NodeJS.ProcessEnv | undefined) ?? process.env),
  });
}

export interface PcbBundleManifest {
  format: 1;
  target: string;
  kicadCli: string;
  /** Bundle-relative KiCad stock-data directory (macOS uses KiCad.app/Contents/SharedSupport). */
  stockData?: string;
  /** Optional when running the combined `fabdesk-core bridge` subcommand. */
  bridge?: string;
  footprints: string;
  symbols: string;
  /** Optional bundle-relative entry point for the private fab_router module. */
  fabRouter?: string;
  /** Optional for older bundles; missing files degrade routing to fab_router. */
  freerouting?: { jar: string; java: string; version?: string };
  /** Bundle-relative shared-library directories, in loader search order (Linux). */
  libraryPaths?: string[];
  environment?: Record<string, string>;
}

export interface PcbBackendCommand {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  bundledFreeroutingVersion?: string;
  kicadLauncher?: { path: string; libraryPath: string };
  url: string;
  /** An explicitly configured URL must not be silently replaced after a collision. */
  fixedUrl: boolean;
  /** Launch role: combined `fabdesk-core bridge` subcommand, separate binary, or dev source. */
  bridgeMode?: "subcommand" | "separate" | "source";
  /** When true, pipe child stdout/stderr to stderr so MCP stdout is never polluted. */
  keepStdoutClean?: boolean;
  /** Which supervisor owns this runtime (`desktop` or `core`), preventing double supervision. */
  supervisedBy?: "desktop" | "core";
}

/** Share the bridge's KiCad paths and any bundled Freerouting JAR with the core. */
export function corePcbEnvironment(command: PcbBackendCommand): Record<string, string> {
  const jar = command.env.FREEROUTING_JAR;
  const java = command.env.FP_PCB_JAVA;
  let bundledJava: string | undefined;
  let bundledJar: string | undefined;
  try {
    if (jar && statSync(jar).isFile()) bundledJar = jar;
    if (bundledJar && java && statSync(java).isFile()) bundledJava = java;
  } catch {
    // Older or incomplete bundles use a missing path on the bridge. Keep core's on-demand install available.
  }
  return {
    ...Object.fromEntries(
      Object.entries(command.env).filter(
        ([key]) => key === "FABDESK_KICAD_MODELS" || /^KICAD\d+_3DMODEL_DIR$/.test(key),
      ),
    ),
    FABDESK_FP_PCB_BRIDGE_URL: command.url,
    ...(command.supervisedBy ? { FABDESK_BRIDGE_SUPERVISED_BY: command.supervisedBy } : {}),
    KICAD_CLI: command.kicadLauncher?.path ?? command.env.KICAD_CLI!,
    ...(command.kicadLauncher
      ? {
          FABDESK_KICAD_BINARY: command.env.KICAD_CLI!,
          FABDESK_KICAD_LIBRARY_PATH: command.kicadLauncher.libraryPath,
        }
      : command.env.LD_LIBRARY_PATH
        ? {
            LD_LIBRARY_PATH: command.env.LD_LIBRARY_PATH,
          }
        : {}),
    KICAD_STOCK_DATA_HOME: command.env.KICAD_STOCK_DATA_HOME!,
    KICAD_FOOTPRINT_DIR: command.env.KICAD_FOOTPRINT_DIR!,
    KICAD_SYMBOL_DIR: command.env.KICAD_SYMBOL_DIR!,
    KICAD10_FOOTPRINT_DIR: command.env.KICAD10_FOOTPRINT_DIR ?? command.env.KICAD_FOOTPRINT_DIR!,
    KICAD10_SYMBOL_DIR: command.env.KICAD10_SYMBOL_DIR ?? command.env.KICAD_SYMBOL_DIR!,
    FABDESK_RUNTIME_ID: command.env.FABDESK_RUNTIME_ID!,
    FABDESK_DESKTOP_PID: command.env.FABDESK_DESKTOP_PID!,
    FABDESK_PROJECTS_DIR: command.env.WORKSPACE_ROOT!,
    ...(bundledJar
      ? {
          FREEROUTING_JAR: bundledJar,
          ...(bundledJava ? { FABDESK_FREEROUTING_JAVA: bundledJava } : {}),
          FABDESK_BUNDLED_FREEROUTING_VERSION: command.bundledFreeroutingVersion || "bundled",
        }
      : {}),
  };
}

export function resolvePcbBackend(opts: {
  packaged: boolean;
  resourcesPath: string;
  appPath?: string;
  /** Path to the combined `fabdesk-core` executable for subcommand bridge mode. */
  coreExecutable?: string;
  /** Keep child logs off stdout (recommended for headless/MCP callers). */
  keepStdoutClean?: boolean;
  supervisedBy?: "desktop" | "core";
  env?: NodeJS.ProcessEnv;
}): PcbBackendCommand | null {
  const env = opts.env ?? process.env;
  const override = env["FABDESK_FP_PCB_BRIDGE_BIN"];
  const source = env["FABDESK_FP_PCB_SOURCE"]?.trim();
  const separateRollback = env["FABDESK_SEPARATE_PCB_BRIDGE"] === "1";
  const preferSubcommand =
    !separateRollback &&
    !override &&
    !source &&
    (env["FABDESK_PCB_BRIDGE_MODE"] === "subcommand" || env["FABDESK_PCB_BRIDGE_MODE"] === "unified");

  const root = override ? dirname(resolve(override)) : join(opts.resourcesPath, "pcb");
  const manifestPath = env["FABDESK_FP_PCB_BUNDLE"] ?? join(root, "bundle.json");
  if (!existsSync(manifestPath)) return null;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PcbBundleManifest;
  if (manifest.format !== 1)
    throw new Error(`unsupported FabPlane PCB bundle format in ${manifestPath}`);
  const bundleRoot = dirname(manifestPath);

  const coreExecutable = opts.coreExecutable ?? env["FABDESK_CORE_BIN"]?.trim();
  const manifestBridgePath = manifest.bridge ? resolve(bundleRoot, manifest.bridge) : null;
  const useSubcommand =
    !separateRollback &&
    !override &&
    !source &&
    Boolean(coreExecutable && existsSync(coreExecutable)) &&
    (preferSubcommand || !manifestBridgePath || !existsSync(manifestBridgePath));

  let consolePreload: string | undefined;
  if (process.platform === "win32" && !source && !override && !useSubcommand) {
    if (
      opts.packaged &&
      !win32.relative(join(opts.resourcesPath, "pcb", "bundle.json"), manifestPath)
    ) {
      consolePreload = resolve(opts.resourcesPath, "pcb", "fabdesk-hide-pcb-console.cjs");
    } else if (
      !opts.packaged &&
      opts.appPath &&
      env.FABDESK_DEV_PCB_DISCOVERED_BUNDLE &&
      !win32.relative(env.FABDESK_DEV_PCB_DISCOVERED_BUNDLE, manifestPath) &&
      manifest.target === `windows-${process.arch}` &&
      manifest.bridge === "bin/fp-pcb-bridge.exe"
    ) {
      consolePreload = resolve(opts.appPath, "scripts", "fabdesk-hide-pcb-console.cjs");
    }
  }
  const bunOptions = manifest.environment?.BUN_OPTIONS ?? env.BUN_OPTIONS;
  const separateCommand = override ? resolve(override) : manifestBridgePath;
  const kicadCli = resolve(bundleRoot, manifest.kicadCli);
  const kicadStockData = resolve(bundleRoot, manifest.stockData ?? "kicad/share/kicad");
  const footprints = resolve(bundleRoot, manifest.footprints);
  const symbols = resolve(bundleRoot, manifest.symbols);
  const fabRouter = manifest.fabRouter ? resolve(bundleRoot, manifest.fabRouter) : null;
  // Always set explicit paths, including on degraded starts. Never borrow a host jar or Java.
  const freeroutingJar = resolve(
    bundleRoot,
    manifest.freerouting?.jar ?? ".freerouting-unavailable.jar",
  );
  const freeroutingJava = resolve(
    bundleRoot,
    manifest.freerouting?.java ?? ".freerouting-unavailable-java",
  );
  if (!manifest.freerouting || !existsSync(freeroutingJar) || !existsSync(freeroutingJava))
    console.warn("[pcb] bundled Freerouting unavailable; automatic routing will use fab_router");
  const libraryPaths = (manifest.libraryPaths ?? []).map((path) => resolve(bundleRoot, path));
  // The bridge owns its native loader environment. Core also launches host tools
  // (including agent shells), so scope private libraries to the CLI process.
  const launcher = opts.packaged
    ? join(opts.resourcesPath, "tools", "kicad-cli")
    : join(opts.appPath ?? opts.resourcesPath, "scripts", "linux", "kicad-cli");

  if (!useSubcommand) {
    if (!separateCommand || !existsSync(separateCommand)) {
      throw new Error(`FabPlane PCB bundle bridge is missing: ${separateCommand ?? "<unset>"}`);
    }
  }
  for (const [label, path] of [
    ["kicad-cli", kicadCli],
    ["stock data", kicadStockData],
    ["footprints", footprints],
    ["symbols", symbols],
  ] as const) {
    if (!existsSync(path)) throw new Error(`FabPlane PCB bundle ${label} is missing: ${path}`);
  }
  for (const path of libraryPaths)
    if (!existsSync(path)) throw new Error(`FabPlane PCB bundle library path is missing: ${path}`);
  if (fabRouter && !existsSync(fabRouter))
    throw new Error(`FabPlane PCB bundle fab_router is missing: ${fabRouter}`);
  const sourceRoot = source ? resolve(source) : null;
  if (sourceRoot && !existsSync(join(sourceRoot, "packages", "bridge", "src", "main.ts")))
    throw new Error(
      `FabPlane PCB source checkout is missing packages/bridge/src/main.ts: ${sourceRoot}`,
    );

  const url = env["FABDESK_FP_PCB_BRIDGE_URL"] ?? "http://127.0.0.1:4020";
  const port = new URL(url).port || "4020";
  const runtimeId = env["FABDESK_RUNTIME_ID"]?.trim() || randomUUID();
  const desktopPid = env["FABDESK_DESKTOP_PID"]?.trim() || String(process.pid);
  const workspace = resolveProjectsDirectory(env);
  const workspaceRoot =
    isAbsolute(workspace) || win32.isAbsolute(workspace) ? workspace : resolve(workspace);

  const command = sourceRoot
    ? (env["BUN_PATH"] ?? "bun")
    : useSubcommand
      ? resolve(coreExecutable!)
      : separateCommand!;
  const args = sourceRoot
    ? ["run", "--filter", "@fp-pcb/bridge", "start"]
    : useSubcommand
      ? ["bridge", "--parent-pid", desktopPid]
      : [];
  const bridgeMode: PcbBackendCommand["bridgeMode"] = sourceRoot
    ? "source"
    : useSubcommand
      ? "subcommand"
      : "separate";

  return {
    ...(manifest.target.startsWith("linux-") && libraryPaths.length && existsSync(launcher)
      ? { kicadLauncher: { path: launcher, libraryPath: libraryPaths.join(":") } }
      : {}),
    command,
    args,
    cwd: sourceRoot ?? bundleRoot,
    url,
    fixedUrl: Boolean(env["FABDESK_FP_PCB_BRIDGE_URL"]),
    bridgeMode,
    ...(opts.keepStdoutClean ? { keepStdoutClean: true } : {}),
    ...(opts.supervisedBy ? { supervisedBy: opts.supervisedBy } : {}),
    ...(manifest.freerouting?.version
      ? { bundledFreeroutingVersion: manifest.freerouting.version }
      : {}),
    env: {
      ...(manifest.environment ?? {}),
      ...(consolePreload
        ? {
            BUN_OPTIONS: [
              `"--preload=${consolePreload.replaceAll("\\", "/")}"`,
              bunOptions,
            ]
              .filter(Boolean)
              .join(" "),
          }
        : {}),
      ...(libraryPaths.length
        ? { LD_LIBRARY_PATH: [...libraryPaths, env["LD_LIBRARY_PATH"]].filter(Boolean).join(":") }
        : {}),
      PORT: port,
      HOST: "127.0.0.1",
      KICAD_CLI: kicadCli,
      KICAD_STOCK_DATA_HOME: kicadStockData,
      KICAD_FOOTPRINT_DIR: footprints,
      KICAD_SYMBOL_DIR: symbols,
      KICAD10_FOOTPRINT_DIR: footprints,
      KICAD10_SYMBOL_DIR: symbols,
      FABDESK_RUNTIME_ID: runtimeId,
      FABDESK_DESKTOP_PID: desktopPid,
      ...(fabRouter ? { FAB_ROUTER_MODULE: fabRouter } : {}),
      FREEROUTING_JAR: freeroutingJar,
      FP_PCB_JAVA: freeroutingJava,
      WORKSPACE_ROOT: workspaceRoot,
    },
  };
}

/**
 * Construct a headless combined-executable bridge command for `fabdesk-core` itself
 * (running `<executable> bridge --parent-pid <pid>` with clean stderr-only logging).
 */
export function buildCombinedBridgeCommand(opts: {
  executable: string;
  executableArgs?: string[];
  cwd: string;
  kicadCli: string;
  workspaceRoot: string;
  url?: string;
  fixedUrl?: boolean;
  runtimeId?: string;
  ownerPid?: number;
  socketDir?: string;
  footprintDir?: string;
  symbolDir?: string;
  stockDataHome?: string;
  extraEnv?: Record<string, string>;
}): PcbBackendCommand {
  const url = opts.url ?? "http://127.0.0.1:4020";
  const port = new URL(url).port || "4020";
  const runtimeId = opts.runtimeId?.trim() || randomUUID();
  const ownerPid = String(opts.ownerPid ?? process.pid);
  return {
    command: opts.executable,
    args: [...(opts.executableArgs ?? []), "bridge", "--parent-pid", ownerPid],
    cwd: opts.cwd,
    url,
    fixedUrl: opts.fixedUrl ?? false,
    bridgeMode: "subcommand",
    keepStdoutClean: true,
    supervisedBy: "core",
    env: {
      ...(opts.extraEnv ?? {}),
      PORT: port,
      HOST: "127.0.0.1",
      KICAD_CLI: opts.kicadCli,
      WORKSPACE_ROOT: resolve(opts.workspaceRoot),
      FABDESK_RUNTIME_ID: runtimeId,
      FABDESK_DESKTOP_PID: ownerPid,
      ...(opts.socketDir ? { KICAD_SOCKET_DIR: opts.socketDir } : {}),
      ...(opts.stockDataHome ? { KICAD_STOCK_DATA_HOME: opts.stockDataHome } : {}),
      ...(opts.footprintDir
        ? { KICAD_FOOTPRINT_DIR: opts.footprintDir, KICAD10_FOOTPRINT_DIR: opts.footprintDir }
        : {}),
      ...(opts.symbolDir
        ? { KICAD_SYMBOL_DIR: opts.symbolDir, KICAD10_SYMBOL_DIR: opts.symbolDir }
        : {}),
    },
  };
}

export interface BridgeHealth {
  name?: string;
  runtimeId?: string | null;
  ownerPid?: number | null;
  kicadCli?: string;
  workspaceRoot?: string;
  jsAutorouter?: { module?: string };
}

export async function probeBridgeHealth(
  url: string,
  signal?: AbortSignal,
): Promise<BridgeHealth | null> {
  try {
    const timeout = AbortSignal.timeout(750);
    const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const response = await fetch(`${url}/health`, { signal: combined });
    if (!response.ok) return null;
    const body = (await response.json()) as BridgeHealth;
    return body.name === "@fp-pcb/bridge" ? body : null;
  } catch {
    return null;
  }
}

export function bridgeIdentityMismatch(
  body: BridgeHealth,
  command: PcbBackendCommand,
): string | null {
  const expected = command.env;
  if (body.runtimeId !== expected.FABDESK_RUNTIME_ID)
    return `runtime ${body.runtimeId ?? "none"}, expected ${expected.FABDESK_RUNTIME_ID}`;
  if (body.ownerPid !== Number(expected.FABDESK_DESKTOP_PID))
    return `desktop owner ${body.ownerPid ?? "none"}, expected ${expected.FABDESK_DESKTOP_PID}`;
  if (body.kicadCli !== expected.KICAD_CLI)
    return `kicad-cli ${body.kicadCli ?? "none"}, expected ${expected.KICAD_CLI}`;
  if (body.workspaceRoot !== expected.WORKSPACE_ROOT)
    return `workspace ${body.workspaceRoot ?? "none"}, expected ${expected.WORKSPACE_ROOT}`;
  if (expected.JS_AUTOROUTER_MODULE && body.jsAutorouter?.module !== expected.JS_AUTOROUTER_MODULE)
    return `router ${body.jsAutorouter?.module ?? "none"}, expected ${expected.JS_AUTOROUTER_MODULE}`;
  return null;
}

async function isBridgeHealthy(
  url: string,
  command: PcbBackendCommand,
  signal?: AbortSignal,
): Promise<boolean> {
  const body = await probeBridgeHealth(url, signal);
  return body !== null && bridgeIdentityMismatch(body, command) === null;
}

export async function isLoopbackPortInUse(port: number, host = "127.0.0.1"): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
  return new Promise<boolean>((resolveInUse) => {
    const server = createServer();
    server.once("error", (err: NodeJS.ErrnoException) => {
      resolveInUse(err.code === "EADDRINUSE" || err.code === "EACCES");
    });
    server.listen(port, host, () => {
      server.close(() => resolveInUse(false));
    });
  });
}

export async function availableLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveReady, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveReady());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("could not allocate a loopback port for the FabPlane PCB bridge");
  }
  await new Promise<void>((resolveClosed, reject) =>
    server.close((error) => (error ? reject(error) : resolveClosed())),
  );
  return address.port;
}

/**
 * Supervises a single PCB bridge child process with:
 * - idempotent repeated start() preserving ownership of an existing child
 * - existing compatible external owner reuse (never kills an unowned bridge)
 * - double-supervisor guard when another supervisor already owns this runtime
 * - port occupancy detection for both incompatible bridges and unrelated services
 * - unique per-runtime socket directory created with 0700 and reset/cleaned up on stop/restart
 * - bounded readiness wait, AbortSignal cancellation, stop()-during-start drain, and spawn error handling
 * - stderr-only log forwarding when `keepStdoutClean` is enabled (safe for MCP stdio)
 */
export class PcbSupervisor {
  private child: ChildProcess | null = null;
  private owned = false;
  private ownedSocketDir: string | null = null;
  private starting: Promise<Record<string, string>> | null = null;
  private startAbort: AbortController | null = null;

  constructor(private readonly command: PcbBackendCommand | null) {}

  isOwned(): boolean {
    return this.owned;
  }

  get url(): string | null {
    return this.command?.url ?? null;
  }

  async start(opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Record<string, string>> {
    if (!this.command) return {};
    if (this.starting) return this.starting;
    const run = this.startInternal(opts);
    this.starting = run;
    try {
      return await run;
    } finally {
      if (this.starting === run) this.starting = null;
    }
  }

  private async startInternal(opts: {
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<Record<string, string>> {
    const command = this.command!;
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const internalAbort = new AbortController();
    this.startAbort = internalAbort;
    const signal = opts.signal
      ? AbortSignal.any([opts.signal, internalAbort.signal])
      : internalAbort.signal;

    const checkCancelled = () => {
      if (signal.aborted) {
        throw new Error("FabPlane PCB bridge startup cancelled");
      }
    };

    try {
      checkCancelled();
      if (!command.env.KICAD_CLI) {
        throw new Error("FabPlane PCB bridge command has no KICAD_CLI");
      }

      // Idempotent repeated start(): preserve ownership of our own running healthy bridge.
      if (this.owned && this.child && this.child.exitCode === null) {
        if (await isBridgeHealthy(command.url, command, signal)) {
          return corePcbEnvironment(command);
        }
      }

      // Prevent two supervisors from starting a second bridge for the same runtime.
      const externalSupervisor = process.env["FABDESK_BRIDGE_SUPERVISED_BY"];
      if (
        externalSupervisor &&
        command.supervisedBy &&
        externalSupervisor !== command.supervisedBy &&
        process.env["FABDESK_RUNTIME_ID"] === command.env.FABDESK_RUNTIME_ID
      ) {
        const existing = await probeBridgeHealth(command.url, signal);
        if (existing && bridgeIdentityMismatch(existing, command) === null) {
          this.owned = false;
          return corePcbEnvironment(command);
        }
        throw new Error(
          `FabPlane PCB bridge for runtime ${command.env.FABDESK_RUNTIME_ID} is already supervised by ${externalSupervisor}; refusing to start a second supervisor.`,
        );
      }

      checkCancelled();
      const existing = await probeBridgeHealth(command.url, signal);
      const mismatch = existing ? bridgeIdentityMismatch(existing, command) : null;
      if (mismatch) {
        if (command.fixedUrl) {
          throw new Error(
            `FabPlane PCB bridge identity mismatch at explicit URL ${command.url}: ${mismatch}`,
          );
        }
        const occupiedUrl = command.url;
        const port = await availableLoopbackPort();
        command.url = `http://127.0.0.1:${port}`;
        command.env.PORT = String(port);
        console.error(
          `[pcb] bridge at ${occupiedUrl} belongs to another runtime (${mismatch}); starting bundled bridge at ${command.url}`,
        );
      } else if (!existing) {
        // Distinguish a free port from one occupied by an unrelated or non-bridge service.
        const parsedUrl = new URL(command.url);
        const portNum = Number(parsedUrl.port || "4020");
        const host = parsedUrl.hostname || "127.0.0.1";
        if (await isLoopbackPortInUse(portNum, host)) {
          if (command.fixedUrl) {
            throw new Error(
              `FabPlane PCB bridge port ${portNum} at explicit URL ${command.url} is already occupied by an unrelated or incompatible service`,
            );
          }
          const occupiedUrl = command.url;
          const port = await availableLoopbackPort();
          command.url = `http://127.0.0.1:${port}`;
          command.env.PORT = String(port);
          console.error(
            `[pcb] port at ${occupiedUrl} is occupied by another service; starting bundled bridge at ${command.url}`,
          );
        }
      }

      checkCancelled();
      if (existing && !mismatch) {
        // Reusing an independently owned compatible bridge: never mark it as owned by this supervisor.
        if (!this.child || this.child.exitCode !== null) {
          this.owned = false;
        }
        return corePcbEnvironment(command);
      }

      // Ensure a fresh unique per-runtime socket directory when none was explicitly provided.
      if (!command.env.KICAD_SOCKET_DIR) {
        const tag = (command.env.FABDESK_RUNTIME_ID || randomUUID())
          .replace(/[^a-zA-Z0-9_-]/g, "")
          .slice(0, 16);
        const sockDir = join(tmpdir(), `fabplane-kicad-${tag}-${process.pid}-${randomUUID().slice(0, 8)}`);
        mkdirSync(sockDir, { recursive: true, mode: 0o700 });
        command.env.KICAD_SOCKET_DIR = sockDir;
        this.ownedSocketDir = sockDir;
      } else if (this.ownedSocketDir && !existsSync(this.ownedSocketDir)) {
        mkdirSync(this.ownedSocketDir, { recursive: true, mode: 0o700 });
      }

      checkCancelled();
      const keepStdoutClean = Boolean(command.keepStdoutClean);
      const child = spawnBridgeProcess(command.command, command.args, {
        cwd: command.cwd,
        env: { ...process.env, ...command.env },
        stdio: keepStdoutClean ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"],
        windowsHide: true,
      });
      const spawnState: { error: Error | null } = { error: null };
      child.once("error", (err) => {
        spawnState.error = err;
      });
      if (keepStdoutClean) {
        child.stdout?.on("data", (chunk: Buffer | string) => {
          process.stderr.write(chunk);
        });
        child.stderr?.on("data", (chunk: Buffer | string) => {
          process.stderr.write(chunk);
        });
      }
      this.child = child;
      this.owned = true;

      const deadline = Date.now() + timeoutMs;
      while (!(await isBridgeHealthy(command.url, command, signal))) {
        checkCancelled();
        if (spawnState.error) {
          throw new Error(`FabPlane PCB bridge failed to spawn: ${spawnState.error.message}`);
        }
        if (child.exitCode !== null) {
          throw new Error(`FabPlane PCB bridge exited with code ${child.exitCode}`);
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `FabPlane PCB bridge did not become healthy at ${command.url} within ${Math.round(timeoutMs / 1000)} s`,
          );
        }
        await new Promise<void>((done) => {
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            done();
          }, 100);
          const onAbort = () => {
            clearTimeout(timer);
            done();
          };
          signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      checkCancelled();
      return corePcbEnvironment(command);
    } catch (error) {
      await this.cleanupOwnedResources();
      throw error;
    } finally {
      if (this.startAbort === internalAbort) {
        this.startAbort = null;
      }
    }
  }

  private async cleanupOwnedResources(): Promise<void> {
    const child = this.child;
    const wasOwned = this.owned;
    const sockDir = this.ownedSocketDir;
    this.child = null;
    this.owned = false;
    this.ownedSocketDir = null;

    if (wasOwned && child && child.pid && child.exitCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child.
      }
      await Promise.race([
        new Promise<void>((done) => child.once("exit", () => done())),
        new Promise<void>((done) => setTimeout(done, 3_000)),
      ]);
      if (child.exitCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore already-exited child.
        }
      }
    }

    if (sockDir) {
      if (this.command && this.command.env.KICAD_SOCKET_DIR === sockDir) {
        delete this.command.env.KICAD_SOCKET_DIR;
      }
      try {
        rmSync(sockDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of owned socket directory.
      }
    }
  }

  async stop(): Promise<void> {
    // Cancel and drain any in-flight start() so a child can never launch after stop() returns.
    this.startAbort?.abort();
    if (this.starting) {
      await this.starting.catch(() => undefined);
    }
    await this.cleanupOwnedResources();
  }
}
