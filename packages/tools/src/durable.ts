/**
 * Durable board workflow jobs. A long call outlives one MCP request (a client times a call out at ~30 min):
 * `runDurable` waits up to DURABLE_WAIT, then returns a job id while the job keeps running under its own
 * cancel signal. The `board_job` tool waits for it, reports it or cancels it. Any tool can wrap its handler.
 *
 * Jobs belong to the project they were started in (`board_job` only shows a caller its own project's jobs), live in the
 * memory. The ledger retains interruption metadata after restart. Finished jobs are pruned after
 * FINISHED_TTL_MS or beyond the newest MAX_FINISHED.
 */
import { mkdir, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { resolveExternalWorkspaceDir } from "./access-policy";
import { readJsonIfPresent, writeAtomic } from "./fs";
import type { ToolContext, ToolOutput } from "./registry";
import { ToolError } from "./registry";

export type DurableState = "running" | "done" | "failed" | "cancelled";

export type DurableJobLedgerRecord = {
  schema: 1;
  jobId: string;
  tool: string;
  projectId: string | null;
  canonicalProjectDir: string;
  pid: number;
  runtimeId: string | null;
  sessionId: string | null;
  startedAt: string;
  updatedAt: string;
  endedAt: string | null;
  state: DurableState | "interrupted";
  lastNotes: string[];
  error?: string | null;
};

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function durableLedgerDir(projectDir: string, workspaceDir?: string): Promise<string> {
  const canonical = await realpath(projectDir).catch(() => projectDir);
  const ws = workspaceDir ?? resolveExternalWorkspaceDir(canonical);
  return join(ws, "durable-jobs");
}

async function persistDurableLedger(
  projectDir: string,
  record: DurableJobLedgerRecord,
  workspaceDir?: string,
): Promise<void> {
  try {
    const dir = await durableLedgerDir(projectDir, workspaceDir);
    await mkdir(dir, { recursive: true });
    await writeAtomic(join(dir, `${record.jobId}.json`), JSON.stringify(record, null, 2));
  } catch {
    /* ledger persistence must never break tool execution */
  }
}

/**
 * Inspect persisted durable jobs for `projectDir` and surface any jobs that were left `running`
 * by a previous process whose PID is no longer alive (or already marked `interrupted`).
 */
export async function listInterruptedDurableJobs(
  projectDir: string,
  workspaceDir?: string,
  opts: { isAlive?: (pid: number) => boolean } = {},
): Promise<DurableJobLedgerRecord[]> {
  const alive = opts.isAlive ?? isPidAlive;
  const dir = await durableLedgerDir(projectDir, workspaceDir);
  const entries = await readdir(dir).catch(() => []);
  const interrupted: DurableJobLedgerRecord[] = [];
  for (const name of entries.sort()) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    const rec = await readJsonIfPresent<DurableJobLedgerRecord>(path).catch(() => null);
    if (!rec) continue;
    if (rec.state === "running" && !jobs.has(rec.jobId) && !alive(rec.pid)) {
      const updated: DurableJobLedgerRecord = {
        ...rec,
        state: "interrupted",
        endedAt: rec.endedAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        error: rec.error ?? `Owning process (pid ${rec.pid}) exited before job completed.`,
      };
      await writeAtomic(path, JSON.stringify(updated, null, 2)).catch(() => {});
      interrupted.push(updated);
    } else if (rec.state === "interrupted") {
      interrupted.push(rec);
    }
  }
  return interrupted;
}

/** Remove an interrupted job record once the caller has reconciled or dismissed it. */
export async function clearInterruptedDurableJob(
  projectDir: string,
  jobId: string,
  workspaceDir?: string,
): Promise<boolean> {
  if (!/^bj-[a-z0-9]+-[a-z0-9]+$/i.test(jobId)) return false;
  const dir = await durableLedgerDir(projectDir, workspaceDir);
  const path = join(dir, `${jobId}.json`);
  const existing = await readJsonIfPresent<DurableJobLedgerRecord>(path).catch(() => null);
  if (!existing || existing.state !== "interrupted") return false;
  await rm(path, { force: true }).catch(() => {});
  return true;
}

export type DurableJob = {
  id: string;
  tool: string;
  /** The project the job was started in (null: none was resolved). */
  projectId: string | null;
  startedAt: number;
  endedAt?: number;
  state: DurableState;
  notes: string[];
  result?: ToolOutput;
  error?: unknown;
  controller: AbortController;
  done: Promise<void>;
};

