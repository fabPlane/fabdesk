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
import { buildToolpaths, slotRings } from "../src/cam/path";
import { rapidsIntoStock } from "../src/cam/sanity";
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

describe("STEP hole recognition", () => {
  const STEP_DIR = join(import.meta.dir, "fixtures", "cam-step");

  test("pairs each hole's radius with its own centre; rounded corners and slot ends are not holes", async () => {
    // 40 x 30 x 8 plate made with FreeCAD (plate-holes.FCMacro.py): R2 rounded outer corners, a Ø4
    // and a Ø6 through hole, a Ø3 blind hole 4 mm deep, and a 3 mm deep slot with R2.5 round ends.
    const solid = recognizeFromStep("plate", "Plate", await readFile(join(STEP_DIR, "plate-holes.step"), "utf8"))!;
    expect(solid.envelope.xmax).toBe(40);
    expect(solid.holes.map(({ x, y, diameterMm, depthMm, through }) => ({ x, y, diameterMm, depthMm, through }))).toEqual([
      { x: 10, y: 10, diameterMm: 4, depthMm: 8, through: true },
      { x: 30, y: 8, diameterMm: 3, depthMm: 4, through: false },
      { x: 30, y: 20, diameterMm: 6, depthMm: 8, through: true },
    ]);
    expect(solid.notes).toEqual([
      "concave cylinder r 2.5 mm at 8, 22.5: only 180° round (slot end or fillet), not a hole",
      "concave cylinder r 2.5 mm at 18, 22.5: only 180° round (slot end or fillet), not a hole",
    ]);
  });

  test("a hole split into two half faces counts once; a tilted cylinder is reported, not drilled", () => {
    let n = 100;
    const lines: string[] = [];
    const add = (body: string) => {
      lines.push(`#${++n}=${body};`);
      return n;
    };
    const pt = (x: number, y: number, z: number) => add(`CARTESIAN_POINT('',(${x},${y},${z}))`);
    const dir = (x: number, y: number, z: number) => add(`DIRECTION('',(${x},${y},${z}))`);
    const place = (x: number, y: number, z: number, axis = dir(0, 0, 1)) => add(`AXIS2_PLACEMENT_3D('',#${pt(x, y, z)},#${axis},#${dir(1, 0, 0)})`);
    for (const [x, y, z] of [[0, 0, 0], [20, 0, 0], [20, 20, 0], [0, 20, 0], [0, 0, 5], [20, 0, 5], [20, 20, 5], [0, 20, 5]] as const) pt(x, y, z);
    const vtx = (x: number, y: number, z: number) => add(`VERTEX_POINT('',#${pt(x, y, z)})`);
    // Ø3 hole at (6, 6), as two half-cylinder faces; each half is bounded by a top and a bottom semicircle.
    const v = { e0: vtx(7.5, 6, 0), w0: vtx(4.5, 6, 0), e5: vtx(7.5, 6, 5), w5: vtx(4.5, 6, 5) };
    const circ = (z: number) => add(`CIRCLE('',#${place(6, 6, z)},1.5)`);
    const c0 = circ(0);
    const c5 = circ(5);
    const surf = add(`CYLINDRICAL_SURFACE('',#${place(6, 6, 0)},1.5)`);
    const half = (from: "e" | "w") => {
      const a = from === "e" ? v.e0 : v.w0;
      const b = from === "e" ? v.w0 : v.e0;
      const a5 = from === "e" ? v.e5 : v.w5;
      const b5 = from === "e" ? v.w5 : v.e5;
      const bottom = add(`EDGE_CURVE('',#${a},#${b},#${c0},.T.)`);
      // The top arc written the other way round (end to start, against the curve) covers the same half.
      const top = add(`EDGE_CURVE('',#${b5},#${a5},#${c5},.F.)`);
      const loop = add(`EDGE_LOOP('',(#${add(`ORIENTED_EDGE('',*,*,#${bottom},.T.)`)},#${add(`ORIENTED_EDGE('',*,*,#${top},.T.)`)}))`);
      add(`ADVANCED_FACE('',(#${add(`FACE_BOUND('',#${loop},.T.)`)}),#${surf},.F.)`);
    };
    half("e");
    half("w");
    // A horizontal cylinder (cross hole along X): not something a 3-axis drill op can make.
    add(`ADVANCED_FACE('',(),#${add(`CYLINDRICAL_SURFACE('',#${place(0, 14, 2.5, dir(1, 0, 0))},1)`)},.F.)`);
    const step = ["ISO-10303-21;", "HEADER;", "ENDSEC;", "DATA;", ...lines, "ENDSEC;", "END-ISO-10303-21;"].join("\n");
    const solid = recognizeFromStep("split", "Split", step)!;
    expect(solid.holes).toEqual([{ id: "H1", x: 6, y: 6, zTop: 5, diameterMm: 3, depthMm: 5, through: true }]);
    expect(solid.notes).toEqual(["cylinder r 1 mm at 0, 14, 2.5: axis not vertical"]);
    // Only one of the two halves: half a hole is not a hole.
    const oneHalf = step.replace(/^.*ADVANCED_FACE.*\n?/m, "");
    expect(recognizeFromStep("half", "Half", oneHalf)!.holes).toEqual([]);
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

  test("rapids stay above the surface the previous pass left; the stock simulation agrees", () => {
    const { plate, profile, plan, paths } = program("grbl");
    const sanity = checkSanity(plate, plan.stock, profile, paths);
    expect(sanity.rapidsClear).toBe(true);
    // Deep multi-pass ops: no rapid goes below the deepest cut made so far in the same op (the old
    // code rapided to the new depth + 0.3 mm, inside the layer about to be cut).
    const checked: string[] = [];
    for (const kind of ["pocket", "slot", "face", "contour"] as const) {
      const op = plan.operations.find((o) => o.kind === kind);
      if (!op) continue;
      const segs = paths.find((p) => p.operationId === op.id)!.segs;
      if (new Set(segs.filter((s) => s.motion !== "rapid").map((s) => s.z)).size > 1) checked.push(kind);
      let deepest = Number.POSITIVE_INFINITY;
      for (const s of segs) {
        if (s.motion === "rapid") { if (deepest < Number.POSITIVE_INFINITY) expect(s.z).toBeGreaterThanOrEqual(deepest - 1e-6); }
        else deepest = Math.min(deepest, s.z);
      }
    }
    expect(checked).toEqual(expect.arrayContaining(["pocket", "slot", "contour"]));
  });

  test("the stock simulation flags a rapid into a layer no pass has cleared yet", () => {
    const stock = { xmin: 0, xmax: 40, ymin: 0, ymax: 20, zmin: 0, zmax: 10, material: "6061" as const };
    const origin = { x: 0, y: 0, z: 10 };
    const pass = (rapidZ: number) => [
      {
        operationId: "P",
        toolNumber: 1,
        toolDiameterMm: 6,
        segs: [
          { motion: "rapid" as const, x: 10, y: 10, z: 5 },
          { motion: "rapid" as const, x: 10, y: 10, z: 0.3 },
          { motion: "plunge" as const, x: 10, y: 10, z: -2, feedMmMin: 100 },
          { motion: "feed" as const, x: 30, y: 10, z: -2, feedMmMin: 500 },
          { motion: "rapid" as const, x: 30, y: 10, z: 1 },
          { motion: "rapid" as const, x: 10, y: 10, z: 1 },
          // Second pass: the old code rapided to the new depth + 0.3 mm.
          { motion: "rapid" as const, x: 10, y: 10, z: rapidZ },
          { motion: "plunge" as const, x: 10, y: 10, z: -4, feedMmMin: 100 },
        ],
      },
    ];
    const bad = rapidsIntoStock(stock, origin, pass(-3.7));
    expect(bad).toHaveLength(1);
    expect(bad[0]).toContain("rapid into uncut stock");
    expect(rapidsIntoStock(stock, origin, pass(-1.7))).toEqual([]);
    // A rapid sideways through the uncut stock top is caught as well.
    const across = pass(-1.7);
    across[0]!.segs.push({ motion: "rapid", x: 30, y: 18, z: -1 });
    expect(rapidsIntoStock(stock, origin, across)).toHaveLength(1);
  });

  test("a slot wider than the cutter is cleared to its full width", () => {
    const { plate, plan, paths } = program("grbl");
    const slot = plate.slots[0]!;
    const op = plan.operations.find((o) => o.kind === "slot")!;
    const path = paths.find((p) => p.operationId === op.id)!;
    const r = path.toolDiameterMm / 2;
    expect(path.toolDiameterMm).toBeLessThan(slot.widthMm);
    const origin = { x: plan.stock.xmin, y: plan.stock.ymin, z: plan.stock.zmax };
    const floorZ = slot.zTop - slot.depthMm - origin.z;
    const floorSegs = path.segs.filter((s) => s.motion !== "rapid" && Math.abs(s.z - floorZ) < 1e-6);
    const pts = floorSegs.map((s) => [s.x + origin.x, s.y + origin.y] as const);
    // Tool centres never leave the slot: at most half width minus the tool radius off the centreline.
    const off = (x: number, y: number) => {
      const t = Math.max(0, Math.min(1, (x - slot.x0) / (slot.x1 - slot.x0)));
      return Math.hypot(x - (slot.x0 + t * (slot.x1 - slot.x0)), y - slot.y0);
    };
    for (const [x, y] of pts) expect(off(x, y)).toBeLessThanOrEqual(slot.widthMm / 2 - r + 1e-3);
    // Every point across the width (sampled along the slot) is within the cutter of some floor move.
    const distToPath = (x: number, y: number) => {
      let best = Number.POSITIVE_INFINITY;
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1]!;
        const [bx, by] = pts[i]!;
        const l2 = (bx - ax) ** 2 + (by - ay) ** 2 || 1;
        const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / l2));
        best = Math.min(best, Math.hypot(x - (ax + t * (bx - ax)), y - (ay + t * (by - ay))));
      }
      return best;
    };
    for (let u = 0; u <= 1; u += 0.1) {
      for (let v = -slot.widthMm / 2 + 0.05; v <= slot.widthMm / 2 - 0.05; v += 0.25) {
        expect(distToPath(slot.x0 + u * (slot.x1 - slot.x0), slot.y0 + v)).toBeLessThanOrEqual(r + 1e-3);
      }
    }
    expect(slotRings(6, 3, 1.2)).toEqual([0.75, 1.5]);
    expect(slotRings(3.1, 3, 1)).toEqual([0.05]);
    expect(slotRings(3, 3, 1)).toEqual([]);
  });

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
