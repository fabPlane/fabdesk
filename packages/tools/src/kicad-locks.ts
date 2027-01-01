/**
 * External KiCad GUI / process lock file detection (`*.kicad_{pro,pcb,sch}.lck`).
 *
 * Pure read-only, fail-closed protection:
 * - Detects active, stale, ambiguous, and unreadable KiCad lock files in the project tree.
 * - Never follows symlinks and NEVER automatically removes KiCad lock files.
 * - Preserves read-only inspection and isolated candidate generation while blocking writeback,
 *   candidate adoption, file replacement, and checkpoint restore.
 */
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { hostname } from "node:os";
import { join, relative, sep } from "node:path";
import { ToolError } from "./registry";

export type ExternalKicadLockKind = "project" | "pcb" | "schematic";
export type ExternalKicadLockState = "active" | "stale" | "ambiguous" | "unreadable";

export type ExternalKicadLock = {
  path: string;
  kind: ExternalKicadLockKind;
  state: ExternalKicadLockState;
  pid: number | null;
  host: string | null;
  user: string | null;
  detail: string;
};

const KICAD_LOCK_RE = /^~?(.+)\.(kicad_pro|kicad_pcb|kicad_sch)\.lck$/i;
const NATIVE_DESIGN_FILE_RE =
  /\.(kicad_sch|kicad_pcb|kicad_pro|kicad_dru|kicad_sym|kicad_mod)$|^circuit\.netlist\.json$|^board\.stackup\.json$|^board\.geometry\.json$|^(sym|fp)-lib-table$/i;
const SKIP_DIRS = new Set([
  ".git",
  ".fabdesk",
  "node_modules",
  "reports",
  "exports",
  "renders",
  "backups",
]);

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function isNativeDesignFile(relPath: string): boolean {
  const base = relPath.split(/[\\/]/).pop() ?? relPath;
  return NATIVE_DESIGN_FILE_RE.test(base);
}

function lockKind(ext: string): ExternalKicadLockKind {
  const lower = ext.toLowerCase();
  if (lower === "kicad_pro") return "project";
  if (lower === "kicad_pcb") return "pcb";
  return "schematic";
}

function parseLockContent(text: string): {
  pid: number | null;
  host: string | null;
  user: string | null;
} {
  const trimmed = text.trim();
  if (!trimmed) return { pid: null, host: null, user: null };

  // KiCad 9+ writes JSON lock files like { "hostname": "...", "username": "..." } (no PID).
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rawPid = parsed["pid"] ?? parsed["processId"];
        const pid =
          typeof rawPid === "number" && Number.isSafeInteger(rawPid) && rawPid > 0
            ? rawPid
            : typeof rawPid === "string" && /^\d+$/.test(rawPid.trim())
              ? Number(rawPid.trim())
              : null;
        const host =
          typeof parsed["hostname"] === "string" && parsed["hostname"].trim()
            ? parsed["hostname"].trim()
            : typeof parsed["host"] === "string" && parsed["host"].trim()
              ? parsed["host"].trim()
              : null;
        const user =
          typeof parsed["username"] === "string" && parsed["username"].trim()
            ? parsed["username"].trim()
            : typeof parsed["user"] === "string" && parsed["user"].trim()
              ? parsed["user"].trim()
              : null;
        return { pid, host, user };
      }
    } catch {
      /* fall through to line-based parsing */
    }
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return { pid: null, host: null, user: null };

  let pid: number | null = null;
  let host: string | null = null;
  let user: string | null = null;
  for (const line of lines) {
    if (pid === null) {
      const bare = /^(\d+)$/.exec(line);
      const kv = /^(?:pid|process)\s*[:=]\s*(\d+)$/i.exec(line);
      const matched = bare?.[1] ?? kv?.[1];
      if (matched) {
        const parsed = Number(matched);
        if (Number.isSafeInteger(parsed) && parsed > 0) {
          pid = parsed;
          continue;
        }
      }
    }
    const hostKv = /^host(?:name)?\s*[:=]\s*(.+)$/i.exec(line);
    const userKv = /^user(?:name)?\s*[:=]\s*(.+)$/i.exec(line);
    if (hostKv?.[1]) {
      host = hostKv[1].trim();
    } else if (userKv?.[1]) {
      user = userKv[1].trim();
    } else if (
      pid !== null &&
      host === null &&
      /^[A-Za-z0-9._-]+$/.test(line) &&
      !/^\d+$/.test(line)
    ) {
      host = line;
    }
  }
  return { pid, host, user };
}

/**
 * Scan `projectDir` for external KiCad project/document lock files without modifying or removing them.
 */
