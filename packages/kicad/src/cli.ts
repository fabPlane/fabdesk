// ported from fabplane packages/pcb/src/kicad-cli.ts; replace with @pcb/pcb/kicad-cli once it lands on fabplane main
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { resolveManagedEngineDir, resolveManagedEngineExecutable } from "./engine-installer";

export type KicadInvocation = { command: string[]; cwd: string };
export type KicadInvocationTracer = (
  input: KicadInvocation,
  invoke: () => Promise<RunResult>,
) => Promise<RunResult>;
export type KicadCli = { path: string; version: string; trace?: KicadInvocationTracer };

export type KicadDiscoverySource = "override" | "bundled" | "managed" | "system";

export interface KicadCapabilities {
  drc: boolean;
  erc: boolean;
  render: boolean;
  export: boolean;
  bridgeApi: boolean;
  zoneCheckedExports?: string[];
}

export interface KicadResolution {
  state: "ready" | "missing" | "failed";
  cli: KicadCli | null;
  source: KicadDiscoverySource | null;
  bridgeCompatible: boolean;
  capabilities: KicadCapabilities;
  override?: {
    name: string;
    value: string;
    reason: string;
  };
}

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export class KicadCliError extends Error {
  constructor(
    message: string,
    readonly result: RunResult,
  ) {
    super(message);
    this.name = "KicadCliError";
  }
}

export interface RunOptions {
  cwd?: string;
  signal?: AbortSignal;
  /** Resolve with the exit code instead of throwing on a non-zero exit. */
  tolerateExit?: boolean;
}

/**
 * Roots that may contain a FabPlane-bundled KiCad tree.
 * Packaged layout: `<resources>/pcb/kicad/` next to `<resources>/core/fabdesk-core`.
 * Override the resources dir with `FABDESK_RESOURCES`, or the kicad tree with `FABDESK_BUNDLED_KICAD`.
 */
export function bundledKicadRoots(
  env: NodeJS.ProcessEnv = process.env,
  execPath = process.execPath,
): string[] {
  const roots: string[] = [];
  const push = (p: string | undefined) => {
    if (p && p.length > 0) roots.push(p);
  };
  push(env["FABDESK_BUNDLED_KICAD"]);
  const resources = env["FABDESK_RESOURCES"];
  for (const root of [resources, join(dirname(execPath), "..")]) {
    if (!root) continue;
    // Older packages stage a separate Desktop runtime alongside the backend.
    push(join(root, "kicad"));
    push(join(root, "pcb", "kicad"));
  }
  // Dev / stage-kicad-bundle output next to the core dist or cwd
  push(join(dirname(execPath), "kicad"));
  return roots;
}

/** Installed Fabdesk desktop bundle roots that may provide a compatible KiCad tree. */
export function installedFabdeskKicadRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  switch (process.platform) {
    case "darwin":
      return [
        "/Applications/FabPlane.app/Contents/Resources/pcb/kicad",
        "/Applications/FabPlane.app/Contents/Resources/kicad",
        join(homedir(), "Applications/FabPlane.app/Contents/Resources/pcb/kicad"),
      ];
    case "win32": {
      const local = env["LOCALAPPDATA"] ?? join(homedir(), "AppData", "Local");
      return [
        join(local, "Programs", "FabPlane", "resources", "pcb", "kicad"),
        join(local, "Programs", "FabPlane", "resources", "kicad"),
      ];
    }
    default:
      return [
        "/opt/FabPlane/resources/pcb/kicad",
        "/opt/fabplane/resources/pcb/kicad",
        join(homedir(), ".local", "share", "fabdesk", "resources", "pcb", "kicad"),
      ];
  }
}

