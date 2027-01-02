/**
 * Crash-safe `MutationReceipt` transaction kernel.
 *
 * Provides:
 * 1. Per-project writer lock + in-flight identical-request coalescing.
 * 2. Persistent `(expectedRevision, idempotencyKey)` deduplication with payload-hash binding.
 * 3. Write-ahead intent journal + preimage backups in an external workspace directory.
 * 4. Post-write `DesignRevision` readback and `requested` vs `applied` vs `verified` delta receipt.
 * 5. Crash reconciliation on restart (complete landed commit, retry untouched, or surface mixed state).
 * 6. Conflict-safe rollback that refuses to clobber competing external edits.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  captureDesignRevisionFromDirectory,
  diffDesignRevisions,
  type DesignRevision,
  type DesignRevisionDiff,
} from "@fabdesk/board-diff";
import { assertEditAccess, resolveExternalWorkspaceDir, type AccessMode } from "./access-policy";
import {
  assertNoExternalKicadLocks,
  inspectExternalKicadLocks,
  isNativeDesignFile,
} from "./kicad-locks";
import { jailPath, readJsonIfPresent, writeAtomic } from "./fs";
import { compatibleBoardBytes } from "./board-format";
import { runDurable } from "./durable";
import { z } from "zod/v4";
import {
  ToolError,
  type ProjectHandle,
  type ToolContext,
  type ToolDef,
  type ToolOutput,
} from "./registry";

export const RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export type FilePreimage = {
  path: string;
  existed: boolean;
  sha256?: string;
  backupPath?: string;
};

export type WriterLockOwner = {
  pid: number;
  runtimeId: string | null;
  runtimeMode: "daemon" | "standalone" | null;
  sessionId: string | null;
  projectId: string | null;
  canonicalProjectDir: string;
  board: string | null;
  operation: string;
  jobId?: string | null;
  startedAt: string;
};

export type MutationJournalRecord = {
  schema: 1;
  idempotencyKey: string;
  operation: string;
  projectId?: string;
  canonicalProjectDir?: string;
  board?: string | null;
  ownerSessionId?: string | null;
  ownerRuntimeId?: string | null;
  target: string;
  payloadHash: string;
  baseRevision: string;
  state:
    | "pending"
    | "staged"
    | "committed"
    | "rolled_back"
    | "aborted_untouched"
    | "needs_recovery";
  preimages: Record<string, FilePreimage>;
  stagedReceipt?: MutationReceipt;
  candidateHashes?: Record<string, string | null>;
  /** Explicit ownership/revision conflict reason; prevents silent commit promotion on retry. */
  conflictReason?: string;
  /** Directory where conflicting candidate or snapshot bytes were preserved. */
  conflictBackupDir?: string;
  createdAt: string;
  updatedAt: string;
};

export type MutationReceipt<TResult = unknown> = {
  schema: 1;
  kind: "saved_file_mutation" | "live_unsaved";
  idempotencyKey: string;
  operation: string;
  projectId?: string;
  canonicalProjectDir?: string;
  board?: string | null;
  ownerSessionId?: string | null;
  ownerRuntimeId?: string | null;
  target: string;
  payloadHash: string;
  baseRevision: string;
  resultRevision: string;
  /** Current HEAD revision at reply time; may differ from `resultRevision` on replay. */
  currentHead: string;
  replayed: boolean;
  createdAt: string;
  expiresAt: string;
  preimages: Record<string, FilePreimage>;
  postimages: Record<string, { existed: boolean; sha256?: string }>;
  /** Only these paths are eligible for file rollback. Other changes could be a competing writer. */
  writeSet: string[];
  verifiedDelta: {
    filesAdded: string[];
    filesRemoved: string[];
    filesChanged: string[];
    nativeObjectsAdded: number;
    nativeObjectsRemoved: number;
    schematicComponentsAdded: string[];
    schematicComponentsRemoved: string[];
    pcbComponentsAdded: string[];
    pcbComponentsRemoved: string[];
  };
  result: TResult;
};

export type ReconcileAction = {
  idempotencyKey: string;
  operation: string;
  action: "completed_commit" | "untouched_retryable" | "needs_recovery";
  detail: string;
  modifiedFiles?: string[];
};

export type RunMutationOptions<TResult> = {
  project: ProjectHandle;
  accessMode?: AccessMode;
  operation: string;
  liveOnly?: boolean;
  stageInputs?: string[];
  entrypoint?: string;
  /** Target identifier (e.g. sheet path, board path, or project dir). */
  target?: string;
  /** Concrete board selector or project-relative board path bound to this write. */
  board?: string | null;
  /** Owning MCP/UI session ID bound to this write. */
  ownerSessionId?: string | null;
  /** Owning runtime ID (daemon or standalone core) bound to this write. */
  ownerRuntimeId?: string | null;
  /** Owning runtime mode (`daemon` or `standalone`). */
  ownerRuntimeMode?: "daemon" | "standalone" | null;
  /** Normalized arguments bound to `idempotencyKey`. */
  normalizedArgs: unknown;
  /** Optional caller-supplied expected base revision ID. */
  expectedRevision?: string;
  /** Optional caller-supplied idempotency key for retry-safe deduplication. */
  idempotencyKey?: string;
  /** Optional override for external workspace dir (defaults to project.workspaceDir or resolveExternalWorkspaceDir). */
  workspaceDir?: string;
  /** Optional guard invoked under the project lock before writing saved files. */
  assertNoUnsavedLiveEdits?: () => Promise<void>;
  /** Optional test hook to simulate a crash between file writes and receipt commit. */
  onBeforeCommit?: (ctx: {
    journalPath: string;
    journal: MutationJournalRecord;
  }) => Promise<void> | void;
  /**
   * Executes the file mutation in-place (legacy / native IPC bridge writers guarded by `guardSave`).
   * Provide either `stage` (preferred for independent candidate staging) or `apply`.
   */
  apply?: (
    beforeRevision: DesignRevision,
    markLibraryWrite: (path: "sym-lib-table" | "fp-lib-table") => Promise<void>,
  ) => Promise<TResult>;
  /**
   * Preferred: executes the mutation against an isolated staging directory (`stagedProject.dir`)
   * copied from the canonical tracked files. Canonical files are untouched until ownership,
   * external KiCad locks, and base revision are revalidated immediately before atomic adoption.
   * On any conflict in either write order, canonical files retain the external version and the
   * staged candidate is preserved separately.
   */
  stage?: (beforeRevision: DesignRevision, stagedProject: ProjectHandle) => Promise<TResult>;
  /** Convert staged boards before computing receipt hashes and publishing any files. */
  prepareBoard?: (source: Buffer, candidate: Buffer, result: TResult, stageDir: string) => Promise<Buffer>;
  /**
   * Optional cleanup hook called before removing or moving `stagedProject.dir` on success,
   * failure, or conflict (e.g. `ctx.services.design.release(stageDir)` to stop temporary
   * `kicad-cli api-server` sessions opened inside the staging directory).
   */
  releaseStageSession?: (stageDir: string) => Promise<void>;
};

const projectLocks = new Map<string, Promise<void>>();
const heldProjectLocks = new AsyncLocalStorage<Set<string>>();
const ownedStagingDirs = new Set<string>();
const inflightByKey = new Map<
  string,
  { payloadHash: string; promise: Promise<MutationReceipt<unknown>> }
>();

/** Only a newly created route variant can own the lock from its private KiCad session.
 * Never claim an existing directory, including a retained candidate or symlink. */
