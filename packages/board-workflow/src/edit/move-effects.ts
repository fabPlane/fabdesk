/** Placement effects are read back from board text before copper work and before repair. */
import { samePose } from "../layout/text";
import type { EditPlan } from "./plan";
import type { MoveLedger, Pose } from "./move";
import { stop } from "./sch";
import { footprintSpans, pose } from "./text";

export const moveEntries = (ledger: MoveLedger) => [...ledger.moved, ...ledger.carried, ...ledger.near, ...ledger.displaced];

export function verifyMovePoses(text: string, targets: ReadonlyMap<string, Pose>): Map<string, Pose> {
  const spans = footprintSpans(text);
  const actual = new Map<string, Pose>();
  for (const [ref, target] of targets) {
    try {
      const s = spans.get(ref);
      if (!s) throw new Error("part is missing from the board");
      const p = pose(text.slice(s.start, s.end));
      if (!samePose(p, target)) throw new Error(`requested pose ${target.join(", ")} was not written (board has ${p.join(", ")})`);
      actual.set(ref, p);
    } catch (e) {
      return stop(`FAIL ${ref}: ${e instanceof Error ? e.message : String(e)}; no repair run`);
    }
  }
  return actual;
}

export function verifyMoveLedgers(text: string, ledgers: Array<MoveLedger | undefined>): void {
  verifyMovePoses(text, new Map(ledgers.flatMap((l) => l ? moveEntries(l).map((m) => [m.ref, m.to] as const) : [])));
}

/** A later placement supersedes the destination, while preserving the earlier source pose and intent. */
export function retargetMoveLedger(earlier: MoveLedger, later: MoveLedger): void {
  for (const entry of moveEntries(later)) {
    const previous = moveEntries(earlier).find((m) => m.ref === entry.ref);
    if (previous) {
      previous.to = entry.to;
      if ("shift_mm" in previous) previous.shift_mm = Math.round(Math.hypot(previous.to[0] - previous.from[0], previous.to[1] - previous.from[1]) * 100) / 100;
    } else {
      earlier.moved.push(...later.moved.filter((m) => m.ref === entry.ref));
    }
    const courtyard = later.new_courtyards[entry.ref];
    if (courtyard) earlier.new_courtyards[entry.ref] = courtyard;
  }
}

/** At proof time, only explicit destinations are promises; placement consequences may have changed later. */
export function verifyRequestedMovePoses(text: string, plan: EditPlan, applied: { moves?: MoveLedger }): void {
  const spans = footprintSpans(text);
  for (const move of plan.move ?? []) {
    if (!move.to) continue;
    // No-op moves have no ledger entry. Their requested pose already matched the written source.
    const recorded = applied.moves ? moveEntries(applied.moves).find((m) => m.ref === move.ref)?.to : undefined;
    const target = recorded ?? move.to;
    let current: Pose | undefined;
    let reason = "part is missing from the board";
    try {
      const span = spans.get(move.ref);
      if (span) current = pose(text.slice(span.start, span.end));
    } catch (e) { reason = e instanceof Error ? e.message : String(e); }
    if (!current || !samePose(current, target))
      stop(`FAIL ${move.ref}: plan wanted [${target.join(", ")}], board now has ${current ? `[${current.join(", ")}]` : reason}; the candidate changed after apply. Restore the candidate to its applied pose or re-apply the edit from a corrected plan.`);
  }
}
