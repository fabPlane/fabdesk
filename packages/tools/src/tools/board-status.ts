/**
 * Where the board stands in the workflow and the one next step, after a `board_check` run (the toolkit's `pcb status`:
 * onboarding, review, release in one view plus the next command). Read-only: it reads the onboarding confirmation, the
 * latest review against this design and the newest release package's acceptance gate.
 */
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  openReviewProject,
  reviewStatus,
  type AcceptCode,
  type Measurement,
} from "@fabdesk/board-workflow";

export interface WorkflowStatus {
  onboarding: { confirmed: boolean } | null;
  review: { state: string; open: number; mustFix: number } | null;
  release: { package: string; current: boolean } | null;
  next: string;
}

async function newestRelease(
  projectDir: string,
): Promise<{ package: string; designHash: string | null } | null> {
  const dir = join(projectDir, "exports");
  const names = (await readdir(dir).catch(() => [] as string[]))
    .filter((n) => n.startsWith("release-"))
    .sort();
  const name = names.at(-1);
  if (!name) return null;
  const gate = JSON.parse(
    await readFile(join(dir, name, "acceptance-gate.json"), "utf8").catch(() => "{}"),
  ) as { designHash?: string };
  return { package: `exports/${name}`, designHash: gate.designHash ?? null };
}

export async function workflowStatus(
  projectDir: string,
  run: Measurement,
  pcb?: string,
): Promise<WorkflowStatus> {
  const rv = await openReviewProject(projectDir, pcb)
    .then((p) => reviewStatus(p))
    .catch(() => null);
  const rel = await newestRelease(projectDir);
  const reviewCurrent = rv?.state === "current";
  const releaseCurrent = !!rel && rel.designHash === run.designHash;
  let next: string;
  if (run.counts.unconnected)
    next = "inspect KiCad's unconnected items; board_route or board_edit for the requested repair";
  else if (run.counts.errors)
    next = "inspect KiCad's errors and choose the needed board_edit operation";
  else if (run.comparison.parity.added.length || run.comparison.parity.uncertain.length)
    next = "inspect the new schematic parity items";
  else if (!reviewCurrent)
    next = `review this design: board_review {"action":"run"} (${rv ? `review ${rv.state}` : "no review yet"})`;
  else if (rv && rv.open)
    next = `settle the review's ${rv.open} open finding(s)${rv.mustFix ? ` (${rv.mustFix} must-fix)` : ""}: board_review {"action":"gate"}, then fix or record a disposition`;
  else if (!releaseCurrent)
    next = `release: board_release {"action":"check"}, then {"action":"fab"}${rel ? ` (newest package ${rel.package} is for an older design)` : ""}`;
  else next = `done: ${rel!.package} is the release of this exact design`;
  return {
    onboarding: null,
    review: rv ? { state: rv.state, open: rv.open, mustFix: rv.mustFix } : null,
    release: rel ? { package: rel.package, current: releaseCurrent } : null,
    next,
  };
}

export function statusLines(s: WorkflowStatus): string[] {
  const rv = s.review
    ? `${s.review.state}${s.review.state === "current" ? `, ${s.review.open} open${s.review.mustFix ? ` (${s.review.mustFix} must-fix)` : ""}` : ""}`
    : "none";
  const rel = s.release
    ? `${s.release.package} (${s.release.current ? "this design" : "an older design"})`
    : "none";
  return [`Workflow: review ${rv}; release ${rel}.`, `Next: ${s.next}`];
}
