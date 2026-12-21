import { expect, test } from "bun:test";
import { traceNets, traceLines } from "../src/v2/schematic-paths";
import { previewInsertions } from "../src/v2/mating";
import { mkdtemp, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const xml = `<export><components><comp ref="J1"><value>port</value><footprint>Demo:port</footprint></comp>
<comp ref="R2"><value>4k7</value></comp><comp ref="FB2"><value>bead</value></comp>
<comp ref="R3"><value>0R</value><property name="dnp"/></comp></components>
<nets><net name="/alert"><node ref="J1" pin="1"/><node ref="R2" pin="1"/><node ref="R3" pin="1"/></net>
<net name="filtered"><node ref="R2" pin="2"/><node ref="FB2" pin="1"/></net>
<net name="VDD"><node ref="FB2" pin="2"/></net>
<net name="unfitted"><node ref="R3" pin="2"/></net></nets></export>`;

test("trace shows the pull-up and filter in sequence without assuming bias or traversing DNP", () => {
  const q = { pin: "J1.1", targetNet: "VDD", maxHops: 3 };
  const rows = traceNets(xml, [
    q,
    { ...q, targetNet: "/alert" },
    { ...q, maxHops: 1 },
    { ...q, targetNet: "unfitted" },
    { ...q, pin: "X1.7" },
  ]);
  expect(rows.map((r) => r.status)).toEqual([
    "passive-path",
    "direct",
    "unknown",
    "unknown",
    "unknown",
  ]);
  expect(traceLines(rows)[1]).toContain("R2 (4k7) → filtered FB2 (bead) → VDD");
});

test("preview of a missing footprint maps pins and reports the introduced overlap without writing the board", async () => {
  const dir = await mkdtemp(join(tmpdir(), "preview-"));
  try {
    const box =
      '(fp_rect (start -2 -2) (end 2 2) (stroke (width 0.05) (type default)) (fill none) (layer "F.CrtYd"))';
    const pcb = `(kicad_pcb (footprint "x" (layer "F.Cu") (at 10 10) (property "Reference" "U1") ${box}))`;
    await writeFile(
      join(dir, "port.kicad_mod"),
      `(footprint "port" (layer "F.Cu") ${box} (pad "1" smd rect (at 1 0) (size 1 1) (layers "F.Cu")))`,
    );
    const q = {
      ref: "J1",
      libraryFile: "port.kicad_mod",
      x: 10,
      y: 10,
      rotation: 90,
      side: "F" as const,
    };
    const result = await previewInsertions(dir, pcb, xml, [q]);
    expect(result.placements[0]?.pads).toEqual([{ pad: "1", net: "/alert", x: 10, y: 9 }]);
    const pose = { x: 10, y: 9, toleranceMm: 0.01, side: "F.Cu" as const };
    const pinChecks = [{ pad: "J1.1", net: "/alert", position: pose }];
    for (const rotation of [90, 270]) {
      const preview = await previewInsertions(dir, pcb, xml, [{ ...q, rotation, pinChecks }]);
      expect(preview.checks[0]?.status).toBe(rotation === 90 ? "match" : "mismatch");
    }
    expect(result.overlaps).toHaveLength(1);
    expect((await previewInsertions(dir, pcb, xml, [{ ...q, side: "B" }])).overlaps).toHaveLength(
      0,
    );
    await expect(previewInsertions(dir, pcb, xml, [q, q])).rejects.toThrow("missing schematic");
    await expect(
      previewInsertions(dir, pcb, xml, [{ ...q, libraryFile: "../port.kicad_mod" }]),
    ).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["port.kicad_mod"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
