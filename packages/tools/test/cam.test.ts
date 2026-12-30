import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CAM_SAFETY_BANNER,
  CamController,
  checkSanity,
  classifyHole,
  createRegistry,
  cycleMinutes,
  defaultStockFor,
  fixturePlate,
  generateJob,
  gcodeHasSafetyBanner,
  hashSolid,
  heightAt,
  makeContext,
  markStaleIfPartChanged,
  materialRow,
  parseGcodeMoves,
  planJob,
  planKinds,
  planOperations,
  postGcode,
  previewModel,
  previewPng,
  previewSvg,
  recognizeFromCadFeatures,
  recognizeFromStep,
  speedsFor,
  toolsMarkdown,
  withinTableLimits,
  DEFAULT_TOOLS,
  type CamSolid,
  type ProjectHandle,
  type ToolContext,
} from "../src";
import { buildToolpaths } from "../src/cam/path";
import { mockServices, tempProject } from "./mock-services";

const PLATE_PLAN_KINDS = ["face", "pocket", "slot", "drill", "contour"] as const;

function stockFor(solid: CamSolid) {
  return defaultStockFor(solid, "6061");
}

describe("feature recognition", () => {
  test("fixture plate: top, four holes, slot, pocket, outer profile", () => {
    const plate = fixturePlate();
    expect(plate.envelope).toEqual({ xmin: 0, xmax: 80, ymin: 0, ymax: 60, zmin: 0, zmax: 8 });
    expect(plate.topZ).toBe(8);
    expect(plate.holes).toHaveLength(4);
    expect(plate.holes.map((h) => h.diameterMm)).toEqual([4.2, 4.2, 4.2, 4.2]);
    expect(plate.holes.every((h) => h.through)).toBe(true);
    expect(plate.slots).toHaveLength(1);
    expect(plate.slots[0]).toMatchObject({ widthMm: 6, depthMm: 4 });
    expect(Math.hypot(plate.slots[0]!.x1 - plate.slots[0]!.x0, plate.slots[0]!.y1 - plate.slots[0]!.y0)).toBe(20);
    expect(plate.pockets).toHaveLength(1);
    expect(plate.pockets[0]).toMatchObject({ depthMm: 3 });
    expect(plate.outerProfile.points).toHaveLength(4);
    expect(heightAt(plate, 40, 30)).toBe(8);
    expect(heightAt(plate, 10, 10)).toBe(-1);
    expect(heightAt(plate, 40, 38)).toBe(4);
    expect(heightAt(plate, 30, 20)).toBe(5);
  });

  test("cad_build_part box + cut cylinders become holes", () => {
    const solid = recognizeFromCadFeatures("bracket", "Bracket", [
      { kind: "box", lengthMm: 50, widthMm: 30, heightMm: 6 },
      { kind: "cut_cylinder", radiusMm: 2.1, heightMm: 6, xMm: 6, yMm: 6, zMm: 0 },
      { kind: "cut_cylinder", radiusMm: 2.1, heightMm: 6, xMm: 44, yMm: 24, zMm: 0 },
    ]);
    expect(solid?.holes).toHaveLength(2);
    expect(solid?.holes[0]?.diameterMm).toBeCloseTo(4.2);
    expect(classifyHole(4.2, 8)).toBe("drill");
    expect(classifyHole(12, 8)).toBe("helical");
  });

  test("STEP text yields a bounding box when points exist", () => {
    const step = [
      "ISO-10303-21;",
      "DATA;",
      "CARTESIAN_POINT('',(0,0,0));",
      "CARTESIAN_POINT('',(40,0,0));",
      "CARTESIAN_POINT('',(40,20,8));",
      "CARTESIAN_POINT('',(0,20,8));",
      "CIRCLE('',#10,2.1);",
      "ENDSEC;",
    ].join("\n");
    const solid = recognizeFromStep("blk", "Block", step);
    expect(solid?.envelope.xmax).toBe(40);
    expect(solid?.envelope.zmax).toBe(8);
  });
});

