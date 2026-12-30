import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  analyzeKicad10Compat,
  fingerprintKicadFiles,
  formatKicad10CompatText,
  KICAD10_PCB_FORMAT,
  type KicadSourceFile,
} from "../src/kicad10-compat";

const nightly = `(kicad_pcb (version 20260831) (generator "pcbnew")
(general (thickness 1.6)) (paper "A4")
(layers (0 "F.Cu" signal) (31 "B.Cu" signal) (34 "B.Paste" user) (35 "F.Paste" user) (36 "B.SilkS" user) (37 "F.SilkS" user) (38 "B.Mask" user) (39 "F.Mask" user) (44 "Edge.Cuts" user))
(setup (pad_to_mask_clearance 0) )
(gr_rect (start 0 0) (end 60 40) (stroke (width .05) (type default)) (fill none) (layer "Edge.Cuts"))
(footprint "Test:U6" (layer "F.Cu") (transform (translate 10 10)(rotate 90)(scale 1 1)) (property "Reference" "U6" (at 0 0) (layer "F.SilkS") (effects (font (size 1 1)(thickness .15))))  (pad "1" smd rect (at 2 0 90) (size .67 .3) (layers "F.Cu" "F.Paste" "F.Mask") ))
(gr_line (start 0 0)(end 1 0)(stroke (width .05)(type default))(layer "Edge.Cuts")(custom_property "provenance" "quoted \\"label\\" and (parentheses)"))
)
`;

const kicad10Board = `(kicad_pcb (version ${KICAD10_PCB_FORMAT}) (generator "pcbnew")
(generator_version "10.0")
(general (thickness 1.6))
(layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
(gr_rect (start 0 0) (end 20 10) (stroke (width 0.05) (type default)) (fill none) (layer "Edge.Cuts"))
(footprint "R:0402" (layer "F.Cu") (at 5 5 0)
  (pad "1" smd rect (at -0.5 0) (size 0.5 0.6) (layers "F.Cu" "F.Paste" "F.Mask"))
)
)
`;

function files(...items: KicadSourceFile[]): KicadSourceFile[] {
  return items;
}

describe("KiCad 10 compatibility report", () => {
  test("a KiCad 10 board is kept and exportable", async () => {
    const { report, converted } = await analyzeKicad10Compat(
      files({ path: "board.kicad_pcb", text: kicad10Board }),
    );
    expect(report.newerFormat).toBe(false);
    expect(report.canExport).toBe(true);
    expect(converted[0]?.text).toBe(kicad10Board);
    expect(formatKicad10CompatText(report)).toContain(
      "already within the KiCad 10 format",
    );
  });

  test("nightly metadata converts transform, clamps version, and drops custom_property", async () => {
    const { report, converted } = await analyzeKicad10Compat(
      files({ path: "board.kicad_pcb", text: nightly }),
    );
    expect(report.newerFormat).toBe(true);
    expect(report.canExport).toBe(true);
    const text = converted[0]?.text ?? "";
    expect(text).toContain(`(version ${KICAD10_PCB_FORMAT})`);
    expect(text).toContain("(at 10 10 90)");
    expect(text).not.toContain("(transform");
    expect(text).not.toContain("custom_property");
    expect(nightly).toContain("(transform");
  });

  test("a newer board that only bumps format keeps existing KiCad constructs", async () => {
    const pcb = `(kicad_pcb (version 20260831) (generator "pcbnew")
(setup (pad_to_mask_clearance 0) (allow_soldermask_bridges_in_footprints no) (duplicate_pad_numbers_are_jumpers no))
(net 1 "GND")
(pcbplotparams (pdf_metadata yes) (pdf_single_document no) (dxfusepcbnewfont yes) (sketchpadsonfab no) (sketchdnponfab no) (hidednponfab no) (crossoutdnponfab no) (plot_black_and_white no) (covering none) (plugging none) (capping none) (filling solid) (parentheses no) (pngantialias yes) (pngdpi 600))
(zone (net 1) (net_name "GND") (layer "F.Cu") (hatch edge 0.5) (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10) (xy 0 10))))
)
`;
    const { report } = await analyzeKicad10Compat(
      files({ path: "board.kicad_pcb", text: pcb }),
    );
    expect(report.canExport).toBe(true);
    expect(report.findings.some((item) => item.kind.startsWith("unknown:"))).toBe(
      false,
    );
  });

  test("a bumped-version mini-two-layer board stays exportable", async () => {
    const original = await readFile(
      join(import.meta.dir, "fixtures/mini-two-layer.kicad_pcb"),
      "utf8",
    );
    const bumped = original.replace(/\(version\s+\d+\)/, "(version 20260831)");
    const { report } = await analyzeKicad10Compat(
      files({ path: "board.kicad_pcb", text: bumped }),
    );
    expect(report.canExport).toBe(true);
    expect(report.findings.some((item) => item.kind.startsWith("unknown:"))).toBe(
      false,
    );
  });

  test("a newer board with a standard 3D model stays exportable", async () => {
    const pcb = `(kicad_pcb (version 20260831) (generator "pcbnew")
(footprint "R:0402" (layer "F.Cu") (at 5 5 0)
  (model "\${KICAD10_3DMODEL_DIR}/R.wrl"
    (offset (xyz 0 0 0))
    (scale (xyz 1 1 1))
    (rotate (xyz 0 0 0))
  )
  (pad "1" smd rect (at 0 0) (size 0.5 0.6) (layers "F.Cu"))
)
)
`;
    const { report, converted } = await analyzeKicad10Compat(
      files({ path: "board.kicad_pcb", text: pcb }),
    );
    expect(report.canExport).toBe(true);
    expect(report.findings.some((item) => item.kind.startsWith("unknown:"))).toBe(
      false,
    );
    expect(converted[0]?.text).toContain("(xyz 0 0 0)");
    expect(converted[0]?.text).toContain("(xyz 1 1 1)");
  });

  test("an unknown structural token on a newer file blocks export", async () => {
    const { report } = await analyzeKicad10Compat(
      files({
        path: "board.kicad_pcb",
        text: `(kicad_pcb (version 20260831) (generator "pcbnew") (future_widget (enabled yes)))\n`,
      }),
    );
    expect(report.canExport).toBe(false);
    expect(
      report.findings.some((item) => item.kind === "unknown:future_widget"),
    ).toBe(true);
  });

  test("a scaled footprint transform blocks export", async () => {
    const { report } = await analyzeKicad10Compat(
      files({
        path: "board.kicad_pcb",
        text: `(kicad_pcb (version 20260831) (generator "pcbnew")
(footprint "R:0402" (layer "F.Cu") (transform (translate 10 10)(rotate 0)(scale 2 2))))
`,
      }),
    );
    expect(report.canExport).toBe(false);
    expect(report.findings.some((item) => item.kind === "transform_scale")).toBe(true);
  });

  test("empty input blocks export", async () => {
    const { report, converted } = await analyzeKicad10Compat([]);
    expect(report.canExport).toBe(false);
    expect(converted).toEqual([]);
    expect(report.findings.some((item) => item.kind === "empty")).toBe(true);
  });

  test("fingerprint changes when a source file changes", async () => {
    const before = files({ path: "board.kicad_pcb", text: kicad10Board });
    const after = files({ path: "board.kicad_pcb", text: kicad10Board + "\n" });
    expect(await fingerprintKicadFiles(before)).not.toBe(
      await fingerprintKicadFiles(after),
    );
  });
});
