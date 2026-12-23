/**
 * Step 4: Decomposed routing stage diagnostics, generalized pad escape feasibility analysis,
 * reversible solver reservations, and the four-way solver outcome escalation contract.
 */
import type { BoardSnapshot } from "@fabdesk/board-diff";

export type RoutingEngineId = "freerouting" | "fab_router" | "krt" | "tracemaker";

export type RoutingStageName =
  | "precheck_pad_escape"
  | "dsn_export"
  | "critical_net_reservation"
  | "global_and_detail_route"
  | "ses_import"
  | "zone_refill"
  | "independent_drc_verify";

export type StageDiagnostic = {
  stage: RoutingStageName;
  engine: RoutingEngineId;
  status: "executed" | "skipped" | "failed" | "rolled_back";
  durationMs?: number;
  detail?: string;
};

/** Exact stages executed per engine so agents and diagnostics never guess what ran. */
export const ENGINE_STAGE_MAP: Record<RoutingEngineId, readonly RoutingStageName[]> = {
  freerouting: [
    "precheck_pad_escape",
    "dsn_export",
    "global_and_detail_route",
    "ses_import",
    "zone_refill",
    "independent_drc_verify",
  ],
  fab_router: [
    "precheck_pad_escape",
    "critical_net_reservation",
    "global_and_detail_route",
    "zone_refill",
    "independent_drc_verify",
  ],
  krt: [
    "precheck_pad_escape",
    "critical_net_reservation",
    "global_and_detail_route",
    "zone_refill",
    "independent_drc_verify",
  ],
  tracemaker: [
    "precheck_pad_escape",
    "global_and_detail_route",
    "zone_refill",
    "independent_drc_verify",
  ],
};

export type PadEscapeIssue = {
  ref: string;
  pin: string;
  net?: string;
  minGapMm: number;
  requiredEscapeChannelMm: number;
  reason: string;
};

export type PadEscapeAnalysis = {
  checkedPads: number;
  trappedPads: PadEscapeIssue[];
  feasible: boolean;
};

/**
 * Generalized pad escape & fanout feasibility check across all footprints on a board.
 * Detects pads whose minimum edge-to-edge gap to neighboring different-net pads is narrower
 * than `minTraceWidthMm + 2 * minClearanceMm` (impossible to escape on the same layer without
 * neckdown, smaller rules, or via-in-pad).
 */