export async function withNewRouteStage<T>(dir: string, run: () => Promise<T>): Promise<T> {
  await mkdir(dir, { mode: 0o700 });
  const canonical = await realpath(dir);
  ownedStagingDirs.add(dir);
  ownedStagingDirs.add(canonical);
  try {
    return await run();
  } finally {
    ownedStagingDirs.delete(dir);
    ownedStagingDirs.delete(canonical);
  }
}

/** True while a mutation or routing variant owns this isolated staging directory. */
export function isOwnedStagingDir(dir: string): boolean {
  for (const root of ownedStagingDirs) {
    if (dir === root || dir.startsWith(root + sep)) return true;
  }
  return false;
}

/**
 * Shared fail-closed unsaved-document guard for saved-file mutations (used by `withMutationReceipt`
 * and `schematic_edit`). Preserves deliberate `liveOnly` edits by only being attached to saved mutations.
 */
export function buildUnsavedLiveEditsGuard(
  ctx: Pick<ToolContext, "services">,
  project: Pick<ProjectHandle, "id" | "dir">,
  operation: string,
): (() => Promise<void>) | undefined {
  if (!ctx.services.design?.unsavedDocuments) return undefined;
  return async () => {
    const unsaved = await ctx.services.design.unsavedDocuments!(project.dir);
    if (unsaved.length > 0) {
      throw new ToolError(
        `Refusing ${operation}: live KiCad session has unsaved changes in ${unsaved.join(", ")}. Save or preserve those live edits before mutating saved files.`,
        "precondition",
        {
          code: "live_unsaved_edits",
          projectId: project.id,
          unsavedDocuments: unsaved,
          retryable: true,
        },
      );
    }
    await ctx.services.design.prepareSavedWrite?.(project.dir);
  };
}

/** A single saved-file path for Desktop PUT and project_write_file. */
export async function writeProjectFile(
  ctx: Pick<ToolContext, "services">,
  project: ProjectHandle,
  path: string,
  payload: string | Uint8Array,
  operation: string,
  expectedRevision?: string,
  sessionId?: string,
): Promise<string | undefined> {
  const abs = await jailPath(project.dir, path);
  const rel = relative(project.dir, abs).split(sep).join("/");
  if (/\.lck$/i.test(rel) || /^\.fabdesk\/locks(?:\/|$)/i.test(rel) || rel === "fabdesk.json")
    throw new ToolError("Project metadata and locks are managed by their owners.", "precondition");
  const native = isNativeDesignFile(rel);
  const revision = async () => (await captureDesignRevisionFromDirectory(project.dir)).revisionId;
  const baseline = expectedRevision ?? (native ? await revision() : undefined);
  const validate = async () => {
    if (baseline) {
      const currentRevision = await revision();
      if (currentRevision !== baseline)
        throw new ToolError(
          `Revision conflict on ${rel}: expected ${baseline}, found ${currentRevision}.`,
          "precondition",
          {
            code: "stale_revision",
            projectId: project.id,
            expectedRevision: baseline,
            currentRevision,
          },
        );
    }
    if (native)
      await assertNoExternalKicadLocks(
        project.dir,
        operation,
        /\.kicad_pcb$/i.test(rel) ? { pcb: rel } : {},
      );
  };
  return withProjectWriterLock(
    project.dir,
    {
      operation,
      projectId: project.id,
      board: native ? rel : null,
      sessionId: sessionId ?? null,
      runtimeId: ctx.services.runtimeId,
      runtimeMode: ctx.services.runtimeMode ?? null,
    },
    async () => {
      const guard = native ? buildUnsavedLiveEditsGuard(ctx, project, operation) : undefined;
      try {
        await guard?.();
        await validate();
        await writeAtomic(abs, payload, async () => {
          await guard?.();
          await validate();
        });
      } catch (error) {
        if (!(error instanceof ToolError)) throw error;
        const candidatePreservedAt = join(
          resolveCanonicalLockDir(await realpath(project.dir)),
          "conflicts",
          `${randomUUID()}-${basename(rel)}`,
        );
        await writeAtomic(candidatePreservedAt, payload);
        throw new ToolError(error.message, error.code, { ...error.data, candidatePreservedAt });
      }
      return native ? revision() : undefined;
    },
  );
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * Resolve a stable, cross-process lock directory for `canonicalProjectDir` that is completely
 * independent of runtime-specific `TMPDIR` and `FABDESK_HOME` overrides:
 * - Managed Fabdesk projects (`fabdesk.json` present): `<canonicalProjectDir>/.fabdesk/locks`
 * - Plain external KiCad folders (no `fabdesk.json`, zero source-tree writes): `~/.fabdesk-locks/<hash>`
 */
export function resolveCanonicalLockDir(canonicalProjectDir: string): string {
  if (existsSync(join(canonicalProjectDir, "fabdesk.json"))) {
    return join(canonicalProjectDir, ".fabdesk", "locks");
  }
  const hash = sha256(canonicalProjectDir).slice(0, 24);
  return join(homedir(), ".fabdesk-locks", hash);
}

/**
 * Inspect whether another writer currently holds the cross-process lock for `projectDir`.
 * Pure read-only: never acquires a long-lived lock and never modifies project files.
 */
export async function inspectProjectWriterLock(projectDir: string): Promise<{
  locked: boolean;
  canonicalProjectDir: string;
  owner: WriterLockOwner | null;
}> {
  const canonical = await realpath(projectDir).catch(() => projectDir);
  const dir = resolveCanonicalLockDir(canonical);
  const ownerPath = join(dir, "writer.owner.json");
  const owner = await readJsonIfPresent<WriterLockOwner>(ownerPath).catch(() => null);
  const liveOwner = owner && isPidAlive(owner.pid) ? owner : null;
  if (projectLocks.has(canonical)) {
    return { locked: true, canonicalProjectDir: canonical, owner: liveOwner };
  }
  const dbPath = join(dir, "writer.sqlite");
  let locked = false;
  try {
    if (existsSync(dbPath)) {
      const { Database } = await import("bun:sqlite");
      const db = new Database(dbPath);
      try {
        db.run("PRAGMA busy_timeout=0");
        try {
          db.run("BEGIN IMMEDIATE");
          db.run("ROLLBACK");
        } catch {
          locked = true;
        }
      } finally {
        db.close();
      }
    }
  } catch {
    locked = Boolean(liveOwner);
  }
  return {
    locked,
    canonicalProjectDir: canonical,
    owner: locked ? liveOwner : null,
  };
}

/**
 * Acquire the canonical single-writer lock for `projectDir` across in-process callers and
 * separate OS processes (Fabdesk daemon + standalone MCP + CLI), independent of `TMPDIR` or
 * `FABDESK_HOME`. Re-entrant within the same async call chain so outer mutation receipts and
 * inner adoption/recovery helpers never deadlock.
 */
export async function withProjectWriterLock<T>(
  projectDir: string,
  ownerInfo: Partial<Omit<WriterLockOwner, "pid" | "canonicalProjectDir" | "startedAt">> & {
    operation: string;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const canonical = await realpath(projectDir);
  const held = heldProjectLocks.getStore();
  if (held?.has(canonical)) {
    return fn();
  }
  const prev = projectLocks.get(canonical) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  projectLocks.set(canonical, chained);
  await prev;
  try {
    // SQLite releases its OS writer lock even on SIGKILL. Never block Bun's event loop waiting on another writer.
    const { Database } = await import("bun:sqlite");
    const dir = resolveCanonicalLockDir(canonical);
    await mkdir(dir, { recursive: true });
    const ownerPath = join(dir, "writer.owner.json");
    const db = new Database(join(dir, "writer.sqlite"));
    let ownsLock = false;
    try {
      db.run("PRAGMA busy_timeout=0");
      try {
        db.run("BEGIN IMMEDIATE");
        ownsLock = true;
      } catch {
        const activeOwner = await readJsonIfPresent<WriterLockOwner>(ownerPath).catch(() => null);
        const liveOwner = activeOwner && isPidAlive(activeOwner.pid) ? activeOwner : null;
        const ownerDesc = liveOwner
          ? ` (${liveOwner.operation} by ${liveOwner.runtimeMode ?? "writer"} pid ${liveOwner.pid}${liveOwner.board ? ` on ${liveOwner.board}` : ""})`
          : "";
        throw new ToolError(
          `Another writer is active for this project${ownerDesc}. Retry after it finishes.`,
          "precondition",
          {
            code: "writer_lock_held",
            retryable: true,
            canonicalProjectDir: canonical,
            ...(liveOwner ? { owner: liveOwner } : {}),
          },
        );
      }
      const ownerRecord: WriterLockOwner = {
        pid: process.pid,
        runtimeId: ownerInfo.runtimeId ?? null,
        runtimeMode: ownerInfo.runtimeMode ?? null,
        sessionId: ownerInfo.sessionId ?? null,
        projectId: ownerInfo.projectId ?? null,
        canonicalProjectDir: canonical,
        board: ownerInfo.board ?? null,
        operation: ownerInfo.operation,
        ...(ownerInfo.jobId !== undefined ? { jobId: ownerInfo.jobId } : {}),
        startedAt: new Date().toISOString(),
      };
      await writeAtomic(ownerPath, JSON.stringify(ownerRecord, null, 2)).catch(() => {});
      const nextHeld = new Set(held ?? []);
      nextHeld.add(canonical);
      try {
        return await heldProjectLocks.run(nextHeld, fn);
      } finally {
        // Detached work can inherit this context after the actual lock has been released.
        nextHeld.delete(canonical);
      }
    } finally {
      if (ownsLock) {
        await rm(ownerPath, { force: true }).catch(() => {});
        try {
          db.run("ROLLBACK");
        } catch {
          /* ignore if already closed/rolled back */
        }
      }
      db.close();
    }
  } finally {
    release();
    if (projectLocks.get(canonical) === chained) {
      projectLocks.delete(canonical);
    }
  }
}

async function withProjectLock<T>(
  projectDir: string,
  fn: () => Promise<T>,
  ownerInfo: Partial<Omit<WriterLockOwner, "pid" | "canonicalProjectDir" | "startedAt">> & {
    operation: string;
  } = { operation: "mutation" },
): Promise<T> {
  return withProjectWriterLock(projectDir, ownerInfo, fn);
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function safeKeyFile(key: string): string {
  return sha256(key);
}

function mutationsRoot(projectDir: string, workspaceDir?: string): string {
  const ws = workspaceDir ?? resolveExternalWorkspaceDir(projectDir);
  return join(ws, "mutations");
}

const SKIP_DIRS = new Set([
  ".git",
  ".fabdesk",
  "node_modules",
  "reports",
  "exports",
  "renders",
  "backups",
]);

async function netlistEntry(root: string, path: string): Promise<string> {
  const rel = relative(root, await jailPath(root, path))
    .split(sep)
    .join("/");
  if (
    !rel.endsWith(".json") ||
    rel.split("/").some((part) => part.startsWith(".")) ||
    rel === "fabdesk.json"
  )
    throw new ToolError("Expected a project-relative netlist JSON file.", "invalid_args");
  return rel;
}

// Reports and retained candidates reference the project they will live in after publication.
function relocateOutput<T>(value: T, from: string, to: string): T {
  if (typeof value === "string") return value.replaceAll(from, to) as T;
  if (Array.isArray(value)) return value.map((item) => relocateOutput(item, from, to)) as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, relocateOutput(item, from, to)]),
    ) as T;
  return value;
}

