/** Placement effects are read back from board text before copper work and before repair. */
import { samePose } from "../layout/text";
import type { EditPlan } from "./plan";
import { rawFootprints, type MoveLedger, type Pose } from "./move";
import { readBoard, type Board } from "../board";
import { parseSexpr } from "../sexpr";
import { localBox, worldBox } from "./geom";
import { round } from "./fmt";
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

/** Build consequences from the saved board once; retain each pass's source pose and copper accounting. */
export function finalMoveLedgers(text: string, ledgers: Array<MoveLedger | undefined>) {
  const root = parseSexpr(text);
  const board = readBoard(root);
  const raw = rawFootprints(root);
  const final = new Map<string, { to: Pose; courtyard: number[] }>();
  for (const ledger of ledgers) for (const entry of ledger ? moveEntries(ledger) : []) {
    if (final.has(entry.ref)) continue;
    const fp = board.footprints.get(entry.ref);
    const body = raw.get(entry.ref);
    if (!fp || !body) return stop(`FAIL ${entry.ref}: moved part is missing from the saved board; restore it or re-apply the edit from a corrected plan`);
    const to: Pose = [fp.x, fp.y, fp.rot];
    final.set(entry.ref, { to, courtyard: worldBox(localBox(body), ...to).map(v => round(v, 3)) });
  }
  return { board, ledgers: ledgers.map(ledger => {
    if (!ledger) return undefined;
    const entries = <T extends { ref: string; from: Pose; to: Pose }>(items: T[]): T[] => items.map(entry => {
      const to = final.get(entry.ref)!.to;
      return { ...entry, to, ...("shift_mm" in entry ? { shift_mm: round(Math.hypot(to[0] - entry.from[0], to[1] - entry.from[1]), 2) } : {}) };
    });
    return { ...ledger, moved: entries(ledger.moved), carried: entries(ledger.carried), near: entries(ledger.near), displaced: entries(ledger.displaced),
      new_courtyards: Object.fromEntries(moveEntries(ledger).map(entry => [entry.ref, final.get(entry.ref)!.courtyard])) };
  }) };
}

/** At proof time, only explicit destinations are promises; placement consequences may have changed later. */
export function verifyRequestedMovePoses(text: string | Board, plan: EditPlan, phase: "apply" | "repair" = "apply"): void {
  const spans = typeof text === "string" ? footprintSpans(text) : null;
  for (const [index, move] of (plan.move ?? []).entries()) {
    if (!move.to) continue;
    const target = move.to;
    let current: Pose | undefined;
    let reason = "part is missing from the board";
    try {
      if (typeof text === "string") {
        const span = spans!.get(move.ref);
        if (span) current = pose(text.slice(span.start, span.end));
      } else {
        const fp = text.footprints.get(move.ref);
        if (fp) current = [fp.x, fp.y, fp.rot];
      }
    } catch (e) { reason = e instanceof Error ? e.message : String(e); }
    if (!current || !samePose(current, target)) {
      const changed = phase === "repair" ? `the repair moved ${move.ref}; the candidate changed after apply` : "the candidate changed after apply";
      const alternative = current ? ` or accept the current pose by re-applying a corrected plan with move[${index}].to: [${current.join(", ")}]` : " or re-apply the edit from a corrected plan after restoring the missing part";
      stop(`FAIL ${move.ref}: plan wanted [${target.join(", ")}], board now has ${current ? `[${current.join(", ")}]` : reason}; ${changed}; restore ${move.ref} with to: [${target.join(", ")}]${alternative}.`);
    }
  }
}
