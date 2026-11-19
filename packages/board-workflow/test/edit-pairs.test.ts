import { expect, test } from "bun:test";
import { identifyEditPairs, measureEditPair, pairRegressions, pairScope } from "../src/edit/pairs";
const track = (net: string, y: number, end = 20) =>
  `(segment (start 0 ${y}) (end ${end} ${y}) (width 0.2) (layer "F.Cu") (net "${net}"))`;
const board = (gap = 0.4) =>
  `(kicad_pcb ${track("X_P", 0)} ${track("X_N", gap)} ${[0, 20].map((x, i) => `(footprint "x" (at ${x} 0) (property "Reference" "J${i}") (pad "1" smd rect (at 0 0) (size .2 .2) (layers "F.Cu") (net "X_P")) (pad "2" smd rect (at 0 ${gap}) (size .2 .2) (layers "F.Cu") (net "X_N")))`).join("")})`;
test("names alone are not pair evidence", () =>
  expect(identifyEditPairs(`(kicad_pcb ${track("X_P", 0)} ${track("X_N", 5)})`)).toEqual([]));
test("pre-edit coupled copper supplies dimensions and scope closes", () => {
  const ps = identifyEditPairs(board());
  expect(ps).toHaveLength(1);
  expect(ps[0]).toMatchObject({ source: "name and topology", w: 0.2, gap: 0.2 });
  expect(pairScope(["X_N"], ps)).toEqual(["X_N", "X_P"]);
});
test("every degradation fails even inherited excess; baseline stays pre-edit", () => {
  const p = identifyEditPairs(board())[0]!;
  const a = measureEditPair(board(), p);
  expect(pairRegressions(a, { ...a, skew: a.skew + 0.2 })).toContain("skew");
  expect(pairRegressions(a, { ...a, imbalance: a.imbalance + 1 })).toContain("via imbalance");
  expect(pairRegressions(a, { ...a, coupled: a.coupled - 0.1 })).toContain("coupled share");
  expect(pairRegressions({ ...a, imbalance: 3 }, { ...a, imbalance: 3 })).toEqual([]);
});

import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEditPairs, pairRoutingOverlay } from "../src/edit/pairs";
import { recordEditScope, checkEditContract, editWideningMessage } from "../src/edit/contract";
import { parsePlan } from "../src/edit/plan";
import { projectPairs } from "../src/native-pairs";
const req: any = { acceptance: { net_classes: { classes: {} } } };
const pads = (net: string, y: number) =>
  [0, 20]
    .map(
      (x) =>
        `(footprint "x" (layer "F.Cu") (at ${x} ${y}) (property "Reference" "${net}${x}") (pad "1" smd circle (at 0 0) (size .2 .2) (layers "F.Cu") (net "${net}")))`,
    )
    .join("");