async function publishStageArtifacts(
  stage: string,
  project: string,
  rejected = false,
): Promise<void> {
  async function publish(rel: string): Promise<void> {
    const src = await jailPath(stage, rel);
    const info = await lstat(src).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!info || info.isSymbolicLink() || /\.lck$/i.test(rel)) return;
    if (info.isDirectory()) {
      for (const name of await readdir(src)) await publish(join(rel, name));
    } else if (info.isFile()) {
      const dest = await jailPath(project, rel);
      const bytes = await readFile(src);
      if (rel.endsWith(".json")) {
        const json = JSON.parse(bytes.toString("utf8"));
        await writeAtomic(
          dest,
          JSON.stringify(relocateOutput(json, stage, project), null, 2) + "\n",
        );
      } else await writeAtomic(dest, bytes);
    }
  }
  if (rejected) {
    // A rejected native transaction retains its diagnostic backup, never the acceptance pointer.
    const root = ".fabdesk/native-revisions";
    for (const entry of await readdir(join(stage, root)).catch(() => []))
      if (entry.startsWith("native-")) await publish(join(root, entry));
    return;
  }
  for (const path of [
    "reports",
    ".fabdesk/compile.net",
    ".fabdesk/removed-copper.json",
    ".fabdesk/board/edits",
    ".fabdesk/native-revisions",
    ".fabdesk/v2-silk",
    ".fp-pcb/rejected",
  ])
    await publish(path);
}

