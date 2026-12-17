import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { snapshotProjectDependencies, assertProjectDependencies } from "../src/project-dependencies";
import { tempProject } from "./mock-services";

test("rules, tables, project libraries and model edits invalidate dependency evidence", async () => {
  const p = await tempProject("dependency-evidence");
  await mkdir(join(p.dir, "Parts.pretty"));
  await writeFile(join(p.dir, "Parts.pretty/X.kicad_mod"), "footprint bytes");
  await writeFile(join(p.dir, "fp-lib-table"), '(fp_lib_table (lib (name "Parts") (uri "${KIPRJMOD}/Parts.pretty")))');
  await writeFile(join(p.dir, "board.kicad_pcb"), '(kicad_pcb (footprint "Parts:X" (property "Reference" "U1") (model "${KIPRJMOD}/body.step")))');
  const captured = await snapshotProjectDependencies(p.dir);
  expect(captured.files).toContainEqual({ path: "body.step", sha256: null });
  for (const path of ["board.kicad_pro", "board.kicad_dru", "Parts.pretty/X.kicad_mod", "body.step", "fp-lib-table"]) {
    const before = await snapshotProjectDependencies(p.dir);
    await writeFile(join(p.dir, path), `changed ${path}`);
    await expect(assertProjectDependencies(p.dir, before)).rejects.toThrow("dependencies changed");
  }
});

test("changing the socket accessory list invalidates the saved preview dependency hash", async () => {
  const p = await tempProject("socket-accessories");
  const before = await snapshotProjectDependencies(p.dir);
  await writeFile(join(p.dir, "project.parts.json"), JSON.stringify({schema: 1, parts: []}));
  const added = await snapshotProjectDependencies(p.dir);
  expect(added.revision).not.toBe(before.revision);
  await writeFile(join(p.dir, "project.parts.json"), JSON.stringify({schema: 1, parts: [{ref: "A1", name: "Adafruit 3006"}]}));
  expect((await snapshotProjectDependencies(p.dir)).revision).not.toBe(added.revision);
});

test("dependency walking terminates on internal directory symlink cycles and discloses external libraries", async () => {
  const { symlink } = await import("node:fs/promises");
  const p = await tempProject("dependency-cycle");
  await mkdir(join(p.dir, "Parts.pretty"));
  await symlink(join(p.dir, "Parts.pretty"), join(p.dir, "Parts.pretty/again"), process.platform === "win32" ? "junction" : "dir");
  await writeFile(join(p.dir, "fp-lib-table"), '(fp_lib_table (lib (name "Parts") (uri "${KIPRJMOD}/Parts.pretty")) (lib (name "External") (uri "/outside.pretty")))');
  await writeFile(join(p.dir, "board.kicad_pcb"), '(kicad_pcb (footprint "External:X"))');
  const snapshot = await snapshotProjectDependencies(p.dir);
  expect(snapshot.unresolved).toContain("library:External:/outside.pretty");
  expect(snapshot.files.map(f=>f.path).sort()).toEqual(["board.kicad_dru","board.kicad_pro","circuit.netlist.json","fp-lib-table","sym-lib-table"]);
});

test("configured stock libraries are tracked by used member and stay confined", async () => {
  const p = await tempProject("stock-board");
  const stock = await tempProject("stock-libraries");
  const fp = join(stock.dir, "Parts.pretty");
  const symbol = join(stock.dir, "Device.kicad_sym");
  await mkdir(fp);
  await writeFile(join(fp, "X.kicad_mod"), "footprint");
  await writeFile(symbol, "symbol");
  const table = (kind: string, lib: string, path: string) =>
    `(${kind === "footprint" ? "fp" : "sym"}_lib_table (lib (name "${lib}") (type "KiCad") (uri "${path.replaceAll("\\", "/")}") (descr "Bundled KiCad ${kind} library")))`;
  await writeFile(join(p.dir, "fp-lib-table"), table("footprint", "Parts", fp));
  await writeFile(join(p.dir, "sym-lib-table"), table("symbol", "Device", symbol));
  await writeFile(join(p.dir, "board.kicad_pcb"), '(kicad_pcb (footprint "Parts:X"))');
  await writeFile(join(p.dir, "board.kicad_sch"), '(kicad_sch (symbol (lib_id "Device:R")))');
  const keys = ["KICAD_FOOTPRINT_DIR", "KICAD_SYMBOL_DIR"];
  const saved = keys.map(key => process.env[key]);
  try {
    for (const key of keys) process.env[key] = stock.dir;
    const snapshot = await snapshotProjectDependencies(p.dir);
    expect(snapshot.unresolved).toEqual([]);
    expect(snapshot.external?.map(e => e.declared)).toEqual(["library:footprint:Parts:X", "library:symbol:Device"]);
    await writeFile(join(fp, "Other.kicad_mod"), "unrelated");
    expect((await snapshotProjectDependencies(p.dir)).revision).toBe(snapshot.revision);
    await writeFile(join(fp, "X.kicad_mod"), "modified");
    await expect(assertProjectDependencies(p.dir, snapshot)).rejects.toThrow("dependencies changed");
    await writeFile(join(p.dir, "board.kicad_pcb"), '(kicad_pcb (footprint "Parts:../outside"))');
    expect((await snapshotProjectDependencies(p.dir)).unresolved).toHaveLength(1);
    await writeFile(join(p.dir, "sym-lib-table"), table("symbol", "Device", join(stock.dir,"Other.kicad_sym")));
    expect((await snapshotProjectDependencies(p.dir)).unresolved).toHaveLength(2);
  } finally {
    keys.forEach((key,i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
  }
});
