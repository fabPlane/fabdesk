import { test, expect } from "bun:test";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { withCheckLibraries, checkLibraryRow } from "../src/check-libraries";
import { parseLibraryTable } from "../src/library-tables";

test("KiCad uses the installed bundle on a disposable project and leaves custom libraries and saved inputs untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "check-lib-test-"));
  const fp = process.env["KICAD_FOOTPRINT_DIR"],
    sym = process.env["KICAD_SYMBOL_DIR"];
  try {
    const root = join(dir, "new bundle");
    process.env["KICAD_FOOTPRINT_DIR"] = root;
    process.env["KICAD_SYMBOL_DIR"] = root;
    await mkdir(join(root, "LED_THT.pretty"), { recursive: true });
    await writeFile(join(root, "Device.kicad_sym"), "test");
    const pcb = join(dir, "board.kicad_pcb"),
      sch = join(dir, "board.kicad_sch");
    const table =
      '(fp_lib_table (lib(name "LED_THT")(type "KiCad")(uri "D:/old/fabplane/resources/pcb/libraries/footprints/LED_THT.pretty")(descr "Bundled KiCad footprint library")))';
    const symbols =
      '(sym_lib_table (lib(name "Device")(type "KiCad")(uri "/old/fabdesk/resources/pcb/libraries/symbols/Device.kicad_sym")(descr "Bundled KiCad symbol library")))';
    await writeFile(join(dir, "fp-lib-table"), table);
    await writeFile(join(dir, "sym-lib-table"), symbols);
    await writeFile(pcb, "(kicad_pcb)");
    await writeFile(sch, "(kicad_sch)");
    await writeFile(join(dir, "board.kicad_dru"), "custom");
    for (const original of [pcb, sch]) {
      const scratch = await withCheckLibraries(original, async (path) => {
        expect(path).not.toBe(original);
        for (const file of ["fp-lib-table", "sym-lib-table"])
          expect(await readFile(join(dirname(path), file), "utf8")).toContain("new bundle/");
        expect(await readFile(join(dirname(path), "board.kicad_dru"), "utf8")).toBe("custom");
        expect(await readFile(join(dirname(path), "board.kicad_pcb"), "utf8")).toBe("(kicad_pcb)");
        return path;
      });
      expect(await Bun.file(scratch).exists()).toBeFalse();
    }
    expect(await readFile(join(dir, "fp-lib-table"), "utf8")).toBe(table);
    expect(await readFile(join(dir, "sym-lib-table"), "utf8")).toBe(symbols);
    const row = parseLibraryTable(table)[0]!;
    for (const change of [
      { disabled: true },
      { hidden: true },
      { options: "x" },
      { name: "unknown" },
      { uri: row.uri.replace("fabplane", "custom") },
      { descr: "user library" },
    ]) {
      const own = { ...row, ...change };
      expect(checkLibraryRow("footprint", own)).toBe(own);
    }
    await writeFile(sch, "(kicad_sch(sheet (at 0 0)))");
    expect(await withCheckLibraries(pcb, async (p) => p)).toBe(pcb);
  } finally {
    for (const [name, val] of [
      ["KICAD_FOOTPRINT_DIR", fp],
      ["KICAD_SYMBOL_DIR", sym],
    ] as const)
      if (val === undefined) delete process.env[name];
      else process.env[name] = val;
    await rm(dir, { recursive: true, force: true });
  }
});
