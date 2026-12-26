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
    ["(at 10 20)", "(at 10 20 30)"],
    ["(at 0 0)", "(at 0 0 45)"],
    ["(size 1 0.5)", "(size 0 1)"],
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
