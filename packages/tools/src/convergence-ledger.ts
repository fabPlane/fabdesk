/**
 * Separate cross-call convergence ledger for repair / layout / routing attempts.
 *
 * Completely independent of `MutationReceipt`:
 * - Never blocks a deliberate new strategy, seed, rule set, budget, or engine on identical geometry.
 * - Excludes cancellations, transient infrastructure errors, and stale-revision rejections.
 * - Triggers a stop/warning after `threshold` (default 3) identical failure signatures on unchanged geometry.
 * - Resets immediately when relevant geometry changes or progress occurs.
 */
import { join } from "node:path";
import { resolveExternalWorkspaceDir } from "./access-policy";
import { readJsonOrNull, writeAtomic } from "./fs";

export type ConvergenceOutcome =
  | "failed"
  | "progress"
  | "succeeded"
  | "cancelled"
  | "transient_infra_error"
  | "stale_revision_rejected";

export type ConvergenceAttempt = {
  geometryHash: string;
  /** Identifies engine + strategy + seed + rule set + budget so deliberate new strategies are never conflated. */
  strategyKey: string;
  failureSignature: string;
  outcome: ConvergenceOutcome;
  note?: string;
  recordedAt: string;
};

export type ConvergenceLedgerFile = {
  schema: 1;
  attempts: ConvergenceAttempt[];
};

export type ConvergenceEvaluation = {
  shouldStop: boolean;
  consecutiveRepeats: number;
  threshold: number;
  reason?: string;
};

const IGNORED_OUTCOMES: ReadonlySet<ConvergenceOutcome> = new Set([
  "cancelled",
  "transient_infra_error",
  "stale_revision_rejected",
]);

function ledgerPath(projectDir: string, workspaceDir?: string): string {
  return join(
    workspaceDir ?? resolveExternalWorkspaceDir(projectDir),
    "convergence",
    "ledger.json",
  );
}

/** Pure evaluation of whether a new attempt should trigger a convergence stop/warning. */
export function evaluateConvergence(
  attempts: readonly ConvergenceAttempt[],
  next: { geometryHash: string; strategyKey: string; failureSignature: string },
  threshold = 3,
): ConvergenceEvaluation {
  let consecutiveRepeats = 0;

  // Walk backwards from most recent meaningful attempt
  for (let i = attempts.length - 1; i >= 0; i--) {
    const a = attempts[i]!;
    if (IGNORED_OUTCOMES.has(a.outcome)) continue;

    // Geometry change or progress/success resets the streak immediately
    if (a.geometryHash !== next.geometryHash) break;
    if (a.outcome === "progress" || a.outcome === "succeeded") break;

    // A deliberate different strategy on identical geometry does NOT count toward this strategy's repeat streak
    if (a.strategyKey !== next.strategyKey) continue;

    if (a.failureSignature === next.failureSignature) {
      consecutiveRepeats++;
    } else {
      break;
    }
  }

  const shouldStop = consecutiveRepeats >= threshold;
  return {
    shouldStop,
    consecutiveRepeats,
    threshold,
    ...(shouldStop
      ? {
          reason: `Identical failure signature repeated ${consecutiveRepeats} times on unchanged geometry (${next.geometryHash.slice(0, 12)}) with strategy "${next.strategyKey}". Change strategy/engine/budget or modify geometry before retrying.`,
        }
      : {}),
  };
}

/** Record an attempt outcome in the external workspace convergence ledger and return updated evaluation. */
export async function recordConvergenceAttempt(opts: {
  projectDir: string;
  workspaceDir?: string;
  geometryHash: string;
  strategyKey: string;
  failureSignature: string;
  outcome: ConvergenceOutcome;
  note?: string;
  threshold?: number;
}): Promise<ConvergenceEvaluation> {
  const path = ledgerPath(opts.projectDir, opts.workspaceDir);
  const existing = (await readJsonOrNull<ConvergenceLedgerFile>(path)) ?? {
    schema: 1,
    attempts: [],
  };
  const entry: ConvergenceAttempt = {
    geometryHash: opts.geometryHash,
    strategyKey: opts.strategyKey,
    failureSignature: opts.failureSignature,
    outcome: opts.outcome,
    ...(opts.note ? { note: opts.note } : {}),
    recordedAt: new Date().toISOString(),
  };
  const updated: ConvergenceLedgerFile = {
    schema: 1,
    attempts: [...existing.attempts.slice(-199), entry],
  };
  await writeAtomic(path, JSON.stringify(updated, null, 2));
  return evaluateConvergence(
    updated.attempts,
    {
      geometryHash: opts.geometryHash,
      strategyKey: opts.strategyKey,
      failureSignature: opts.failureSignature,
    },
    opts.threshold ?? 3,
  );
}

export async function priorConvergence(
  projectDir: string,
  geometryHash: string,
  strategyKey: string,
  workspaceDir?: string,
) {
  const data = await readJsonOrNull<ConvergenceLedgerFile>(ledgerPath(projectDir, workspaceDir));
  const attempts = data?.attempts ?? [];
  const last = attempts.findLast(
    (a) => a.strategyKey === strategyKey && !IGNORED_OUTCOMES.has(a.outcome),
  );
  return evaluateConvergence(attempts, {
    geometryHash,
    strategyKey,
    failureSignature: last?.failureSignature ?? "",
  });
}
