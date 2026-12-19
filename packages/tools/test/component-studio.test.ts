import { expect, test } from "bun:test";
import { join } from "node:path";
import { writeFile, readFile } from "node:fs/promises";
import { createRegistry } from "../src";
import { componentInventory, enrichBom, componentFile } from "../src/component-identity";
import { checkNote, parseOffers } from "../src/tools/component-studio";
import { contextFactory, mockServices, tempProject } from "./mock-services";
import { projectBomLines, type NetlistComponent, type StudioReport } from "@fabdesk/protocol";

const board =
  '(kicad_pcb (footprint "Novel:X" (layer "F.Cu")(uuid "u")(at 12 10)(property "Reference" "U1")(property "Value" "Clock")(pad "A1" smd rect (at 1 1)(net 1 "SDA")))(footprint "DNP" (attr dnp)(property "Reference" "C1")))';
test("only approved CSV references enter the BOM and model inputs, and stale writes fail", async () => {
  const project = await tempProject("component-studio");
  const path = join(project.dir, "board.kicad_pcb");
  await writeFile(path, board);
  await writeFile(
    join(project.dir, "parts.csv"),
    "Scope,Parts,JLC code,MPN or search term\nPCB,U1,C11111,XYZ\nSeparate,U1,C22222,Accessory",
  );
  const reg = createRegistry(),
    ctx = contextFactory(mockServices([project]), project);
  const call = (args: Record<string, unknown>) =>
    reg.invoke("component_studio", args, (ref) =>
      ctx({
        def: reg.get("component_studio")!,
        projectRef: ref,
        signal: new AbortController().signal,
        progress: () => {},
      }),
    );
  const report = (await call({ action: "inspect" })).json as StudioReport;
  expect(report.parts).toHaveLength(1);
  const part = report.parts[0]!;
  expect(part.nets).toEqual(["SDA"]);
  expect(part.lcsc).toBe("");
  expect(part.suggestion?.lcsc).toBe("C11111");
  const args = {
    action: "save",
    revision: report.revision,
    edits: [
      {
        ref: "U1",
        key: part.key,
        lcsc: "C11111",
        mpn: "XYZ",
        adjustment: { x: 1, y: -2, z: 0, turn: 90, flip: false },
      },
    ],
  };
  const saved = (await call(args)).json as StudioReport;
  expect(saved.parts[0]?.adjustment?.turn).toBe(90);
  expect(saved.parts[0]?.lcsc).toBe("C11111");
  const json = await readFile(join(project.dir, componentFile), "utf8");
  const rows: NetlistComponent[] = [{ ref: "U1", value: "Clock", footprint: "Novel:X" }];
  enrichBom(rows, board, json);
  expect(projectBomLines(rows, [])[0]?.sku).toBe("C11111");
  expect(await readFile(path, "utf8")).toBe(board);
  await expect(call(args)).rejects.toThrow("Board inputs changed");
  const replacement = board.replace("Novel:X", "Novel:Y");
  expect((await componentInventory(project.dir, replacement)).report.parts[0]!.saved).toBe(false);
  expect(() => enrichBom(rows, replacement, json)).toThrow("stale");
});
test("schematic, BOM grouping, ambiguity and duplicate annotation", async () => {
  const { dir } = await tempProject("studio-fields");
  await writeFile(
    join(dir, "board.kicad_sch"),
    '(kicad_sch (symbol (property "Reference" "U1")(property "MPN" "XYZ")(property "LCSC" "C11111")))',
  );
  await writeFile(join(dir, "parts.csv"), "Designator,LCSC\nU1,C11111\nU1,C12345");
  const p = (await componentInventory(dir, board)).report.parts[0]!;
  expect(p.issues).toContain("Ambiguous CSV entries");
  expect(p.suggestion).toBeNull();
  expect(p.mpn).toBe("XYZ");
  expect(
    (await componentInventory(dir, board.replace("C1", "U1").replace("attr dnp", "attr smd")))
      .report.parts,
  ).toEqual([]);
  expect(
    projectBomLines(
      ["C11111", "C22222"].map((LCSC, i) => ({
        ref: "R" + i,
        value: "1k",
        footprint: "R",
        fields: { LCSC },
      })),
      [],
    ),
  ).toHaveLength(2);
});
test("JLCPCB parsing keeps unknown stock separate from zero and rejects invalid catalogs", () => {
  const offers = parseOffers({
    data: {
      componentPageInfo: {
        list: [
          { componentCode: "C234", componentModelEn: "chip" },
          { componentCode: "C235", componentModelEn: "part", stockCount: 0 },
          { componentCode: "bad" },
        ],
      },
    },
  });
  expect(offers.map((o) => o.stock)).toEqual([null, 0]);
  expect(() => parseOffers({})).toThrow();
});

test("same-rule readiness findings name both items and the first available coordinate", () => {
  const v: import("@fabdesk/kicad").DrcViolation = {
    rule: "silk_overlap",
    description: "Silkscreen clearance",
    severity: "warning",
    signature: "",
    coordinates: [],
    layers: [],
    nets: [],
    objectIds: [],
    affectedGeometry: [],
    items: [
      { description: "PCB text 'GAIN' on F.Silkscreen" },
      { description: "Reference field of R3", pos: { x: 0, y: 4.567 } },
    ],
  };
  const note = checkNote("DRC", v);
  expect(note).toContain("'GAIN' (front)");
  expect(note).toContain("Reference field of R3");
  expect(note).toContain("(0, 4.57) mm");
  expect(
    checkNote("DRC", { ...v, items: [v.items[0]!, { description: "Reference field of R2" }] }),
  ).not.toBe(note);
  expect(checkNote("ERC", { ...v, description: "", items: [] })).toBe("ERC \u00b7 silk_overlap");
});
