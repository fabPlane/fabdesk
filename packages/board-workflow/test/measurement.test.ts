import { expect, test } from "bun:test";
import { compareMeasurement, measurementCounts } from "../src/measurement";
const item = (id: string) => ({
  type: "clearance",
  severity: "error",
  items: [{ uuid: id, pos: { x: 1, y: 2 } }],
});
test("KiCad identities distinguish new errors from existing errors", () => {
  const before = { violations: [item("old")] };
  const after = { violations: [item("old"), item("new")] };
  const c = compareMeasurement(before, after);
  expect(c.errors.added).toHaveLength(1);
  expect(c.errors.present).toHaveLength(1);
  expect(compareMeasurement(after, before).errors.gone).toHaveLength(1);
  expect(measurementCounts(after).errors).toBe(2);
});
test("distinct parity messages on the same footprint remain present before", () => {
  const a = { ...item("same"), description: "footprint mismatch" };
  const b = { ...a, description: "DNP mismatch" };
  const d = { schematic_parity: [a, b] };
  const c = compareMeasurement(d, d);
  expect(c.parity.uncertain).toHaveLength(0);
  expect(c.parity.present).toHaveLength(2);
});

test("history-point bytes provide before evidence without requirements", async () => {
  const { mkdtemp, mkdir, writeFile, rm, readFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const { runMeasurement } = await import("../src/measurement");
  const dir = await mkdtemp(join(tmpdir(), "native-history-"));
  try {
    const saved = "(kicad_pcb (version 20260101))",
      current = saved + "\n; current";
    await writeFile(join(dir, "board.kicad_pcb"), current);
    await mkdir(join(dir, ".fabdesk/board-history"), { recursive: true });
    await writeFile(
      join(dir, ".fabdesk/board-history/point.json"),
      JSON.stringify({
        path: "board.kicad_pcb",
        date: "2026-11-20T00:00:00Z",
        kicadPcb: saved,
        sha256: createHash("sha256").update(saved).digest("hex"),
        kicad: { errors: 0, warnings: 0, unconnected: 0 },
      }),
    );
    const m = await runMeasurement(dir, {
      drc: async ({ board }) => ({
        unconnected_items:[],schematic_parity:[],
        violations: (await readFile(board, "utf8")).includes("current") ? [item("new")] : [],
      }),
    });
    expect(m.counts.errors).toBe(1);
    expect(m.comparison.errors.added).toHaveLength(1);
    expect(m.before.violations).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the saved board is compared with its oldest record, not with its own latest save", async () => {
  const { mkdtemp, mkdir, writeFile, rm, readFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const { runMeasurement, measurementLines } = await import("../src/measurement");
  const dir = await mkdtemp(join(tmpdir(), "native-oldest-"));
  const drc = async ({ board }: { board: string }) => ({
    unconnected_items: [], schematic_parity: [],
    violations: (await readFile(board, "utf8")).includes("edited") ? [item("dangling")] : [],
  });
  const point = (name: string, date: string, pcb: string) =>
    writeFile(join(dir, ".fabdesk/board-history", name), JSON.stringify({
      path: "board.kicad_pcb", date, kicadPcb: pcb, sha256: createHash("sha256").update(pcb).digest("hex"),
    }));
  try {
    const original = "(kicad_pcb (version 20260101))", edited = original + "\n; edited";
    await mkdir(join(dir, ".fabdesk/board-history"), { recursive: true });
    // first seen: the board as the user brought it
    await writeFile(join(dir, "board.kicad_pcb"), original);
    const first = await runMeasurement(dir, { drc });
    expect(first.counts.errors).toBe(0);
    // an edit is saved: history keeps the original and the save, the saved board is the edited one
    await point("a.json", "2099-01-01T00:00:00Z", original);
    await writeFile(join(dir, "board.kicad_pcb"), edited);
    await point("b.json", "2099-01-02T00:00:00Z", edited);
    const m = await runMeasurement(dir, { drc });
    expect(m.comparison.errors.added).toHaveLength(1);
    expect(m.comparison.errors.present).toHaveLength(0);
    expect(m.beforeAt).toBe(first.at);
    expect(measurementLines(m)[0]).toContain(`before (board as of ${first.at})`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("without an earlier measurement, the oldest saved history point is before", async () => {
  const { mkdtemp, mkdir, writeFile, rm, readFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const { runMeasurement } = await import("../src/measurement");
  const dir = await mkdtemp(join(tmpdir(), "native-oldest-point-"));
  try {
    const original = "(kicad_pcb (version 20260101))", edited = original + "\n; edited";
    await mkdir(join(dir, ".fabdesk/board-history"), { recursive: true });
    for (const [n, date, pcb] of [["new.json", "2026-11-20T02:00:00Z", edited], ["old.json", "2026-11-20T01:00:00Z", original]] as const)
      await writeFile(join(dir, ".fabdesk/board-history", n), JSON.stringify({ path: "board.kicad_pcb", date, kicadPcb: pcb, sha256: createHash("sha256").update(pcb).digest("hex") }));
    await writeFile(join(dir, "board.kicad_pcb"), edited);
    const m = await runMeasurement(dir, {
      drc: async ({ board }) => ({ unconnected_items: [], schematic_parity: [], violations: (await readFile(board, "utf8")).includes("edited") ? [item("dangling")] : [] }),
    });
    expect(m.comparison.errors.added).toHaveLength(1);
    expect(m.beforeAt).toBe("2026-11-20T01:00:00Z");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
