import { describe, expect, test } from "bun:test";
import type { BoardSnapshot } from "@fabdesk/board-diff";
import {
  analyzePadEscapeFeasibility,
  classifySolverOutcome,
  ENGINE_STAGE_MAP,
  ReversibleReservationSet,
} from "../src/routing/escalation";

describe("Step 4: Decomposed routing diagnostics & 4-way solver escalation", () => {
  test("ENGINE_STAGE_MAP documents executed stages for all 4 engines", () => {
    expect(ENGINE_STAGE_MAP.freerouting).toContain("dsn_export");
    expect(ENGINE_STAGE_MAP.freerouting).toContain("independent_drc_verify");
    expect(ENGINE_STAGE_MAP.fab_router).toContain("critical_net_reservation");
    expect(ENGINE_STAGE_MAP.krt).toContain("critical_net_reservation");
    expect(ENGINE_STAGE_MAP.tracemaker).toContain("independent_drc_verify");
  });

  test("generalized pad escape feasibility detects trapped inner BGA-style pad", () => {
    const snapshot: BoardSnapshot = {
      components: [
        {
          ref: "U1",
          x: 20,
          y: 20,
          rotation: 0,
          pads: [
            // Inner pad at (0,0) surrounded by 4 different-net pads at 0.5mm pitch with 0.35mm width (gap = 0.15mm < 0.45mm channel)
            { pin: "C1", net: "SIG_INNER", x: 0, y: 0, width: 0.35, height: 0.35 },
            { pin: "N1", net: "GND", x: 0, y: -0.5, width: 0.35, height: 0.35 },
            { pin: "S1", net: "VCC", x: 0, y: 0.5, width: 0.35, height: 0.35 },
            { pin: "W1", net: "SDA", x: -0.5, y: 0, width: 0.35, height: 0.35 },
            { pin: "E1", net: "SCL", x: 0.5, y: 0, width: 0.35, height: 0.35 },
          ],
        },
      ],
      nets: [],
      tracks: [],
      vias: [],
      zones: [],
      outline: [],
    };

    const result = analyzePadEscapeFeasibility(snapshot, { minTraceWidthMm: 0.15, minClearanceMm: 0.15 });
    expect(result.feasible).toBe(false);
    expect(result.trappedPads.length).toBe(1);
    expect(result.trappedPads[0]!.ref).toBe("U1");
    expect(result.trappedPads[0]!.pin).toBe("C1");
  });

  test("ReversibleReservationSet preserves user locks while releasing solver reservations", () => {
    const res = new ReversibleReservationSet();
    res.add("USB_DP", "user_locked", "user locked diff pair");
    res.add("CLK", "solver_reserved", "early critical reservation");
    // Attempting to downgrade a user lock does nothing
    res.add("USB_DP", "solver_reserved");

    expect(res.activeNets()).toEqual(["CLK", "USB_DP"]);
    const released = res.releaseSolverReservations();
    expect(released).toEqual(["CLK"]);
    expect(res.activeNets()).toEqual(["USB_DP"]);
  });

  test("4-way solver outcome contract separates legal, budget_exhausted, unsupported_input, and proven_infeasible", () => {
    const legal = classifySolverOutcome({
      engine: "freerouting",
      completed: true,
      timedOut: false,
      unroutedCount: 0,
    });
    expect(legal.kind).toBe("legal_candidate");
    if (legal.kind === "legal_candidate") expect(legal.requiresIndependentVerification).toBe(true);

    const budget = classifySolverOutcome({
      engine: "fab_router",
      completed: false,
      timedOut: true,
      unroutedCount: 3,
    });
    expect(budget.kind).toBe("budget_exhausted");
    expect(budget.feasibility).toBe("unknown");

    const unsupported = classifySolverOutcome({
      engine: "fab_router",
      completed: false,
      timedOut: false,
      unroutedCount: 2,
      unsupportedCapability: "curved_keepout_arcs",
    });
    expect(unsupported.kind).toBe("unsupported_input");
    if (unsupported.kind === "unsupported_input") {
      expect(unsupported.blamePlacement).toBe(false);
      expect(unsupported.feasibility).toBe("unknown");
    }

    const infeasible = classifySolverOutcome({
      engine: "krt",
      completed: false,
      timedOut: false,
      unroutedCount: 1,
      infeasibilityProof: {
        model: "unit-grid-single-layer-disjoint-paths",
        assumptions: ["Single layer", "No vias"],
        witness: "Full barrier across column x=2",
        implicatesPlacement: false,
      },
    });
    expect(infeasible.kind).toBe("proven_infeasible");
    if (infeasible.kind === "proven_infeasible") {
      expect(infeasible.implicatesPlacement).toBe(false);
      expect(infeasible.nextAction).toContain("Relax model assumptions");
    }
  });
});
