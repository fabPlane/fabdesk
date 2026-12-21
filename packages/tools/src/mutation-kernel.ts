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
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import {
  captureDesignRevisionFromDirectory,
  diffDesignRevisions,
  type DesignRevision,
  type DesignRevisionDiff,
} from "@fabdesk/board-diff";
import { assertEditAccess, resolveExternalWorkspaceDir, type AccessMode } from "./access-policy";
import { readJsonIfPresent, writeAtomic } from "./fs";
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

export type MutationJournalRecord = {
  schema: 1;
  idempotencyKey: string;
  operation: string;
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
  createdAt: string;
  updatedAt: string;
};

export type MutationReceipt<TResult = unknown> = {
  schema: 1;
  kind: "saved_file_mutation" | "live_unsaved";
  idempotencyKey: string;
  operation: string;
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
  /** Target identifier (e.g. sheet path, board path, or project dir). */
  target?: string;
  /** Normalized arguments bound to `idempotencyKey`. */
  normalizedArgs: unknown;
  /** Optional caller-supplied expected base revision ID. */
  expectedRevision?: string;
  /** Optional caller-supplied idempotency key for retry-safe deduplication. */
  idempotencyKey?: string;
  /** Optional override for external workspace dir (defaults to project.workspaceDir or resolveExternalWorkspaceDir). */
  workspaceDir?: string;
  /** Optional test hook to simulate a crash between file writes and receipt commit. */
  onBeforeCommit?: (ctx: {
    journalPath: string;
    journal: MutationJournalRecord;
  }) => Promise<void> | void;
  /** Executes the file mutation and returns the operation result. */
  apply: (
    beforeRevision: DesignRevision,
    markLibraryWrite: (path: "sym-lib-table" | "fp-lib-table") => Promise<void>,
  ) => Promise<TResult>;
};

const projectLocks = new Map<string, Promise<void>>();
const inflightByKey = new Map<
  string,
  { payloadHash: string; promise: Promise<MutationReceipt<unknown>> }
>();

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

async function withProjectLock<T>(projectDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = projectLocks.get(projectDir) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  projectLocks.set(projectDir, chained);
  await prev;
  try {
    // SQLite releases its OS writer lock even on SIGKILL. Never block Bun's event loop waiting on another writer.
    const { Database } = await import("bun:sqlite");
    const dir = resolveExternalWorkspaceDir(await realpath(projectDir));
    await mkdir(dir, { recursive: true });
    const db = new Database(join(dir, "writer.sqlite"));
    try {
      db.run("PRAGMA busy_timeout=0");
      try {
        db.run("BEGIN IMMEDIATE");
      } catch {
        throw new ToolError("Another writer is active. Retry after it finishes.", "precondition");
      }
      return await fn();
    } finally {
      db.close();
    }
  } finally {
    release();
    if (projectLocks.get(projectDir) === chained) {
      projectLocks.delete(projectDir);
    }
  }
}

const TRACKED_DESIGN_FILE =
  /\.(kicad_sch|kicad_pcb|kicad_pro|kicad_dru|kicad_sym|kicad_mod)$|^circuit\.netlist\.json$|^(sym|fp)-lib-table$/i;
const SKIP_DIRS = new Set([
  ".git",
  ".fabdesk",
  "node_modules",
  "reports",
  "exports",
  "renders",
  "backups",
]);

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
      if (TRACKED_DESIGN_FILE.test(entry.name)) files.push(rel);
    }
  }
  await walk(projectDir);
  return files.sort();
}

