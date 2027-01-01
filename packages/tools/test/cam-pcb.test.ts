import { describe, expect, test } from "bun:test";
import { cp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { CARVERA_AIR, camMachine } from "@fabdesk/protocol";
import {
  CAM_SAFETY_BANNER,
  PcbMillSettings,
  bufferGeom,
  checkMakeraDialect,
  classifyHoles,
  classifyPcbFile,
  contourSegs,
  copperGeom,
  createRegistry,
  cutoutSegs,
  findPcbInputs,
  generateJob,
  groupDrills,
  isolationOffsets,
  isolationWidth,
  makeContext,
  mirrorPoint,
  orientRing,
  outlineLoops,
  pickBit,
  placeOnBlank,
  planPcbJob,
  postMakera,
  readExcellon,
  registrationHoles,
  ringArea,
  ringsOf,
  rivetHoleMm,
  tabIntervals,
  withArena,
  writePcbMillJob,
  type PcbHole,
  type Placement,
  type ToolContext,
  type XY,
} from "../src";
import { mockServices, tempProject } from "./mock-services";

const FIX = join(import.meta.dir, "fixtures", "carvera-pcb");
const defaults = () => PcbMillSettings.parse({});

/** A 20 × 10 mm board with one 1 mm track on top, a pad on the bottom, and three holes. */
const OUTLINE = `%FSLAX46Y46*%\n%MOMM*%\n%TF.FileFunction,Profile,NP*%\n%ADD10C,0.100000*%\nD10*\nX0Y0D02*\nX20000000Y0D01*\nX20000000Y10000000D01*\nX0Y10000000D01*\nX0Y0D01*\nM02*\n`;
const TOP = `%FSLAX46Y46*%\n%MOMM*%\n%TF.FileFunction,Copper,L1,Top*%\n%ADD10C,1.000000*%\nD10*\nX5000000Y5000000D02*\nX15000000Y5000000D01*\nM02*\n`;
const BOTTOM = `%FSLAX46Y46*%\n%MOMM*%\n%TF.FileFunction,Copper,L2,Bot*%\n%ADD11R,2.000000X2.000000*%\nD11*\nX4000000Y5000000D03*\nM02*\n`;
const DRILL = [
  "M48",
  "; #@! TF.FileFunction,Plated,1,2,PTH",
  "METRIC",
  "; #@! TA.AperFunction,Plated,PTH,ViaDrill",
  "T1C0.400",
  "; #@! TA.AperFunction,Plated,PTH,ComponentDrill",
  "T2C0.800",
  "%",
  "G90",
  "T1",
  "X10.0Y5.0",
  "T2",
  "X4.0Y5.0",
  "X16.0Y5.0",
  "M30",
  "",
].join("\n");

describe("isolation geometry", () => {
  test("V-bit cut width grows with depth; an end mill does not", () => {
    expect(isolationWidth({ kind: "vbit", angleDeg: 30, tipMm: 0.1 }, 0.1)).toBeCloseTo(0.1 + 0.2 * Math.tan((15 * Math.PI) / 180), 6);
    expect(isolationWidth({ kind: "vbit", angleDeg: 60, tipMm: 0.2 }, 0.05)).toBeCloseTo(0.2 + 0.1 * Math.tan(Math.PI / 6), 6);
    expect(isolationWidth({ kind: "endmill", diameterMm: 0.4 }, 0.3)).toBe(0.4);
  });

  test("pass offsets start at half the cut width and step by width × (1 − overlap)", () => {
    const o = isolationOffsets(0.2, 3, 0.25);
    expect(o[0]).toBeCloseTo(0.1, 9);
    expect(o[1]! - o[0]!).toBeCloseTo(0.15, 9);
    expect(o[2]! - o[1]!).toBeCloseTo(0.15, 9);
  });

  test("an isolation ring around a 1 mm track sits exactly one offset away from the copper", async () => {
    await withArena((arena) => {
      const cu = copperGeom(arena, TOP);
      const d = 0.0775;
      const rings = ringsOf(arena, bufferGeom(arena, cu.geom, d));
      expect(rings).toHaveLength(1);
      const r = rings[0]!.pts;
      // Track centre line y = 5, half width 0.5: the straight sides are at y = 5 ± (0.5 + d).
      const ys = r.map((p) => p[1]);
      expect(Math.max(...ys)).toBeCloseTo(5.5 + d, 3);
      expect(Math.min(...ys)).toBeCloseTo(4.5 - d, 3);
      // Round end caps: x reaches 15 + 0.5 + d.
      expect(Math.max(...r.map((p) => p[0]))).toBeCloseTo(15.5 + d, 2);
      // Every vertex is at distance d from the track segment.
      for (const [x, y] of r) {
        const cx = Math.min(15, Math.max(5, x));
        expect(Math.hypot(x - cx, y - 5)).toBeCloseTo(0.5 + d, 2);
      }
    });
  });

  test("touching copper merges, so isolation goes around the union", async () => {
    const two = `%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,1.000000*%\nD10*\nX0Y0D02*\nX5000000Y0D01*\nX4000000Y-1000000D02*\nX4000000Y3000000D01*\nM02*\n`;
    await withArena((arena) => {
      const rings = ringsOf(arena, bufferGeom(arena, copperGeom(arena, two).geom, 0.1));
      expect(rings.filter((r) => !r.hole)).toHaveLength(1);
    });
  });

  test("climb rings run clockwise around copper and anticlockwise inside openings", () => {
    const square: XY[] = [[0, 0], [1, 0], [1, 1], [0, 1]];
    expect(ringArea(orientRing({ pts: square, hole: false }, "climb"))).toBeLessThan(0);
    expect(ringArea(orientRing({ pts: square, hole: true }, "climb"))).toBeGreaterThan(0);
    expect(ringArea(orientRing({ pts: square, hole: false }, "conventional"))).toBeGreaterThan(0);
  });

  test("outline draws chain into one closed loop", () => {
    const { loops, open } = outlineLoops(OUTLINE);
    expect(open).toBe(0);
    expect(loops).toHaveLength(1);
    expect(Math.abs(ringArea(loops[0]!))).toBeCloseTo(200, 6);
  });
});

describe("flip-axis mirroring", () => {
  const place: Placement = { originX: 0, originY: -26, offsetX: 10, offsetY: 10, stockW: 52, stockH: 46, flipAxis: "x" };

  test("bottom side mirrors about the blank's centre line", () => {
    expect(placeOnBlank([0, -26], place, "top")).toEqual([10, 10]);
    expect(placeOnBlank([0, -26], place, "bottom")).toEqual([42, 10]);
    expect(placeOnBlank([32, 0], place, "bottom")).toEqual([10, 36]);
    const yFlip = { ...place, flipAxis: "y" as const };
    expect(placeOnBlank([0, -26], yFlip, "bottom")).toEqual([10, 36]);
  });

  test("mirroring twice is the identity and the flip line is fixed", () => {
    for (const p of [[3, 4], [26, 7], [51, 45]] as XY[]) {
      expect(mirrorPoint(mirrorPoint(p, place), place)).toEqual(p);
    }
    expect(mirrorPoint([26, 12], place)).toEqual([26, 12]);
  });

  test("registration pins lie on the flip line, map onto themselves and are not symmetric along it", () => {
    for (const axis of ["x", "y"] as const) {
      const pl = { ...place, flipAxis: axis };
      const pins = registrationHoles(pl, defaults());
      expect(pins).toHaveLength(2);
      for (const pin of pins) expect(mirrorPoint([pin.x, pin.y], pl)).toEqual([pin.x, pin.y]);
      // Turning the blank over the *other* way would swap the pins; they must not land on each other.
      const other = { ...pl, flipAxis: axis === "x" ? ("y" as const) : ("x" as const) };
      const [a, b] = pins.map((p) => mirrorPoint([p.x, p.y], other));
      expect(Math.hypot(a![0] - pins[1]!.x, a![1] - pins[1]!.y)).toBeGreaterThan(2);
      expect(Math.hypot(b![0] - pins[0]!.x, b![1] - pins[0]!.y)).toBeGreaterThan(2);
    }
  });

  test("a bottom pad lands mirrored in the planned isolation", async () => {
    const s = PcbMillSettings.parse({ isolation: { passes: 1 } });
    const plan = await planPcbJob({ name: "t", top: TOP, bottom: BOTTOM, outline: OUTLINE, drills: [DRILL] }, s, CARVERA_AIR);
    const iso = plan.ops.find((o) => o.id === "iso-bottom")!;
    const xs = iso.segs.filter((x) => x.motion === "feed").map((x) => x.x);
    // Pad at design x = 4 → work x = 14, mirrored about stockW/2 = 20 → 26 (± 1 mm half pad + offset).
    expect(plan.placement.stockW).toBe(40);
    expect(Math.min(...xs)).toBeGreaterThan(24.9);
    expect(Math.max(...xs)).toBeLessThan(27.1);
    // Holes are drilled from the top, unmirrored.
    const comp = plan.holes.filter((h) => h.kind === "component").map((h) => h.x).sort((a, b) => a - b);
    expect(comp).toEqual([14, 26]);
  });
});

describe("holes, rivets and drill grouping", () => {
  test("Excellon reader keeps KiCad via / component attributes", () => {
    const ex = readExcellon(DRILL);
    expect(ex.plated).toBe(true);
    expect(ex.holes.map((h) => [h.d, h.fn])).toEqual([
      [0.4, "via"],
      [0.8, "component"],
      [0.8, "component"],
    ]);
  });

  test("Excellon reader handles implied-decimal inch files", () => {
    const ex = readExcellon("M48\nINCH,TZ\nT1C0.0320\n%\nT1\nX01Y005\nM30\n");
    expect(ex.holes).toHaveLength(1);
    expect(ex.holes[0]!.d).toBeCloseTo(0.8128, 4);
    expect(ex.holes[0]!.x).toBeCloseTo(0.0001 * 25.4, 5);
    expect(ex.holes[0]!.y).toBeCloseTo(0.0005 * 25.4, 5);
  });

  test("rivet holes are barrel plus clearance, vias only by default", () => {
    const s = defaults();
    expect(rivetHoleMm(s.rivets)).toBe(1.1);
    const holes = classifyHoles(readExcellon(DRILL).holes, s);
    expect(holes.map((h) => [h.kind, h.rivet, h.cutMm])).toEqual([
      ["via", true, 1.1],
      ["component", false, 0.8],
      ["component", false, 0.8],
    ]);
    const all = classifyHoles(readExcellon(DRILL).holes, PcbMillSettings.parse({ rivets: { outerDiameterMm: 1.4, includeComponentHoles: true } }));
    expect(all.map((h) => h.cutMm)).toEqual([1.5, 1.5, 1.5]);
    const off = classifyHoles(readExcellon(DRILL).holes, PcbMillSettings.parse({ rivets: { enabled: false } }));
    expect(off.map((h) => h.cutMm)).toEqual([0.4, 0.8, 0.8]);
  });

  test("without attributes, small plated holes are vias and NPTH holes are mounting", () => {
    const s = defaults();
    const h = classifyHoles(
      [
        { x: 0, y: 0, d: 0.5, plated: true, fn: null },
        { x: 0, y: 0, d: 1.0, plated: true, fn: null },
        { x: 0, y: 0, d: 3.2, plated: false, fn: null },
      ],
      s,
    );
    expect(h.map((x) => x.kind)).toEqual(["via", "component", "mounting"]);
  });

  test("bit choice: closest bit, at most 0.05 under and the tolerance over", () => {
    const bits = [0.6, 0.8, 1.0, 1.1, 1.2];
    expect(pickBit(0.8, bits, 0.15)).toBe(0.8);
    expect(pickBit(0.85, bits, 0.15)).toBe(0.8);
    expect(pickBit(0.9, bits, 0.15)).toBe(1.0);
    expect(pickBit(0.7, bits, 0.15)).toBe(0.8);
    expect(pickBit(1.5, bits, 0.15)).toBeNull();
  });

  test("groups by cut size; big holes go to the end mill", () => {
    const mk = (d: number, kind: PcbHole["kind"]): PcbHole => ({ x: 0, y: 0, designMm: d, cutMm: d, plated: true, kind, rivet: false });
    const groups = groupDrills([mk(0.8, "component"), mk(0.8, "component"), mk(1.1, "via"), mk(4.0, "mounting"), mk(1.65, "component")], defaults());
    expect(groups.map((g) => [g.wantMm, g.method, g.bitMm, g.count])).toEqual([
      [0.8, "drill", 0.8, 2],
      [1.1, "drill", 1.1, 1],
      [1.65, "drill", 1.5, 1],
      [4, "mill", null, 1],
    ]);
    expect(groups[2]!.note).toContain("no bit within tolerance");
  });
});

describe("cutout tabs", () => {
  test("tabs are spaced evenly along the perimeter", () => {
    expect(tabIntervals(100, 4, 2)).toEqual([
      [11.5, 13.5],
      [36.5, 38.5],
      [61.5, 63.5],
      [86.5, 88.5],
    ]);
    expect(tabIntervals(10, 4, 2)).toEqual([]);
  });

  test("deep laps lift over the tabs; shallow laps do not", () => {
    const square: XY[] = [[0, 0], [0, 25], [25, 25], [25, 0]];
    const segs = cutoutSegs([{ pts: square, outer: true }], {
      depth: 1.8, stepdown: 0.5, safeZ: 2, feed: 250, plunge: 60, tabTopZ: -1.0, tabCount: 4, tabWidth: 3.5,
    });
    const feeds = segs.filter((s) => s.motion !== "rapid");
    expect(Math.min(...feeds.map((s) => s.z))).toBeCloseTo(-1.8, 6);
    const zs = new Set(feeds.map((s) => s.z));
    expect([...zs].sort((a, b) => a - b)).toEqual([-1.8, -1.5, -1, -0.5]);
    // At full depth, the tool is at tab height for 4 × 3.5 mm of the 100 mm perimeter.
    let atTab = 0;
    let lastDeep = -1;
    for (let i = 1; i < segs.length; i++) if (segs[i]!.z === -1.8) lastDeep = i;
    for (let i = 1; i <= lastDeep + 1 && i < segs.length; i++) {
      const a = segs[i - 1]!;
      const b = segs[i]!;
      if (b.motion === "feed" && a.z === -1 && b.z === -1 && segs.slice(0, i).some((s) => s.z === -1.8)) atTab += Math.hypot(b.x - a.x, b.y - a.y);
    }
    expect(atTab).toBeCloseTo(4 * 3.5, 1);
  });

  test("registration holes are pecked; board holes are one plunge", async () => {
    const plan = await planPcbJob({ name: "t", top: TOP, bottom: BOTTOM, outline: OUTLINE, drills: [DRILL] }, defaults(), CARVERA_AIR);
    const reg = plan.ops.find((o) => o.kind === "registration")!;
    const firstHole = reg.segs.slice(0, reg.segs.findIndex((x, i) => i > 0 && (x.x !== reg.segs[0]!.x || x.y !== reg.segs[0]!.y)));
    expect(firstHole.filter((x) => x.motion === "plunge").map((x) => x.z)).toEqual([-1.5, -3, -4.5, -5.6]);
    const drill = plan.ops.find((o) => o.id === "drill-0.8")!;
    expect(drill.segs.filter((x) => x.motion === "plunge")).toHaveLength(2);
  });

  test("contours start at the vertex nearest the previous ring", () => {
    const segs = contourSegs([[[10, 10], [11, 10], [11, 11]], [[0, 0], [1, 0], [1, 1]]], 0.1, 2, 300, 100);
    expect(segs[0]).toMatchObject({ motion: "rapid", x: 0, y: 0 });
  });
});

describe("Carvera Air G-code", () => {
  test("machine profile", () => {
    expect(camMachine("carvera_air")).toBe(CARVERA_AIR);
    expect(CARVERA_AIR.workAreaMm).toEqual({ x: 300, y: 200, z: 130 });
    expect(CARVERA_AIR.atc).toBe(false);
    expect(CARVERA_AIR.spindleRpm.max).toBeLessThanOrEqual(13000);
  });

  test("dialect checker catches what the Carvera does not do", () => {
    const good = `(${CAM_SAFETY_BANNER})\nG21\nG90\nM6 T1\nM3 S12000\nG1 X1 F100\nM5\nM2\n`;
    expect(checkMakeraDialect(good)).toEqual([]);
    expect(checkMakeraDialect(good.replace("M2\n", "M30\n"))).toContain("M30 does nothing on Carvera; end with M2");
    expect(checkMakeraDialect(good.replace("G21", "G20"))).toEqual(expect.arrayContaining(["G20 (inch) is not used on Carvera"]));
    expect(checkMakeraDialect(good.replace("M5\n", "M5\nG28\n"))).toContain("G28 is a clearance move on Carvera, not home");
    expect(checkMakeraDialect(good.replace("M6 T1\nM3 S12000", "M3 S12000\nM6 T1"))).toContain("tool change while the spindle is running");
  });

  test("small 2-layer job: snapshot of the drill file and dialect checks on every file", async () => {
    const plan = await planPcbJob({ name: "tiny", top: TOP, bottom: BOTTOM, outline: OUTLINE, drills: [DRILL] }, defaults(), CARVERA_AIR);
    expect(plan.files.map((f) => f.name)).toEqual([
      "00-registration.nc",
      "01-top-isolation.nc",
      "02-drill.nc",
      "03-bottom-isolation.nc",
      "04-cutout.nc",
    ]);
    const flipLine = "flipped left-to-right about X 20";
    const texts = plan.files.map((file) =>
      postMakera({ machine: CARVERA_AIR, boardName: "tiny", file, ops: file.opIds.map((id) => plan.ops.find((o) => o.id === id)!), tools: plan.tools, settings: plan.settings, flipLine, autoLevel: plan.autoLevel[file.side] }),
    );
    for (const t of texts) expect(checkMakeraDialect(t)).toEqual([]);
    expect(texts[2]).toMatchSnapshot();
    // Two tool changes in the drill file (0.8 mm components, 1.1 mm via rivets), each a manual pause.
    expect(texts[2]!.match(/^M6 T\d+$/gm)).toEqual(["M6 T2", "M6 T3"]);
    expect(texts[2]).toContain("(TOOL CHANGE: fit T3 1.1 mm drill. The Makera Carvera Air has no tool changer");
    expect(texts[3]).toContain("BEFORE RUNNING: Lift the board off.");
  });

  test("auto-level modes", async () => {
    const run = async (mode: "off" | "controller" | "in_file") => {
      const s = PcbMillSettings.parse({ autoLevel: { mode } });
      const plan = await planPcbJob({ name: "t", top: TOP, outline: OUTLINE, drills: [] }, s, CARVERA_AIR);
      const f = plan.files.find((x) => x.opIds.includes("iso-top"))!;
      return postMakera({ machine: CARVERA_AIR, boardName: "t", file: f, ops: f.opIds.map((id) => plan.ops.find((o) => o.id === id)!), tools: plan.tools, settings: s, flipLine: "", autoLevel: plan.autoLevel.top });
    };
    const inFile = await run("in_file");
    const m495 = inFile.split("\n").find((l) => l.startsWith("M495"))!;
    expect(m495).toMatch(/^M495 X[\d.]+ Y[\d.]+ A[\d.]+ B[\d.]+ I\d J\d H2$/);
    // Probing comes before the cutting tool is fitted.
    expect(inFile.indexOf("M495")).toBeLessThan(inFile.indexOf("M6 T1"));
    expect(await run("controller")).toContain("AUTO-LEVEL recommended: in Makera Controller tick Auto Leveling");
    expect(await run("off")).not.toContain("AUTO-LEVEL");
  });

  test("single-sided board: no registration, cutout from the top", async () => {
    const plan = await planPcbJob({ name: "t", top: TOP, outline: OUTLINE, drills: [DRILL] }, defaults(), CARVERA_AIR);
    expect(plan.registration).toEqual([]);
    expect(plan.files.map((f) => f.name)).toEqual(["00-top-isolation.nc", "01-drill.nc", "02-cutout.nc"]);
    expect(plan.ops.find((o) => o.id === "cutout")!.side).toBe("top");
  });

  test("a blank larger than the work area is refused", async () => {
    const big = OUTLINE.replace(/X20000000/g, "X320000000");
    await expect(planPcbJob({ name: "t", top: TOP, outline: big, drills: [] }, defaults(), CARVERA_AIR)).rejects.toThrow("does not fit");
  });

  test("spindle speeds outside the Air's range are clamped with a warning", async () => {
    const s = PcbMillSettings.parse({ isolation: { rpm: 20000 } });
    const plan = await planPcbJob({ name: "t", top: TOP, outline: OUTLINE, drills: [] }, s, CARVERA_AIR);
    expect(plan.ops.find((o) => o.id === "iso-top")!.rpm).toBe(13000);
    expect(plan.warnings.join(" ")).toContain("using 13000 rpm");
  });
});

describe("KiCad 2-layer board (usb-timer fixture)", () => {
  test("file roles come from Gerber X2 / Excellon attributes", async () => {
    const roles = await Promise.all(
      ["usb-timer-F_Cu.gtl", "usb-timer-B_Cu.gbl", "usb-timer-Edge_Cuts.gm1", "usb-timer-PTH.drl", "usb-timer-NPTH.drl"].map(async (n) =>
        classifyPcbFile(n, await readFile(join(FIX, n), "utf8")),
      ),
    );
    expect(roles).toEqual(["top", "bottom", "outline", "drill", "drill"]);
  });

  test("writes the job set, every file in the Carvera dialect and inside the blank", async () => {
    const project = await tempProject("cam-pcb-job");
    const { files, names } = await findPcbInputs(FIX);
    const { job, plan, nc, setupMd } = await writePcbMillJob(project.dir, files, names, defaults(), CARVERA_AIR, "usb-timer");
    expect(plan.board).toEqual({ widthMm: 32, heightMm: 26 });
    expect(plan.doubleSided).toBe(true);
    expect(job.sanity).toEqual({ ok: true, issues: [] });
    expect(Object.keys(nc)).toEqual(["00-registration.nc", "01-top-isolation.nc", "02-drill.nc", "03-bottom-isolation.nc", "04-cutout.nc"]);
    for (const text of Object.values(nc)) {
      expect(text.startsWith(`(${CAM_SAFETY_BANNER})`)).toBe(true);
      expect(checkMakeraDialect(text)).toEqual([]);
    }
    // 19 vias become rivet holes; the 0.6 mm via pads are too small for them, which the job says.
    expect(plan.holes.filter((h) => h.rivet)).toHaveLength(19);
    expect(plan.warnings.join(" ")).toContain("19 via pad(s) are no wider than the 1.1 mm rivet hole");
    expect(plan.drillGroups.map((g) => [g.wantMm, g.bitMm, g.count])).toEqual([
      [0.8, 0.8, 2],
      [1.1, 1.1, 19],
    ]);
    const tabs = plan.ops.find((o) => o.id === "cutout")!.tabs!;
    expect(tabs).toHaveLength(4);
    for (const t of tabs) {
      let len = 0;
      for (let i = 1; i < t.length; i++) len += Math.hypot(t[i]![0] - t[i - 1]![0], t[i]![1] - t[i - 1]![1]);
      expect(len).toBeCloseTo(2 + 1.5, 1); // tab width + tool diameter along the tool-centre path
    }
    expect(setupMd).toContain("## Flip and registration");
    expect(setupMd).toContain("Turn the blank over left-to-right, about the vertical line X = 26 mm");
    const written = JSON.parse(await readFile(join(project.dir, job.toolpathsRel), "utf8")) as { model: { sides: Array<{ side: string; ops: Array<{ kind: string }> }> } };
    expect(written.model.sides.map((s) => s.side)).toEqual(["top", "bottom"]);
    expect(written.model.sides[0]!.ops.map((o) => o.kind)).toEqual(["registration", "isolation", "drill", "drill"]);
    expect(written.model.sides[1]!.ops.map((o) => o.kind)).toEqual(["isolation", "cutout"]);
    expect(await readFile(join(project.dir, job.previewRel.top!), "utf8")).toContain("<svg");
  });

  test("cam_pcb_mill tool reads a project folder and keeps settings for the next run", async () => {
    const project = await tempProject("cam-pcb-tool");
    await cp(FIX, join(project.dir, "exports", "cam", "gerbers"), { recursive: true });
    const services = mockServices([project]);
    const registry = createRegistry();
    const ctx = (ref?: string): ToolContext => makeContext({ services, project: ref ? project : null });
    const invoke = (args: Record<string, unknown>) => registry.invoke("cam_pcb_mill", { project: project.id, ...args }, (ref) => ctx(ref));
    const first = (await invoke({ inputDir: "exports/cam/gerbers", name: "usb-timer", settings: { flipAxis: "y", isolation: { passes: 3 } } })) as { text: string; json?: { job?: { files: unknown[] } } };
    expect(first.json?.job?.files).toHaveLength(5);
    expect(first.text).toContain("Wrote 5 G-code file(s) to cam/pcb/usb-timer/");
    const second = (await invoke({ inputDir: "exports/cam/gerbers", name: "usb-timer" })) as { json?: { job?: { settings: { flipAxis: string; isolation: { passes: number } } } } };
    expect(second.json?.job?.settings.flipAxis).toBe("y");
    expect(second.json?.job?.settings.isolation.passes).toBe(3);
    const md = await readFile(join(project.dir, "cam/pcb/usb-timer/setup.md"), "utf8");
    expect(md).toContain("front-to-back");
  });

  test("a partial settings update merges over the saved settings instead of resetting them", async () => {
    const project = await tempProject("cam-pcb-merge");
    await cp(FIX, join(project.dir, "exports", "cam", "gerbers"), { recursive: true });
    const services = mockServices([project]);
    const registry = createRegistry();
    const ctx = (ref?: string): ToolContext => makeContext({ services, project: ref ? project : null });
    type Out = { json?: { job?: { settings: PcbMillSettings } } };
    const invoke = async (args: Record<string, unknown>) =>
      ((await registry.invoke("cam_pcb_mill", { project: project.id, inputDir: "exports/cam/gerbers", name: "m", ...args }, (ref) => ctx(ref))) as Out).json!.job!.settings;
    await invoke({
      settings: {
        stock: { thicknessMm: 0.8 },
        drill: { bitsMm: [0.7, 1.1], rpm: 9000 },
        cutout: { toolDiameterMm: 2, feedMmMin: 180 },
        isolation: { tool: { kind: "endmill", diameterMm: 0.2 }, feedMmMin: 220 },
      },
    });
    // What the desktop form sends: only the fields it shows.
    const s = await invoke({ settings: { isolation: { depthMm: 0.08, passes: 3 }, flipAxis: "y" } });
    expect(s.isolation).toMatchObject({ depthMm: 0.08, passes: 3, feedMmMin: 220, tool: { kind: "endmill", diameterMm: 0.2 } });
    expect(s.flipAxis).toBe("y");
    expect(s.stock).toEqual({ thicknessMm: 0.8, marginMm: 10 });
    expect(s.drill.bitsMm).toEqual([0.7, 1.1]);
    expect(s.drill.rpm).toBe(9000);
    expect(s.cutout).toMatchObject({ toolDiameterMm: 2, feedMmMin: 180, tabs: { count: 4 } });
    // A new tool kind replaces the old tool whole; its own defaults fill in.
    const v = await invoke({ settings: { isolation: { tool: { kind: "vbit" } } } });
    expect(v.isolation.tool).toEqual({ kind: "vbit", angleDeg: 30, tipMm: 0.1 });
    expect(v.stock.thicknessMm).toBe(0.8);
    // Bounds still apply to a partial update.
    await expect(invoke({ settings: { stock: { thicknessMm: 99 } } })).rejects.toThrow();
  });
});

describe("3-axis CAM with the Carvera Air profile", () => {
  test("machine: carvera_air posts Makera G-code and clamps the spindle", async () => {
    const project = await tempProject("cam-carvera-3axis");
    const { job, nc, plan } = await generateJob(project.dir, {
      part: "fixture-plate",
      machine: "carvera_air",
      material: "6061",
      stockMm: { length: 90, width: 70, height: 12 },
      viseWidthMm: 100,
    });
    expect(job.controller).toBe("makera");
    expect(nc).toMatch(/^M6 T\d+$/m);
    expect(nc.trimEnd().split("\n").slice(-2)[0]).toBe("M2");
    expect(nc).not.toMatch(/^M30$/m);
    expect(nc).not.toMatch(/G43/);
    for (const op of plan.operations) expect(op.speeds.rpm).toBeLessThanOrEqual(13000);
  });
});