describe("operation plan snapshot", () => {
  test("fixture plate plans face, pocket, slot, drill, contour", () => {
    const plate = fixturePlate();
    const profile = {
      schema: 1 as const,
      controller: "grbl" as const,
      stock: stockFor(plate),
      workholding: { kind: "vise" as const, viseWidthMm: 152, parallelsMm: 4 },
      workZero: "stock_top_min_xy" as const,
      tabs: { enabled: true, widthMm: 3, thicknessMm: 1, count: 4 },
      safeZMm: 8,
      rapidFeedMmMin: 3000,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const plan = planOperations(plate, profile, DEFAULT_TOOLS);
    expect(planKinds(plan)).toEqual([...PLATE_PLAN_KINDS]);
    expect(plan.missing).toEqual([]);
    expect(plan.operations.find((o) => o.kind === "drill")?.featureIds).toEqual(["H1", "H2", "H3", "H4"]);
    expect(plan.operations.find((o) => o.kind === "contour")?.title).toMatch(/tabs/i);
  });
});

describe("speeds and feeds", () => {
  test("6061 and the other table materials stay inside conservative limits", () => {
    const tool = DEFAULT_TOOLS[1]!;
    for (const material of ["6061", "mild_steel", "acrylic", "wood", "pom"] as const) {
      const speeds = speedsFor(material, tool);
      expect(withinTableLimits(material, tool, speeds)).toBe(true);
      const row = materialRow(material);
      expect(speeds.surfaceMMin).toBeLessThanOrEqual((tool.substrate === "hss" ? row.vcHss : row.vcCarbide) * 1.05);
    }
  });
});

describe("G-code posts and sanity", () => {
  function program(controller: CamController) {
    const plate = fixturePlate();
    const profile = {
      schema: 1 as const,
      controller,
      stock: stockFor(plate),
      workholding: { kind: "vise" as const, viseWidthMm: 152, parallelsMm: 4 },
      workZero: "stock_top_min_xy" as const,
      tabs: { enabled: true, widthMm: 3, thicknessMm: 1, count: 4 },
      safeZMm: 8,
      rapidFeedMmMin: 3000,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const plan = planOperations(plate, profile, DEFAULT_TOOLS);
    const paths = buildToolpaths(plate, plan.stock, profile, plan.operations, DEFAULT_TOOLS);
    const nc = postGcode({
      controller,
      partName: plate.name,
      workZero: profile.workZero,
      operations: plan.operations,
      paths,
      tools: plan.toolsUsed,
      safeZMm: 8,
    });
    return { plate, profile, plan, paths, nc };
  }

  for (const controller of CamController.options) {
    test(`${controller} parses, stays in stock, and does not enter the finished solid`, () => {
      const { plate, profile, plan, paths, nc } = program(controller);
      expect(gcodeHasSafetyBanner(nc)).toBe(true);
      expect(nc).toMatch(/G21/);
      expect(nc).toMatch(/G90/);
      // Carvera firmware ignores M30, so the Makera post ends with M2.
      expect(nc).toMatch(controller === "makera" ? /^M2$/m : /M30/);
      const moves = parseGcodeMoves(nc);
      expect(moves.length).toBeGreaterThan(20);
      const sanity = checkSanity(plate, plan.stock, profile, paths);
      expect(sanity.issues).toEqual([]);
      expect(sanity.insideStock).toBe(true);
      expect(sanity.noGouge).toBe(true);
      expect(sanity.ok).toBe(true);
      expect(cycleMinutes(paths, 3000)).toBeGreaterThan(0);
    });
  }

  test("Fanuc uses TxxM6 + G43; LinuxCNC G43; GRBL comments the tool change", () => {
    expect(program("fanuc").nc).toMatch(/T0\d0\d M6/);
    expect(program("fanuc").nc).toMatch(/G43 H/);
    expect(program("linuxcnc").nc).toMatch(/T\d+ M6/);
    expect(program("linuxcnc").nc).toMatch(/G43 H/);
    expect(program("grbl").nc).toMatch(/tool change/);
  });
});

describe("stale detection", () => {
  test("part edit after generate marks the job stale and regenerate rewrites G-code", async () => {
    const project: ProjectHandle = await tempProject("cam-stale");
    const { writeJson } = await import("../src/fs");
    const part = (lengthMm: number) => ({
      schema: 1,
      parts: [
        {
          id: "bracket",
          name: "Bracket",
          kernel: "opencascade",
          requested: "auto",
          reason: "test",
          fallbacks: [],
          step: "cad/parts/bracket.step",
          features: [
            { kind: "box", lengthMm, widthMm: 40, heightMm: 8 },
            { kind: "cut_cylinder", radiusMm: 2.1, heightMm: 8, xMm: 8, yMm: 8, zMm: 0 },
          ],
          builtAt: new Date().toISOString(),
        },
      ],
      assembly: null,
    });
    await writeJson(join(project.dir, "cad/kernels.json"), part(60));
    const first = await generateJob(project.dir, {
      part: "bracket",
      controller: "grbl",
      material: "6061",
      stockMm: { length: 90, width: 64, height: 10 },
      viseWidthMm: 152,
      parallelsMm: 4,
    });
    expect(first.job.stale).toBe(false);
    const originalHash = first.job.partHash;
    await writeJson(join(project.dir, "cad/kernels.json"), part(64));
    const marked = await markStaleIfPartChanged(project.dir, "bracket");
    expect(marked?.stale).toBe(true);
    expect(hashSolid(first.plan.part)).toBe(originalHash);
    const again = await generateJob(project.dir, {
      part: "bracket",
      controller: "grbl",
      material: "6061",
    });
    expect(again.job.stale).toBe(false);
    expect(again.job.partHash).not.toBe(originalHash);
    expect(again.nc).toContain(CAM_SAFETY_BANNER);
  });
});

describe("cam MCP tools", () => {
  async function setup() {
    const project = await tempProject("cam-tools");
    const services = mockServices([project]);
    const registry = createRegistry();
    const ctx = (ref?: string): ToolContext => makeContext({ services, project: ref ? project : null });
    const invoke = (name: string, args: Record<string, unknown> = {}) =>
      registry.invoke(name, { project: project.id, ...args }, (ref) => ctx(ref));
    return { registry, invoke, project };
  }

  test("registers under toolset cam and appears in agent docs", async () => {
    const { registry } = await setup();
    expect(registry.byToolset("cam").map((t) => t.name)).toEqual([
      "cam_plan",
      "cam_generate",
      "cam_preview",
      "cam_setup_sheet",
      "cam_pcb_mill",
    ]);
    const md = toolsMarkdown(registry);
    expect(md).toContain("### cam — 3-axis milling");
    expect(md).toContain("`cam_plan`");
    expect(md).toContain("`cam_generate`");
    expect(md).toContain("`cam_preview`");
    expect(md).toContain("`cam_setup_sheet`");
    for (const name of ["cam_plan", "cam_generate", "cam_preview", "cam_setup_sheet"]) {
      const def = registry.get(name)!;
      const schema = registry.jsonSchema(def);
      expect(schema["type"]).toBe("object");
      expect(schema["properties"]).toBeTruthy();
    }
  });

  test("asks for missing controller and stores the profile when essentials are given", async () => {
    const { invoke, project } = await setup();
    const missing = await invoke("cam_plan", { part: "fixture-plate", material: "6061" });
    expect(missing.text).toMatch(/controller/i);
    const planned = await invoke("cam_plan", {
      part: "fixture-plate",
      controller: "grbl",
      material: "6061",
      viseWidthMm: 152,
      parallelsMm: 4,
      tabs: true,
    });
    expect(planned.text).toMatch(/Planned/);
    expect(planned.text).toContain(CAM_SAFETY_BANNER);
    const profile = JSON.parse(await readFile(join(project.dir, "cam/profile.json"), "utf8")) as { controller: string };
    expect(profile.controller).toBe("grbl");
  });

  test("generate writes nc, preview, setup sheet; preview tool returns a PNG", async () => {
    const { invoke, project } = await setup();
    const out = await invoke("cam_generate", {
      part: "fixture-plate",
      controller: "linuxcnc",
      material: "6061",
      viseWidthMm: 152,
      parallelsMm: 4,
    });
    expect(out.text).toMatch(/Wrote cam\/jobs\/fixture-plate\/fixture-plate\.nc/);
    expect(out.text).toContain(CAM_SAFETY_BANNER);
    const nc = await readFile(join(project.dir, "cam/jobs/fixture-plate/fixture-plate.nc"), "utf8");
    expect(gcodeHasSafetyBanner(nc)).toBe(true);
    expect(nc).toMatch(/G43 H/);
    const svg = await readFile(join(project.dir, "cam/jobs/fixture-plate/preview.svg"), "utf8");
    expect(svg).toContain("toolpath");
    const png = await readFile(join(project.dir, "cam/jobs/fixture-plate/preview.png"));
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const sheet = await invoke("cam_setup_sheet", { part: "fixture-plate" });
    expect(sheet.text).toMatch(/setup\.md/);
    const md = await readFile(join(project.dir, "cam/jobs/fixture-plate/setup.md"), "utf8");
    expect(md).toContain("6061");
    expect(md).toContain(CAM_SAFETY_BANNER);
    const preview = await invoke("cam_preview", { part: "fixture-plate" });
    expect(preview.images?.[0]?.mime).toBe("image/png");
  });
});

describe("preview assets", () => {
  test("SVG and PNG encode a fixture plan", () => {
    const plate = fixturePlate();
    const profile = {
      schema: 1 as const,
      controller: "grbl" as const,
      stock: stockFor(plate),
      workholding: { kind: "vise" as const, viseWidthMm: 152, parallelsMm: 4 },
      workZero: "stock_top_min_xy" as const,
      tabs: { enabled: true, widthMm: 3, thicknessMm: 1, count: 4 },
      safeZMm: 8,
      rapidFeedMmMin: 3000,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const plan = planOperations(plate, profile, DEFAULT_TOOLS);
    const paths = buildToolpaths(plate, plan.stock, profile, plan.operations, DEFAULT_TOOLS);
    const model = previewModel(plate, plan.stock, plan.operations, paths);
    const svg = previewSvg(model, "op-contour");
    expect(svg).toContain("Outer profile");
    const png = previewPng(model, "op-face");
    expect(png[0]).toBe(137);
    expect(png.length).toBeGreaterThan(100);
  });
});

describe("planJob helper", () => {
  test("fixture-plate resolves without CAD files", async () => {
    const project = await tempProject("cam-plan");
    const { plan } = await planJob(project.dir, { part: "fixture-plate", controller: "fanuc", material: "6061" });
    expect(plan.part.id).toBe("fixture-plate");
    expect(plan.operations.some((o) => o.kind === "contour")).toBe(true);
  });
});