const activeDurable = Symbol("durable tool");
const jobs = new Map<string, DurableJob>();
let waitMs = 25 * 60_000;
/** Tests shorten the wait. */
export function setDurableWaitMs(ms: number) {
  waitMs = ms;
}
/** The wait for this call: the session's choice for its client (a short tool timeout), else the default. */
export const durableWaitMs = (ctx?: Pick<ToolContext, "session">) =>
  ctx?.session?.durableWaitMs?.() ?? waitMs;
/** Finished jobs are kept this long, and at most this many, for `board_job` to report. */
export const FINISHED_TTL_MS = 60 * 60_000;
export const MAX_FINISHED = 50;
const DAEMON_STARTED = Date.now();

/** Drop finished jobs older than FINISHED_TTL_MS, then all but the newest MAX_FINISHED finished ones. */
export function pruneDurableJobs(now = Date.now()): void {
  const finished = [...jobs.values()]
    .filter((j) => j.state !== "running")
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  finished.forEach((j, i) => {
    if (i >= MAX_FINISHED || now - (j.endedAt ?? now) > FINISHED_TTL_MS) jobs.delete(j.id);
  });
}

export const getDurableJob = (id: string) => (pruneDurableJobs(), jobs.get(id));
/** Jobs of one project (null: started without one), or every job when `projectId` is undefined. */
export const listDurableJobs = (projectId?: string | null) => {
  pruneDurableJobs();
  return [...jobs.values()].filter((j) => projectId === undefined || j.projectId === projectId);
};

/** Why `id` is not (or no longer) a job: started before the daemon restarted, or finished long enough ago to be pruned. */
export function unknownJobReason(id: string): string {
  const t = parseInt(/^bj-([0-9a-z]+)-/.exec(id)?.[1] ?? "", 36);
  if (Number.isFinite(t) && t < DAEMON_STARTED)
    return `board job ${id} was started before the daemon restarted; board jobs live in the daemon's memory, so its state and result are gone. Run the tool again (its records under .fabdesk/board/ are kept).`;
  return `no board job ${id}: unknown, or finished more than ${FINISHED_TTL_MS / 60_000} min ago and pruned (the newest ${MAX_FINISHED} finished jobs are kept that long). job_control {"action": "list"} lists this project's jobs.`;
}

/**
 * Cancel a job and report its real end state: `done`/`failed`/`cancelled` once it stopped within `ms`, `stopping` when it
 * has not yet, and the unchanged state when it had already finished.
 */
export async function cancelDurableJob(
  job: DurableJob,
  ms = 15_000,
): Promise<{ state: DurableState | "stopping"; already: boolean }> {
  if (job.state !== "running") return { state: job.state, already: true };
  job.controller.abort();
  await waitJob(job, ms);
  return { state: job.state === "running" ? "stopping" : job.state, already: false };
}

const out = (text: string, json: unknown): ToolOutput => ({ text, json });

/**
 * Resolve true when the job finished, false on timeout or when the waiting call itself is aborted (already, or while
 * waiting). Never rejects, and never touches the job: aborting a wait (the desktop's Stop on the request that started
 * it) leaves the job running under its own signal; only `cancelDurableJob` stops it.
 */
