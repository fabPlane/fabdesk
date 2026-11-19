import { expect, test } from "bun:test";
import { checkEditContract, recordEditScope } from "../src/edit/contract";
import { sameBoardDefinition, samePadDefinitions } from "../src/edit/meaning";
import { nativeCleanup, type NativeDrc } from "../src/edit/native-cleanup";
import { identifyEditPairs, loadEditPairs } from "../src/edit/pairs";
import { POWER_CLASS } from "../src/onboard";
import { parsePlan } from "../src/edit/plan";
import type { EditLedger } from "../src/edit/contract";
const ledger = (plan: object = {}): EditLedger => ({
  plan: { id: "test", ...plan },
  applied: { swaps: [], adds: [], net_changes: [], symbols: 0 },
  impact: {} as EditLedger["impact"],
  scope: { version: 1, nets: [] },
});
const board = (s: string) => `(kicad_pcb ${s})`;
const pad = '(pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "N"))';
const fp = (s = pad) =>
  `(footprint "Test:X" (property "Reference" "U1") (property "Value" "test") ${s})`;
for (const field of [
  '(padstack (mode custom) (layer "Inner" (shape oval) (size 1 1)))',
  "(clearance .2)",
  "(zone_connect 1)",
  "(thermal_bridge_width .2)",
  "(solder_mask_margin .2)",
  "(solder_paste_margin .2)",
  "(remove_unused_layers yes)",
])
  test(`pad meaning protects ${field}`, () =>
    expect(
      checkEditContract(board(fp()), board(fp(pad.slice(0, -1) + field + ")")), ledger()).pass,
    ).toBe(false));
for (const field of [
  "(attr dnp)",
  "(attr exclude_from_bom)",
  "(attr board_only)",
  "(attr smd)",
  '(net_tie_pad_groups "1,2")',
  '(fp_poly (pts (xy 0 0) (xy 1 0) (xy 1 1)) (layer "F.Cu") (width .1))',
])
  test(`footprint meaning protects ${field}`, () =>
    expect(
      checkEditContract(
        board(fp()),
        board(fp() + "").replace('Test:X"', 'Test:X" ' + field),
        ledger(),
      ).pass,
    ).toBe(false));
for (const field of [
  "(pad_to_mask_clearance .2)",
  "(tenting (front no) (back yes))",
  "(allow_soldermask_bridges_in_footprints yes)",
])
  test(`setup meaning protects ${field}`, () =>
    expect(checkEditContract(board("(setup)"), board(`(setup ${field})`), ledger()).pass).toBe(
      false,
    ));
for (const key of ["also_change", "allow_narrower", "allow_pair_change"])
  for (const reason of ["explain why this pair may change", "TODO", "placeholder"])
    test(`${key} rejects ${reason}`, () =>
      expect(() =>
        parsePlan({ id: "x", [key]: { nets: ["N"], pairs: [["P", "N"]], reason } }),
      ).toThrow());
for (const key of ["start", "end", "xy", "at", "mid"])
  test(`${key} tolerance stays at native precision`, () => {
    const a = `["${key}",1,2|]`;
    expect(sameBoardDefinition(a, `["${key}",1.000002,2|]`)).toBe(true);
    expect(sameBoardDefinition(a, `["${key}",${key === "mid" ? 1.000144 : 1.000003},2|]`)).toBe(
      false,
    );
  });
test("pad tolerance cannot hide a three nanometre move", () => {
  expect(samePadDefinitions(['["pad"|["at",1,2,0|]]'], ['["pad"|["at",1.000002,2,0|]]'])).toBe(
    true,
  );
  expect(samePadDefinitions(['["pad"|["at",1,2,0|]]'], ['["pad"|["at",1.000003,2,0|]]'])).toBe(
    false,
  );
});
test("VIN1 is a numbered VGA input; whole supply tokens remain power", () => {
  expect(POWER_CLASS.test("/VGA0/VIN1")).toBe(false);
  for (const n of ["MOTOR_A+", "VBAT+", "VCC_P", "LED+"]) expect(POWER_CLASS.test(n)).toBe(true);
});
const seg = (id: string) =>
  `(segment (start 0 0) (end 1 0) (width .2) (layer "F.Cu") (net "N") (uuid "${id}"))`;