async function listTrackedDesignFiles(projectDir: string): Promise<string[]> {
  const files: string[] = [];
  async function walk(cur: string): Promise<void> {
    const entries = await readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        await walk(join(cur, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const full = join(cur, entry.name);
      const rel = relative(projectDir, full).split(sep).join("/");
      if (isNativeDesignFile(entry.name)) files.push(rel);
    }
  }
  await walk(projectDir);
  return files.sort();
}

async function snapshotPreimages(
  projectDir: string,
  backupDir: string,
  entrypoint?: string,
): Promise<Record<string, FilePreimage>> {
  const files = await listTrackedDesignFiles(projectDir);
  // Always track lib tables even if they do not exist yet so library registration rollback deletes them cleanly.
  for (const table of ["sym-lib-table", "fp-lib-table", ...(entrypoint ? [entrypoint] : [])]) {
    if (!files.includes(table)) files.push(table);
  }
  const preimages: Record<string, FilePreimage> = {};
  for (const rel of files.sort()) {
    const abs = join(projectDir, rel);
    const bytes = await readFile(abs).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (bytes === null) {
      preimages[rel] = { path: rel, existed: false };
    } else {
      const hash = sha256(bytes);
      const backupPath = join(backupDir, `${sha256(rel)}.bin`);
      await mkdir(dirname(backupPath), { recursive: true });
      await writeFile(backupPath, bytes);
      preimages[rel] = { path: rel, existed: true, sha256: hash, backupPath };
    }
  }
  return preimages;
}

async function capturePostimages(
  projectDir: string,
  preimages: Record<string, FilePreimage>,
): Promise<Record<string, { existed: boolean; sha256?: string }>> {
  const currentFiles = await listTrackedDesignFiles(projectDir);
  const allPaths = new Set([...Object.keys(preimages), ...currentFiles]);
  const post: Record<string, { existed: boolean; sha256?: string }> = {};
  for (const rel of [...allPaths].sort()) {
    const bytes = await readFile(join(projectDir, rel)).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    post[rel] = bytes === null ? { existed: false } : { existed: true, sha256: sha256(bytes) };
  }
  return post;
}

function summarizeVerifiedDelta(diff: DesignRevisionDiff): MutationReceipt["verifiedDelta"] {
  return {
    filesAdded: diff.sourceFiles.added.map((f) => f.path),
    filesRemoved: diff.sourceFiles.removed.map((f) => f.path),
    filesChanged: diff.sourceFiles.changed.map((f) => f.path),
    nativeObjectsAdded: diff.nativeObjects.added.length,
    nativeObjectsRemoved: diff.nativeObjects.removed.length,
    schematicComponentsAdded: diff.schematicIntent.addedComponents.map((c) => c.ref),
    schematicComponentsRemoved: diff.schematicIntent.removedComponents.map((c) => c.ref),
    pcbComponentsAdded: diff.pcbBoardDiff.components.added.map((c) => c.ref),
    pcbComponentsRemoved: diff.pcbBoardDiff.components.removed.map((c) => c.ref),
  };
}

async function restorePreimages(
  projectDir: string,
  preimages: Record<string, FilePreimage>,
): Promise<void> {
  for (const rel of Object.keys(preimages)) {
    const pre = preimages[rel];
    const abs = join(projectDir, rel);
    if (!pre || !pre.existed) {
      await rm(abs, { force: true });
    } else if (pre.backupPath) {
      const bytes = await readFile(pre.backupPath);
      await writeAtomic(abs, bytes);
    }
  }
}

/**
 * Execute a file mutation inside the crash-safe `MutationReceipt` kernel.
 */
export async function runMutationTransaction<TResult>(
  opts: RunMutationOptions<TResult>,
): Promise<MutationReceipt<TResult>> {
  assertEditAccess(
    { accessMode: opts.accessMode ?? "edit", project: opts.project },
    opts.operation,
  );

  const projectDir = opts.project.dir;
  const canonicalProjectDir = await realpath(projectDir).catch(() => projectDir);
  const target = opts.target ?? canonicalProjectDir;
  const board = opts.board ?? null;
  const lockScope =
    board &&
    /\.kicad_pcb$/i.test(board) &&
    ["pcb_place", "pcb_outline", "pcb_copper", "board_silk", "board_route"].includes(opts.operation)
      ? {
          pcb: relative(canonicalProjectDir, await jailPath(canonicalProjectDir, board))
            .split(sep)
            .join("/"),
        }
      : undefined;
  const ownerSessionId = opts.ownerSessionId ?? null;
  const ownerRuntimeId = opts.ownerRuntimeId ?? null;
  const key =
    opts.idempotencyKey ?? `auto_${sha256(`${Date.now()}:${Math.random()}`).slice(0, 16)}`;
  const payloadHash = sha256(
    canonicalJson({
      operation: opts.operation,
      projectId: opts.project.id,
      target,
      board,
      args: opts.normalizedArgs,
      expectedRevision: opts.expectedRevision ?? null,
    }),
  );

  // Coalesce simultaneous identical callers onto one active operation
  const inflightKey = `${canonicalProjectDir}\0${key}`;
  if (opts.idempotencyKey) {
    const active = inflightByKey.get(inflightKey);
    if (active) {
      if (active.payloadHash !== payloadHash) {
        throw new ToolError(
          `Idempotency key "${key}" is already in progress with a different payload.`,
          "precondition",
          { code: "idempotency_payload_mismatch", idempotencyKey: key },
        );
      }
      const receipt = (await active.promise) as MutationReceipt<TResult>;
      return { ...receipt, replayed: true };
    }
  }

  const execute = async (): Promise<MutationReceipt<TResult>> =>
    withProjectLock(
      canonicalProjectDir,
      async () => {
        const root = mutationsRoot(
          canonicalProjectDir,
          opts.workspaceDir ?? opts.project.workspaceDir,
        );
        const receiptPath = join(root, "receipts", `${safeKeyFile(key)}.json`);
        const journalPath = join(root, "journal", `${safeKeyFile(key)}.json`);
        const backupDir = join(root, "preimages", safeKeyFile(key));

        // 1. Check committed receipt BEFORE testing expectedRevision (so replays succeed even if HEAD moved on)
        if (opts.idempotencyKey) {
          const existing = await readJsonIfPresent<MutationReceipt<TResult>>(receiptPath);
          if (existing) {
            if (Date.parse(existing.expiresAt) <= Date.now())
              throw new ToolError(
                "Receipt expired. Inspect current state and use a new operation key.",
                "precondition",
              );
            if (existing.payloadHash !== payloadHash) {
              throw new ToolError(
                `Idempotency key "${key}" was already used with a different payload.`,
                "precondition",
                { code: "idempotency_payload_mismatch", idempotencyKey: key },
              );
            }
            const headRev = await captureDesignRevisionFromDirectory(canonicalProjectDir);
            return {
              ...existing,
              currentHead: headRev.revisionId,
              replayed: true,
            };
          }

          // Check if a crashed pending journal exists for this key
          const pendingJournal = await readJsonIfPresent<MutationJournalRecord>(journalPath);
          if (
            pendingJournal &&
            (pendingJournal.state === "staged" ||
              pendingJournal.state === "pending" ||
              pendingJournal.state === "needs_recovery")
          ) {
            if (pendingJournal.payloadHash !== payloadHash) {
              throw new ToolError(
                `Idempotency key "${key}" has a pending journal with a different payload.`,
                "precondition",
                { code: "idempotency_payload_mismatch", idempotencyKey: key },
              );
            }
            const reconciled = await reconcileSingleJournal(
              canonicalProjectDir,
              root,
              pendingJournal,
              journalPath,
            );
            if (reconciled.action === "completed_commit") {
              const recovered = await readJsonIfPresent<MutationReceipt<TResult>>(receiptPath);
              if (recovered) {
                const headRev = await captureDesignRevisionFromDirectory(canonicalProjectDir);
                return { ...recovered, currentHead: headRev.revisionId, replayed: true };
              }
            }
            if (reconciled.action === "needs_recovery") {
              throw new ToolError(
                `Pending mutation "${key}" is in a mixed/unknown state (${reconciled.detail}); refusing to blindly reapply.`,
                "precondition",
                {
                  code: "mutation_needs_recovery",
                  idempotencyKey: key,
                  modifiedFiles: reconciled.modifiedFiles,
                },
              );
            }
            // If untouched_retryable, fall through and execute cleanly!
          }
        }

        // 2. Guard against external KiCad GUI locks and unsaved live editor changes before mutating saved files
        if (!opts.liveOnly) {
          await opts.assertNoUnsavedLiveEdits?.();
          await assertNoExternalKicadLocks(canonicalProjectDir, opts.operation, lockScope);
        }

        // 3. Capture base revision & enforce expectedRevision
        const beforeRev = await captureDesignRevisionFromDirectory(canonicalProjectDir);
        if (opts.expectedRevision && opts.expectedRevision !== beforeRev.revisionId) {
          throw new ToolError(
            `Revision conflict: expected ${opts.expectedRevision}, but current revision is ${beforeRev.revisionId}.`,
            "precondition",
            {
              code: "stale_revision",
              projectId: opts.project.id,
              canonicalProjectDir,
              board,
              expectedRevision: opts.expectedRevision,
              currentRevision: beforeRev.revisionId,
            },
          );
        }

        // 4. Write-ahead intent journal + preimage backups (strictly in external workspace)
        const preimages = await snapshotPreimages(canonicalProjectDir, backupDir, opts.entrypoint);
        const nowIso = new Date().toISOString();
        const journal: MutationJournalRecord = {
          schema: 1,
          idempotencyKey: key,
          operation: opts.operation,
          projectId: opts.project.id,
          canonicalProjectDir,
          board,
          ownerSessionId,
          ownerRuntimeId,
          target,
          payloadHash,
          baseRevision: beforeRev.revisionId,
          state: "pending",
          preimages,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        await writeAtomic(journalPath, JSON.stringify(journal, null, 2));

        // Native writers can race with a GUI. Never infer ownership from a directory diff.
        const owned = new Map<string, string>();
        let result: TResult;
        let staged:
          | { dir: string; expected: Awaited<ReturnType<typeof capturePostimages>> }
          | undefined;
        if (opts.stage) {
          // Independent candidate staging: copy tracked design files (plus read-only project
          // metadata like fabdesk.json / intent / parts) into an isolated stage dir, run
          // opts.stage() against it without touching canonical files, then revalidate external
          // KiCad locks + unsaved live state + exact baseRevision immediately before adoption.
          const stageDir = join(root, "staging", `${safeKeyFile(key)}-${Date.now()}`);
          await mkdir(stageDir, { recursive: true });
          const canonicalStageDir = await realpath(stageDir).catch(() => stageDir);
          for (const [rel, pre] of Object.entries(preimages)) {
            if (!pre.existed || !pre.backupPath) continue;
            const dest = join(stageDir, rel);
            await mkdir(dirname(dest), { recursive: true });
            await copyFile(pre.backupPath, dest);
          }
          await mkdir(join(stageDir, "reports"), { recursive: true });
          for (const aux of [
            "fabdesk.json",
            "project.parts.json",
            "fabplane.assembly.json",
            "board.intent.json",
            ".fabdesk/removed-copper.json",
            ...(opts.stageInputs ?? []),
          ]) {
            const src = await jailPath(canonicalProjectDir, aux);
            const dest = await jailPath(stageDir, relative(canonicalProjectDir, src));
            if (!existsSync(src)) continue;
            if (opts.stageInputs?.includes(aux) && (await lstat(src)).size > 5_000_000)
              throw new ToolError(`Copper candidate exceeds 5 MB: ${aux}`, "invalid_args");
            await mkdir(dirname(dest), { recursive: true });
            await copyFile(src, dest);
          }
          const stagedProject: ProjectHandle = {
            ...opts.project,
            dir: stageDir,
          };
          let released = false;
          const releaseStage = async () => {
            if (released) return;
            released = true;
            if (opts.releaseStageSession) {
              await opts.releaseStageSession(stageDir).catch(() => {});
            }
          };
          ownedStagingDirs.add(stageDir);
          ownedStagingDirs.add(canonicalStageDir);
          try {
            result = await opts.stage(beforeRev, stagedProject);
            await releaseStage();
            // Finalize before hashing the postimages, checking for races or publishing any file.
            if (opts.prepareBoard) {
              for (const [rel, pre] of Object.entries(preimages)) {
                if (!pre.backupPath || !rel.endsWith(".kicad_pcb")) continue;
                const path = await jailPath(stageDir, rel);
                if (!existsSync(path)) continue;
                const bytes = await readFile(path);
                if (sha256(bytes) === pre.sha256) continue;
                const ready = await opts.prepareBoard(await readFile(pre.backupPath), bytes, result, stageDir);
                if (ready !== bytes) await writeAtomic(path, ready);
              }
            }
          } catch (err) {
            await releaseStage();
            await publishStageArtifacts(stageDir, canonicalProjectDir, true);
            await rm(stageDir, { recursive: true, force: true }).catch(() => {});
            journal.state = "aborted_untouched";
            journal.updatedAt = new Date().toISOString();
            await writeAtomic(journalPath, JSON.stringify(journal, null, 2));
            throw err;
          } finally {
            ownedStagingDirs.delete(stageDir);
            ownedStagingDirs.delete(canonicalStageDir);
          }

          // Compute exact candidate changes generated in stageDir
          const stagedPost = await capturePostimages(stageDir, preimages);
          const stagedChangedPaths = Object.keys(stagedPost).filter((rel) => {
            const pre = preimages[rel];
            const st = stagedPost[rel]!;
            return pre?.sha256 !== st.sha256 || Boolean(pre?.existed) !== st.existed;
          });

          const completed: string[] = [];
          try {
            await opts.assertNoUnsavedLiveEdits?.();
            const nowRev = (await captureDesignRevisionFromDirectory(canonicalProjectDir))
              .revisionId;
            if (nowRev !== beforeRev.revisionId)
              throw new ToolError(
                `External edits changed the project revision during ${opts.operation}. Review the retained candidate before retrying.`,
                "precondition",
                {
                  code: "stale_revision",
                  expectedRevision: beforeRev.revisionId,
                  currentRevision: nowRev,
                },
              );
            await assertNoExternalKicadLocks(canonicalProjectDir, opts.operation, lockScope);
            for (const rel of stagedChangedPaths) {
              if (lockScope && rel.endsWith(".kicad_pcb") && rel !== lockScope.pcb)
                throw new ToolError(
                  `Unexpected board write: ${rel}. Selected ${lockScope.pcb}.`,
                  "precondition",
                );
              const dest = await jailPath(canonicalProjectDir, rel);
              const validate = async () => {
                const current = await readFile(dest).catch((error: NodeJS.ErrnoException) => {
                  if (error.code !== "ENOENT") throw error;
                  return null;
                });
                if ((current && sha256(current)) !== (preimages[rel]?.sha256 ?? null))
                  throw new ToolError(
                    `External edit to ${rel} during ${opts.operation}. Review the retained candidate.`,
                    "precondition",
                    { code: "stale_revision", path: rel },
                  );
                await assertNoExternalKicadLocks(canonicalProjectDir, opts.operation, lockScope);
              };
              const st = stagedPost[rel]!;
              if (st.existed) {
                const bytes = await readFile(await jailPath(stageDir, rel));
                if (sha256(bytes) !== st.sha256)
                  throw new ToolError(`Staged file changed: ${rel}`, "precondition");
                await writeAtomic(dest, bytes, validate);
              } else {
                await validate();
                await rm(dest, { force: true });
              }
              completed.push(rel);
              if (rel.endsWith("-lib-table")) owned.set(rel, st.sha256 ?? "");
            }
            await publishStageArtifacts(stageDir, canonicalProjectDir);
          } catch (error) {
            // Never undo a partial write over an external edit. Keep the complete candidate
            // and preimages, including when moving the candidate is itself impossible.
            let conflictDir = stageDir;
            try {
              const dest = join(root, "conflicts", `staged-${safeKeyFile(key)}-${Date.now()}`);
              await mkdir(dirname(dest), { recursive: true });
              await rename(stageDir, dest);
              conflictDir = dest;
            } catch {
              /* stageDir remains the recovery location */
            }
            const data = error instanceof ToolError ? error.data : undefined;
            const code = typeof data?.["code"] === "string" ? data["code"] : "conflict";
            journal.state = "needs_recovery";
            journal.conflictReason = code === "stale_revision" ? "external_revision_changed" : code;
            journal.conflictBackupDir = conflictDir;
            journal.updatedAt = new Date().toISOString();
            await writeAtomic(journalPath, JSON.stringify(journal, null, 2));
            throw new ToolError(
              error instanceof Error ? error.message : String(error),
              "precondition",
              {
                ...data,
                code,
                reason: journal.conflictReason,
                idempotencyKey: key,
                candidatePreservedAt: conflictDir,
                preimageBackupDir: backupDir,
                completedPaths: completed,
                originalRestored: false,
              },
            );
          }
          staged = { dir: stageDir, expected: stagedPost };
        } else if (opts.apply) {
          try {
            if (
              (await captureDesignRevisionFromDirectory(canonicalProjectDir)).revisionId !==
              beforeRev.revisionId
            )
              throw new ToolError("Source changed before apply", "precondition");
            result = await opts.apply(beforeRev, async (path) => {
              owned.set(path, sha256(await readFile(join(canonicalProjectDir, path))));
            });
          } catch (err) {
            // Undo only explicitly acknowledged library writes, after checking their exact postimages.
            // Unattributed changes must be preserved even on a native revision conflict.
            for (const [path, hash] of owned) {
              const current = await readFile(join(canonicalProjectDir, path)).catch(() => null);
              if (current && sha256(current) === hash)
                await restorePreimages(canonicalProjectDir, { [path]: preimages[path]! });
            }
            const action = await reconcileSingleJournal(
              canonicalProjectDir,
              root,
              journal,
              journalPath,
            );
            if (action.action === "needs_recovery")
              throw new ToolError(
                String(err) + ". Saved files changed. Preserved changes for recovery.",
                "precondition",
                {
                  code: "mutation_needs_recovery",
                  idempotencyKey: key,
                  modifiedFiles: action.modifiedFiles,
                },
              );
            throw err;
          }
        } else {
          throw new ToolError(
            "runMutationTransaction requires either `stage` or `apply`.",
            "invalid_args",
          );
        }

        // Helper: if an external KiCad lock appears after apply() or during commit, NEVER blindly
        // restore preimages over on-disk changes of uncertain ownership (a GUI save may have landed).
        // Preserve both preimages and current disk state and mark the journal `needs_recovery`.
        const handleLateKicadLock = async (lockError: unknown): Promise<never> => {
          const curPost = await capturePostimages(canonicalProjectDir, preimages);
          const modifiedFiles = Object.keys(curPost).filter((rel) => {
            const pre = preimages[rel];
            const cur = curPost[rel]!;
            return pre?.sha256 !== cur.sha256 || Boolean(pre?.existed) !== cur.existed;
          });
          if (modifiedFiles.length === 0) {
            journal.state = "aborted_untouched";
            journal.updatedAt = new Date().toISOString();
            await writeAtomic(journalPath, JSON.stringify(journal, null, 2));
            throw lockError;
          }
          const conflictDir = join(
            root,
            "conflicts",
            `kicad-lock-${safeKeyFile(key)}-${Date.now()}`,
          );
          for (const rel of modifiedFiles) {
            const bytes = await readFile(join(canonicalProjectDir, rel)).catch(() => null);
            if (bytes) {
              const dest = join(conflictDir, rel);
              await mkdir(dirname(dest), { recursive: true });
              await writeFile(dest, bytes);
            }
          }
          journal.state = "needs_recovery";
          journal.conflictReason = "kicad_lock_active";
          journal.conflictBackupDir = conflictDir;
          journal.updatedAt = new Date().toISOString();
          await writeAtomic(journalPath, JSON.stringify(journal, null, 2));
          const lockData = lockError instanceof ToolError ? (lockError.data ?? {}) : {};
          const lockMsg = lockError instanceof Error ? lockError.message : String(lockError);
          throw new ToolError(
            `${lockMsg} Files changed while external KiCad lock appeared (${modifiedFiles.join(", ")}); preserved current disk state without overwriting external edits. Reconcile before retrying.`,
            "precondition",
            {
              ...lockData,
              code: "mutation_needs_recovery",
              reason: "kicad_lock_active",
              idempotencyKey: key,
              modifiedFiles,
              conflictBackupDir: conflictDir,
              ...(staged ? { candidatePreservedAt: staged.dir } : {}),
              preimageBackupDir: backupDir,
              originalRestored: false,
            },
          );
        };

        const refuseChangedReadback = async (): Promise<never> => {
          journal.state = "needs_recovery";
          journal.conflictReason = "external_revision_changed";
          if (staged) journal.conflictBackupDir = staged.dir;
          journal.updatedAt = new Date().toISOString();
          await writeAtomic(journalPath, JSON.stringify(journal, null, 2));
          throw new ToolError(
            "Source changed before receipt commit. Review the saved files and candidate before retrying.",
            "precondition",
            {
              code: "stale_revision",
              idempotencyKey: key,
              preimageBackupDir: backupDir,
              ...(staged ? { candidatePreservedAt: staged.dir } : {}),
            },
          );
        };

        // 5. Post-write readback & verified delta
        const afterRev = await captureDesignRevisionFromDirectory(canonicalProjectDir);
        const postimages = await capturePostimages(canonicalProjectDir, preimages);
        if (staged && canonicalJson(postimages) !== canonicalJson(staged.expected))
          await refuseChangedReadback();

        if (!opts.liveOnly) {
          try {
            await assertNoExternalKicadLocks(canonicalProjectDir, opts.operation, lockScope);
          } catch (lockError) {
            await handleLateKicadLock(lockError);
          }
        }

        const diff = diffDesignRevisions(beforeRev, afterRev);

        const writeSet = Object.keys(postimages).filter((path) => {
          const pre = preimages[path],
            post = postimages[path]!;
          if (pre?.sha256 === post.sha256 && Boolean(pre?.existed) === post.existed) return false;
          if (opts.operation === "schematic_edit")
            return path.endsWith(".kicad_sch") || owned.has(path);
          if (["pcb_place", "pcb_copper", "pcb_outline", "board_silk"].includes(opts.operation))
            return path.endsWith(".kicad_pcb");
          return true;
        });
        const committedAt = new Date();
        const receipt: MutationReceipt<TResult> = {
          schema: 1,
          kind: opts.liveOnly ? "live_unsaved" : "saved_file_mutation",
          idempotencyKey: key,
          operation: opts.operation,
          projectId: opts.project.id,
          canonicalProjectDir,
          board,
          ownerSessionId,
          ownerRuntimeId,
          target,
          payloadHash,
          baseRevision: beforeRev.revisionId,
          resultRevision: afterRev.revisionId,
          currentHead: afterRev.revisionId,
          replayed: false,
          createdAt: committedAt.toISOString(),
          expiresAt: new Date(committedAt.getTime() + RECEIPT_RETENTION_MS).toISOString(),
          preimages,
          postimages,
          writeSet,
          verifiedDelta: summarizeVerifiedDelta(diff),
          result,
        };
        // Record staged candidate hashes before receipt commit (supports crash recovery if killed here)
        journal.candidateHashes = Object.fromEntries(
          Object.entries(postimages).map(([p, info]) => [
            p,
            info.existed ? (info.sha256 ?? null) : null,
          ]),
        );
        journal.stagedReceipt = receipt;
        journal.state = "staged";
        journal.updatedAt = new Date().toISOString();
        await writeAtomic(journalPath, JSON.stringify(journal, null, 2));

        if (opts.onBeforeCommit) {
          await opts.onBeforeCommit({ journalPath, journal });
        }

        if (!opts.liveOnly) {
          try {
            await assertNoExternalKicadLocks(canonicalProjectDir, opts.operation, lockScope);
          } catch (lockError) {
            await handleLateKicadLock(lockError);
          }
        }

        if (
          (await captureDesignRevisionFromDirectory(canonicalProjectDir)).revisionId !==
          afterRev.revisionId
        )
          await refuseChangedReadback();
        await writeAtomic(receiptPath, JSON.stringify(receipt, null, 2));

        journal.state = "committed";
        if (staged) await rm(staged.dir, { recursive: true, force: true }).catch(() => {});
        journal.updatedAt = new Date().toISOString();
        await writeAtomic(journalPath, JSON.stringify(journal, null, 2));
        return receipt;
      },
      {
        operation: opts.operation,
        projectId: opts.project.id,
        board,
        sessionId: ownerSessionId,
        runtimeId: ownerRuntimeId,
        runtimeMode: opts.ownerRuntimeMode ?? null,
      },
    );

  const promise = execute();
  if (opts.idempotencyKey) {
    inflightByKey.set(inflightKey, {
      payloadHash,
      promise: promise as Promise<MutationReceipt<unknown>>,
    });
  }
  try {
    return await promise;
  } finally {
    if (opts.idempotencyKey && inflightByKey.get(inflightKey)?.promise === promise) {
      inflightByKey.delete(inflightKey);
    }
  }
}

async function reconcileSingleJournal(
  projectDir: string,
  root: string,
  journal: MutationJournalRecord,
  journalPath: string,
): Promise<ReconcileAction> {
  const postNow = await capturePostimages(projectDir, journal.preimages);

  // Check if disk matches every preimage (untouched)
  let matchesPreimage = true;
  const modifiedFromPreimage: string[] = [];
  for (const rel of Object.keys(postNow)) {
    const pre = journal.preimages[rel] ?? { existed: false };
    const cur = postNow[rel] ?? { existed: false };
    if (pre.existed !== cur.existed || (pre.existed && pre.sha256 !== cur.sha256)) {
      matchesPreimage = false;
      modifiedFromPreimage.push(rel);
    }
  }

  // An explicit ownership or revision conflict must NEVER be silently promoted to committed on retry.
  if (journal.state === "needs_recovery" && journal.conflictReason) {
    return {
      idempotencyKey: journal.idempotencyKey,
      operation: journal.operation,
      action: "needs_recovery",
      detail: `Unresolved ownership/revision conflict (${journal.conflictReason}); explicit reconciliation required before retrying.`,
      modifiedFiles: modifiedFromPreimage,
    };
  }

  // Check if disk matches every staged candidate hash (landed commit before receipt write)
  let matchesCandidate = Boolean(journal.candidateHashes);
  if (journal.candidateHashes) {
    for (const [rel, expectedHash] of Object.entries(journal.candidateHashes)) {
      const cur = postNow[rel] ?? { existed: false };
      const curHash = cur.existed ? (cur.sha256 ?? null) : null;
      if (curHash !== expectedHash) {
        matchesCandidate = false;
        break;
      }
    }
  }

  if (matchesCandidate && journal.stagedReceipt) {
    // Do not promote a crashed commit to committed while an external KiCad lock is active.
    const activeLocks = await inspectExternalKicadLocks(projectDir).catch(() => []);
    if (activeLocks.length > 0) {
      journal.state = "needs_recovery";
      journal.conflictReason = "kicad_lock_active";
      journal.updatedAt = new Date().toISOString();
      await writeAtomic(journalPath, JSON.stringify(journal, null, 2));
      return {
        idempotencyKey: journal.idempotencyKey,
        operation: journal.operation,
        action: "needs_recovery",
        detail: "External KiCad lock is active; refusing to promote staged commit automatically.",
        modifiedFiles: modifiedFromPreimage,
      };
    }
    const receiptPath = join(root, "receipts", `${safeKeyFile(journal.idempotencyKey)}.json`);
    const receipt = journal.stagedReceipt;
    const now = new Date();
    await writeAtomic(receiptPath, JSON.stringify(receipt, null, 2));
    journal.state = "committed";
    journal.updatedAt = now.toISOString();
    await writeAtomic(journalPath, JSON.stringify(journal, null, 2));
    return {
      idempotencyKey: journal.idempotencyKey,
      operation: journal.operation,
      action: "completed_commit",
      detail: "Staged candidate matched on-disk files; completed commit without reapplying.",
    };
  }

  if (matchesPreimage && !journal.candidateHashes) {
    journal.state = "aborted_untouched";
    journal.updatedAt = new Date().toISOString();
    await writeAtomic(journalPath, JSON.stringify(journal, null, 2));
    return {
      idempotencyKey: journal.idempotencyKey,
      operation: journal.operation,
      action: "untouched_retryable",
      detail: "On-disk files still match preimages; safe to retry.",
    };
  }

  journal.state = "needs_recovery";
  journal.updatedAt = new Date().toISOString();
  await writeAtomic(journalPath, JSON.stringify(journal, null, 2));
  return {
    idempotencyKey: journal.idempotencyKey,
    operation: journal.operation,
    action: "needs_recovery",
    detail:
      "On-disk files match neither preimages nor staged candidate (external edit or partial write).",
    modifiedFiles: modifiedFromPreimage,
  };
}

/** Reconcile all pending/staged mutation journal records on restart. */
export async function reconcilePendingMutations(
  projectDir: string,
  workspaceDir?: string,
): Promise<ReconcileAction[]> {
  const canonical = await realpath(projectDir).catch(() => projectDir);
  return withProjectLock(canonical, async () => {
    const root = mutationsRoot(canonical, workspaceDir);
    const journalDir = join(root, "journal");
    const entries = await readdir(journalDir).catch(() => []);
    const actions: ReconcileAction[] = [];
    for (const name of entries.sort()) {
      if (!name.endsWith(".json")) continue;
      const path = join(journalDir, name);
      const rec = await readJsonIfPresent<MutationJournalRecord>(path);
      if (!rec || (rec.state !== "pending" && rec.state !== "staged")) continue;
      const receipt = await readJsonIfPresent<MutationReceipt>(join(root, "receipts", name));
      if (receipt && receipt.payloadHash === rec.payloadHash) {
        await writeAtomic(path, JSON.stringify({ ...rec, state: "committed" }));
        continue;
      }
      actions.push(await reconcileSingleJournal(canonical, root, rec, path));
    }
    return actions;
  });
}

/**
 * Conflict-safe rollback of a committed mutation.
 * Restores preimage bytes ONLY while every affected file still matches this operation's output.
 * On external conflict, preserves both versions and throws a precondition error.
 */
export async function rollbackMutation(
  projectDir: string,
  idempotencyKey: string,
  workspaceDir?: string,
  opts?: { assertNoUnsavedLiveEdits?: () => Promise<void> },
): Promise<{ rolledBack: true; restoredFiles: string[]; resultRevision: string }> {
  const canonicalProjectDir = await realpath(projectDir).catch(() => projectDir);
  return withProjectLock(
    canonicalProjectDir,
    async () => {
      await assertNoExternalKicadLocks(canonicalProjectDir, "rollback_mutation");
      if (opts?.assertNoUnsavedLiveEdits) {
        await opts.assertNoUnsavedLiveEdits();
      }
      const root = mutationsRoot(canonicalProjectDir, workspaceDir);
      const receiptPath = join(root, "receipts", `${safeKeyFile(idempotencyKey)}.json`);
      const receipt = await readJsonIfPresent<MutationReceipt>(receiptPath);
      if (!receipt) {
        throw new ToolError(
          `No committed receipt found for idempotency key "${idempotencyKey}".`,
          "not_found",
        );
      }

      if (receipt.kind === "live_unsaved")
        throw new ToolError(
          "Cannot restore an unsaved session from a file receipt.",
          "precondition",
        );
      const current = await capturePostimages(canonicalProjectDir, receipt.preimages);
      const conflictingFiles: string[] = [];
      for (const [rel, expected] of Object.entries(receipt.postimages)) {
        if (receipt.writeSet && !receipt.writeSet.includes(rel)) continue;
        const before = receipt.preimages[rel];
        if (before?.sha256 === expected.sha256 && Boolean(before?.existed) === expected.existed)
          continue;
        const cur = current[rel] ?? { existed: false };
        if (
          expected.existed !== cur.existed ||
          (expected.existed && expected.sha256 !== cur.sha256)
        ) {
          conflictingFiles.push(rel);
        }
      }

      if (conflictingFiles.length > 0) {
        // Preserve competing external version in external workspace before refusing overwrite
        const conflictDir = join(root, "conflicts", `${safeKeyFile(idempotencyKey)}-${Date.now()}`);
        for (const rel of conflictingFiles) {
          const bytes = await readFile(join(canonicalProjectDir, rel)).catch(() => null);
          if (bytes) {
            const dest = join(conflictDir, rel);
            await mkdir(dirname(dest), { recursive: true });
            await writeFile(dest, bytes);
          }
        }
        throw new ToolError(
          `Cannot roll back "${idempotencyKey}": external edits detected in ${conflictingFiles.join(", ")}. Both versions preserved.`,
          "precondition",
          { code: "rollback_conflict", conflictingFiles, conflictBackupDir: conflictDir },
        );
      }

      // Recheck external KiCad locks immediately before replacing files
      await assertNoExternalKicadLocks(canonicalProjectDir, "rollback_mutation");

      const changed = Object.entries(receipt.postimages).filter(([path, post]) => {
        if (receipt.writeSet && !receipt.writeSet.includes(path)) return false;
        const pre = receipt.preimages[path];
        return pre?.sha256 !== post.sha256 || Boolean(pre?.existed) !== post.existed;
      });
      await restorePreimages(
        canonicalProjectDir,
        Object.fromEntries(
          changed.map(([path]) => [path, receipt.preimages[path] ?? { path, existed: false }]),
        ),
      );

      const restoredRev = await captureDesignRevisionFromDirectory(canonicalProjectDir);
      return {
        rolledBack: true,
        restoredFiles: changed.map(([path]) => path).sort(),
        resultRevision: restoredRev.revisionId,
      };
    },
    { operation: "rollback_mutation" },
  );
}

export const MUTATION_RECEIPT_ARGS = {
  expectedRevision: z.string().min(1).optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
};

/**
 * Wrap any mutating v2 `ToolDef` with `MutationReceipt` support (`expectedRevision` + `idempotencyKey`).
 * Explicitly distinguishes saved-file mutations from async job submissions (`jobId` present in result).
 */
export function withMutationReceipt<I extends z.ZodRawShape>(
  def: ToolDef<I>,
  opts: {
    preserveOutput?: boolean;
    isReadOnlyCall?: (args: Record<string, unknown>) => boolean;
  } = {},
): ToolDef<I & typeof MUTATION_RECEIPT_ARGS> {
  return {
    ...def,
    inputSchema: {
      ...def.inputSchema,
      ...MUTATION_RECEIPT_ARGS,
    },
    handler: async (rawArgs, outerCtx) => {
      const { expectedRevision, idempotencyKey, ...innerArgs } = rawArgs as Record<
        string,
        unknown
      > & {
        expectedRevision?: string;
        idempotencyKey?: string;
      };
      if (opts.isReadOnlyCall?.(innerArgs)) {
        return def.handler(innerArgs as never, outerCtx);
      }
      const commit = async (ctx: ToolContext) => {
        const project = ctx.requireProject();
        const board =
          ctx.board?.sourceId ??
          (typeof innerArgs["pcb"] === "string" ? innerArgs["pcb"] : "board.kicad_pcb");
        const receipt = await runMutationTransaction<ToolOutput>({
          project,
          accessMode: ctx.accessMode,
          operation: def.name,
          target: project.dir,
          board,
          ownerSessionId: ctx.session?.id ?? null,
          ownerRuntimeId: ctx.services.runtimeId ?? null,
          ownerRuntimeMode: ctx.services.runtimeMode ?? null,
          normalizedArgs: { args: innerArgs, board: ctx.board ?? null },
          ...(expectedRevision ? { expectedRevision } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(() => {
            const guard = buildUnsavedLiveEditsGuard(ctx, project, def.name);
            return guard ? { assertNoUnsavedLiveEdits: guard } : {};
          })(),
          ...(["pcb_copper", "pcb_edit_copper"].includes(def.name) &&
          typeof innerArgs["candidateFile"] === "string"
            ? { stageInputs: [innerArgs["candidateFile"]] }
            : {}),
          ...(def.name === "circuit_build" && typeof innerArgs["entrypoint"] === "string"
            ? { entrypoint: await netlistEntry(project.dir, innerArgs["entrypoint"]) }
            : {}),
          prepareBoard: async (source, candidate, output, stageDir) => {
            // A failed compiler can truncate its scratch output. Preserve the last good
            // board and return the compiler's diagnostic instead of a format error.
            if (output.isError && !candidate.length) return source;
            const ready = await compatibleBoardBytes(
              source, candidate, () => ctx.services.kicad.resolveCli(ctx.signal), ctx.signal,
            );
            if (ready !== candidate) {
              // Native transactions record their own postimage before conversion. Only
              // rebind that exact hash, never the preimage or an unrelated board.
              const after = (output.json as { after?: { pcb?: string } } | undefined)?.after;
              const nativeHash = sha256(candidate);
              if (after?.pcb === nativeHash) {
                after.pcb = sha256(ready);
                const path = await jailPath(stageDir, ".fabdesk/native-revisions/last-accepted.json");
                const entry = await readJsonIfPresent<{ after?: { pcb?: string } }>(path);
                if (entry?.after?.pcb === nativeHash) {
                  entry.after.pcb = after.pcb;
                  await writeAtomic(path, JSON.stringify(entry, null, 2));
                }
              }
            }
            return ready;
          },
          stage: async (_beforeRev, stagedProject) => {
            const stagedCtx = Object.create(ctx) as ToolContext;
            Object.defineProperty(stagedCtx, "project", { value: stagedProject, enumerable: true });
            Object.defineProperty(stagedCtx, "requireProject", {
              value: () => stagedProject,
              enumerable: true,
            });
            const out = await def.handler(innerArgs as never, stagedCtx);
            return relocateOutput(out, stagedProject.dir, project.dir);
          },
          ...(typeof ctx.services.design?.release === "function"
            ? { releaseStageSession: (dir: string) => ctx.services.design.release(dir) }
            : {}),
        });
        const out = receipt.result;

        if (!receipt.replayed && receipt.writeSet.length > 0 && ctx.services.bus) {
          try {
            ctx.services.bus.emit({
              ts: Date.now(),
              topic: "project.changed",
              projectId: ctx.boardRoot?.id ?? project.id,
              paths: receipt.writeSet,
            });
          } catch {
            /* event notification must not fail a committed mutation */
          }
        }

        if (opts.preserveOutput) return out;
        const receiptMeta = {
          kind: receipt.kind,
          idempotencyKey: receipt.idempotencyKey,
          ...(receipt.projectId ? { projectId: receipt.projectId } : {}),
          ...(receipt.canonicalProjectDir
            ? { canonicalProjectDir: receipt.canonicalProjectDir }
            : {}),
          ...(receipt.board ? { board: receipt.board } : {}),
          ...(receipt.ownerSessionId ? { ownerSessionId: receipt.ownerSessionId } : {}),
          ...(receipt.ownerRuntimeId ? { ownerRuntimeId: receipt.ownerRuntimeId } : {}),
          baseRevision: receipt.baseRevision,
          resultRevision: receipt.resultRevision,
          currentHead: receipt.currentHead,
          replayed: receipt.replayed,
          verifiedDelta: receipt.verifiedDelta,
          writeSet: receipt.writeSet,
          expiresAt: receipt.expiresAt,
        };
        const nextJson =
          out.json && typeof out.json === "object" && !Array.isArray(out.json)
            ? { ...(out.json as Record<string, unknown>), receipt: receiptMeta }
            : { value: out.json ?? null, receipt: receiptMeta };
        return {
          ...out,
          json: nextJson,
        };
      };
      // Keep the writer lock through the actual work, even if MCP returns a job ID early.
      return def.longRunning ? runDurable(outerCtx, def.name, commit) : commit(outerCtx);
    },
  };
}
