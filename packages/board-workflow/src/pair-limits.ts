/** Pair guidance is advisory unless a field was supplied by the owner. */
import type { NetClassSpec, PairGuidance, OperationInputs } from "./operation-input-types";

export interface PairLimits {
  skew_max_mm?: number;
  coupled_share_min?: number;
  coupling_applies_from_mm?: number;
}
export function resolvePairLimits(
  _p: string,
  _n: string,
  rule?: NetClassSpec,
  _guidance?: PairGuidance,
) {
  const fieldBasis = {
    skew: rule?.intra_pair_skew_max_mm === undefined ? "no limit set" : "owner requirements",
    coupling: "explicit input",
    from: "explicit input",
  };
  return {
    limits: {
      ...(rule?.intra_pair_skew_max_mm !== undefined
        ? { skew_max_mm: rule.intra_pair_skew_max_mm }
        : {}),
      ...(rule?.min_coupled_share !== undefined
        ? { coupled_share_min: rule.min_coupled_share }
        : {}),
      ...(rule?.coupling_applies_from_mm !== undefined
        ? { coupling_applies_from_mm: rule.coupling_applies_from_mm }
        : {}),
      // Preserve the historic exported numeric signature for consumers being migrated separately.
      // Unset fields are absent at runtime; operation consumers explicitly check for absence.
    } as Required<PairLimits>,
    basis: fieldBasis.skew,
    fieldBasis,
    owner: {
      skew: rule?.intra_pair_skew_max_mm !== undefined,
      coupling: rule?.min_coupled_share !== undefined,
    },
  };
}

/** Advisory lookup never adds pair identity or geometry. */
export function recordedPairGuidance(
  req: OperationInputs | undefined,
  p: string,
  n: string,
): PairGuidance | undefined {
  return (
    req?.acceptance.pair_guidance?.[JSON.stringify([p, n])] ??
    req?.acceptance.pair_guidance?.[JSON.stringify([n, p])]
  );
}
