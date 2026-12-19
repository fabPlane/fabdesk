import { expect, test } from "bun:test";
import { recordEditScope } from "../src/edit/measurements";
import { sameBoardDefinition, samePadDefinitions } from "../src/edit/meaning";
import { nativeCleanup, type NativeDrc } from "../src/edit/native-cleanup";
import { identifyEditPairs } from "../src/edit/pairs";
import { editPowerName } from "../src/edit/pairs";
import { parsePlan } from "../src/edit/plan";
import type { EditLedger } from "../src/edit/measurements";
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
for (const key of ["also_change", "allow_narrower", "allow_pair_change"] as const) {
  for (const reason of ["explain why this pair may change", "explain why these nets must change", "TODO", "TBD", "placeholder", "reason: owner asked", "because", "  TODO  "])
    test(`${key} preserves reason ${JSON.stringify(reason)}`, () => {
      const allowance = key === "allow_pair_change" ? { pairs: [["P", "N"]], reason } : { nets: ["N"], reason };
      expect(parsePlan({ id: "x", [key]: allowance })[key]?.reason).toBe(reason);
    });
  for (const reason of ["", "   ", undefined, null, 42, {}, []])
    test(`${key} rejects missing, empty or non-string reason ${JSON.stringify(reason)}`, () => {
      const allowance = key === "allow_pair_change" ? { pairs: [["P", "N"]], reason } : { nets: ["N"], reason };
      const field = key === "also_change" ? "nets: string[]" : key === "allow_narrower" ? "named nets" : "exact pairs";
      expect(() => parsePlan({ id: "x", [key]: allowance })).toThrow(`plan.${key} requires ${field} and a non-empty reason`);
    });
}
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
  expect(editPowerName("/VGA0/VIN1")).toBe(false);
  for (const n of ["MOTOR_A+", "VBAT+", "VCC_P", "LED+"]) expect(editPowerName(n)).toBe(true);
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
      dimensions: "requirements",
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
test('broad class assignment and unconditioned rules do not declare pair intent',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'pair-intent-'));
 try {
  await writeFile(join(dir,'board.kicad_pro'),JSON.stringify({net_settings:{classes:[{name:'HighCurrent',diff_pair_width:.2,diff_pair_gap:.2}],netclass_patterns:[{pattern:'X_*',netclass:'HighCurrent'}]}}));
  await writeFile(join(dir,'board.kicad_dru'),'(version 1) (rule "generic" (constraint diff_pair_gap (min .2)))');
  expect(identifyEditPairs(board(seg('old').replaceAll('\"N\"','\"X_P\"')), {acceptance:{net_classes:{classes:{}}}} as never)).toEqual([]);
 } finally {await rm(dir,{recursive:true,force:true});}
});
import { widthViolations } from '../src/edit/repair-width';
test('existing terminals provide one neck budget each',()=>{
 const vias=[0,1.7].map(x=>`(via (at ${x} 0) (size .2) (drill .1) (layers "F.Cu" "B.Cu") (net "N"))`).join('');
 const added=seg('thin').replace('(end 1 0)','(end 1.6 0)')+seg('wide').replace('(start 0 0)','(start 1.6 0)').replace('(end 1 0)','(end 1.7 0)').replace('(width .2)','(width .5)');
 expect(widthViolations(board(vias),board(vias+added),{N:{width:.5,minimum:.2}},.9)).toHaveLength(0);
});
