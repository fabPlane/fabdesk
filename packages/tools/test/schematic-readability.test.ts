import { expect, test } from "bun:test";
import { join } from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { createV2Registry, makeContext } from "../src";
import { mockServices, tempProject } from "./mock-services";

function item(id: string, at: string, justify = "left bottom", kind = "label", text = "DATA") {
  return `(${kind} "${text}" (at ${at}) (effects (font (size 1.27 1.27)) ${justify ? `(justify ${justify})` : ""}) (uuid "${id}"))`;
}

async function fixture(body: string) {
  const project = await tempProject("readability");
  const save = (file: string, content: string) =>
    Bun.write(join(project.dir, file), `(kicad_sch (version 20250114) ${content})`);
  await save("board.kicad_sch", body);
  const registry = createV2Registry();
  const services = mockServices([project]);
  services.kicad.resolveCli = async () => {
    throw new Error("must stay offline");
  };
  const call = async (params = {}) => {
    const result = await registry.invoke(
      "schematic_inspect",
      { detail: "readability", ...params },
      () => makeContext({ project, services, accessMode: "review" }),
    );
    return result.json as Record<string, any>;
  };
  return { call, dir: project.dir, save };
}

test("saved sheet readability reports reproducible horizontal and vertical pairs in review mode", async () => {
  const { call, dir } = await fixture(
    item("L", "10 10 0") +
      item("R", "16 10 180", "right bottom") +
      item("U", "30 30 90") +
      item("D", "30 24 270", "right bottom") +
      item("note", "50 50 0", "", "text") +
      item("cross", "51 52 90", "left bottom", "text"),
  );
  const files = await readdir(dir);
  const path = join(dir, "board.kicad_sch");
  const before = await readFile(path);
  const report = await call();
  expect(report).toMatchObject({
    sheet: "board.kicad_sch",
    advisory: true,
    measured: 6,
    unknownCount: 0,
    truncated: false,
  });
  expect(report.overlaps).toHaveLength(3);
  expect(report.overlaps[0]).toMatchObject({ a: { ref: "L", x: 10, y: 10 }, b: { ref: "R" } });
  expect(report.overlaps[1]).toMatchObject({ a: { ref: "U" }, b: { ref: "D" } });
  expect(report.overlaps[2]).toMatchObject({ a: { ref: "note" }, b: { ref: "cross" } });
  expect(report.overlaps).toEqual((await call()).overlaps);
  expect(await call({ limit: 1 })).toMatchObject({
    truncated: true,
    overlaps: [report.overlaps[0]],
  });
  expect(await readdir(dir)).toEqual(files);
  expect(await readFile(path)).toEqual(before);
});

test("shared anchors, connected endpoints, outward justification and different sheets are exempt", async () => {
  const { call, save } = await fixture(
    "(wire (pts (xy 0 10) (xy 10 10))) (junction (at 10 10))" +
      item("A", "10 10 0") +
      item("B", "10 10 0", "left bottom", "text") +
      item("C", "9 10 180", "right bottom") +
      item("D", "10 10.1 0", "left top", "text") +
      item("up", "30 30 90") +
      item("down", "30 31 270", "right bottom") +
      '(sheet (property "Sheetname" "Child") (property "Sheetfile" "child.kicad_sch"))',
  );
  await save("child.kicad_sch", item("child", "11 10 0"));
  expect(await call()).toMatchObject({ measured: 6, overlaps: [], unknownCount: 0 });
  expect(await call({ sheet: "child.kicad_sch" })).toMatchObject({
    sheet: "child.kicad_sch",
    measured: 1,
    overlaps: [],
  });
  await expect(call({ sheet: "../board.kicad_sch" })).rejects.toThrow(/project-relative/);
});

test("unsupported geometry stays unknown, including missing native fields and custom settings", async () => {
  const { call, dir } = await fixture(
    item("ok", "10 10 0") +
      item("angle", "11 10 45") +
      item("mirror", "11 10 0", "left bottom mirror") +
      item("outline", "11 10 0", "left bottom", "global_label") +
      item("face", "11 10 0").replace("(font", "(font (face Arial)") +
      item("glyph", "11 10 0", "left bottom", "text", "µΩ") +
      '(text "NONE" (at 11 10 0)) (label "ABSENT")',
  );
  const result = await call();
  expect(result).toMatchObject({ measured: 1, unknownCount: 7, overlaps: [] });
  expect(result.unknown[0]).toMatchObject({
    ref: "angle",
    x: 11,
    y: 10,
    reason: "unsupported rotation",
  });
  expect(result.unknown[6].x).toBeNull();
  await Bun.write(
    join(dir, "board.kicad_pro"),
    JSON.stringify({ schematic: { drawing: { text_offset_ratio: 0.5 } } }),
  );
  expect(await call()).toMatchObject({ measured: 0, unknownCount: 8, overlaps: [] });
});

test("dense shared anchors exhaust the comparison budget without producing findings", async () => {
  const { call } = await fixture(item("same", "20 20 0").repeat(500));
  expect(await call()).toMatchObject({ truncated: true, overlaps: [], measured: 500 });
});

test("stroke advances distinguish narrow and wide words and exclude edge contact", async () => {
  const { call } = await fixture(
    item("narrow", "10 10 0", "left bottom", "label", "IIII") +
      item("next", "13 10 0") +
      item("wide", "10 20 0", "left bottom", "label", "WWWW") +
      item("hit", "13 20 0") +
      item("edge", "10 30 0") +
      item("touch", "11 30.635 0"),
  );
  expect(await call()).toMatchObject({
    measured: 6,
    unknownCount: 0,
    overlaps: [{ a: { ref: "wide" }, b: { ref: "hit" } }],
  });
});
