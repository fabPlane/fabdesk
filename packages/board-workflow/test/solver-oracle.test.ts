import { describe, expect, test } from "bun:test";
import {
  solveExactGridRouting,
  STANDARD_SOLVER_ORACLES,
} from "../src/routing/solver-oracle";

describe("Step 0: Independent exact solver oracle fixtures", () => {
  test("narrow_detour is solved via detour around the obstacle wall", () => {
    const fixture = STANDARD_SOLVER_ORACLES.find((f) => f.id === "narrow_detour")!;
    const res = solveExactGridRouting(fixture);
    expect(res.outcome).toBe("legal_candidate");
    if (res.outcome === "legal_candidate") {
      expect(res.routes["SIG"]?.length).toBeGreaterThan(5);
      // Must route through the bottom gap (2, 4)
      expect(res.routes["SIG"]?.some((p) => p.x === 2 && p.y === 4)).toBe(true);
    }
  });

  test("impossible_barrier is proven infeasible with model, assumptions, and witness", () => {
    const fixture = STANDARD_SOLVER_ORACLES.find((f) => f.id === "impossible_barrier")!;
    const res = solveExactGridRouting(fixture);
    expect(res.outcome).toBe("proven_infeasible");
    if (res.outcome === "proven_infeasible") {
      expect(res.model).toBe("unit-grid-single-layer-disjoint-paths");
      expect(res.assumptions.length).toBeGreaterThan(0);
      expect(res.witness).toContain("Exhaustive search");
    }
  });

  test("reservation_release_required fails with locked reservation, succeeds when reservation is released", () => {
    const fixture = STANDARD_SOLVER_ORACLES.find((f) => f.id === "reservation_release_required")!;

    // Rigid reservation lock fails!
    const locked = solveExactGridRouting(fixture, { allowReservationRelease: false });
    expect(locked.outcome).toBe("proven_infeasible");

    // Releasing the solver reservation makes both nets routable!
    const released = solveExactGridRouting(fixture, { allowReservationRelease: true });
    expect(released.outcome).toBe("legal_candidate");
    if (released.outcome === "legal_candidate") {
      expect(released.releasedReservations).toEqual(["NET_A"]);
      expect(released.routes["NET_A"]).toBeDefined();
      expect(released.routes["NET_B"]).toBeDefined();
    }
  });
});