export async function inspectExternalKicadLocks(
  projectDir: string,
  opts: {
    /** Restrict PCB-only writes to the selected board. Project and hierarchy locks still apply. */
    pcb?: string;
    isAlive?: (pid: number) => boolean;
    localHost?: string;
  } = {},
): Promise<ExternalKicadLock[]> {
  const alive = opts.isAlive ?? isPidAlive;
  const localHost = (opts.localHost ?? hostname()).toLowerCase();
  const root = await realpath(projectDir).catch(() => projectDir);
  const found: ExternalKicadLock[] = [];

  async function walk(cur: string): Promise<void> {
    const entries = await readdir(cur, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        throw new ToolError(
          `Cannot check KiCad locks in ${cur} (${error.code}). Check permissions before retrying.`,
          "precondition",
          { code: "kicad_lock_unreadable", path: cur },
        );
      },
    );
    for (const entry of entries) {
      const full = join(cur, entry.name);
      const rel = relative(root, full).split(sep).join("/");
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        await walk(full);
        continue;
      }
      const match = KICAD_LOCK_RE.exec(entry.name);
      if (!match) continue;
      const kind = lockKind(match[2]!);
      if (kind === "pcb" && opts.pcb) {
        const locked = rel.replace(/(^|\/)~([^/]+)\.lck$/i, "$1$2").replace(/\.lck$/i, "");
        if (locked.toLowerCase() !== opts.pcb.replaceAll("\\", "/").toLowerCase()) continue;
      }
      if (entry.isSymbolicLink()) {
        found.push({
          path: rel,
          kind,
          state: "unreadable",
          pid: null,
          host: null,
          user: null,
          detail: "Lock path is a symbolic link; refusing to follow or bypass it.",
        });
        continue;
      }
      const st = await lstat(full).catch(() => null);
      if (!st || !st.isFile() || st.size > 4096) {
        found.push({
          path: rel,
          kind,
          state: "unreadable",
          pid: null,
          host: null,
          user: null,
          detail: "Lock is unreadable, oversized or not a regular file.",
        });
        continue;
      }
      let raw: string;
      try {
        const buf = await readFile(full);
        raw = buf.subarray(0, 4096).toString("utf8");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code ?? "EIO";
        found.push({
          path: rel,
          kind,
          state: "unreadable",
          pid: null,
          host: null,
          user: null,
          detail: `Lock file is unreadable (${code}).`,
        });
        continue;
      }
      const { pid, host, user } = parseLockContent(raw);
      if (host && host.toLowerCase() !== localHost) {
        found.push({
          path: rel,
          kind,
          state: "ambiguous",
          pid,
          host,
          user,
          detail: `Lock belongs to another host (${host}${user ? `, user ${user}` : ""}); refusing to assume it is stale.`,
        });
        continue;
      }
      if (pid === null) {
        found.push({
          path: rel,
          kind,
          state: "ambiguous",
          pid: null,
          host,
          user,
          detail:
            user || host
              ? `KiCad lock held by ${user ? `user "${user}"` : "unknown user"}${host ? ` on host "${host}"` : ""} (no PID recorded); refusing to overwrite.`
              : "Lock file does not identify an owning PID; refusing to overwrite.",
        });
        continue;
      }
      if (alive(pid)) {
        found.push({
          path: rel,
          kind,
          state: "active",
          pid,
          host,
          user,
          detail: `Active KiCad process (pid ${pid}${user ? `, user ${user}` : ""}) holds this ${kind} lock.`,
        });
      } else {
        found.push({
          path: rel,
          kind,
          state: "stale",
          pid,
          host,
          user,
          detail: `Stale KiCad lock (pid ${pid} is not running). Fabplane never deletes KiCad lock files automatically.`,
        });
      }
    }
  }

  await walk(root);
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Fail closed if any external KiCad lock file (active, stale, ambiguous, or unreadable) is present.
 */
export async function assertNoExternalKicadLocks(
  projectDir: string,
  operation: string,
  opts?: Parameters<typeof inspectExternalKicadLocks>[1],
): Promise<void> {
  const locks = await inspectExternalKicadLocks(projectDir, opts);
  if (locks.length === 0) return;
  const summary = locks
    .map((l) => `${l.path} [${l.state}${l.pid ? `, pid ${l.pid}` : ""}]`)
    .join(", ");
  throw new ToolError(
    `Refusing ${operation}: external KiCad lock file(s) detected (${summary}). Close the project in KiCad GUI (or explicitly remove confirmed stale locks yourself) before retrying; Fabplane never removes KiCad locks automatically.`,
    "precondition",
    {
      code: "kicad_lock_active",
      operation,
      locks,
      retryable: true,
      nextAction:
        "Close the open project/board/schematic in KiCad GUI, or manually remove confirmed stale .lck files after verifying KiCad is closed, then retry.",
    },
  );
}