test("cleanup rejects exchanged open identities, then removes safe candidates individually", async () => {
  const now = board(seg("live") + seg("island"));
  const drc = async (t: string): Promise<NativeDrc> => ({
    violations: ["live", "island"]
      .filter((id) => t.includes(`"${id}"`))
      .map((uuid) => ({ type: "track_dangling", items: [{ uuid }] })),
    unconnected_items: [
      ...(t.includes('"island"') ? [{ items: [{ uuid: "island-open" }] }] : []),
      ...(!t.includes('"live"') ? [{ items: [{ uuid: "pad-open" }] }] : []),
    ],
  });
  const r = await nativeCleanup(board(""), now, new Set(["N"]), {}, drc);
  expect(r.text).toContain('"live"');
  expect(r.text).not.toContain('"island"');
  expect(r.removed).toBe(1);
});
test("cleanup error guard disregards warnings", async () => {
  const now = board(seg("dead"));
  const r = await nativeCleanup(board(""), now, new Set(["N"]), {}, async (t) => ({
    violations:
      t === now
        ? [{ type: "track_dangling", items: [{ uuid: "dead" }] }]
        : [{ type: "clearance", severity: "warning" }],
  }));
  expect(r.removed).toBe(1);
});
const pairFp = (ref: string, nets: string[], value = "X") =>
  `(footprint "Test:X" (property "Reference" "${ref}") (property "Value" "${value}") ${nets.map((n, i) => pad.replace('"1"', `"${i}"`).replace('"N"', `"${n}"`)).join("")})`;
test("pair topology accepts identical parts per leg and rejects different values", () => {
  const t = board(
    pairFp("J", ["X_P", "X_N"]) + pairFp("D1", ["X_P", "GND"]) + pairFp("D2", ["X_N", "GND"]),
  );
  expect(identifyEditPairs(t)).toHaveLength(1);
  expect(
    identifyEditPairs(
      t.replace(
        '(property "Reference" "D2") (property "Value" "X")',
        '(property "Reference" "D2") (property "Value" "Y")',
      ),
    ),
  ).toHaveLength(0);
});
test("native pair width cannot reduce the recorded member trunk", () => {
  const before = board(seg("old").replace("(width .2)", "(width 1)"));
  const l = ledger({ also_change: { nets: ["N"], reason: "reroute" } });
  const scope = recordEditScope(before, board(""), l, [
    {
      p: "N",
      n: "OTHER",
      w: 0.3,
      gap: 0.2,
      class: "pair",
      neck_w: 0.3,
      reach: 1,
      source: "native netclass",
      dimensions: "native rule",
      baseline: { p: 1, n: 1, skew: 0, imbalance: 0, coupled: 1, viasP: 0, viasN: 0 },
    },
  ]);
  expect(scope.repair_widths?.N?.width).toBe(1);
});
import { holeEdit } from "../src/edit/hole";
import { findEditContext } from "../src/edit/context";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const zone = '(zone (net "N") (layer "F.Cu") (polygon (pts (xy 0 0) (xy 5 0) (xy 5 5))))';
for (const field of [
  "(connect_pads (clearance .3))",
  "(min_thickness .2)",
  "(fill yes (thermal_gap .7))",
])
  test(`zone meaning ${field}`, () => {
    const a = board(zone.slice(0, -1) + field + ")");
    expect(checkEditContract(a, board(zone), ledger()).pass).toBe(false);
  });
for (const field of [
  "(options (anchor rect))",
  "(primitives (gr_line (start 0 0) (end 1 1) (width .1)))",
])
  test(`custom pad ${field}`, () => {
    const a = board(fp(pad.replace("smd rect", "smd custom").slice(0, -1) + field + ")"));
    expect(
      checkEditContract(a, board(fp(pad.replace("smd rect", "smd custom"))), ledger()).pass,
    ).toBe(false);
  });
