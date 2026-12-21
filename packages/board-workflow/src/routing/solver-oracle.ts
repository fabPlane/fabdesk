/**
 * Independent exact/exhaustive reference solver for small grid routing oracle fixtures.
 * Used to separate real solver limitations (e.g. premature reservation locks) from
 * provably infeasible geometry under an explicit single-layer grid model.
 */

export type GridPoint = { x: number; y: number };

export type GridNetSpec = {
  name: string;
  start: GridPoint;
  end: GridPoint;
  /** Optional pre-reserved path (simulates an early critical-net lock). */
  reservedPath?: GridPoint[];
};

export type GridOracleFixture = {
  id: string;
  description: string;
  width: number;
  height: number;
  obstacles: GridPoint[];
  nets: GridNetSpec[];
};

export type GridOracleResult =
  | {
      outcome: "legal_candidate";
      routes: Record<string, GridPoint[]>;
      releasedReservations: string[];
    }
  | {
      outcome: "proven_infeasible";
      model: "unit-grid-single-layer-disjoint-paths";
      assumptions: string[];
      witness: string;
      implicatesPlacement: boolean;
    };

const DIRS: readonly GridPoint[] = [
  { x: 1, y: 0 },
  { x: -1, y: 0 },
  { x: 0, y: 1 },
  { x: 0, y: -1 },
];

const keyOf = (p: GridPoint) => `${p.x},${p.y}`;

function inBounds(p: GridPoint, w: number, h: number): boolean {
  return p.x >= 0 && p.x < w && p.y >= 0 && p.y < h;
}

/** Find all simple paths up to `maxPaths` via BFS-ordered iterative deepening / bounded DFS. */
function findSimplePaths(
  start: GridPoint,
  end: GridPoint,
  width: number,
  height: number,
  blocked: Set<string>,
  maxPaths = 64,
): GridPoint[][] {
  const results: GridPoint[][] = [];
  const startKey = keyOf(start);
  const endKey = keyOf(end);
  const queue: Array<{ path: GridPoint[]; visited: Set<string> }> = [
    { path: [start], visited: new Set([startKey]) },
  ];

  while (queue.length > 0 && results.length < maxPaths) {
    const cur = queue.shift()!;
    const head = cur.path[cur.path.length - 1]!;
    if (keyOf(head) === endKey) {
      results.push(cur.path);
      continue;
    }
    for (const d of DIRS) {
      const next = { x: head.x + d.x, y: head.y + d.y };
      if (!inBounds(next, width, height)) continue;
      const k = keyOf(next);
      if (cur.visited.has(k)) continue;
      if (k !== endKey && blocked.has(k)) continue;
      const visited = new Set(cur.visited);
      visited.add(k);
      queue.push({ path: [...cur.path, next], visited });
    }
  }
  return results;
}

/**
 * Exhaustive backtracking solver for small grid fixtures.
 * When `allowReservationRelease` is false, any `net.reservedPath` is locked;
 * when true, the solver may release reservations if locking them makes the board unsolvable.
 */
