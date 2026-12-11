import { expect, test } from "bun:test";
import { identifyEditPairs } from "../src/edit/pairs";
import { recordRepairWidths, widthViolations } from "../src/edit/repair-width";
import { recordEditScope } from "../src/edit/measurements";
import { boardDigest } from "../src/edit/native-cleanup";
import { planMoves } from "../src/edit/move";
import { BOARD } from "./edit-fixture";
const tr = (net: string, w: number, a = 0, b = 10, y = 0, layer = "F.Cu") =>
  `(segment (start ${a} ${y}) (end ${b} ${y}) (width ${w}) (layer "${layer}") (net "${net}"))`;
const pad = (net: string, x = 0, y = 0, shape = "rect", size = ".3 1.5") =>
  `(pad "${net}" smd ${shape} (at ${x} ${y}) (size ${size}) (layers "F.Cu") (net "${net}"))`;
const fp = (ref: string, content: string, x = 0) =>
  `(footprint "x" (at ${x} 0) (property "Reference" "${ref}") ${content})`;
const bd = (s: string) => `(kicad_pcb ${s})`;
const topology =
  fp("J1", pad("X_P") + pad("X_N", 0, 0.4)) + fp("J2", pad("X_P") + pad("X_N", 0, 0.4), 20);
const pair = bd(topology + tr("X_P", 0.2, 0, 20) + tr("X_N", 0.2, 0, 20, 0.4));
test("width uses the whole trunk when a cut contains mostly neck or only escape; length-weighted main copper sets the floor", () => {
  for (const n of [0.3, 1.2]) {
    const before = bd(tr("N", 0.2, 0, n) + tr("N", 0.5, n, 50)),
      after = bd(tr("N", 0.5, n + 1, 50));
    const widths = recordRepairWidths(before, after, ["N"]);
    expect(widths.N?.width).toBe(0.5);
    expect(widthViolations(before, bd(tr("N", 0.2, 0, 30)), widths, 0.9)).toHaveLength(1);
  }
  expect(
    recordRepairWidths(bd(tr("N", 0.5, 0, 10) + tr("N", 0.2, 10, 60)), bd(tr("N", 0.2, 10, 60)), [
      "N",
    ]).N?.width,
  ).toBe(0.2);
  expect(
    recordRepairWidths(bd(tr("N", 0.2, 0, 10) + tr("N", 0.5, 10, 20)), bd(""), ["N"]).N?.width,
  ).toBe(0.5);
});
test("via chains and wide interruptions cannot turn eighteen mm of narrow copper into necks", () => {
  for (const wide of [false, true]) {
    let s = "";
    for (let i = 0; i < 20; i++) {
      const x = i * 1.3;
      s +=
        tr("N", 0.2, x, x + 0.9, 0, i % 2 ? "B.Cu" : "F.Cu") +
        `(via (at ${x} 0) (size .6) (layers "F.Cu" "B.Cu") (net "N"))`;
      if (wide) s += tr("N", 0.5, x + 0.9, x + 1.3);
    }
    expect(widthViolations(bd(""), bd(s), { N: { width: 0.5, minimum: 0.2 } }, 1)).toHaveLength(1);
  }
});
test("necks may enter elongated, custom and trapezoid pads, or a via annulus; old minimum still holds", () => {
  for (const shape of ["rect", "custom", "trapezoid"]) {
    const p = fp("U", pad("N", 0, 0, shape).replace("(size", "(options (anchor rect)) (size"));
    expect(
      widthViolations(
        bd(p),
        bd(p + tr("N", 0.2, 0, 0.4, 0.5)),
        { N: { width: 0.5, minimum: 0.2 } },
        0.9,
      ),
    ).toEqual([]);
  }
  const via = '(via (at 0 0) (size .6) (layers "F.Cu" "B.Cu") (net "N"))';
  expect(
    widthViolations(
      bd(via),
      bd(via + tr("N", 0.2, 0.1, 0.5) + tr("N", 0.5, 0.5, 10)),
      { N: { width: 0.5, minimum: 0.2 } },
      0.9,
    ),
  ).toEqual([]);
  expect(
    widthViolations(
      bd(""),
      bd(fp("U", pad("N")) + tr("N", 0.1, 0, 0.4)),
      { N: { width: 0.5, minimum: 0.2 } },
      0.9,
    ),
  ).toHaveLength(1);
});
test("pair identity uses endpoint topology without a parallel overlap threshold", () => {
  expect(
    identifyEditPairs(bd(topology + tr("X_P", 0.2, 0, 20) + tr("X_N", 0.2, 0, 20, 10))),
  ).toHaveLength(1);
  expect(identifyEditPairs(bd(fp("U", pad("EN")) + fp("J", pad("EP"))))).toEqual([]);
  for (const [p, n] of [
    ["VDD_P", "VDD_N"],
    ["V+", "V-"],
    ["VOUT+", "VOUT-"],
    ["3V3_P", "3V3_N"],
  ] as const)
    expect(identifyEditPairs(pair.replaceAll("X_P", p).replaceAll("X_N", n))).toEqual([]);
});
test("reversed declared order is one pair; unequal coupled widths have one routing width", () => {
  const req: any = {
    acceptance: {
      net_classes: {
        classes: { D: { pairs: [["X_N", "X_P"]], diff_pair_width: 0.2, diff_pair_gap: 0.2 } },
      },
    },
  };
  expect(identifyEditPairs(pair, req)).toHaveLength(1);
  const pairs = identifyEditPairs(
    pair.replace(tr("X_N", 0.2, 0, 20, 0.4), tr("X_N", 0.3, 0, 20, 0.4)),
  );
  expect(pairs[0]?.w).toBe(0.3);
});
test("arc-only topology is identified and measured", () => {
  const arc = (n: string, y: number) =>
    `(arc (start 0 ${y}) (mid 5 ${y + 5}) (end 10 ${y}) (width .2) (layer "F.Cu") (net "${n}"))`;
  const p = identifyEditPairs(bd(topology + arc("X_P", 0) + arc("X_N", 0.4)))[0];
  expect(p).toBeDefined();
  expect(p?.baseline.p).toBeCloseTo(Math.PI * 5, 1);
});
test("impact and apply keep the same surviving partner copper", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises"),
    { tmpdir } = await import("node:os"),
    { join } = await import("node:path");
  const { onboard } = await import("./native-fixture"),
    { loadEditEnv } = await import("../src/edit/env"),
    { impact } = await import("../src/edit/impact");
  const { PRO, SHEET } = await import("./edit-fixture");
  const dir = await mkdtemp(join(tmpdir(), "pair-preview-"));
  try {
    const before = BOARD.replace(
      /\)\s*$/,
      '(segment (start 80 80) (end 81 80) (width .2) (layer "F.Cu") (net "SIG2") (uuid "pair-survivor")))',
    );
    await writeFile(join(dir, "board.kicad_pcb"), before);
    await writeFile(join(dir, "board.kicad_pro"), PRO);
    await writeFile(join(dir, "board.kicad_sch"), SHEET);
    await onboard(dir, { name: "test" });
    const env = await loadEditEnv(dir);
    env.req.acceptance.net_classes.classes.TEST = {
      pairs: [["SIG", "SIG2"]],
      diff_pair_width: 0.2,
      diff_pair_gap: 0.2,
    };
    env.pairs = identifyEditPairs(before, env.req);
    const plan = {
      id: "preview",
      move: [{ ref: "R1", to: [24, 20, 0] as [number, number, number] }],
    };
    const applied = planMoves(before, () => false, plan.move, undefined, [["SIG", "SIG2"]], true);
    expect(applied.text).toContain("pair-survivor");
    expect(impact(plan, env).moves?.copper_removed).toBe(applied.led.copper_removed);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("pad cuts preserve surviving pair copper", async () => {
  const { cutPads } = await import("../src/edit/move");
  const text = BOARD.replace(
    /\)\s*$/,
    '(segment (start 80 80) (end 81 80) (width .2) (layer "F.Cu") (net "SIG2") (uuid "pair-survivor")))',
  );
  expect(cutPads(text, [["R1", "1"]], [["SIG", "SIG2"]], true).text).toContain("pair-survivor");
});
