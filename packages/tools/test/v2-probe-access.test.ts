import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createV2Registry } from "../src";
import { contextFactory, mockServices, tempProject } from "./mock-services";

const board = `(kicad_pcb (version 20241229) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (1 "F.Mask" user) (3 "B.Mask" user))
  (setup (pad_to_mask_clearance 0.025))
  (footprint "Bench:Land" (layer "F.Cu") (at 10 20)
    (property "Reference" "J1")
    (pad "1" smd rect (at 0 0) (size 1 0.5) (layers "F.Cu" "F.Mask"))
    (pad "2" smd rect (at 2 0) (size 1 1) (layers "F.Cu"))
    (pad "3" smd rect (at 4 0) (size 1 0.5) (layers "F.Cu" "F.Mask") (solder_mask_margin -0.25))
    (pad "4" smd rect (at 6 0) (size 1 0.5) (layers "F.Cu" "F.Mask") (solder_mask_margin -0.1))
    (pad "5" smd oval (at 8 0) (size 1 2) (layers "F.Cu" "F.Mask"))
    (pad "6" smd rect (at 10 0) (size 1 1) (layers "F.Cu"))
    (pad "6" smd rect (at 12 0) (size 1 1) (layers "F.Cu")))
  (gr_rect (start 11 19) (end 13 21) (stroke (width 0.1) (type solid)) (fill yes) (layer "F.Mask"))
  (footprint "Bench:Round" (layer "B.Cu") (at 20 30)
    (property "Reference" "J2") (solder_mask_margin -0.05)
    (pad "A1" smd circle (at 0 0) (size 0.8 0.8) (layers "B.Cu" "B.Mask"))))`;

const front = (pad: string) => ({ ref: "J1", pad, side: "F" });
async function setup() {
  const reg = createV2Registry();
  const project = await tempProject("probe");
  const file = join(project.dir, "board.kicad_pcb");
  await writeFile(file, board);
  const services = mockServices([project]);
  services.design.withBoardInspection = async () => {
    throw new Error("unexpected live inspection");
  };
  const factory = contextFactory(services, project);
  const inspect = async (probeAccess: unknown) => {
    const output = await reg.invoke("pcb_inspect", { probeAccess }, (ref) =>
      factory({
        def: reg.get("pcb_inspect")!,
        projectRef: ref,
        signal: new AbortController().signal,
        progress: () => {},
      }),
    );
    return output.json as { revision: string; probeAccess: unknown[]; scope: string };
  };
  return { file, inspect, dir: project.dir };
}

test("saved probe screen distinguishes own openings from actual coverage and leaves source unchanged", async () => {
  const { file, inspect, dir } = await setup();
  const before = await readdir(dir);
  const result = await inspect([
    ...["1", "2", "3", "4", "5", "6", "7"].map(front),
    { ...front("1"), side: "B" },
    { ref: "J2", pad: "A1", side: "B" },
  ]);
  expect(result.probeAccess).toMatchObject([
    { status: "POSSIBLY_EXPOSED", nominalOpeningMm: [1.05, 0.55], marginSource: "setup" },
    { status: "NO_DEDICATED_OPENING", reason: "mask_layer_omitted" },
    { status: "NO_DEDICATED_OPENING", reason: "nominal_aperture_collapsed" },
    { status: "POSSIBLY_EXPOSED", nominalOpeningMm: [0.8, 0.3], marginSource: "pad" },
    { status: "UNKNOWN", reason: "unsupported_pad" },
    { status: "UNKNOWN", reason: "ambiguous_pad" },
    { status: "UNKNOWN", reason: "pad_not_found" },
    { status: "UNKNOWN", reason: "wrong_or_missing_side" },
    { status: "POSSIBLY_EXPOSED", nominalOpeningMm: [0.7, 0.7], marginSource: "footprint" },
  ]);
  expect(result.scope).toContain("Other openings");
  expect(result.revision).toBe(createHash("sha256").update(board).digest("hex"));
  expect(await readFile(file, "utf8")).toBe(board);
  expect(await readdir(dir)).toEqual(before);
});

test("uncertain native evidence never yields exposure", async () => {
  const { file, inspect, dir } = await setup();
  for (const [from, to] of [
    ['(1 "F.Mask" user)', ""],
    ["(version 20241229)", ""],
    ['"J2"', '"J1"'],
    ["(at 10 20)", "(at 10 20 bad)"],
    ["(at 0 0)", "(at 0 0 45 90)"],
    ["(size 1 0.5)", "(size 0 1)"],
    ["(setup", "(setup (solder_mask_min_width -1)"],
    ["(setup", "(setup (allow_soldermask_bridges_in_footprints maybe)"],
    ["(at 10 20)", "(at 10 20) (solder_mask_min_width 0)"],
    ["smd rect", "smd circle"],
    ["(size 1 0.5)", "(size 1 1) (size 1 2)"],
    ['"F.Cu" "F.Mask"', '"F.Cu" "B.Mask"'],
    ["(pad_to_mask_clearance 0.025)", ""],
    ["(at 10 20)", "(at 10 20) (mask_override 1)"],
    ["(size 1 0.5)", "(size 1 1) (padstack (mode custom))"],
  ] as const) {
    await writeFile(file, board.replace(from, to));
    expect((await inspect([front("1")])).probeAccess[0]).toMatchObject({ status: "UNKNOWN" });
  }
  await writeFile(file, board);
  await writeFile(join(dir, "board.kicad_pro"), '{"board":{"design_settings":{"solder_mask_expansion":0.1}}}');
  expect((await inspect([front("1")])).probeAccess[0]).toMatchObject({
    status: "UNKNOWN",
    reason: "unsupported_project_settings",
  });
  for (const args of [[], Array(33).fill(front("1")), [{ ...front("1"), side: "top" }], [front("x".repeat(65))]])
    await expect(inspect(args)).rejects.toThrow();
});

