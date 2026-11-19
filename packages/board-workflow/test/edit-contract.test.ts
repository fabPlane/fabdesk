import { expect, test } from "bun:test";
import { checkEditContract } from "../src/edit/contract";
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
  scope: { version: 1 as const, nets: [] },
});
for (const [name, a, b] of [
  ["same length move", seg, seg.replace("1 2", "1 3").replace("3 2", "3 3")],
  ["via move", via, via.replace("1 2", "2 2")],
  ["arc change", arc, arc.replace("2 3", "2 4")],
  ["zone outline", zone, zone.replace("5 5", "6 5")],
  ["part move", fp, fp.replace("(at 1 2)", "(at 2 2)")],
  ["pad net", fp, fp.replace('(net "N")', '(net "M")')],
])
  test(name!, () => expect(checkEditContract(board(a!), board(b!), ledger()).pass).toBe(false));
for (const [name, a, b] of [
  ["reversed", seg, seg.replace("(start 1 2) (end 3 2)", "(start 3 2) (end 1 2)")],
  ["uuid and format", seg, seg.replace('uuid "x"', 'uuid "y"').replace("0.2", "0.200000")],
  [
    "zone fill",
    zone,
    zone.slice(0, -1) + ' (filled_polygon (layer "F.Cu") (pts (xy 1 1) (xy 2 2))))',
  ],
])
  test(name!, () => expect(checkEditContract(board(a!), board(b!), ledger()).pass).toBe(true));
for (const plan of [
  { remove: ["R1"] },
  { add: [{ ref: "R2", like: "R1", pins: { "1": "N" } }] },
  { move: [{ ref: "R1", to: [4, 5, 0] }] },
  { swap: [{ ref: "R1", side: "B" }] },
  { net: [{ pin: "R1.1", to: "M" }] },
])
  test(`missing requested ${JSON.stringify(plan)}`, () =>
    expect(checkEditContract(board(fp), board(fp), ledger(plan)).pass).toBe(false));
test("named widening is exact and requires reason", () => {
  expect(() => parsePlan({ id: "x", also_change: { nets: ["N"], reason: " " } })).toThrow();
  expect(
    checkEditContract(
      board(seg),
      board(""),
      ledger({ also_change: { nets: ["N"], reason: "reroute" } }),
    ).pass,
  ).toBe(true);
  expect(
    checkEditContract(
      board(seg.replace('"N"', '"M"')),
      board(""),
      ledger({ also_change: { nets: ["N"], reason: "reroute" } }),
    ).pass,
  ).toBe(false);
});
test("copper source cannot widen scope", () => {
  expect(
    checkEditContract(
      board(seg),
      board(""),
      ledger({ stack: { copper_source: "other.kicad_pcb" } }),
    ).pass,
  ).toBe(false);
  expect(
    checkEditContract(
      board(seg),
      board(""),
      ledger({
        stack: { copper_source: "other.kicad_pcb" },
        also_change: { nets: ["N"], reason: "replacement" },
      }),
    ).pass,
  ).toBe(true);
});

test("formatting and direction compose, numeric net names remain distinct, and all via attributes count", () => {
  const base = board(seg.replace("1 2", "1 3").replace("3 2", "1 2"));
  const reverse = board(seg.replace("(start 1 2) (end 3 2)", "(start 1.000 2.00) (end 1 3)"));
  expect(checkEditContract(base, reverse, ledger()).pass).toBe(true);
  for (const [a, b] of [
    ["(drill 0.3)", "(drill 0.4)"],
    ['(layers "F.Cu" "B.Cu")', '(layers "F.Cu" "In1.Cu")'],
  ])
    expect(checkEditContract(board(via), board(via.replace(a!, b!)), ledger()).pass).toBe(false);
  for (const flag of [
    "(locked yes)",
    "(filling yes)",
    "(capping yes)",
    "(covering (front yes) (back no))",
  ])
    expect(
      checkEditContract(board(via), board(via.slice(0, -1) + ` ${flag})`), ledger()).pass,
    ).toBe(false);
  expect(
    checkEditContract(board(seg.replace('"N"', '"01"')), board(seg.replace('"N"', '"1"')), ledger())
      .pass,
  ).toBe(false);
});

test("zones in unchanged footprints are also frozen", () => {
  const a = board(fp.slice(0, -1) + zone + ")");
  expect(checkEditContract(a, a.replace("(xy 5 5)", "(xy 6 5)"), ledger()).pass).toBe(false);
});

test("apply scope is measured, copper_source is excluded, and legacy scope is refused", async () => {
  const { recordEditScope } = await import("../src/edit/contract");
  const l = ledger();
  expect(recordEditScope(board(seg), board(""), l).nets).toEqual(["N"]);
  expect(
    recordEditScope(board(seg), board(""), ledger({ stack: { copper_source: "other.kicad_pcb" } }))
      .nets,
  ).toEqual([]);
  const { scope: _, ...legacy } = l;
  expect(checkEditContract(board(seg), board(seg), legacy).violations).toContainEqual({
    kind: "scope",
    subject: "test",
    detail: "No measured apply scope; re-apply this edit to record scope before repair.",
  });
});
