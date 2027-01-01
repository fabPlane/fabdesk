import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeKicad10Compat } from "../src/kicad10-compat";
import {
  assertKicad10ReportFresh,
  collectKicadProjectFiles,
  Kicad10ReportStaleError,
  saveKicad10CompatReport,
  writeKicad10Export,
} from "../src/kicad10-export";

const NIGHTLY = join(import.meta.dir, "fixtures/stencil-nightly-metadata.kicad_pcb");

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "fabdesk-kicad10-"));
}

describe("KiCad 10 compatibility export", () => {
  test("writes a new folder each export and leaves original bytes untouched", async () => {
    const projectDir = await tempDir();
    const original = await readFile(NIGHTLY);
    const source = join(projectDir, "board.kicad_pcb");
    await writeFile(source, original);
    const files = await collectKicadProjectFiles(projectDir);
    expect(files.map((file) => file.path)).toEqual(["board.kicad_pcb"]);
    const { report, converted } = await analyzeKicad10Compat(files);
    expect(report.canExport).toBe(true);
    const first = await writeKicad10Export({
      projectDir,
      converted,
      report,
      stamp: "2026-01-01T00-00-00-000Z",
    });
    const second = await writeKicad10Export({
      projectDir,
      converted,
      report,
      stamp: "2026-01-01T00-00-01-000Z",
    });
    expect(first.outDir).not.toBe(second.outDir);
    expect(first.files).toContain("exports/kicad10/2026-01-01T00-00-00-000Z/COMPAT-REPORT.md");
    expect(second.files).toContain("exports/kicad10/2026-01-01T00-00-01-000Z/COMPAT-REPORT.md");
    expect(await readFile(source)).toEqual(original);
    expect(await Bun.file(join(first.outDir, "board.kicad_pcb")).text()).not.toContain("(transform");
    expect(await Bun.file(join(first.outDir, "COMPAT-REPORT.md")).text()).toContain(
      "KiCad 10 compatibility report",
    );
  });

  test("copies project-local 3D models into the export folder", async () => {
    const projectDir = await tempDir();
    const stepBytes =
      "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";
    const pcb = `(kicad_pcb (version 20260206) (generator "pcbnew")
(footprint "MECH:BOX" (layer "F.Cu") (at 0 0)
  (model "\${KIPRJMOD}/models/box.step"
    (offset (xyz 0 0 0))
    (scale (xyz 1 1 1))
    (rotate (xyz 0 0 0))
  )
)
)
`;
    await writeFile(join(projectDir, "board.kicad_pcb"), pcb);
    await mkdir(join(projectDir, "models"), { recursive: true });
    const originalStep = join(projectDir, "models", "box.step");
    await writeFile(originalStep, stepBytes);
    const files = await collectKicadProjectFiles(projectDir);
    expect(files.map((file) => file.path)).toEqual([
      "board.kicad_pcb",
      "models/box.step",
    ]);
    const { report, converted } = await analyzeKicad10Compat(files);
    expect(report.canExport).toBe(true);
    const stamp = "2026-01-02T00-00-00-000Z";
    const written = await writeKicad10Export({
      projectDir,
      converted,
      report,
      stamp,
    });
    const exported = join(projectDir, "exports", "kicad10", stamp, "models", "box.step");
    expect(written.files).toContain(`exports/kicad10/${stamp}/models/box.step`);
    expect(await readFile(exported, "utf8")).toBe(stepBytes);
    expect(await readFile(originalStep, "utf8")).toBe(stepBytes);
  });

  test("a stale report throws Kicad10ReportStaleError", async () => {
    const projectDir = await tempDir();
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "board.kicad_pcb"), "(kicad_pcb (version 20260206))\n");
    const { report } = await analyzeKicad10Compat(await collectKicadProjectFiles(projectDir));
    const stored = await saveKicad10CompatReport(
      projectDir,
      report,
      "11111111-1111-4111-8111-111111111111",
    );
    await writeFile(join(projectDir, "board.kicad_pcb"), "(kicad_pcb (version 20260206))\n\n");
    await expect(assertKicad10ReportFresh(projectDir, stored)).rejects.toBeInstanceOf(
      Kicad10ReportStaleError,
    );
  });
});
