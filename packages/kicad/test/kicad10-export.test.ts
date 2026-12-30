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