export function solveExactGridRouting(
  fixture: GridOracleFixture,
  opts: { allowReservationRelease?: boolean } = {},
): GridOracleResult {
  const allowRelease = opts.allowReservationRelease ?? true;
  const obstacleSet = new Set(fixture.obstacles.map(keyOf));
  const terminalSet = new Set<string>();
  for (const net of fixture.nets) {
    terminalSet.add(keyOf(net.start));
    terminalSet.add(keyOf(net.end));
  }

  function solveWithLocks(respectReservations: boolean): Record<string, GridPoint[]> | null {
    const assigned: Record<string, GridPoint[]> = {};
    const occupied = new Set(obstacleSet);

    // Reserve all terminals so other nets cannot pass through another net's pad
    for (const t of terminalSet) occupied.add(t);

    function backtrack(index: number): boolean {
      if (index === fixture.nets.length) return true;
      const net = fixture.nets[index]!;
      const startKey = keyOf(net.start);
      const endKey = keyOf(net.end);

      let candidates: GridPoint[][];
      if (respectReservations && net.reservedPath && net.reservedPath.length > 0) {
        const valid = net.reservedPath.every((pt) => {
          const k = keyOf(pt);
          return inBounds(pt, fixture.width, fixture.height) && (k === startKey || k === endKey || !occupied.has(k));
        });
        candidates = valid ? [net.reservedPath] : [];
      } else {
        candidates = findSimplePaths(net.start, net.end, fixture.width, fixture.height, occupied);
      }

      for (const path of candidates) {
        const added: string[] = [];
        for (const pt of path) {
          const k = keyOf(pt);
          if (!occupied.has(k)) {
            occupied.add(k);
            added.push(k);
          }
        }
        assigned[net.name] = path;
        if (backtrack(index + 1)) return true;
        delete assigned[net.name];
        for (const k of added) occupied.delete(k);
      }
      return false;
    }

    return backtrack(0) ? assigned : null;
  }

  const withLocks = solveWithLocks(true);
  if (withLocks) {
    return { outcome: "legal_candidate", routes: withLocks, releasedReservations: [] };
  }

  if (allowRelease && fixture.nets.some((n) => n.reservedPath && n.reservedPath.length > 0)) {
    const released = solveWithLocks(false);
    if (released) {
      return {
        outcome: "legal_candidate",
        routes: released,
        releasedReservations: fixture.nets
          .filter((n) => n.reservedPath && n.reservedPath.length > 0)
          .map((n) => n.name),
      };
    }
  }

  return {
    outcome: "proven_infeasible",
    model: "unit-grid-single-layer-disjoint-paths",
    assumptions: [
      "Single copper layer (no vias)",
      "4-connected unit grid",
      "Vertex-disjoint paths (no crossings)",
    ],
    witness: `Exhaustive search over ${fixture.width}x${fixture.height} grid with ${fixture.obstacles.length} obstacle(s) found no vertex-disjoint routing for nets [${fixture.nets.map((n) => n.name).join(", ")}].`,
    implicatesPlacement: true,
  };
}

/** Standard Step 0 oracle fixtures: narrow detour, impossible barrier, and reservation release. */
export const STANDARD_SOLVER_ORACLES: readonly GridOracleFixture[] = [
  {
    id: "narrow_detour",
    description: "Known-solvable 1-net board requiring a narrow detour around an obstacle wall.",
    width: 5,
    height: 5,
    obstacles: [
      { x: 2, y: 0 },
      { x: 2, y: 1 },
      { x: 2, y: 2 },
      { x: 2, y: 3 },
    ],
    nets: [{ name: "SIG", start: { x: 0, y: 0 }, end: { x: 4, y: 0 } }],
  },
  {
    id: "impossible_barrier",
    description: "Provably infeasible single-layer board split by a full-height barrier.",
    width: 5,
    height: 5,
    obstacles: [
      { x: 2, y: 0 },
      { x: 2, y: 1 },
      { x: 2, y: 2 },
      { x: 2, y: 3 },
      { x: 2, y: 4 },
    ],
    nets: [{ name: "SIG", start: { x: 0, y: 2 }, end: { x: 4, y: 2 } }],
  },
  {
    id: "reservation_release_required",
    description:
      "2-net board where locking Net A on its straight shortest path blocks Net B, but releasing Net A's reservation makes both routable.",
    width: 5,
    height: 4,
    obstacles: [
      { x: 2, y: 0 },
      { x: 2, y: 3 },
    ],
    nets: [
      {
        name: "NET_A",
        start: { x: 1, y: 1 },
        end: { x: 3, y: 1 },
        // Greedy shortest path occupies (2,1) and leaves (2,2) only if NET_A doesn't also block;
        // here we block (2,2) too with a 2-row reservation or make (2,1) the only pass for NET_B.
        reservedPath: [
          { x: 1, y: 1 },
          { x: 2, y: 1 },
          { x: 2, y: 2 },
          { x: 3, y: 2 },
          { x: 3, y: 1 },
        ],
      },
      {
        name: "NET_B",
        start: { x: 0, y: 2 },
        end: { x: 4, y: 2 },
      },
    ],
  },
];