/** Candidate `kicad-cli` paths from the user-writable managed engine cache (`<home>/engines/kicad`). */
export function managedKicadCliCandidates(
  home?: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const effectiveHome = home ?? env["FABDESK_HOME"]?.trim();
  if (!effectiveHome) return [];
  const out: string[] = [];
  const exec = resolveManagedEngineExecutable(effectiveHome, "kicad");
  if (exec) out.push(exec);
  const dir = resolveManagedEngineDir(effectiveHome, "kicad");
  if (dir) out.push(...bundledKicadCliCandidates([dir]));
  return [...new Set(out)];
}

/** Candidate `kicad-cli` paths inside a bundled (or staged) FabPlane KiCad tree. */
export function bundledKicadCliCandidates(roots: string[] = bundledKicadRoots()): string[] {
  const out: string[] = [];
  for (const root of roots) {
    if (process.platform === "darwin") {
      out.push(
        // Flattened nightly tree, or the archive's nested `kicad-cli/` directory.
        join(root, "kicad-cli"),
        join(root, "kicad-cli", "kicad-cli"),
        join(root, "KiCad.app", "Contents", "MacOS", "kicad-cli"),
        join(root, "Contents", "MacOS", "kicad-cli"),
        join(root, "bin", "kicad-cli"),
      );
    } else if (process.platform === "win32") {
      out.push(
        join(root, "bin", "kicad-cli.exe"),
        join(root, "kicad-cli", "bin", "kicad-cli.exe"),
        join(root, "kicad-cli.exe"),
      );
    } else {
      out.push(
        join(root, "kicad-cli"),
        join(root, "kicad-cli", "kicad-cli"),
        join(root, "bin", "kicad-cli"),
        join(root, "kicad-cli", "bin", "kicad-cli"),
      );
    }
  }
  return out;
}

function knownLocations(env: NodeJS.ProcessEnv = process.env): string[] {
  switch (process.platform) {
    case "darwin":
      return [
        // FabPlane-branded standalone installs (optional override of the in-app bundle).
        "/Applications/FabPlane KiCad/KiCad.app/Contents/MacOS/kicad-cli",
        join(homedir(), "Applications/FabPlane KiCad/KiCad.app/Contents/MacOS/kicad-cli"),
        "/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli",
        join(homedir(), "Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli"),
      ];
    case "win32": {
      // Per-machine installs, then the per-user installs winget and the "current user" installer write.
      const local = env["LOCALAPPDATA"] ?? join(homedir(), "AppData", "Local");
      return ["10.0", "9.0", "10.99"].flatMap((v) => [
        join(local, "Programs", "FabPlane", "KiCad", v, "bin", "kicad-cli.exe"),
        `C:\\Program Files\\KiCad\\${v}\\bin\\kicad-cli.exe`,
        join(local, "Programs", "KiCad", v, "bin", "kicad-cli.exe"),
      ]);
    }
    default:
      return [
        "/opt/fabplane/kicad/bin/kicad-cli",
        "/usr/bin/kicad-cli",
        "/usr/local/bin/kicad-cli",
        "/usr/lib/kicad/bin/kicad-cli",
        "/usr/lib/kicad-nightly/bin/kicad-cli",
        "/opt/kicad/bin/kicad-cli",
        "/snap/bin/kicad.kicad-cli",
        join(homedir(), ".local/bin/kicad-cli"),
      ];
  }
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Locates a usable `kicad-cli`.
 * Order: explicit argument (Settings.kicadCliPath), `$KICAD_CLI`, the FabPlane-bundled tree,
 * `PATH`, `extraLocations`, then stock / standalone install paths.
 * Each candidate is validated by running `version`.
 */
export function kicadVersionAtLeast(actual: string, required: string): boolean {
  const a = /^(\d+)\.(\d+)/.exec(actual),
    b = /^(\d+)\.(\d+)/.exec(required);
  return (
    !!a &&
    !!b &&
    (Number(a[1]) > Number(b[1]) || (Number(a[1]) === Number(b[1]) && Number(a[2]) >= Number(b[2])))
  );
}

const KICAD_VERSION_RE = /^\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z._-]+)?$/;