const complete = () => board();
const ledger: any = {
  plan: { id: "pair" },
  applied: { swaps: [], adds: [], net_changes: [], symbols: 0, before: { A1_connectivity: true } },
  impact: {},
};
test("requirements identify pairs even without measured coupled copper", () => {
  const q = structuredClone(req);
  q.acceptance.net_classes.classes.A = {
    pairs: [["X_P", "X_N"]],
    diff_pair_width: 0.2,
    diff_pair_gap: 0.2,
  };
  expect(identifyEditPairs(board(5), q)[0]?.source).toBe("requirements");
  expect(identifyEditPairs(board(5), q)[0]?.dimensions).toBe("requirements");
});
test("native class and rule reuse the shared detector, sidecar stem works", async () => {
  const dir = await mkdtemp(join(tmpdir(), "edit-pair-native-"));
  try {
    await writeFile(
      join(dir, "custom.kicad_pro"),
      JSON.stringify({
        net_settings: {
          classes: [{ name: "diff", diff_pair_width: 0.2, diff_pair_gap: 0.2 }],
          netclass_patterns: [{ pattern: "X_*", netclass: "diff" }],
        },
      }),
    );
    expect((await projectPairs(dir, { nets: ["X_P", "X_N"] }, [], "custom"))[0]?.source).toBe(
      "native netclass",
    );
    await writeFile(join(dir, "custom.kicad_pro"), "{}");
    await writeFile(
      join(dir, "custom.kicad_dru"),
      `(version 1) (rule "pairs" (condition "A.NetName == 'X_*'") (constraint diff_pair_gap (min .2)))`,
    );
    expect((await loadEditPairs(dir, board(), req, "custom"))[0]?.source).toBe(
      "native diff-pair rule",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("overlay leaves requirements and serialized adoption inputs untouched", () => {
  const original = JSON.stringify(req),
    ps = identifyEditPairs(board()),
    overlay = pairRoutingOverlay(req, ps);
  expect(Object.values(overlay.acceptance.net_classes.classes)).toHaveLength(1);
  expect(JSON.stringify(req)).toBe(original);
  expect(JSON.stringify(ps)).toContain("pre-edit copper");
});
test("scope records the actually cut half separately", () => {
  const before = complete(),
    cut = before.replace(track("X_P", 0), "");
  const s = recordEditScope(before, cut, ledger);
  expect(s.changed_nets).toEqual(["X_P"]);
  expect(s.nets).toEqual(["X_N", "X_P"]);
  expect(s.pairs?.[0]?.baseline.skew).toBe(0);
});
test("pair contract uses complete source even if intermediate lost all copper", () => {
  const before = complete();

  const scope = recordEditScope(before, "(kicad_pcb)", ledger);
  const after = before.replace(track("X_N", 0.4), track("X_N", 0.4, 22));
  const result = checkEditContract(before, after, { ...ledger, scope });
  expect(result.violations.some((v) => v.kind === "pair" && v.detail.includes("skew"))).toBe(true);
  expect(
    result.violations.some((v) => v.kind === "pair" && v.detail.includes("allow_pair_change")),
  ).toBe(true);
  const allowed = checkEditContract(before, after, {
    ...ledger,
    scope,
    plan: {
      id: "pair",
      allow_pair_change: { pairs: [["X_P", "X_N"]], reason: "approved timing change" },
    },
  });
  expect(allowed.violations.some((v) => v.kind === "pair")).toBe(false);
  expect(editWideningMessage(allowed)).toContain("approved timing change");
  expect(allowed.pair_changes?.pairs[0]?.before.skew).toBe(0);
});
test("an incomplete pre-edit route is not a baseline", () => {
  const before = complete().replace(track("X_N", 0.4), track("X_N", 0.4, 10));

  expect(
    checkEditContract(before, complete(), {
      ...ledger,
      scope: recordEditScope(before, before, ledger),
    }).violations.filter((v) => v.kind === "pair"),
  ).toEqual([]);
});
for (const a of [
  { pairs: [["X_P", "X_N"]], reason: "" },
  { pairs: [["X_*", "X_N"]], reason: "x" },
  { pairs: [["X_P"]], reason: "x" },
  { pairs: [["X_P", "X_P"]], reason: "x" },
])
  test("invalid exact-pair exception " + JSON.stringify(a), () =>
    expect(() => parsePlan({ id: "p", allow_pair_change: a })).toThrow(),
  );
test("power rail lookalikes are rejected even with parallel copper", () =>
  expect(identifyEditPairs(board().replaceAll("X_P", "BAT_P").replaceAll("X_N", "BAT_N"))).toEqual(
    [],
  ));
for (const [name, modify] of [
  [
    "via imbalance",
    (s: string) =>
      s.slice(0, -1) + '(via (at 1 0) (size .5) (drill .2) (layers "F.Cu" "B.Cu") (net "X_P")))',
  ],
  ["coupled share", (s: string) => s.replace(track("X_N", 0.4), track("X_N", 5))],
] as const)
  test("contract pair " + name, () => {
    const before = complete(),
      scope = recordEditScope(before, before, ledger),
      result = checkEditContract(before, modify(before), { ...ledger, scope });
    expect(result.violations.some((v) => v.kind === "pair" && v.detail.includes(name))).toBe(true);
  });
test("an exception for another exact pair does not authorize this pair", () => {
  const before = complete(),
    scope = recordEditScope(before, before, ledger),
    after = before.replace(track("X_N", 0.4), track("X_N", 0.4, 22));
  expect(
    checkEditContract(before, after, {
      ...ledger,
      scope,
      plan: { id: "pair", allow_pair_change: { pairs: [["OTHER_P", "OTHER_N"]], reason: "x" } },
    }).violations.some((v) => v.kind === "pair"),
  ).toBe(true);
});
test("circular arcs contribute their curved length", () => {
  const text =
    '(kicad_pcb (arc (start 0 0) (mid 5 5) (end 10 0) (width .2) (layer "F.Cu") (net "X_P")))';
  const spec = { p: "X_P", n: "X_N", w: 0.2, gap: 0.2, neck_w: 0.2, reach: 0.5, class: "arc" };
  expect(measureEditPair(text, spec).p).toBeCloseTo(Math.PI * 5, 1);
});
test("a declared class with multiple pairs keeps every member and its own measured width",()=>{
 const text=board().slice(0,-1)+board().replaceAll("X_P", "Y_P").replaceAll("X_N", "Y_N").replaceAll("width 0.2", "width 0.3").replace("(kicad_pcb", "");
 const r:any={acceptance:{net_classes:{classes:{D:{pairs:[["X_P", "X_N"],["Y_P", "Y_N"],
            ],diff_pair_width: 0.2,diff_pair_gap: 0.2,layers:["F.Cu"],router_rules:{clearance: 0.18},
          },
        },
      },
    },
  };
 const pairs=identifyEditPairs(text,r);expect(pairs).toHaveLength(2);const overlay=pairRoutingOverlay(r,pairs);expect(overlay.acceptance.net_classes.classes[pairs[0]!.class]?.diff_pair_width).toBe(0.2);expect(overlay.acceptance.net_classes.classes[pairs[1]!.class]?.diff_pair_width).toBe(0.3);expect((overlay.acceptance.net_classes.classes[pairs[1]!.class] as unknown as
        | {router_rules?:unknown}|undefined)?.router_rules,
  ).toEqual({clearance: 0.18});
});
test("rule dimensions respect both member minima even when no coupled copper exists",()=>{
 const req:any={acceptance:{net_classes:{classes:{D:{pairs:[["X_P", "X_N"]],diff_pair_width: 0.2,diff_pair_gap: 0.2}},
      },
    },
  };
 const text=board(5).replaceAll("width 0.2", "width 0.3");const pair=identifyEditPairs(text,req)[0]!;expect(pair.w).toBe(0.3);const ledger:any={plan:{id: "x" },impact:{},applied:{swaps:[],adds:[],net_changes:[]},
  };
 const scope=recordEditScope(text,text,ledger,[pair]);expect(scope.repair_widths?.X_P?.width).toBe(pair.w);expect(scope.repair_widths?.X_N?.width).toBe(pair.w);
});
