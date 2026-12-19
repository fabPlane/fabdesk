import { recordedPairGuidance, resolvePairLimits } from "../pair-limits";
import type { OperationInputs } from "../operation-input-types";
import { classesAndPairs, type PairSpec } from "./pairs";

/** Shared selection for in-place pair passes and their advice. Selection permits a
 * DRC-guarded attempt; it does not promise that geometry or the gate will allow a gain.
 * Skew adds length only above the resolved target, using straight-segment sums.
 */
export function pairTuningSelection(
  req: OperationInputs,
  pattern?: string | null,
  lengths: ReadonlyMap<string, number> = new Map(),
  candidates?: readonly PairSpec[],
  target_mm?: number,
) {
  const classes = req.acceptance.net_classes.classes;
  const selected = classesAndPairs(req, pattern);
  const re = pattern ? new RegExp(pattern) : null;
  for (const c of candidates ?? [])
    if ((!re || re.test(c.p) || re.test(c.n)) && !selected.some((p) => p.p === c.p && p.n === c.n))
      selected.push(c);
  const participating = candidates
    ? candidates.filter((c) => selected.some((p) => c.p === p.p && c.n === p.n))
    : selected;
  return participating.map((pair) => {
    const rule =
      classes[pair.class] ??
      Object.values(classes).find((c) => c.pairs?.some(([p, n]) => p === pair.p && n === pair.n));
    const { limits } = resolvePairLimits(pair.p, pair.n, rule, recordedPairGuidance(req,pair.p,pair.n));
    const limit = target_mm ?? limits.skew_max_mm;
    if (target_mm !== undefined) limits.skew_max_mm=target_mm;
    const skew = Math.abs((lengths.get(pair.p) ?? 0) - (lengths.get(pair.n) ?? 0));
    return {
      pair,
      limits,
      skew: {
        canAct: skew > (limit ?? 9e9),
        reason:
          skew > (limit ?? 9e9)
            ? null
            : limit === undefined
              ? "no skew / length limit set in this project; give target_mm"
              : "within its limit",
      },
    };
  });
}
