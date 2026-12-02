import { expect, test } from "bun:test";

import { parsePlan } from "../src/edit/plan";
import type { ApplyLog } from "../src/edit/apply";
import type { ImpactReport } from "../src/edit/impact";
const seg = `(segment (start 1 2) (end 3 2) (width 0.2) (layer "F.Cu") (net "N") (uuid "x"))`;
const via = `(via (at 1 2) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "N"))`;
const arc = `(arc (start 1 2) (mid 2 3) (end 3 2) (width 0.2) (layer "F.Cu") (net "N"))`;
const zone = `(zone (net "N") (layer "F.Cu") (polygon (pts (xy 0 0) (xy 5 0) (xy 5 5))))`;
const fp = `(footprint "X" (layer "F.Cu") (at 1 2) (property "Reference" "R1") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "N")))`;
const board = (s: string) => `(kicad_pcb ${s})`;
const ledger = (plan = {}) => ({
  plan: { id: "test", ...plan },
  applied: { swaps: [], adds: [], net_changes: [], symbols: 0 } as ApplyLog,
  impact: {} as ImpactReport,
  scope: { version: 1 as const, nets: [] as string[] },
});
test("scope includes all pad nets of moved and rebuilt parts even without cut tracks", async () => {
  const { recordEditScope } = await import("../src/edit/measurements");
  const l = ledger({ move: [{ ref: "R1", to: [2, 3, 0] }] });
  expect(recordEditScope(board(fp), board(fp), l).nets).toEqual(["N"]);
  for (const key of ["moves", "landing"] as const) {
    const log = { moved: [{ ref: "R1" }], carried: [], near: [], displaced: [], cut_nets: [] };
    const x = ledger();
    (x.applied as any)[key] = log;
    expect(recordEditScope(board(fp), board(fp), x).nets).toEqual(["N"]);
  }
});
test("impossible swap and empty widening nets refuse at parsing", () => {
  expect(() => parsePlan({ id: "p", swap: [{ ref: "R1", side: "B" }] })).toThrow("footprint");
  for (const a of [
    { nets: [], reason: "engineering" },
  ])
    expect(() => parsePlan({ id: "p", also_change: a })).toThrow();
});
test("every declared scope source survives without a measured copper difference", async () => {
  const { recordEditScope } = await import("../src/edit/measurements");
  const empty = board("");
  const cases: any[] = [
    [{ add: [{ ref: "U9", like: "U1", pins: { 1: "ADD" } }] }, {}, ["ADD"]],
    [{}, { net_changes: [{ from: "OLD", to: "NEW" }] }, ["NEW", "OLD"]],
    [{}, { copper: { nets: ["COPPER"] } }, ["COPPER"]],
    [
      {},
      { moves: { moved: [], carried: [], near: [], displaced: [], cut_nets: ["MOVE"] } },
      ["MOVE"],
    ],
    [
      {},
      { landing: { moved: [], carried: [], near: [], displaced: [], cut_nets: ["LAND"] } },
      ["LAND"],
    ],
    [{}, { pad_cut: { cut_nets: ["PAD"] } }, ["PAD"]],
    [{ stack: { remove_vias: [{ net: "VIA" }] } }, {}, ["VIA"]],
  ];
  for (const [plan, applied, nets] of cases) {
    const l = ledger(plan);
    Object.assign(l.applied, applied);
    expect(recordEditScope(empty, empty, l).nets).toEqual(nets);
  }
});
test("recorded scope replaces reconstructed churn scope", async () => {
  const { churn, diffBoards } = await import("../src/edit/diff");
  const l = ledger();
  l.scope.nets = ["N"];
  l.impact = {
    copper: { delete_on_nets: [], prune_on_nets: [] },
    nets: { M: { status: "reconnect" } },
  } as any;
  expect(churn(diffBoards(board(seg), board("")), l).collateral_nets).toBe(0);
  expect(churn(diffBoards(board(seg.replace('"N"', '"M"')), board("")), l).collateral_nets).toBe(1);
});
test("scope records widths and widening options require real reasons", async () => {
  const { recordEditScope } = await import("../src/edit/measurements");
  expect(recordEditScope(board(seg), board(""), ledger()).repair_widths?.N).toEqual({
    width: 0.2,
    minimum: 0.2,
  });
  expect(() => parsePlan({ id: "p", allow_narrower: { nets: ["N"], reason: " " } })).toThrow();
});


test("moved pad scope is closed over pairs before widths are recorded", async () => {
  const { recordEditScope } = await import("../src/edit/measurements");
  const { identifyEditPairs } = await import("../src/edit/pairs");
  const parts = ["J1", "U1"].map((ref, i) => `(footprint "X" (at ${i * 10} 0) (property "Reference" "${ref}")
    (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "BUS_P"))
    (pad "2" smd rect (at 0 2) (size 1 1) (layers "F.Cu") (net "GND")))`).join("");
  const partnerOwners = ["J1", "U1"].map((ref, i) => `(footprint "Y" (at ${i * 10} 4) (property "Reference" "${ref}N")
    (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "BUS_N")))`).join("");
  const before = board(parts + partnerOwners);
  const l = ledger({ move: [{ ref: "J1", to: [1, 0, 0] }] });
  // A declared pair also closes a net reached only through a moved pad, without a copper delta.
  const pairs = identifyEditPairs(before, {acceptance:{net_classes:{classes:{BUS:{pairs:[["BUS_P","BUS_N"]]}}}}} as never);
  expect(pairs).toHaveLength(1);
  const scope = recordEditScope(before, before, l, pairs);
  expect(scope.changed_nets).toEqual(["BUS_P", "GND"]);
  expect(scope.nets).toEqual(["BUS_N", "BUS_P", "GND"]);
});

test('pair trade-offs require a non-empty engineering reason', () => {
  for (const reason of ['', '   ', undefined, 42])
    expect(() => parsePlan({id:'reason',allow_pair_change:{pairs:[['BUS_P','BUS_N']],reason}})).toThrow('non-empty reason');
});
