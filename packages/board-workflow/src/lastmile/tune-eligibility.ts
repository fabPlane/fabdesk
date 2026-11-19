import type { Requirements } from "../requirements";
import { classesAndPairs, type PairSpec } from "./pairs";

/** Shared selection for in-place pair passes and their advice. Selection permits a
 * DRC-guarded attempt; it does not promise that geometry or the gate will allow a gain.
 * Skew adds length only above an explicit target, using straight-segment sums.
 */
export function pairTuningSelection(
  req: Requirements,
  pattern?: string | null,
  lengths: ReadonlyMap<string, number> = new Map(),
  candidates?: readonly PairSpec[],
) {
  const selected = classesAndPairs(req, pattern);
  const participating = candidates
    ? candidates.filter(c=>selected.some(p=>c.class===p.class && c.p===p.p && c.n===p.n))
    : selected;
  return participating
    .map((pair) => {
      const limit = req.acceptance.net_classes.classes[pair.class]?.intra_pair_skew_max_mm;
      const skew = Math.abs((lengths.get(pair.p) ?? 0) - (lengths.get(pair.n) ?? 0));
      return {
        pair,
        skew: {
          canAct: skew > (limit ?? 9e9),
          reason:
            skew > (limit ?? 9e9)
              ? null
              : limit === undefined
                ? "no skew target"
                : "within its limit",
        },
      };
    });
}
