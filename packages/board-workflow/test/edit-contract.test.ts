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
  scope: { version: 1 as const, nets: [] as string[] },
});
for (const [name, a, b] of [
  ["same length move", seg, seg.replace("1 2", "1 3").replace("3 2", "3 3")],
  ["via move", via, via.replace("1 2", "2 2")],
  ["arc change", arc, arc.replace("2 3", "2 4")],
  ["zone outline", zone, zone.replace("5 5", "6 5")],
  ["part move", fp, fp.replace("(at 1 2)", "(at 2 2)")],
  ["pad net", fp, fp.replace('(net "N")', '(net "M")')],
])
  test(name!, () => expect(checkEditContract(board(a!), board(b!), ledger()).pass).toBe(["same length move","via move","arc change"].includes(name!)));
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
  ).toBe(true);
});
test("copper source cannot widen scope", () => {
  const sourceLedger = (plan: object) => {
    const l = ledger(plan);
    l.applied.stack = {
      classes_updated: [],
      classes_split: [],
      removed_paths: [],
      dielectrics: {},
      removed_vias: [],
      copper_source: "other.kicad_pcb",
      changed_copper: true,
      nets: [],
      source_nets: ["N"],
    };
    return l;
  };
  expect(
    checkEditContract(
      board(seg),
      board(""),
      sourceLedger({ stack: { copper_source: "other.kicad_pcb" } }),
    ).pass,
  ).toBe(true);
  expect(
    checkEditContract(
      board(seg),
      board(""),
      sourceLedger({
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
    expect(checkEditContract(board(via), board(via.replace(a!, b!)), ledger()).advice?.length).toBeGreaterThan(0);
  for (const flag of [
    "(locked yes)",
    "(filling yes)",
    "(capping yes)",
    "(covering (front yes) (back no))",
  ])
    expect(
      checkEditContract(board(via), board(via.slice(0, -1) + ` ${flag})`), ledger()).advice?.length ?? 0,
    ).toBeGreaterThan(0);
  expect(
    checkEditContract(board(seg.replace('"N"', '"01"')), board(seg.replace('"N"', '"1"')), ledger())
      .advice?.length ?? 0,
  ).toBeGreaterThan(0);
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

test("native derived copper and fill state do not change definitions", () => {
  const a = board(via + zone.replace("(polygon", "(fill (thermal_gap 0.3)) (polygon"));
  const b = a
    .replace("(via ", '(via (zone_layer_connections "F.Cu") ')
    .replace("(fill (", "(fill yes (");
  expect(checkEditContract(a, b, ledger()).pass).toBe(true);
  const td = "(zone (attr (teardrop (type padvia))) (polygon (pts (xy 1 2) (xy 3 4) (xy 5 6))))";
  expect(checkEditContract(a, a.replace(/\)$/, td + ")"), ledger()).pass).toBe(true);
});
for (const [name, a, b] of [
  ["pad size", fp, fp.replace("(size 1 1)", "(size 2 1)")],
  ["pad position", fp, fp.replace("(at 0 0)", "(at 1 0)")],
  ["pad type", fp, fp.replace("smd rect", "thru_hole rect")],
  ["footprint id", fp, fp.replace('footprint "X"', 'footprint "Y"')],
  [
    "value",
    fp.replace("(pad", '(property "Value" "a") (pad'),
    fp.replace("(pad", '(property "Value" "b") (pad'),
  ],
  ["lock", fp, fp.replace("(layer", "locked (layer")],
  ["outline", '(gr_line (start 0 0) (end 1 1) (layer "Edge.Cuts"))', ""],
  [
    "board text",
    '(gr_text "before" (at 0 0) (layer "Cmts.User"))',
    '(gr_text "after" (at 0 0) (layer "Cmts.User"))',
  ],
  [
    "stack",
    '(setup (stackup (layer "dielectric 1" (thickness 1))))',
    '(setup (stackup (layer "dielectric 1" (thickness 2))))',
  ],
])
  test(`definition catches ${name}`, () =>
    expect(checkEditContract(board(a!), board(b!), ledger()).pass).toBe(false));

test("duplicate and blank references preserve multiplicity and detect every moved part", () => {
  const one = fp.replace(
    '(property "Reference" "R1")',
    '(uuid "one") (property "Reference" "DUP")',
  );
  const two = one.replace('"one"', '"two"').replace("(at 1 2)", "(at 4 5)");
  expect(checkEditContract(board(one + two), board(two + one), ledger()).pass).toBe(true);
  expect(
    checkEditContract(board(one + two), board(one.replace("(at 1 2)", "(at 7 2)") + two), ledger())
      .pass,
  ).toBe(false);
  const blank = one.replace('(property "Reference" "DUP")', "");
  expect(checkEditContract(board(blank), board(blank), ledger()).pass).toBe(true);
});

test("footprint zones use the library frame across versions and movement", () => {
  const old = board(
    "(version 20260206) " +
      fp.slice(0, -1) +
      zone.replace("(xy 0 0) (xy 5 0) (xy 5 5)", "(xy 1 2) (xy 6 2) (xy 6 7)") +
      ")",
  );
  const modern = board(
    "(version 20260616) " +
      fp.replace("(at 1 2)", "(transform (translate 1 2) (rotate 0) (scale 1 1))").slice(0, -1) +
      zone +
      ")",
  );
  expect(checkEditContract(old, modern, ledger()).pass).toBe(true);
  const moved = old
    .replace("(at 1 2)", "(at 2 3)")
    .replace("(xy 1 2) (xy 6 2) (xy 6 7)", "(xy 2 3) (xy 7 3) (xy 7 8)");
  expect(checkEditContract(old, moved, ledger({ move: [{ ref: "R1", to: [2, 3, 0] }] })).pass).toBe(
    true,
  );
});

test("scope includes all pad nets of moved and rebuilt parts even without cut tracks", async () => {
  const { recordEditScope } = await import("../src/edit/contract");
  const l = ledger({ move: [{ ref: "R1", to: [2, 3, 0] }] });
  expect(recordEditScope(board(fp), board(fp), l).nets).toEqual(["N"]);
  for (const key of ["moves", "landing"] as const) {
    const log = { moved: [{ ref: "R1" }], carried: [], near: [], displaced: [], cut_nets: [] };
    const x = ledger();
    (x.applied as any)[key] = log;
    expect(recordEditScope(board(fp), board(fp), x).nets).toEqual(["N"]);
  }
});

test("many other-net changes use one short advice line with full per-net evidence",async()=>{
 const {editContractMessage}=await import("../src/edit/contract");
 const r=checkEditContract(board(Array.from({length:40},(_,i)=>seg.replace('"N"',`"N${i}"`)).join("")),board(""),ledger());
 expect(r.pass).toBe(true);expect(r.advice).toHaveLength(40);
 const message=editContractMessage(r);
 expect(message).toContain("Advice:");
 expect(message).not.toContain("FAIL edit contract");
 expect(message.length).toBeLessThan(4000);
});
test("literal net zero and no-net are different", () =>
  expect(
    checkEditContract(
      board(seg.replace('"N"', '"0"')),
      board(seg.replace('(net "N")', "")),
      ledger(),
    ).advice?.length ?? 0,
  ).toBeGreaterThan(0));
test("impossible swap and placeholder widening refuse at parsing", () => {
  expect(() => parsePlan({ id: "p", swap: [{ ref: "R1", side: "B" }] })).toThrow("footprint");
  for (const a of [
    { nets: [], reason: "engineering" },
    { nets: ["N"], reason: "explain why these nets must change" },
  ])
    expect(() => parsePlan({ id: "p", also_change: a })).toThrow();
});
test("every declared scope source survives without a measured copper difference", async () => {
  const { recordEditScope } = await import("../src/edit/contract");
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
test("part restrictions and ownership are independent", () => {
  expect(checkEditContract(board(fp), board(""), ledger()).pass).toBe(false);
  expect(checkEditContract(board(""), board(fp), ledger()).pass).toBe(false);
  expect(checkEditContract(board(fp), board(fp.replace("F.Cu", "B.Cu")), ledger()).pass).toBe(
    false,
  );
  expect(
    checkEditContract(
      board(fp),
      board(fp.replace('"N"', '"M"')),
      ledger({ net: [{ pin: "R1.1", to: "M" }] }),
    ).pass,
  ).toBe(true);
  const v = fp.replace("(pad", '(property "Value" "old") (pad');
  expect(
    checkEditContract(
      board(v),
      board(v.replace('"old"', '"new"')),
      ledger({ swap: [{ ref: "R1", value: "new" }] }),
    ).pass,
  ).toBe(true);
  const dbl = fp.slice(0, -1) + '(pad "1" smd rect (at 1 0) (size 1 1) (layers "F.Cu") (net "M")))';
  expect(
    checkEditContract(board(dbl), board(dbl.replace('(net "M")', '(net "N")')), ledger()).pass,
  ).toBe(false);
});
test("native copper spellings are equivalent while nondefault manufacturing flags remain significant", () => {
  for (const spelling of ["(locked no)", "(filling no)", "(covering (front no) (back no))"])
    expect(
      checkEditContract(board(via), board(via.slice(0, -1) + spelling + ")"), ledger()).pass,
    ).toBe(true);
  expect(
    checkEditContract(
      board(via.slice(0, -1) + " locked)"),
      board(via.slice(0, -1) + " (locked yes))"),
      ledger(),
    ).pass,
  ).toBe(true);
  expect(
    checkEditContract(
      board('(net 1 "N") ' + via.replace('(net "N")', "(net 1)")),
      board(via),
      ledger(),
    ).pass,
  ).toBe(true);
});
test("malformed board is a structured refusal and BOM is supported", () => {
  expect(checkEditContract("garbage", board(fp), ledger()).pass).toBe(false);
  expect(checkEditContract("\uFEFF" + board(fp), board(fp), ledger()).pass).toBe(true);
});
test("implicit moved parts are exempt only from pose, not geometry", () => {
  const l = ledger();
  l.applied.moves = {
    moved: [{ ref: "R1" }],
    carried: [],
    near: [],
    displaced: [],
    cut_nets: [],
  } as any;
  expect(checkEditContract(board(fp), board(fp.replace("(at 1 2)", "(at 2 3)")), l).pass).toBe(
    true,
  );
  expect(
    checkEditContract(
      board(fp),
      board(fp.replace("(at 1 2)", "(at 2 3)").replace("(size 1 1)", "(size 2 1)")),
      l,
    ).pass,
  ).toBe(false);
});
test("swap must actually write the requested library id and value", () => {
  for (const swap of [
    { ref: "R1", footprint: "Y" },
    { ref: "R1", value: "new" },
  ])
    expect(checkEditContract(board(fp), board(fp), ledger({ swap: [swap] })).pass).toBe(false);
});
test("added pin mapping, ledger validity and named costs have independent checks", () => {
  expect(
    checkEditContract(
      board(""),
      board(fp),
      ledger({ add: [{ ref: "R1", like: "U1", pins: { 1: "M" } }] }),
    ).violations.some((v) => v.detail.includes("added pin")),
  ).toBe(true);
  const invalid = ledger();
  invalid.plan.id = "bad id";
  expect(checkEditContract(board(""), board(""), invalid).pass).toBe(false);
  const both = seg + seg.replace('"N"', '"M"');
  const r = checkEditContract(
    board(both),
    board(""),
    ledger({ also_change: { nets: ["N"], reason: "engineering" } }),
  );
  expect(Object.keys(r.widening!.cost)).toEqual(["N"]);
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
  const { recordEditScope } = await import("../src/edit/contract");
  expect(recordEditScope(board(seg), board(""), ledger()).repair_widths?.N).toEqual({
    width: 0.2,
    minimum: 0.2,
  });
  expect(() => parsePlan({ id: "p", allow_narrower: { nets: ["N"], reason: " " } })).toThrow();
});
test("native bare via flags keep their individual meaning", () => {
  for (const flag of ["free", "remove_unused_layers", "keep_end_layers"]) {
    expect(
      checkEditContract(
        board(via.slice(0, -1) + ` (${flag}))`),
        board(via.slice(0, -1) + ` (${flag} yes))`),
        ledger(),
      ).pass,
    ).toBe(true);
    expect(
      checkEditContract(board(via), board(via.slice(0, -1) + ` (${flag} yes))`), ledger()).advice?.length ?? 0,
    ).toBeGreaterThan(0);
  }
});
test("default zone island mode and explicit named zero are interpreted semantically", () => {
  const z = zone.replace(
    "(polygon",
    "(fill (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon",
  );
  expect(
    checkEditContract(
      board(z),
      board(z.replace("(thermal_gap", "(island_removal_mode 0) (thermal_gap")),
      ledger(),
    ).pass,
  ).toBe(true);
  const text = board('(net 1 "N") ' + seg.replace('(net "N")', '(net "0")'));
  expect(
    checkEditContract(text, board('(net 1 "N") ' + seg.replace('(net "N")', "(net 0)")), ledger())
      .advice?.length ?? 0,
  ).toBeGreaterThan(0);
});
test("every repeated pad net and a requested side are independently enforced", () => {
  const extra = '(pad "1" smd rect (at 1 0) (size 1 1) (layers "F.Cu") (net "M"))';
  const doubled = fp.slice(0, -1) + extra + ")";
  expect(
    checkEditContract(board(doubled), board(doubled.replace('(net "N")', '(net "Q")')), ledger())
      .pass,
  ).toBe(false);
  expect(
    checkEditContract(
      board(fp),
      board(fp),
      ledger({ swap: [{ ref: "R1", footprint: "X", side: "B" }] }),
    ).violations.some((v) => v.detail.startsWith("Requested side missing.")),
  ).toBe(true);
});
test("reference-only plans refuse ambiguous duplicate owners before allowing pose changes", async () => {
  const { ambiguousEffectReferences } = await import("../src/edit/meaning");
  const a = board(fp + fp.replace("(at 1 2)", "(at 4 5)"));
  const l = ledger({ move: [{ ref: "R1", to: [2, 3, 0] }] });
  expect(ambiguousEffectReferences(a, l)).toEqual(["R1"]);
  expect(checkEditContract(a, a, l).violations.some((v) => v.kind === "ledger")).toBe(true);
});
test("older copper-source ledgers need an imported-delta record", () => {
  const l = ledger({
    stack: { copper_source: "other.kicad_pcb" },
    also_change: { nets: ["N"], reason: "retain bench source" },
  });
  l.applied.stack = {
    classes_updated: [],
    classes_split: [],
    removed_paths: [],
    dielectrics: {},
    removed_vias: [],
    copper_source: "other.kicad_pcb",
    changed_copper: true,
    nets: [],
  };
  expect(
    checkEditContract(board(seg), board(seg), l).violations.some(
      (v) => v.kind === "ledger" && v.detail.includes("imported copper delta"),
    ),
  ).toBe(true);
  l.applied.stack.source_nets = [];
  expect(checkEditContract(board(seg), board(seg), l).pass).toBe(true);
});
test("physical copper layers are frozen even without an explicit stackup", () => {
  const a = board('(layers (0 "F.Cu" signal) (31 "B.Cu" signal))');
  expect(
    checkEditContract(a, a.replace('(31 "B.Cu"', '(1 "In1.Cu" signal) (31 "B.Cu"'), ledger()).pass,
  ).toBe(false);
});
test("net and pad names are dictionary keys, including JavaScript property names", async () => {
  const { diffBoards } = await import("../src/edit/diff");
  const a = board(seg.replace('"N"', '"__proto__"')),
    b = a.replace("(end 3 2)", "(end 4 2)");
  expect(checkEditContract(a, b, ledger()).advice?.length ?? 0).toBeGreaterThan(0);
  expect(Object.keys(diffBoards(a, b).copper_changed_nets)).toContain("__proto__");
  const named = board(fp.replace('pad "1"', 'pad "toString"'));
  expect(checkEditContract(named, named, ledger()).pass).toBe(true);
});
test("duplicate references do not merge footprint zone ownership", () => {
  const part = (id: string, x: number, z: string) =>
    `(footprint "X" (uuid "${id}") (at ${x} 0) (layer "F.Cu") (property "Reference" "DUP") ${z})`;
  const a = board(part("one", 1, zone) + part("two", 5, "")),
    b = board(part("one", 1, "") + part("two", 5, zone));
  expect(checkEditContract(a, b, ledger()).violations.some((v) => v.kind === "zone")).toBe(true);
  const extra = zone.replace("(xy 5 5)", "(xy 6 5)");
  const c = board(part("one", 1, zone + extra) + part("two", 1, "")),
    d = board(part("one", 1, zone) + part("two", 1, extra));
  expect(checkEditContract(c, d, ledger()).violations.some((v) => v.kind === "zone")).toBe(true);
  const z3 = zone.replace("(xy 5 5)", "(xy 7 5)"),
    z4 = zone.replace("(xy 5 5)", "(xy 8 5)");
  const e = board(part("one", 1, zone + extra) + part("two", 1, z3 + z4)),
    f = board(part("one", 1, zone + z3) + part("two", 1, extra + z4));
  expect(checkEditContract(e, f, ledger()).violations.some((v) => v.kind === "zone")).toBe(true);
});
test("every repeated pad net remains visible for reserved pad numbers", () => {
  const a = board(fp.replace('pad "1"', 'pad "__proto__"'));
  expect(checkEditContract(a, a.replace('(net "N")', '(net "M")'), ledger()).pass).toBe(false);
});
test("field and DNP swaps verify the properties they request", () => {
  const a = board(fp),
    b = a.replace(
      '(property "Reference" "R1")',
      '(property "Reference" "R1") (property "Value" "new") (property "MPN" "part")',
    );
  const l = ledger({ swap: [{ ref: "R1", fields: { Value: "new", MPN: "part" } }] });
  expect(checkEditContract(a, b, l).pass).toBe(true);
  expect(checkEditContract(a, a, l).pass).toBe(false);
  expect(checkEditContract(a, b.replace('(property "MPN" "part")', ""), l).pass).toBe(false);
  expect(checkEditContract(a, a, ledger({ swap: [{ ref: "R1", dnp: true }] })).pass).toBe(false);
  expect(
    checkEditContract(
      a,
      a.replace('footprint "X"', 'footprint "X" (attr dnp)'),
      ledger({ swap: [{ ref: "R1", dnp: true }] }),
    ).pass,
  ).toBe(true);
});
test("native identity fallback cannot authorize a reference rename", () => {
  const a = board(fp);
  expect(checkEditContract(a, a.replace('"R1"', '"R9"'), ledger()).pass).toBe(false);
});
test("board text preserves numeric spelling as text", () => {
  for (const graphic of [
    '(gr_text "01" (at 1 2) (layer "F.SilkS") (effects (font (size 1 1))))',
    '(gr_text_box "01" (start 1 2) (end 3 4) (layer "F.SilkS") (effects (font (size 1 1))))',
    '(dimension (type aligned) (layer "Dwgs.User") (pts (xy 1 1) (xy 2 2)) (format (prefix "01")))',
  ]) {
    const a = board(graphic);
    expect(checkEditContract(a, a.replace('"01"', '"1"'), ledger()).pass).toBe(false);
  }
});


test("moved pad scope is closed over pairs before widths are recorded", async () => {
  const { recordEditScope } = await import("../src/edit/contract");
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

test("inferred other-net preservation is advice with per-net copper delta", () => {
  const r = checkEditContract(board(seg), board(""), ledger());
  expect(r.pass).toBe(true);
  expect(r.violations).toEqual([]);
  expect(r.advice?.some(v=>v.subject==="N" && v.detail.includes("removed"))).toBe(true);
});