async function snapshotPreimages(
  projectDir: string,
  backupDir: string,
): Promise<Record<string, FilePreimage>> {
  const files = await listTrackedDesignFiles(projectDir);
  // Always track lib tables even if they do not exist yet so library registration rollback deletes them cleanly.
  for (const table of ["sym-lib-table", "fp-lib-table"]) {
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
  const target = opts.target ?? projectDir;
  const key =
    opts.idempotencyKey ?? `auto_${sha256(`${Date.now()}:${Math.random()}`).slice(0, 16)}`;
  const payloadHash = sha256(
    canonicalJson({
      operation: opts.operation,
      target,
      args: opts.normalizedArgs,
      expectedRevision: opts.expectedRevision ?? null,
    }),
  );

  // Coalesce simultaneous identical callers onto one active operation
  const inflightKey = `${projectDir}\0${key}`;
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
    withProjectLock(projectDir, async () => {
      const root = mutationsRoot(projectDir, opts.workspaceDir ?? opts.project.workspaceDir);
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
          const headRev = await captureDesignRevisionFromDirectory(projectDir);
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
            projectDir,
            root,
            pendingJournal,
            journalPath,
          );
          if (reconciled.action === "completed_commit") {
            const recovered = await readJsonIfPresent<MutationReceipt<TResult>>(receiptPath);
            if (recovered) {
              const headRev = await captureDesignRevisionFromDirectory(projectDir);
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

      // 2. Capture base revision & enforce expectedRevision
      const beforeRev = await captureDesignRevisionFromDirectory(projectDir);
      if (opts.expectedRevision && opts.expectedRevision !== beforeRev.revisionId) {
        throw new ToolError(
          `Revision conflict: expected ${opts.expectedRevision}, but current revision is ${beforeRev.revisionId}.`,
          "precondition",
          {
            code: "stale_revision",
            expectedRevision: opts.expectedRevision,
            currentRevision: beforeRev.revisionId,
          },
        );
      }

      // 3. Write-ahead intent journal + preimage backups (strictly in external workspace)
      const preimages = await snapshotPreimages(projectDir, backupDir);
      const nowIso = new Date().toISOString();
      const journal: MutationJournalRecord = {
        schema: 1,
        idempotencyKey: key,
        operation: opts.operation,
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
      try {
        if (
          (await captureDesignRevisionFromDirectory(projectDir)).revisionId !== beforeRev.revisionId
        )
          throw new ToolError("Source changed before apply", "precondition");
        result = await opts.apply(beforeRev, async (path) => {
          owned.set(path, sha256(await readFile(join(projectDir, path))));
        });
      } catch (err) {
        // Undo only explicitly acknowledged library writes, after checking their exact postimages.
        // Unattributed changes must be preserved even on a native revision conflict.
        for (const [path, hash] of owned) {
          const current = await readFile(join(projectDir, path)).catch(() => null);
          if (current && sha256(current) === hash)
            await restorePreimages(projectDir, { [path]: preimages[path]! });
        }
        const action = await reconcileSingleJournal(projectDir, root, journal, journalPath);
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

      // 5. Post-write readback & verified delta
      const afterRev = await captureDesignRevisionFromDirectory(projectDir);
      const postimages = await capturePostimages(projectDir, preimages);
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

      if ((await captureDesignRevisionFromDirectory(projectDir)).revisionId !== afterRev.revisionId)
        throw new ToolError(
          "Source changed before receipt commit. Preserve both versions for recovery.",
          "precondition",
        );
      await writeAtomic(receiptPath, JSON.stringify(receipt, null, 2));

      journal.state = "committed";
      journal.updatedAt = new Date().toISOString();
      await writeAtomic(journalPath, JSON.stringify(journal, null, 2));
      return receipt;
    });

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
  return withProjectLock(projectDir, async () => {
    const root = mutationsRoot(projectDir, workspaceDir);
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
      actions.push(await reconcileSingleJournal(projectDir, root, rec, path));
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
): Promise<{ rolledBack: true; restoredFiles: string[]; resultRevision: string }> {
  return withProjectLock(projectDir, async () => {
    const root = mutationsRoot(projectDir, workspaceDir);
    const receiptPath = join(root, "receipts", `${safeKeyFile(idempotencyKey)}.json`);
    const receipt = await readJsonIfPresent<MutationReceipt>(receiptPath);
    if (!receipt) {
      throw new ToolError(
        `No committed receipt found for idempotency key "${idempotencyKey}".`,
        "not_found",
      );
    }

    if (receipt.kind === "live_unsaved")
      throw new ToolError("Cannot restore an unsaved session from a file receipt.", "precondition");
    const current = await capturePostimages(projectDir, receipt.preimages);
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
        const bytes = await readFile(join(projectDir, rel)).catch(() => null);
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

    const changed = Object.entries(receipt.postimages).filter(([path, post]) => {
      if (receipt.writeSet && !receipt.writeSet.includes(path)) return false;
      const pre = receipt.preimages[path];
      return pre?.sha256 !== post.sha256 || Boolean(pre?.existed) !== post.existed;
    });
    await restorePreimages(
      projectDir,
      Object.fromEntries(
        changed.map(([path]) => [path, receipt.preimages[path] ?? { path, existed: false }]),
      ),
    );

    const restoredRev = await captureDesignRevisionFromDirectory(projectDir);
    return {
      rolledBack: true,
      restoredFiles: changed.map(([path]) => path).sort(),
      resultRevision: restoredRev.revisionId,
    };
  });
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
  opts: { isReadOnlyCall?: (args: Record<string, unknown>) => boolean } = {},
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
        const receipt = await runMutationTransaction<ToolOutput>({
          project,
          accessMode: ctx.accessMode,
          operation: def.name,
          target: project.dir,
          normalizedArgs: { args: innerArgs, board: ctx.board ?? null },
          ...(expectedRevision ? { expectedRevision } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
          apply: async () => def.handler(innerArgs as never, ctx),
        });
        const out = receipt.result;

        const receiptMeta = {
          kind: receipt.kind,
          idempotencyKey: receipt.idempotencyKey,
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