test("probe scan respects file limits and explicit pad precedence over footprint settings", async () => {
  const { file, inspect } = await setup();
  await writeFile(
    file,
    board.replace("(at 10 20)", "(transform (translate 10 20) (rotate 0) (scale 1 1)) (solder_mask_margin 0.1)"),
  );
  expect((await inspect([front("1"), front("4")])).probeAccess).toMatchObject([
    { marginSource: "footprint", nominalOpeningMm: [1.2, 0.7] },
    { marginSource: "pad", nominalOpeningMm: [0.8, 0.3] },
  ]);
  await writeFile(file, board + " ".repeat(4 * 1024 * 1024));
  await expect(inspect([front("1")])).rejects.toThrow("file limit");
});

test("a lone legacy reference resolves exactly, conflicting labels reserve every alias", async () => {
  const { file, inspect } = await setup();
  const modern = '(property "Reference" "J1")';
  const legacy = '(fp_text reference "J1" (at 0 0) (layer "F.SilkS"))';
  await writeFile(file, board.replace(modern, legacy).replace("(at 10 20)", "(at 10 20 -30)"));
  expect((await inspect([front("1")])).probeAccess[0]).toMatchObject({
    status: "POSSIBLY_EXPOSED",
  });
  for (const labels of [
    legacy + legacy,
    modern + legacy,
    modern + legacy.replace("J1", "J2"),
    legacy + legacy.replace("J1", "J2"),
  ]) {
    await writeFile(file, board.replace(modern, labels));
    const targets = [front("1")];
    if (labels.includes("J2")) targets.push({ ref: "J2", pad: "A1", side: "B" });
    expect((await inspect(targets)).probeAccess).toMatchObject(
      targets.map(() => ({ status: "UNKNOWN", reason: "ambiguous_reference" })),
    );
  }
});

test("rotated roundrect opening stays in pad axes, malformed and complex shapes stay unknown", async () => {
  const { file, inspect } = await setup();
  const rounded = board
    .replace("(at 10 20)", "(transform (translate 10 20) (rotate -45) (scale 1 1))")
    .replace("rect (at 0 0)", "roundrect (at 0 0 90) (roundrect_rratio 0.25)");
  // KiCad 10.0.4 F.Mask scratch flashes had corner centres at ±0.375, ±0.125
  // in local axes and radii 0.150 and 0.075 respectively.
  for (const [margin, opening] of [
    ["0.025", [1.05, 0.55]],
    ["-0.05", [0.9, 0.4]],
  ] as const) {
    await writeFile(file, rounded.replace("0.025", margin));
    expect((await inspect([front("1")])).probeAccess[0]).toMatchObject({
      shape: "roundrect",
      nominalOpeningMm: opening,
    });
  }
  for (const [from, to] of [
    ["0.25)", "0.5001)"],
    ["0.25)", "-0.1)"],
    ["0.25)", "bad)"],
    ["(roundrect_rratio 0.25)", ""],
    ["0.25)", "0.25) (roundrect_rratio 0.25)"],
    ["0.25)", "0.25) (chamfer top_left)"],
    ["roundrect ", "custom "],
    ["roundrect ", "rect "],
    ["(scale 1 1)", "(scale 1 2)"],
    ["(rotate -45)", "(rotate NaN)"],
    ["(rotate -45)", "(rotate 45) (rotate 45)"],
    ["(at 0 0 90)", "(at 0 0 NaN)"],
    ["(at 0 0 90)", "(at 0 0 90) (overrides (mask 1))"],
  ] as const) {
    await writeFile(file, rounded.replace(from, to));
    expect((await inspect([front("1")])).probeAccess[0]).toMatchObject({ status: "UNKNOWN" });
  }
});

test("only native project settings with matching setup clearance support a nominal opening", async () => {
  const { file, dir, inspect } = await setup();
  const pro = join(dir, "board.kicad_pro");
  const project = (clearance: unknown, width: unknown = 0, bridge: unknown = "error") =>
    JSON.stringify({
      board: {
        design_settings: {
          rules: {
            solder_mask_clearance: clearance,
            solder_mask_min_width: width,
            solder_mask_to_copper_clearance: 0.1,
          },
          rule_severities: { solder_mask_bridge: bridge },
        },
      },
    });
  for (const margin of [0, 0.025, -0.05]) {
    await writeFile(file, board.replace("0.025", String(margin)));
    await writeFile(pro, project(margin));
    expect((await inspect([front("1"), front("4")])).probeAccess).toMatchObject([
      { status: "POSSIBLY_EXPOSED", marginSource: "setup", marginMm: margin },
      { status: "POSSIBLY_EXPOSED", marginSource: "pad", marginMm: -0.1 },
    ]);
  }
  await writeFile(file, board);
  for (const raw of [
    project(0),
    project("0.025"),
    project(null),
    '{"board":{"design_settings":{"rules":false}}}',
    project(0.025, -1),
    project(0.025, 0, true),
    '{"solder_mask_clearance":0.025}',
    project(0.025).replace("0.1", "false"),
    "{",
  ]) {
    await writeFile(pro, raw);
    expect((await inspect([front("1")])).probeAccess[0]).toMatchObject({
      status: "UNKNOWN",
      reason: "unsupported_project_settings",
    });
  }
  await writeFile(file, board.replace("(pad_to_mask_clearance 0.025)", ""));
  await writeFile(pro, project(0.025));
  expect((await inspect([front("1")])).probeAccess[0]).toMatchObject({ status: "UNKNOWN" });
});
