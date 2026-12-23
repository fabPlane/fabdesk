import { accessSync, constants, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { DetectResult } from "./types";

const VERSION_TIMEOUT_MS = 15_000;

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

function isExecutableFile(p: string): boolean {
  try {
    accessSync(p, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * npm's Windows shims (`claude.cmd`) are batch files that `Bun.spawn` cannot start (runs die with exit -1
 * before the CLI runs). They only forward to a real executable next to them
 * (`"%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe" %*`), so resolve to that instead.
 */
export function resolveWindowsShim(path: string): string | undefined {
  if (!/\.(cmd|bat)$/i.test(path)) return undefined;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  // Codex's npm shim checks for node.exe before invoking codex.js. The
  // Windows shell rejects quoted MCP settings, and node.exe alone isn't
  // the CLI. Follow only the recognized package layout, without a shell.
  if (/"%dp0%[\\/]?node_modules[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js"/i.test(text)) {
    const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : undefined;
    if (!arch) return undefined;
    const triple = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
    const modules = join(dirname(path), "node_modules");
    const pkg = join(modules, "@openai", "codex");
    const platform = `codex-win32-${arch}`;
    for (const root of [join(pkg, "node_modules", "@openai", platform), join(modules, "@openai", platform), pkg]) {
      for (const folder of ["bin", "codex"]) {
        const exe = join(root, "vendor", triple, folder, "codex.exe");
        if (isExecutableFile(exe)) return exe;
      }
    }
    return undefined;
  }
  const m = /"%(?:dp0|~dp0)%[\\/]?([^"]+\.(?:exe|cmd|bat))"/i.exec(text);
  if (!m?.[1]) return undefined;
  // The shim spells its target with backslashes; split on either separator so the join is correct
  // wherever this runs (a checkout is read the same way on a Linux CI runner).
  const target = join(dirname(path), ...m[1].split(/[\\/]+/));
  if (/\.(cmd|bat)$/i.test(target) || !isExecutableFile(target)) return undefined;
  return target;
}

/**
 * Where package managers put per-user commands (Homebrew, npm prefixes, installers' `~/.local/bin`, …).
 * A desktop app started from Finder or a launcher does not have these on `PATH`, so a bare command
 * name is also looked up here. Windows launchers may inherit an older PATH than PowerShell.
 */
export function commonBinDirs(
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === "win32") {
    const roaming = process.env["APPDATA"] || join(home, "AppData", "Roaming");
    const local = process.env["LOCALAPPDATA"] || join(home, "AppData", "Local");
    return [
      join(roaming, "npm"),
      join(home, ".local", "bin"),
      join(home, ".codex", "bin"),
      join(local, "Microsoft", "WinGet", "Links"),
      join(home, "scoop", "shims"),
      join(home, ".volta", "bin"),
      join(home, ".bun", "bin"),
    ].filter(dir => isAbsolute(dir));
  }
  const shared = [
    "/usr/local/bin",
    join(home, ".local", "bin"),
    join(home, "bin"),
    join(home, ".bun", "bin"),
    join(home, ".cargo", "bin"),
    join(home, ".npm-global", "bin"),
    join(home, ".volta", "bin"),
  ];
  return platform === "darwin"
    ? ["/opt/homebrew/bin", "/opt/homebrew/sbin", ...shared, "/opt/local/bin"]
    : [...shared, "/home/linuxbrew/.linuxbrew/bin", "/snap/bin"];
}

/**
 * Resolves a command name or path to an executable: the current `PATH` first, then, for a bare
 * name, `searchDirs` (the common install folders unless given).
 */
export function resolveBinary(
  candidate: string,
  searchDirs: string[] = commonBinDirs(),
): string | undefined {
  const expanded = expandHome(candidate);
  const looksLikePath = expanded.includes("/") || expanded.includes("\\") || isAbsolute(expanded);
  let found: string | undefined;
  if (looksLikePath) found = isExecutableFile(expanded) ? expanded : undefined;
  else {
    const windows = process.platform === "win32";
    const path = process.env["PATH"] ?? (windows ? process.env["Path"] : undefined);
    found = Bun.which(expanded, { PATH: path ?? "" }) ?? undefined;
    // Windows npm installs an extensionless shell script alongside the .cmd launcher.
    if (windows && found && !/\.(exe|cmd|bat)$/i.test(found)) {
      const shim = found.replace(/\.ps1$/i, "") + ".cmd";
      found = resolveWindowsShim(shim) ?? found;
    }
    if (!found && windows && !/\.(exe|cmd|bat)$/i.test(expanded)) {
      for (const dir of searchDirs) {
        const exe = join(dir, expanded + ".exe");
        if (isExecutableFile(exe)) return exe;
        const native = resolveWindowsShim(join(dir, expanded + ".cmd"));
        if (native) return native;
      }
    } else if (!found) {
      found = searchDirs.map((dir) => join(dir, expanded)).find(isExecutableFile);
    }
  }
  if (found && process.platform === "win32") return resolveWindowsShim(found) ?? found;
  return found;
}

/** First installed candidate, synchronously (no version probe); what adapters spawn when no path is configured. */
export function resolveFirst(candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    const path = resolveBinary(candidate);
    if (path) return path;
  }
  return undefined;
}

/** Runs `<bin> <args>` and extracts the first dotted version number from its output. */
export async function readVersion(
  bin: string,
  args: string[] = ["--version"],
): Promise<string | undefined> {
  try {
    const proc = Bun.spawn([bin, ...args], {
      windowsHide: true,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: VERSION_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    await proc.exited;
    const m = /(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.]+)?)/.exec(out + "\n" + err);
    return m?.[1];
  } catch {
    return undefined;
  }
}

/**
 * Finds the first installed candidate. An explicit `binaryPath` (from Settings) wins and is the only
 * thing checked when given.
 */
export async function detectBinary(
  candidates: string[],
  binaryPath?: string,
  versionArgs: string[] = ["--version"],
): Promise<DetectResult> {
  const list = binaryPath && binaryPath.trim() !== "" ? [binaryPath] : candidates;
  for (const candidate of list) {
    const path = resolveBinary(candidate);
    if (!path) continue;
    const version = await readVersion(path, versionArgs);
    return { installed: true, path, ...(version ? { version } : {}) };
  }
  return { installed: false };
}