export function analyzePadEscapeFeasibility(
  snapshot: BoardSnapshot,
  opts: { minTraceWidthMm?: number; minClearanceMm?: number } = {},
): PadEscapeAnalysis {
  const traceW = opts.minTraceWidthMm ?? 0.15;
  const clearance = opts.minClearanceMm ?? 0.15;
  const requiredChannel = traceW + 2 * clearance;

  type WorldPad = {
    ref: string;
    pin: string;
    net?: string;
    x: number;
    y: number;
    halfW: number;
    halfH: number;
  };

  const pads: WorldPad[] = [];
  for (const comp of snapshot.components) {
    if (comp.x === undefined || comp.y === undefined || !comp.pads?.length) continue;
    const rad = ((comp.rotation ?? 0) * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    for (const pad of comp.pads) {
      const lx = pad.x ?? 0;
      const ly = pad.y ?? 0;
      const wx = comp.x + lx * cos - ly * sin;
      const wy = comp.y + lx * sin + ly * cos;
      pads.push({
        ref: comp.ref,
        pin: pad.pin,
        ...(pad.net ? { net: pad.net } : {}),
        x: wx,
        y: wy,
        halfW: (pad.width ?? 0.5) / 2,
        halfH: (pad.height ?? pad.width ?? 0.5) / 2,
      });
    }
  }

  const trappedPads: PadEscapeIssue[] = [];
  for (let i = 0; i < pads.length; i++) {
    const a = pads[i]!;
    if (!a.net) continue;
    let blockingNeighbors = 0;
    let minGap = Infinity;

    for (let j = 0; j < pads.length; j++) {
      if (i === j) continue;
      const b = pads[j]!;
      if (b.net === a.net) continue;
      const dx = Math.max(0, Math.abs(a.x - b.x) - (a.halfW + b.halfW));
      const dy = Math.max(0, Math.abs(a.y - b.y) - (a.halfH + b.halfH));
      const gap = Math.hypot(dx, dy);
      if (gap < minGap) minGap = gap;
      if (gap < requiredChannel) blockingNeighbors++;
    }

    // A pad surrounded on 4+ close different-net sides with gap < requiredChannel cannot escape on-layer
    if (blockingNeighbors >= 4 && minGap < requiredChannel) {
      trappedPads.push({
        ref: a.ref,
        pin: a.pin,
        net: a.net,
        minGapMm: Number(minGap.toFixed(4)),
        requiredEscapeChannelMm: Number(requiredChannel.toFixed(4)),
        reason: `Pad ${a.ref}.${a.pin} (${a.net}) has ${blockingNeighbors} surrounding different-net pads with min gap ${minGap.toFixed(3)} mm < required ${requiredChannel.toFixed(3)} mm escape channel.`,
      });
    }
  }

  return {
    checkedPads: pads.length,
    trappedPads,
    feasible: trappedPads.length === 0,
  };
}

export type NetReservation = {
  net: string;
  owner: "user_locked" | "solver_reserved";
  active: boolean;
  reason?: string;
};

/**
 * Reversible reservation manager:
 * - Preserves `user_locked` reservations as hard constraints (never released).
 * - Allows `solver_reserved` reservations to be rolled back when they block overall solvability.
 */
export class ReversibleReservationSet {
  private readonly items = new Map<string, NetReservation>();

  add(net: string, owner: "user_locked" | "solver_reserved", reason?: string): void {
    const existing = this.items.get(net);
    // Never downgrade a user lock to a solver reservation
    if (existing?.owner === "user_locked" && owner === "solver_reserved") return;
    this.items.set(net, { net, owner, active: true, ...(reason ? { reason } : {}) });
  }

  /** Roll back all solver-created reservations while preserving every user lock. */
  releaseSolverReservations(): string[] {
    const released: string[] = [];
    for (const rec of this.items.values()) {
      if (rec.owner === "solver_reserved" && rec.active) {
        rec.active = false;
        released.push(rec.net);
      }
    }
    return released.sort();
  }

  activeNets(): string[] {
    return [...this.items.values()]
      .filter((r) => r.active)
      .map((r) => r.net)
      .sort();
  }

  snapshot(): NetReservation[] {
    return [...this.items.values()].sort((a, b) => a.net.localeCompare(b.net));
  }
}

export type SolverOutcomeKind =
  | "legal_candidate"
  | "budget_exhausted"
  | "unsupported_input"
  | "proven_infeasible";

export type SolverOutcome =
  | {
      kind: "legal_candidate";
      engine: RoutingEngineId;
      feasibility: "feasible";
      requiresIndependentVerification: true;
      nextAction: string;
      stages: StageDiagnostic[];
    }
  | {
      kind: "budget_exhausted";
      engine: RoutingEngineId;
      feasibility: "unknown";
      unroutedCount: number;
      nextAction: string;
      recommendedEngines: RoutingEngineId[];
      stages: StageDiagnostic[];
    }
  | {
      kind: "unsupported_input";
      engine: RoutingEngineId;
      feasibility: "unknown";
      missingCapability: string;
      blamePlacement: false;
      nextAction: string;
      recommendedEngines: RoutingEngineId[];
      stages: StageDiagnostic[];
    }
  | {
      kind: "proven_infeasible";
      engine: RoutingEngineId;
      feasibility: "infeasible_in_model";
      model: string;
      assumptions: string[];
      witness: string;
      implicatesPlacement: boolean;
      nextAction: string;
      stages: StageDiagnostic[];
    };

/**
 * Four-way solver outcome classifier.
 * Never conflates budget exhaustion or unsupported engine features with placement infeasibility.
 */
export function classifySolverOutcome(input: {
  engine: RoutingEngineId;
  completed: boolean;
  timedOut: boolean;
  unroutedCount: number;
  unsupportedCapability?: string;
  infeasibilityProof?: {
    model: string;
    assumptions: string[];
    witness: string;
    implicatesPlacement: boolean;
  };
  stages?: StageDiagnostic[];
}): SolverOutcome {
  const stages = input.stages ?? [];
  const otherEngines = (["freerouting", "krt", "tracemaker", "fab_router"] as const).filter(
    (e) => e !== input.engine,
  );

  if (input.unsupportedCapability) {
    return {
      kind: "unsupported_input",
      engine: input.engine,
      feasibility: "unknown",
      missingCapability: input.unsupportedCapability,
      blamePlacement: false,
      recommendedEngines: [...otherEngines],
      nextAction: `Engine "${input.engine}" does not support "${input.unsupportedCapability}". Try another engine (${otherEngines.join(", ")}) without blaming placement.`,
      stages,
    };
  }

  if (input.infeasibilityProof) {
    return {
      kind: "proven_infeasible",
      engine: input.engine,
      feasibility: "infeasible_in_model",
      model: input.infeasibilityProof.model,
      assumptions: input.infeasibilityProof.assumptions,
      witness: input.infeasibilityProof.witness,
      implicatesPlacement: input.infeasibilityProof.implicatesPlacement,
      nextAction: input.infeasibilityProof.implicatesPlacement
        ? `Proven infeasible in model "${input.infeasibilityProof.model}". Evidence implicates placement; adjust placement or layer stackup.`
        : `Proven infeasible in model "${input.infeasibilityProof.model}". Relax model assumptions (e.g. add layer/via or adjust rules) rather than blindly moving parts.`,
      stages,
    };
  }

  if (input.completed && input.unroutedCount === 0 && !input.timedOut) {
    return {
      kind: "legal_candidate",
      engine: input.engine,
      feasibility: "feasible",
      requiresIndependentVerification: true,
      nextAction: "Independently verify KiCad DRC, connectivity, and preserved geometry before adopting.",
      stages,
    };
  }

  return {
    kind: "budget_exhausted",
    engine: input.engine,
    feasibility: "unknown",
    unroutedCount: input.unroutedCount,
    recommendedEngines: [...otherEngines],
    nextAction: `Solver "${input.engine}" exhausted budget with ${input.unroutedCount} unrouted connection(s). Feasibility remains unknown: release solver reservations, increase budget, or try ${otherEngines.join(", ")}.`,
    stages,
  };
}