test("hole default keepout uses writer precision and protects the expected outline", () => {
  const f =
    '(footprint "X" (at 123.47081 87.65432) (property "Reference" "H1") (property "Value" "old") (pad "" np_thru_hole circle (at 0 0) (size 1 1) (drill 1) (layers "*.Cu" "*.Mask")))';
  const z = zone.replace(
    '(net "N")',
    '(net "") (name "Mechanical H1 surface copper and via clearance") (keepout (tracks not_allowed))',
  );
  const a = board(f + z),
    h = { ref: "H1", size_mm: [2, 2] as [number, number] },
    b = holeEdit(a, h, f).text,
    l = ledger({ hole: h });
  expect(checkEditContract(a, b, l).pass).toBe(true);
  expect(checkEditContract(a, b.replace("(xy 122.221", "(xy 122.22"), l).pass).toBe(false);
  expect(
    checkEditContract(
      a,
      b.replace('(property "Value" "Locator_H1_2x2mm_NPTH")', '(property "Value" "other")'),
      l,
    ).pass,
  ).toBe(false);
});
test("requested dielectric value must be present", () => {
  const a = board('(setup (stackup (layer "dielectric 1" (type "core") (epsilon_r 4)))))');
  expect(
    checkEditContract(
      a,
      a,
      ledger({ stack: { dielectrics: { "dielectric 1": { er: 3 } } } }),
    ).violations.some((v) => v.kind === "requested_effect"),
  ).toBe(true);
});
test("exception nets and pairs must exist within scope", () => {
  const a = board(fp());
  expect(
    checkEditContract(a, a, ledger({ allow_narrower: { nets: ["N"], reason: "test" } })).pass,
  ).toBe(false);
  const l = ledger({ allow_pair_change: { pairs: [["X_P", "X_N"]], reason: "test" } });
  expect(checkEditContract(a, a, l).pass).toBe(false);
});
for (const bad of [
  { plan: { id: "x" } },
  { plan: { id: "x" }, applied: {}, impact: {} },
  { plan: {}, applied: { net_changes: [] }, impact: {} },
])
  test(`ledger shape ${JSON.stringify(bad)}`, async () => {
    const d = await mkdtemp(join(tmpdir(), "ledger-shape-"));
    try {
      const c = join(d, "candidate");
      await mkdir(c);
      await writeFile(join(c, "edit.json"), JSON.stringify(bad));
      await mkdir(join(c, "before"));
      await writeFile(join(c, "before", "b.kicad_pcb"), board(""));
      await expect(findEditContext(join(c, "b.kicad_pcb"), d)).rejects.toThrow(
        "invalid edit ledger",
      );
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  });

test("ordinary zone attr does not suppress outline protection", () => {
  const a = board(zone.slice(0, -1) + "(attr (test yes)))");
  expect(checkEditContract(a, a.replace("(xy 5 5)", "(xy 6 5)"), ledger()).pass).toBe(false);
});
test('zone coordinates accept two nm and reject three nm',()=>{
 const a=board(zone);
 expect(checkEditContract(a,a.replace('(xy 5 5)','(xy 5.000002 5)'),ledger()).pass).toBe(true);
 expect(checkEditContract(a,a.replace('(xy 5 5)','(xy 5.000003 5)'),ledger()).pass).toBe(false);
});
test('custom primitive arcs compare winding independent of endpoints',()=>{
 const a=board(fp(pad.replace('smd rect','smd custom').slice(0,-1)+'(primitives (gr_arc (start 1 0) (mid .70710678 .70710678) (end 0 1) (width .1))))'));
 const b=a.replace('(start 1 0)','(start 0 1)').replace('(end 0 1)','(end 1 0)');
 expect(checkEditContract(a,b,ledger()).pass).toBe(true);
});
test('an identified pair outside edit scope cannot take an exception',()=>{
 const a=board(pairFp('J',['X_P','X_N'])+pairFp('U',['X_P','X_N']));
 const l=ledger({allow_pair_change:{pairs:[['X_P','X_N']],reason:'test'}});
 l.scope!.pairs=identifyEditPairs(a);
 expect(checkEditContract(a,a,l).violations.some(v=>v.kind==='pair')).toBe(true);
});
test('ledger cannot buy additional neck length with a router value',()=>{
 const a=board(pairFp('J',['N'])+seg('old').replace('(end 1 0)','(end 10 0)').replace('(width .2)','(width .5)'));
 const b=board(pairFp('J',['N'])+seg('new').replace('(end 1 0)','(end 4 0)')+seg('wide').replace('(start 0 0)','(start 4 0)').replace('(end 1 0)','(end 10 0)').replace('(width .2)','(width .5)'));
 const l=ledger({also_change:{nets:['N'],reason:'test'}});l.scope!.nets=['N'];l.scope!.repair_widths={N:{width:.5,minimum:.2}};l.scope!.neck_allowance_mm=50;
 expect(checkEditContract(a,b,l).violations.some(v=>v.kind==='width')).toBe(true);
});
import { projectPairs } from '../src/native-pairs';
test('broad class assignment and unconditioned rules do not declare pair intent',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'pair-intent-'));
 try {
  await writeFile(join(dir,'board.kicad_pro'),JSON.stringify({net_settings:{classes:[{name:'HighCurrent',diff_pair_width:.2,diff_pair_gap:.2}],netclass_patterns:[{pattern:'X_*',netclass:'HighCurrent'}]}}));
  await writeFile(join(dir,'board.kicad_dru'),'(version 1) (rule "generic" (constraint diff_pair_gap (min .2)))');
  expect((await projectPairs(dir,{nets:['X_P','X_N']}, [], 'board', undefined, {strictIntent:true}))[0]?.source).toBe('identified by name');
 } finally {await rm(dir,{recursive:true,force:true});}
});
import { widthViolations } from '../src/edit/repair-width';
test('two existing vias cannot authorize a mostly narrow repair',()=>{
 const vias=[0,1.7].map(x=>`(via (at ${x} 0) (size .2) (drill .1) (layers "F.Cu" "B.Cu") (net "N"))`).join('');
 const added=seg('thin').replace('(end 1 0)','(end 1.6 0)')+seg('wide').replace('(start 0 0)','(start 1.6 0)').replace('(end 1 0)','(end 1.7 0)').replace('(width .2)','(width .5)');
 expect(widthViolations(board(vias),board(vias+added),{N:{width:.5,minimum:.2}},.9)).toHaveLength(1);
});
test('footprint copper coordinates use native precision without hiding larger edits',()=>{
 const a=board(fp('(fp_poly (pts (xy 0 0) (xy 1 0) (xy 1 1)) (layer "F.Cu") (width .1))'));
 expect(checkEditContract(a,a.replace('(xy 1 1)','(xy 1.000002 1)'),ledger()).pass).toBe(true);
 expect(checkEditContract(a,a.replace('(xy 1 1)','(xy 1.000003 1)'),ledger()).pass).toBe(false);
});
test('routing retains native defaults while edits opt into strict native intent',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'pair-intent-modes-'));
 const board={nets:['X_P','X_N']};
 const strict=()=>projectPairs(dir,board,[],'board',undefined,{strictIntent:true});
 try {
  for(const name of ['HighCurrent','XPairStem']){
   await writeFile(join(dir,'board.kicad_pro'),JSON.stringify({net_settings:{classes:[{name,diff_pair_width:.3,diff_pair_gap:.2}],netclass_patterns:[{pattern:'X_*',netclass:name}]}}));
   expect((await projectPairs(dir,board))[0]).toMatchObject({source:'native netclass',widthMm:.3,gapMm:.2});
   expect((await strict())[0]).toEqual({p:'X_P',n:'X_N',source:'identified by name'});
  }
  const editBoard = `(kicad_pcb ${pairFp('J',['X_P','X_N'])}${pairFp('U',['X_P','X_N'])})`;
  const req = {acceptance:{net_classes:{classes:{}}}};
  expect((await loadEditPairs(dir,editBoard,req as never))[0]?.source).toBe('name and topology');
  await writeFile(join(dir,'board.kicad_pro'),'{}');
  await writeFile(join(dir,'board.kicad_dru'),'(version 1) (rule "generic" (constraint diff_pair_gap (min .2)))');
  expect((await projectPairs(dir,board))[0]?.source).toBe('native diff-pair rule');
  expect((await strict())[0]?.source).toBe('identified by name');
  await writeFile(join(dir,'board.kicad_dru'),`(version 1) (rule "targeted" (condition "A.NetName == 'X_*'") (constraint diff_pair_gap (min .2)))`);
  expect((await strict())[0]?.source).toBe('native diff-pair rule');
  await writeFile(join(dir,'board.kicad_pro'),JSON.stringify({net_settings:{classes:[{name:'Diff Pair',diff_pair_width:.3,diff_pair_gap:.2}],netclass_patterns:[{pattern:'X_*',netclass:'Diff Pair'}]}}));
  expect((await strict())[0]).toMatchObject({source:'native netclass',widthMm:.3,gapMm:.2});
 }finally{await rm(dir,{recursive:true,force:true});}
});
