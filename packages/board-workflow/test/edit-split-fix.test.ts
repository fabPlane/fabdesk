import { expect, test } from "bun:test";
import { recordRepairWidths, widthViolations } from "../src/edit/repair-width";
import { nativeCleanup } from "../src/edit/native-cleanup";
import { identifyEditPairs, loadEditPairs } from "../src/edit/pairs";
import { POWER_CLASS } from "../src/onboard";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const board = (s: string) => `(kicad_pcb ${s})`;
const t = (w: number, a: number, b: number) =>
  `(segment (start ${a} 0) (end ${b} 0) (width ${w}) (layer "F.Cu") (net "N"))`;
for (const escape of [1.2, 1.6])
  test(`W1 ${escape}: escape does not set trunk floor`, () => {
    const before = board(t(0.2, 0, escape) + t(0.5, escape, escape + 1) + t(0.5, escape + 1, 40));
    const widths = recordRepairWidths(before, board(t(0.5, escape + 1, 40)), ["N"], 0.9);
    expect(widths.N?.width).toBe(0.5);
    expect(
      widthViolations(before, board(t(0.2, -20, escape + 1) + t(0.5, escape + 1, 40)), widths, 0.9),
    ).toHaveLength(1);
  });
test("F1: removed narrow branch has a bounded budget at its old width", () => {
  const before = board(t(0.3, 0, 5) + t(1, 5, 55)),
    applied = board(t(1, 5, 55));
  const widths = recordRepairWidths(before, applied, ["N"], 0.9);
  expect(widths.N?.width).toBe(1);
  expect(widthViolations(before, board(t(0.3, -5, 0) + t(1, 5, 55)), widths, 0.9)).toEqual([]);
  expect(widthViolations(before, board(t(0.2, -5, 0) + t(1, 5, 55)), widths, 0.9)).toHaveLength(1);
  expect(widthViolations(before, board(t(0.3, -10, 0) + t(1, 5, 55)), widths, 0.9)).toHaveLength(1);
});
test("cleanup does not retry a rejected singleton", async () => {
  const now = board(t(0.2, 0, 1).slice(0, -1) + '(uuid "live"))');
  let calls = 0;
  const r = await nativeCleanup(board(""), now, new Set(["N"]), {}, async (text) => {
    calls++;
    return text === now
      ? { violations: [{ type: "track_dangling", items: [{ uuid: "live" }] }] }
      : { unconnected_items: [{ items: [{ uuid: "new-open" }] }] };
  });
  expect(r.removed).toBe(0);
  expect(calls).toBe(2);
});
test("onboarding retains substring power classes", () => {
  for (const n of ["PowerNet", "hipower", "Battery", "BATT+", "BATT-"])
    expect(POWER_CLASS.test(n)).toBe(true);
});
test("native netclass cannot establish edit pair identity without topology", async () => {
  const dir = await mkdtemp(join(tmpdir(), "edit-native-identity-"));
  try {
    await writeFile(
      join(dir, "board.kicad_pro"),
      JSON.stringify({
        net_settings: {
          classes: [{ name: "Diff Pair", diff_pair_width: 0.2, diff_pair_gap: 0.2 }],
          netclass_patterns: [{ pattern: "X_*", netclass: "Diff Pair" }],
        },
      }),
    );
    const text = board(
      t(0.2, 0, 10).replace('"N"', '"X_P"') + t(0.2, 20, 30).replace('"N"', '"X_N"'),
    );
    expect(
      await loadEditPairs(dir, text, { acceptance: { net_classes: { classes: {} } } } as never),
    ).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
import { cleanupBoardFile } from "../src/edit/native-cleanup";
import { readFile } from "node:fs/promises";
test("file cleanup removes a newly dangling stub only with native evidence and restores failed probes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "native-file-"));
  const file = join(dir, "board.kicad_pcb");
  const now = board(t(0.2, 0, 1).slice(0, -1) + '(uuid "stub"))');
  try {
    await writeFile(file, now);
    const result = await cleanupBoardFile(board(""), now, new Set(["N"]), file, async (path) => ({
      violations: (await readFile(path, "utf8")).includes('"stub"')
        ? [{ type: "track_dangling", items: [{ uuid: "stub" }] }]
        : [],
    }));
    expect(result.removed).toBe(1);
    expect(await readFile(file, "utf8")).not.toContain('"stub"');
    await expect(
      cleanupBoardFile(board(""), now, new Set(["N"]), file, async () => {
        throw new Error("KiCad unavailable");
      }),
    ).rejects.toThrow("KiCad unavailable");
    expect(await readFile(file, "utf8")).toBe(now);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("E2: interior narrow copper cannot spend terminal neck allowance", () => {
  const pads = [0, 30]
    .map(
      (x, i) =>
        `(footprint "X" (at ${x} 0) (property "Reference" "J${i}") (pad "1" smd rect (at 0 0) (size .4 .4) (layers "F.Cu") (net "N")))`,
    )
    .join("");
  const before = board(pads + t(0.5, 0, 30));
  expect(
    widthViolations(
      before,
      board(pads + t(0.5, 0, 14) + t(0.2, 14, 15.8) + t(0.5, 15.8, 30)),
      { N: { width: 0.5, minimum: 0.2 } },
      0.9,
    ),
  ).toHaveLength(1);
});
import { spyOn } from "bun:test";
import * as boardReader from "../src/board";
test("pair candidates share one board parse including baseline measurements", () => {
  const text = board(
    Array.from({ length: 8 }, (_, i) =>
      [0, 1]
        .map(
          (j) =>
            `(footprint "X" (property "Reference" "J${i}_${j}") (pad "1" smd rect (at 0 0) (size .2 .2) (layers "F.Cu") (net "BUS${i}_P")) (pad "2" smd rect (at 0 1) (size .2 .2) (layers "F.Cu") (net "BUS${i}_N")))`,
        )
        .join(""),
    ).join(""),
  );
  const parse = spyOn(boardReader, "parseBoard");
  try {
    expect(identifyEditPairs(text)).toHaveLength(8);
    expect(parse).toHaveBeenCalledTimes(1);
  } finally {
    parse.mockRestore();
  }
});
test("edit supply tokens include CamelCase, battery and analog/power grounds", async () => {
  const { editPowerName } = await import("../src/edit/pairs");
  for (const name of ["PowerNet", "HighPower", "BATT+", "VBATT", "PGND", "AGND"])
    expect(editPowerName(name)).toBe(true);
  expect(editPowerName("/VGA0/VIN1")).toBe(false);
});
