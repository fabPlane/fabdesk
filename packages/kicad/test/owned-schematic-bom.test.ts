import { expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { exportOwnedSchematicBom, type KicadCli } from "../src";
import { ownedPreviewFixture } from "./owned-schematic-fixture";

async function fixture(change?: (dir: string) => Promise<void>) {
  const f = await ownedPreviewFixture();
  let calls = 0;
  const cli: KicadCli = { ...f.cli, trace: async event => {
    if (!event.command.includes("bom")) return f.cli.trace!(event);
    calls++;
    const { command } = event, source = command.at(-1)!;
    expect(source.startsWith(f.dir)).toBe(false);
    expect(await readFile(join(dirname(source), "child.kicad_sch"), "utf8")).toContain("000000000003");
    expect(command).toContain("--exclude-dnp");
    expect(command[command.indexOf("--fields") + 1]).toContain("EXCLUDE_FROM_BOM");
    await writeFile(command[command.indexOf("-o") + 1]!, 'Reference,Value,Footprint,MPN,Manufacturer,QUANTITY,DNP,EXCLUDE_FROM_BOM,EXCLUDE_FROM_BOARD\nR1,1k,R_Axial,,,1,0,0,0\n');
    await change?.(f.dir);
    return { stdout: "", stderr: "", exitCode: 0 };
  } };
  return { ...f, cli, calls: () => calls };
}

test("owned BOM exports captured source and exclusion fields without changing native files", async () => {
  const f = await fixture();
  try {
    const before = await readFile(join(f.dir, "board.kicad_sch")), hierarchy = await f.inspect();
    const result = await exportOwnedSchematicBom(f.cli, { projectDir: f.dir, hierarchy });
    expect(result.csv).toContain("R1,1k"); expect(result.sourceRevision).toBe(hierarchy.aggregateRevision);
    expect(result.sourceFiles).toHaveLength(3); expect(f.calls()).toBe(1);
    expect(await readFile(join(f.dir, "board.kicad_sch"))).toEqual(before);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

for (const when of ["before", "during"] as const) test(`a changed referenced sheet ${when} BOM export prevents returning mixed evidence`, async () => {
  const change = async (dir: string) => { const path = join(dir, "child.kicad_sch"); await writeFile(path, await readFile(path, "utf8") + "\n"); };
  const f = await fixture(when === "during" ? change : undefined);
  try {
    const hierarchy = await f.inspect(); if (when === "before") await change(f.dir);
    await expect(exportOwnedSchematicBom(f.cli, { projectDir: f.dir, hierarchy })).rejects.toThrow(/changed|revision/);
    expect(f.calls()).toBe(when === "before" ? 0 : 1);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("owned BOM forwards --variant, uses ${...} generated fields, and adapts --include-excluded-from-bom by KiCad version", async () => {
  const f = await ownedPreviewFixture();
  const seenCommands: string[][] = [];
  const makeCli = (version: string): KicadCli => ({
    ...f.cli,
    version,
    trace: async (event) => {
      if (!event.command.includes("bom")) return f.cli.trace!(event);
      seenCommands.push([...event.command]);
      await writeFile(
        event.command[event.command.indexOf("-o") + 1]!,
        '"Reference","Value","Footprint","MPN","Manufacturer","LCSC","QUANTITY","DNP","EXCLUDE_FROM_BOM","EXCLUDE_FROM_BOARD"\n"R1","1k","R_Axial","","","","1","","",""\n"R2","10k","R_Axial","","","","1","DNP","",""\n',
      );
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  try {
    const hierarchy = await f.inspect();
    // KiCad 10.99: forwards --variant, omits --exclude-dnp and deprecated --include-excluded-from-bom.
    const res10 = await exportOwnedSchematicBom(makeCli("10.99.0"), {
      projectDir: f.dir,
      hierarchy,
      variant: "production",
      includeDnp: true,
    });
    expect(res10.csv).toContain('"R2","10k"');
    const cmd10 = seenCommands[0]!;
    expect(cmd10[cmd10.indexOf("--fields") + 1]).toContain("${QUANTITY},${DNP},${EXCLUDE_FROM_BOM},${EXCLUDE_FROM_BOARD}");
    expect(cmd10[cmd10.indexOf("--labels") + 1]).toContain("QUANTITY,DNP,EXCLUDE_FROM_BOM,EXCLUDE_FROM_BOARD");
    expect(cmd10).not.toContain("--exclude-dnp");
    expect(cmd10).not.toContain("--include-excluded-from-bom");
    expect(cmd10[cmd10.indexOf("--variant") + 1]).toBe("production");

    // KiCad 9.0.8: passes --include-excluded-from-bom when includeDnp is true.
    await exportOwnedSchematicBom(makeCli("9.0.8"), {
      projectDir: f.dir,
      hierarchy,
      includeDnp: true,
    });
    const cmd9 = seenCommands[1]!;
    expect(cmd9).not.toContain("--exclude-dnp");
    expect(cmd9).toContain("--include-excluded-from-bom");
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});
