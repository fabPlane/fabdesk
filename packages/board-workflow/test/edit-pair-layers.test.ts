import { test, expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boardPlan, type KrtPlan } from "../src/layout/plan";
import { identifyEditPairs, pairCopperLayers } from "../src/edit/pairs";
import { readRoutingKeep, adaptRoutingKeep } from "../src/edit/routing-keep";
import type { OperationInputs, OperationRules } from "../src/operation-input-types";
const acc = (classes: object = {}) =>
  ({
    stack_policy: { copper_layers: ["F.Cu", "In1.Cu", "B.Cu"], no_track_layers: [] },
    net_classes: { classes },
  }) as unknown as OperationRules;
const observed: KrtPlan = {
  stages: [
    {
      name: "pairs",
      tool: "route_diff",
      each_pair_class: true,
      args: [
        "--nets",
        "@pairs={class}",
        "--layers",
        "@pair-layers",
        "--layer-costs",
        "@pair-costs=20",
        "--track-width",
        "@pair-width",
        "--diff-pair-gap",
        "@pair-gap",
        "@pair-rules",
      ],
    },
  ],
};
const values = (args: string[], flag: string) => {
  const i = args.indexOf(flag);
  const out: string[] = [];
  if (i < 0) return out;
  for (let n = i + 1; n < args.length && !args[n]!.startsWith("--"); n++) out.push(args[n]!);
  return out;
};
test("observed generated pair stage defaults missing layers and costs to signal layers", () => {
  const a = boardPlan(
    observed,
    acc({ edit_pair_0: { pairs: [["X_P", "X_N"]], diff_pair_width: 0.2, diff_pair_gap: 0.15 } }),
  ).stages[0]!.args!;
  expect(values(a, "--layers")).toEqual(["F.Cu", "In1.Cu", "B.Cu"]);
  expect(values(a, "--layer-costs")).toEqual(["20", "1", "20"]);
});
test("all-pair macros and missing scalar macros never leave empty value flags", () => {
  const plan: KrtPlan = {
    stages: [
      {
        name: "legs",
        tool: "route",
        args: [
          "--layers",
          "@pair-layers-all",
          "--layer-costs",
          "@pair-costs-all=20",
          "--track-width",
          "@pair-width",
          "--diff-pair-gap",
          "@pair-gap",
          "@pair-rules-all",
        ],
      },
    ],
  };
  for (const classes of [{}, { D: { pairs: [["X_P", "X_N"]], layers: [] } }]) {
    const a = boardPlan(plan, acc(classes)).stages[0]!.args!;
    expect(values(a, "--layers")).toEqual(["F.Cu", "In1.Cu", "B.Cu"]);
    expect(values(a, "--layer-costs")).toHaveLength(3);
    expect(a).not.toContain("--track-width");
    expect(a).not.toContain("--diff-pair-gap");
    expect(a.some((v) => v.startsWith("@pair-") || v === "undefined")).toBe(false);
  }
});
const board = (layer: string) =>
  `(kicad_pcb (layers (0 "F.Cu" signal) (2 "In1.Cu" signal) (31 "B.Cu" signal)) ${["X_P", "X_N"].map((net, i) => `(segment (start 0 ${i * 0.4}) (end 20 ${i * 0.4}) (width .2) (layer "${layer}") (net "${net}"))`).join(" ")})`;
test("legacy edit layers come from immutable before, never the routed candidate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pair-layers-"));
  try {
    const req = {
      acceptance: acc({ D: { pairs: [["X_P", "X_N"]], diff_pair_width: 0.2, diff_pair_gap: 0.2 } }),
    } as OperationInputs;
    const pairs = identifyEditPairs(board("In1.Cu"), req);
    expect(pairs[0]).toHaveProperty("layers", ["In1.Cu"]);
    for (const p of pairs) delete (p as { layers?: string[] }).layers;
    await mkdir(join(dir, "before"));
    await writeFile(join(dir, "before", "board.kicad_pcb"), board("In1.Cu"));
    await writeFile(join(dir, "board.kicad_pcb"), board("B.Cu"));
    await writeFile(
      join(dir, "edit.json"),
      JSON.stringify({ plan: { id: "legacy" }, scope: { nets: ["X_P", "X_N"], pairs } }),
    );
    const keep = await readRoutingKeep(dir, "board"),
      adapted = adaptRoutingKeep(keep, "krt", req);
    expect(adapted.req.acceptance.net_classes.classes[pairs[0]!.class]?.layers).toEqual(["In1.Cu"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy edit without before copper falls back to the board signal layers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pair-layer-fallback-"));
  try {
    const req = { acceptance: acc() } as OperationInputs;
    await writeFile(
      join(dir, "edit.json"),
      JSON.stringify({
        plan: { id: "legacy" },
        scope: {
          nets: ["X_P", "X_N"],
          pairs: [{ p: "X_P", n: "X_N", class: "edit_pair_0", w: 0.2, gap: 0.15 }],
        },
      }),
    );
    const a = adaptRoutingKeep(await readRoutingKeep(dir, "board"), "krt", req);
    expect(a.req.acceptance.net_classes.classes.edit_pair_0?.layers).toEqual([
      "F.Cu",
      "In1.Cu",
      "B.Cu",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("pair layer/cost fallbacks also omit overrides when no signal layer exists", () => {
  const a = acc({ D: { pairs: [["X_P", "X_N"]] } });
  a.stack_policy!.no_track_layers = ["F.Cu", "In1.Cu", "B.Cu"];
  const args = boardPlan(observed, a).stages[0]!.args!;
  for (const flag of ["--track-width", "--diff-pair-gap"])
    expect(args).not.toContain(flag);
});

test("board layer macros omit empty value overrides too", () => {
  const a = acc();
  a.stack_policy!.no_track_layers = ["F.Cu", "In1.Cu", "B.Cu"];
  const args = boardPlan(
    {
      stages: [
        {
          name: "finish",
          tool: "route",
          args: ["--layers", "@layers", "--layer-costs", "@outer-costs=20,1"],
        },
      ],
    },
    a,
  ).stages[0]!.args!;
  // every copper layer is a no-track layer: no layer and no cost list is passed, rather than empty flags
  expect(args).toEqual([]);
});

test("original layers include arcs but not via-only plane spans", () => {
  const text = board("In1.Cu").replace(
    /\)$/,
    '(arc (start 0 0) (mid 1 1) (end 2 0) (width .2) (layer "B.Cu") (net "X_P")) (via (at 0 0) (size .5) (drill .2) (layers "F.Cu" "B.Cu") (net "X_P")))',
  );
  expect(pairCopperLayers(text, { p: "X_P", n: "X_N" })).toEqual(["In1.Cu", "B.Cu"]);
});
