// ported from fabplane packages/pcb/src/kicad-cli.ts; replace with @pcb/pcb/kicad-cli once it lands on fabplane main
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type KicadInvocation = { command: string[]; cwd: string };
export type KicadInvocationTracer = (
  input: KicadInvocation,
  invoke: () => Promise<RunResult>,
) => Promise<RunResult>;
export type KicadCli = { path: string; version: string; trace?: KicadInvocationTracer };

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
 * Packaged layout: `<resources>/kicad/` next to `<resources>/core/fabdesk-core`.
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
  if (resources) push(join(resources, "kicad"));
  // Packaged core lives at <resources>/core/fabdesk-core[.exe] → sibling ../kicad
  push(join(dirname(execPath), "..", "kicad"));
  // Dev / stage-kicad-bundle output next to the core dist or cwd
  push(join(dirname(execPath), "kicad"));
  return roots;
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

async function probeKicadCli(
  candidates: readonly (string | null | undefined)[],
  opts: { trace?: KicadInvocationTracer; minimumVersion?: string; signal?: AbortSignal } = {},
): Promise<KicadCli | null> {
  opts.signal?.throwIfAborted();
  const seen = new Set<string>();
  for (const path of candidates) {
    if (typeof path !== "string" || path.length === 0 || seen.has(path)) continue;
    seen.add(path);
    if (!isFile(path)) continue;
    try {
      const result = await runKicadCli(
        { path, version: "", ...(opts.trace ? { trace: opts.trace } : {}) },
        ["version"],
        { tolerateExit: true, ...(opts.signal ? { signal: opts.signal } : {}) },
      );
      opts.signal?.throwIfAborted();
      const version = result.stdout.trim().split("\n")[0]?.trim() ?? "";
      if (
        result.exitCode === 0 &&
        version &&
        (!opts.minimumVersion || kicadVersionAtLeast(version, opts.minimumVersion))
      )
        return { path, version, ...(opts.trace ? { trace: opts.trace } : {}) };
    } catch {
      opts.signal?.throwIfAborted();
      // Try the next candidate.
    }
  }
  return null;
}

/** Locates only the FabPlane-bundled `kicad-cli` matching the local PCB bridge, if present. */
export async function findBundledKicadCli(
  opts: { trace?: KicadInvocationTracer; minimumVersion?: string; signal?: AbortSignal } = {},
): Promise<KicadCli | null> {
  return probeKicadCli(bundledKicadCliCandidates(), opts);
}

export async function findKicadCli(
  explicit?: string,
  opts: { extraLocations?: string[]; trace?: KicadInvocationTracer; minimumVersion?: string; signal?: AbortSignal } = {},
): Promise<KicadCli | null> {
  if (process.env["FABDESK_DISABLE_KICAD_CLI"] === "1") return null;
  return probeKicadCli(
    [
      explicit,
      process.env.KICAD_CLI,
      ...bundledKicadCliCandidates(),
      Bun.which("kicad-cli"),
      ...(process.platform === "win32" ? [Bun.which("kicad-cli.exe")] : []),
      ...(opts.extraLocations ?? []),
      ...knownLocations(),
    ],
    opts,
  );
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
  const block = boardText.slice(start, start + 6000);
  const matches = block.match(/\(\d+\s+"(?:F|B|In\d+)\.Cu"/g);
  return matches ? matches.length : 0;
}