export async function waitJob(job: DurableJob, ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return job.state !== "running";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<boolean>((z) => (timer = setTimeout(() => z(false), ms)));
  const aborted = new Promise<boolean>((z) => {
    onAbort = () => z(false);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([job.done.then(() => true), timeout, aborted]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** The finished job's result, or its error rethrown. */
export function settled(job: DurableJob): ToolOutput {
  if (job.state === "done") return job.result!;
  throw job.error instanceof Error
    ? job.error
    : new ToolError(
        String(job.error ?? job.state),
        job.state === "cancelled" ? "cancelled" : "internal",
      );
}

export function stillRunning(job: DurableJob): ToolOutput {
  const s = Math.round((Date.now() - job.startedAt) / 1000);
  return out(
    `still running: board job ${job.id} (${job.tool}), ${s} s so far; it continues on its own.\n` +
      `job_control {"jobId": "${job.id}"} waits for its result (or action "status" / "cancel").\n` +
      job.notes.slice(-8).join("\n"),
    { jobId: job.id, state: job.state, runningSeconds: s, lastNotes: job.notes.slice(-8) },
  );
}

/**
 * Run `fn` as a durable job. `fn` gets a context whose `signal` is the job's own (not the request's) and whose
 * `progress` also keeps the last notes for `board_job status`. Returns the result if it finishes within
 * `opts.waitMs` (default 25 min), else the job id.
 */
export async function runDurable(
  ctx: ToolContext,
  tool: string,
  fn: (ctx: ToolContext) => Promise<ToolOutput>,
  opts: { waitMs?: number } = {},
): Promise<ToolOutput> {
  // A transaction can wrap an already durable handler. Its inner call must finish before readback.
  if ((ctx as ToolContext & { [activeDurable]?: string })[activeDurable] === tool) return fn(ctx);
  const controller = new AbortController();
  const job = {
    id: `bj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    tool,
    projectId: ctx.project?.id ?? null,
    startedAt: Date.now(),
    state: "running",
    notes: [],
    controller,
  } as unknown as DurableJob;
  const jctx = Object.create(ctx) as ToolContext;
  Object.defineProperty(jctx, "signal", { value: controller.signal });
  const emitBus = (event: Parameters<NonNullable<ToolContext["services"]["bus"]>["emit"]>[0]) => {
    try {
      ctx.services?.bus?.emit(event);
    } catch {
      /* bus notification must never break durable job execution */
    }
  };
  const projectDir = ctx.project?.dir ?? null;
  const projectWorkspace = ctx.project?.workspaceDir;
  const canonicalDir = projectDir ? await realpath(projectDir).catch(() => projectDir) : null;
  const baseLedger: DurableJobLedgerRecord | null = canonicalDir
    ? {
        schema: 1,
        jobId: job.id,
        tool,
        projectId: job.projectId,
        canonicalProjectDir: canonicalDir,
        pid: process.pid,
        runtimeId: ctx.services?.runtimeId ?? null,
        sessionId: ctx.session?.id ?? null,
        startedAt: new Date(job.startedAt).toISOString(),
        updatedAt: new Date(job.startedAt).toISOString(),
        endedAt: null,
        state: "running",
        lastNotes: [],
      }
    : null;
  if (baseLedger && projectDir) {
    await persistDurableLedger(projectDir, baseLedger, projectWorkspace);
  }
  emitBus({
    ts: Date.now(),
    topic: "job.started",
    jobId: job.id,
    kind: tool,
    ...(job.projectId ? { projectId: job.projectId } : {}),
  });
  Object.defineProperty(jctx, "progress", {
    value: (p: number, note?: string) => {
      if (note) {
        job.notes.push(note);
        if (job.notes.length > 300) job.notes.splice(0, 100);
      }
      emitBus({
        ts: Date.now(),
        topic: "job.progress",
        jobId: job.id,
        progress: Math.max(0, Math.min(1, p)),
        ...(note ? { note } : {}),
      });
      try {
        ctx.progress(p, note);
      } catch {
        /* the request that started the job may be gone */
      }
    },
  });
  Object.defineProperty(jctx, activeDurable, { value: tool });
  job.done = fn(jctx).then(
    async (r) => {
      job.result = r;
      job.state = "done";
      job.endedAt = Date.now();
      emitBus({ ts: Date.now(), topic: "job.done", jobId: job.id, result: r.json ?? null });
      if (baseLedger && projectDir) {
        await persistDurableLedger(
          projectDir,
          {
            ...baseLedger,
            state: "done",
            endedAt: new Date(job.endedAt).toISOString(),
            updatedAt: new Date(job.endedAt).toISOString(),
            lastNotes: job.notes.slice(-8),
          },
          projectWorkspace,
        );
      }
    },
    async (e) => {
      job.error = e;
      job.state = controller.signal.aborted ? "cancelled" : "failed";
      job.endedAt = Date.now();
      const errStr = e instanceof Error ? e.message : String(e);
      if (job.state === "cancelled") {
        emitBus({ ts: Date.now(), topic: "job.cancelled", jobId: job.id });
      } else {
        emitBus({ ts: Date.now(), topic: "job.failed", jobId: job.id, error: errStr });
      }
      if (baseLedger && projectDir) {
        await persistDurableLedger(
          projectDir,
          {
            ...baseLedger,
            state: job.state,
            endedAt: new Date(job.endedAt).toISOString(),
            updatedAt: new Date(job.endedAt).toISOString(),
            lastNotes: job.notes.slice(-8),
            error: errStr,
          },
          projectWorkspace,
        );
      }
    },
  );
  pruneDurableJobs();
  jobs.set(job.id, job);
  return (await waitJob(job, opts.waitMs ?? durableWaitMs(ctx), ctx.signal))
    ? settled(job)
    : stillRunning(job);
}

/** Wrap a tool handler so it runs as a durable job. */
export function durable<A>(
  tool: string,
  handler: (args: A, ctx: ToolContext) => Promise<ToolOutput>,
) {
  return (args: A, ctx: ToolContext): Promise<ToolOutput> =>
    runDurable(ctx, tool, (c) => handler(args, c));
}