async function probeSingleKicadCli(
  path: string,
  opts: { trace?: KicadInvocationTracer; minimumVersion?: string; signal?: AbortSignal } = {},
): Promise<{ cli: KicadCli | null; capabilities?: KicadCapabilities; reason?: string }> {
  opts.signal?.throwIfAborted();
  if (!existsSync(path)) {
    return { cli: null, reason: `configured path does not exist: ${path}` };
  }
  if (!isFile(path)) {
    return { cli: null, reason: `configured path is not a file: ${path}` };
  }
  try {
    const cliStub: KicadCli = { path, version: "", ...(opts.trace ? { trace: opts.trace } : {}) };
    const result = await runKicadCli(cliStub, ["version"], {
      tolerateExit: true,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    opts.signal?.throwIfAborted();
    const version = result.stdout.trim().split("\n")[0]?.trim() ?? "";
    if (result.exitCode !== 0 || !version) {
      const detail = lastLines(result.stderr || result.stdout);
      return {
        cli: null,
        reason: `kicad-cli version failed (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`,
      };
    }
    if (!KICAD_VERSION_RE.test(version)) {
      return {
        cli: null,
        reason: `unexpected version output from ${path}: "${version.slice(0, 60)}" (not a valid KiCad version)`,
      };
    }
    if (opts.minimumVersion && !kicadVersionAtLeast(version, opts.minimumVersion)) {
      return {
        cli: null,
        reason: `KiCad ${version} is older than required ${opts.minimumVersion}`,
      };
    }
    // Verify actual kicad-cli identity and subcommand support via `--help`.
    const help = await runKicadCli(cliStub, ["--help"], {
      tolerateExit: true,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    opts.signal?.throwIfAborted();
    const helpText = `${help.stdout}\n${help.stderr}`;
    const hasKicadIdentity =
      help.exitCode === 0 &&
      (/\bkicad-cli\b/i.test(helpText) || (/\bpcb\b/.test(helpText) && /\bsch\b/.test(helpText)));
    if (!hasKicadIdentity) {
      return {
        cli: null,
        reason: `${path} did not report KiCad CLI subcommands on --help (not a valid kicad-cli binary)`,
      };
    }
    const hasPcb = /\bpcb\b/.test(helpText);
    const hasSch = /\bsch\b/.test(helpText);
    // Initialize all capabilities conservatively to false; only enable after successful
    // operation-specific subcommand probes.
    let hasDrc = false;
    let hasErc = false;
    let hasRender = false;
    let hasExport = false;
    let hasApiServer = false;

    if (hasPcb) {
      const pcbHelp = await runKicadCli(cliStub, ["pcb", "--help"], {
        tolerateExit: true,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      opts.signal?.throwIfAborted();
      if (pcbHelp.exitCode === 0) {
        const pcbText = `${pcbHelp.stdout}\n${pcbHelp.stderr}`;
        hasDrc = /\bdrc\b/.test(pcbText);
        hasRender = /\brender\b/.test(pcbText);
        hasExport = /\bexport\b/.test(pcbText);
      }
    }
    if (hasSch) {
      const schHelp = await runKicadCli(cliStub, ["sch", "--help"], {
        tolerateExit: true,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      opts.signal?.throwIfAborted();
      if (schHelp.exitCode === 0) {
        const schText = `${schHelp.stdout}\n${schHelp.stderr}`;
        hasErc = /\berc\b/.test(schText);
        if (/\bexport\b/.test(schText)) hasExport = true;
      }
    }
    if (kicadVersionAtLeast(version, "10.99")) {
      const apiHelp = await runKicadCli(cliStub, ["api-server", "--help"], {
        tolerateExit: true,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      opts.signal?.throwIfAborted();
      hasApiServer = apiHelp.exitCode === 0;
    }

    // These board exports require a fresh zone fill. A generic export command
    // (including schematic export) does not establish support for --check-zones.
    const zoneCheckedExports: string[] = [];
    if (hasPcb && hasExport) {
      for (const target of ["gerbers", "ipc2581", "odb"]) {
        const help = await runKicadCli(cliStub, ["pcb", "export", target, "--help"], {
          tolerateExit: true, ...(opts.signal ? { signal: opts.signal } : {}),
        });
        if (help.exitCode === 0 && /--check-zones\b/.test(help.stdout + help.stderr)) zoneCheckedExports.push(target);
      }
    }
    const capabilities: KicadCapabilities = {
      zoneCheckedExports,
      drc: hasDrc,
      erc: hasErc,
      render: hasRender,
      export: hasExport,
      bridgeApi: kicadVersionAtLeast(version, "10.99") && hasApiServer,
    };
    return {
      cli: { path, version, ...(opts.trace ? { trace: opts.trace } : {}) },
      capabilities,
    };
  } catch (error) {
    opts.signal?.throwIfAborted();
    return {
      cli: null,
      reason: `failed to execute ${path}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function probeKicadCli(
  candidates: readonly (string | null | undefined)[],
  opts: { trace?: KicadInvocationTracer; minimumVersion?: string; signal?: AbortSignal } = {},
): Promise<{ cli: KicadCli; capabilities: KicadCapabilities } | null> {
  opts.signal?.throwIfAborted();
  const seen = new Set<string>();
  for (const path of candidates) {
    if (typeof path !== "string" || path.length === 0 || seen.has(path)) continue;
    seen.add(path);
    const probed = await probeSingleKicadCli(path, opts);
    if (probed.cli) {
      return {
        cli: probed.cli,
        capabilities: probed.capabilities ?? capabilitiesFor(probed.cli).capabilities,
      };
    }
  }
  return null;
}

const EMPTY_CAPABILITIES: KicadCapabilities = {
  drc: false,
  erc: false,
  render: false,
  export: false,
  bridgeApi: false,
};

function capabilitiesFor(cli: KicadCli): { bridgeCompatible: boolean; capabilities: KicadCapabilities } {
  const bridgeCompatible = kicadVersionAtLeast(cli.version, "10.99");
  return {
    bridgeCompatible,
    capabilities: {
      drc: true,
      erc: true,
      render: true,
      export: true,
      bridgeApi: bridgeCompatible,
    },
  };
}

/**
 * Resolves `kicad-cli` with explicit priority and broken-override surfacing:
 * 1. Explicit configured override (`Settings.kicadCliPath` or `$KICAD_CLI`). Never silently replaced if broken.
 * 2. Compatible bundled / installed Fabdesk assets.
 * 3. Managed user-writable engine cache (`<home>/engines/kicad`).
 * 4. Supported system installations (`PATH`, `extraLocations`, known OS paths).
 */
export async function resolveKicadCliDetailed(
  explicit?: string,
  opts: {
    extraLocations?: string[];
    trace?: KicadInvocationTracer;
    minimumVersion?: string;
    signal?: AbortSignal;
    home?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<KicadResolution> {
  const env = opts.env ?? process.env;
  if (env["FABDESK_DISABLE_KICAD_CLI"] === "1") {
    return {
      state: "missing",
      cli: null,
      source: null,
      bridgeCompatible: false,
      capabilities: { ...EMPTY_CAPABILITIES },
    };
  }

  const trimmedExplicit = explicit?.trim();
  const trimmedEnv = env["KICAD_CLI"]?.trim();
  const override = trimmedExplicit
    ? { name: "Settings.kicadCliPath", value: trimmedExplicit }
    : trimmedEnv
      ? { name: "KICAD_CLI", value: trimmedEnv }
      : null;

  if (override) {
    const probed = await probeSingleKicadCli(override.value, opts);
    if (probed.cli) {
      const caps = probed.capabilities ?? capabilitiesFor(probed.cli).capabilities;
      return {
        state: "ready",
        cli: probed.cli,
        source: "override",
        bridgeCompatible: caps.bridgeApi,
        capabilities: caps,
      };
    }
    return {
      state: "failed",
      cli: null,
      source: "override",
      bridgeCompatible: false,
      capabilities: { ...EMPTY_CAPABILITIES },
      override: {
        name: override.name,
        value: override.value,
        reason: probed.reason ?? `configured override ${override.value} is unusable`,
      },
    };
  }

  const bundled = await probeKicadCli(
    [
      ...bundledKicadCliCandidates(bundledKicadRoots(env)),
      ...bundledKicadCliCandidates(installedFabdeskKicadRoots(env)),
    ],
    opts,
  );
  if (bundled) {
    return {
      state: "ready",
      cli: bundled.cli,
      source: "bundled",
      bridgeCompatible: bundled.capabilities.bridgeApi,
      capabilities: bundled.capabilities,
    };
  }

  const managed = await probeKicadCli(managedKicadCliCandidates(opts.home, env), opts);
  if (managed) {
    return {
      state: "ready",
      cli: managed.cli,
      source: "managed",
      bridgeCompatible: managed.capabilities.bridgeApi,
      capabilities: managed.capabilities,
    };
  }

  const pathEnv = env["PATH"] ?? "";
  const system = await probeKicadCli(
    [
      Bun.which("kicad-cli", { PATH: pathEnv }),
      ...(process.platform === "win32" ? [Bun.which("kicad-cli.exe", { PATH: pathEnv })] : []),
      ...(opts.extraLocations ?? []),
      ...knownLocations(env),
    ],
    opts,
  );
  if (system) {
    return {
      state: "ready",
      cli: system.cli,
      source: "system",
      bridgeCompatible: system.capabilities.bridgeApi,
      capabilities: system.capabilities,
    };
  }

  return {
    state: "missing",
    cli: null,
    source: null,
    bridgeCompatible: false,
    capabilities: { ...EMPTY_CAPABILITIES },
  };
}

/** Locates only the FabPlane-bundled `kicad-cli` matching the local PCB bridge, if present. */
export async function findBundledKicadCli(
  opts: { trace?: KicadInvocationTracer; minimumVersion?: string; signal?: AbortSignal } = {},
): Promise<KicadCli | null> {
  const res = await probeKicadCli(bundledKicadCliCandidates(), opts);
  return res?.cli ?? null;
}

export async function findKicadCli(
  explicit?: string,
  opts: {
    extraLocations?: string[];
    trace?: KicadInvocationTracer;
    minimumVersion?: string;
    signal?: AbortSignal;
    home?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<KicadCli | null> {
  const res = await resolveKicadCliDetailed(explicit, opts);
  return res.cli;
}

const NOISE = [
  // macOS builds print a harmless NSCocoa error for every overwritten output file.
  "Error retrieving source file attributes",
  // Homebrew fontconfig on macOS complains about its own config.
  "Fontconfig warning:",
];

/** Model libraries can accompany a prefix, a macOS app, or a nested nightly tree. */
function modelLibrariesUnder(root: string): string[] {
  return [root, join(root, "kicad-cli")].flatMap(prefix => [
    join(prefix, "share", "kicad", "3dmodels"),
    join(prefix, "KiCad.app", "Contents", "SharedSupport", "3dmodels"),
    join(prefix, "Contents", "SharedSupport", "3dmodels"),
    join(prefix, "SharedSupport", "3dmodels"),
  ]);
}

function modelLibrariesNearCli(path: string): string[] {
  return [dirname(path), dirname(dirname(path))].flatMap(modelLibrariesUnder);
}

/** Resolve legacy versioned model variables against an available configured/bundled stock tree.
 * Reuse assets in place: never download/copy models or rewrite project paths/transforms.
 * Explicit per-version overrides win; absent model assets remain absent. */
export function componentModelLibraryRoots(
  env: NodeJS.ProcessEnv = process.env,
  cliPath: string | undefined = env["KICAD_CLI"],
): string[] {
  const resourceRoots = [env["FABDESK_RESOURCES"], join(dirname(process.execPath), "..")]
    .filter((root): root is string => !!root);
  const candidates = [
    env["FABDESK_KICAD_MODELS"],
    ...[11, 10, 9, 8, 7, 6].map(v => env[`KICAD${v}_3DMODEL_DIR`]),
    env["KICAD_STOCK_DATA_HOME"] ? join(env["KICAD_STOCK_DATA_HOME"]!, "3dmodels") : undefined,
    ...bundledKicadRoots(env).flatMap(modelLibrariesUnder),
    ...resourceRoots.flatMap(root => modelLibrariesUnder(join(root, "pcb", "kicad"))),
    ...(cliPath ? modelLibrariesNearCli(cliPath) : []),
    ...knownLocations(env).flatMap(modelLibrariesNearCli),
    ...(process.platform === "linux" ? ["/usr/share/kicad/3dmodels", "/usr/share/kicad-nightly/3dmodels"] : process.platform === "darwin" ? ["/Applications/KiCad/KiCad.app/Contents/SharedSupport/3dmodels"] : []),
  ];
  return [...new Set(candidates)].filter((path): path is string => {
    if (!path) return false;
    try { return statSync(path).isDirectory(); } catch { return false; }
  });
}

export function componentModelEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  cliPath: string | undefined = env["KICAD_CLI"],
): NodeJS.ProcessEnv {
  const root = componentModelLibraryRoots(env, cliPath)[0];
  if (!root) return env;
  const out = { ...env };
  for (const version of [6, 7, 8, 9, 10, 11]) if (!out[`KICAD${version}_3DMODEL_DIR`]) out[`KICAD${version}_3DMODEL_DIR`] = root;
  return out;
}

export async function runKicadCli(
  cli: KicadCli,
  args: string[],
  opts: RunOptions = {},
): Promise<RunResult> {
  const input = { command: [cli.path, ...args], cwd: opts.cwd ?? process.cwd() };
  const invoke = () => runKicadCliUntraced(cli, args, opts);
  return cli.trace ? cli.trace(input, invoke) : invoke();
}

async function runKicadCliUntraced(
  cli: KicadCli,
  args: string[],
  opts: RunOptions,
): Promise<RunResult> {
  opts.signal?.throwIfAborted();
  const proc = Bun.spawn([cli.path, ...args], {
    windowsHide: true,
    stdout: "pipe",
    stderr: "pipe",
    env: componentModelEnvironment(process.env, cli.path),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
  });
  const onAbort = () => proc.kill();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const [stdout, rawStderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const stderr = rawStderr
      .split("\n")
      .filter((line) => !NOISE.some((n) => line.includes(n)))
      .join("\n");
    const result = { stdout, stderr, exitCode };
    if (opts.signal?.aborted)
      throw new KicadCliError(`kicad-cli ${args.slice(0, 3).join(" ")} aborted`, result);
    if (exitCode !== 0 && !opts.tolerateExit) {
      throw new KicadCliError(
        `kicad-cli ${args.slice(0, 3).join(" ")} failed (${exitCode}): ${lastLines(stderr || stdout)}`,
        result,
      );
    }
    return result;
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

export function lastLines(text: string, count = 5): string {
  return text.trim().split("\n").slice(-count).join(" | ");
}

/** Counts copper layers declared in the board file header. */
export function countCopperLayers(boardText: string): number {
  const start = boardText.indexOf("(layers");
  if (start === -1) return 0;
  // The layer block ends at the first line that closes back to the board level.
  // 160 copper-layer headers plus user layers comfortably fit in 80 KiB.
  const block = boardText.slice(start, start + 80_000);
  const matches = block.match(/\(\d+\s+"(?:F|B|In\d+)\.Cu"/g);
  return matches ? matches.length : 0;
}
