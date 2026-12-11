import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drcInputFromFile, designHash, locateProject, findPairs, legacyNetRefs, parseBoard, parseSexpr, profile, pyRound, readAcceptanceState, readProjectSettings, valueSi } from "../src/index";



import { onboard, readRequirements, runAcceptance } from "./native-fixture";

const fp = (ref: string, x: number, y: number, pads: Array<[string, string, number, number]>, extra = "", value = "10k") => `
	(footprint "Lib:${ref}"
		${extra}
		(layer "F.Cu")
		(at ${x} ${y} 90)
		(property "Reference" "${ref}" (at 0 0))
		(property "Value" "${value}" (at 0 0))
		${pads.map(([n, net, px, py]) => `(pad "${n}" smd rect (at ${px} ${py}) (size 0.6 0.6) (layers "F.Cu" "F.Paste") (net "${net}"))`).join("\n")}
	)`;
const seg = (x1: number, y1: number, x2: number, y2: number, w: number, layer: string, net: string) =>
  `\n	(segment (start ${x1} ${y1}) (end ${x2} ${y2}) (width ${w}) (layer "${layer}") (net "${net}"))`;

const BOARD = `(kicad_pcb (version 20250114)
	(layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
	(setup (stackup (layer "F.Cu" (type "copper") (thickness 0.035)) (layer "dielectric 1" (type "core") (thickness 0.2) (material "FR4") (epsilon_r 4.5))))
	(gr_rect (start 0 0) (end 40 30) (layer "Edge.Cuts"))
	${fp("J1", 5, 5, [["1", "VIN", 0, 0], ["2", "GND", 1, 0]])}
	${fp("R1", 20, 10, [["1", "VIN", -1, 0], ["2", "SIG", 1, 0]], "", "4k7")}
	${fp("U1", 30, 20, [["1", "USB_DP", 0, 0], ["2", "USB_DN", 1, 0], ["3", "VIN", 2, 0], ["4", "GND", 3, 0]], "", "IC")}
	${fp("H1", 2, 2, [])}
	(zone (net "GND") (net_name "GND") (layers "In1.Cu") (uuid "z"))
	(zone (layers "F.Cu") (uuid "keepout"))
	${seg(0, 0, 10, 0, 0.1, "F.Cu", "VIN")}
	${seg(0, 5, 10, 5, 0.15, "F.Cu", "USB_DP")}
	${seg(0, 5.3, 10, 5.3, 0.15, "F.Cu", "USB_DN")}
	(via (at 3 3) (size 0.5) (drill 0.3) (layers "F.Cu" "B.Cu") (net "GND"))
)`;
const PRO = JSON.stringify({
  net_settings: {
    classes: [
      { name: "Default", track_width: 0.15, clearance: 0.13 },
      { name: "Power", track_width: 0.4 },
      { name: "USB", track_width: 0.15, diff_pair_width: 0.15, diff_pair_gap: 0.2 },
    ],
    netclass_patterns: [{ pattern: "USB_*", netclass: "USB" }],
    netclass_assignments: { VIN: "Power" },
  },
  board: { design_settings: { rules: { min_track_width: 0.1, min_clearance: 0.1 } } },
});

describe("s-expression and board model", () => {
  test("parses quoted strings with escapes and nesting", () => {
    expect(parseSexpr('(a "x \\"y\\"" (b 1 2) c)')).toEqual(["a", 'x "y"', ["b", "1", "2"], "c"]);
    expect(() => parseSexpr("(a (b)")).toThrow();
  });
  test("reads footprints, pads, tracks, vias, zones, stackup and outline", () => {
    const b = parseBoard(BOARD);
    expect(b.footprints.size).toBe(4);
    expect(b.pads).toHaveLength(8);
    const u1 = b.pads.find((p) => p.ref === "U1" && p.pad === "2")!;
    expect(u1.x).toBeCloseTo(30 + 1 * Math.cos(Math.PI / 2) + 0, 6); // rotated 90 degrees about the footprint origin
    expect(b.segments).toHaveLength(3);
    expect(b.vias[0]).toMatchObject({ kind: "through", net: "GND" });
    expect(b.zones).toEqual([{ net: "GND", layers: ["In1.Cu"] }]); // the rule area is not copper
    expect(b.copperLayers).toEqual(["F.Cu", "In1.Cu", "B.Cu"]);
    expect(b.stackup[1]).toMatchObject({ thickness: 0.2, epsilonR: 4.5 });
    expect(b.outline).toEqual({ minX: 0, minY: 0, maxX: 40, maxY: 30 });
    expect(legacyNetRefs("\n\t\t(net 12)")).toBe(1);
  });
});

describe("onboarding", () => {
  test("pair finding, values", () => {
    expect(findPairs(["USB_DP", "USB_DN", "CLK_P", "CLK_M", "LONE_P", "X"])).toEqual([
      ["CLK_P", "CLK_M"],
      ["USB_DP", "USB_DN"],
    ]);
    expect(valueSi("4k7")).toBeCloseTo(4700);
    expect(valueSi("100n")).toBeCloseTo(1e-7);
    expect(valueSi("DNP")).toBeNull();
  });
});

describe("acceptance", () => {
  test("plane_layers as {layer: net} (the toolkit's current form) means the same layers as the list", () => {
    const base = { schema: "X", stack_policy: { copper_layers: ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"], ground_net: "GND", via_spans: {} } };
    const asMap = profile({ ...base, stack_policy: { ...base.stack_policy, plane_layers: { "In1.Cu": "GND", "In2.Cu": "GND" } } } as never);
    const asList = profile({ ...base, stack_policy: { ...base.stack_policy, plane_layers: ["In1.Cu", "In2.Cu"] } } as never);
    expect([...asMap.planes].sort()).toEqual(["In1.Cu", "In2.Cu"]);
    expect([...asList.planes].sort()).toEqual(["In1.Cu", "In2.Cu"]);
  });
  const settings = readProjectSettings(PRO);

  const clean = { violations: [], unconnected: 0, parity: 0 };
  const board = parseBoard(BOARD);
  test("pyRound follows Python on ties and exact values", () => {
    expect(pyRound(0.125, 2)).toBe(0.12);
    expect(pyRound(0.375, 2)).toBe(0.38);
    expect(pyRound(95.175, 2)).toBe(95.17);
    expect(pyRound(2.675, 2)).toBe(2.67);
    expect(pyRound(-0.125, 2)).toBe(-0.12);
  });
});

describe("onboard + runAcceptance on a project", () => {
  let dir = "";
  afterAll(async () => dir && (await rm(dir, { recursive: true, force: true })));
});

describe("design hash and project confinement", () => {
  const sheet = (file: string) => `(kicad_sch (sheet (property "Sheetname" "s") (property "Sheetfile" "${file}")))`;
  test("every referenced sheet is hashed: two folders deep and outside the project", async () => {
    const root = await mkdtemp(join(tmpdir(), "dh-"));
    const dir = join(root, "proj");
    await mkdir(join(dir, "hw", "power"), { recursive: true });
    await mkdir(join(root, "common"), { recursive: true });
    await writeFile(join(dir, "board.kicad_pcb"), "(kicad_pcb)");
    await writeFile(join(dir, "board.kicad_sch"), sheet("hw/power/psu.kicad_sch") + sheet("../common/x.kicad_sch"));
    await writeFile(join(dir, "hw", "power", "psu.kicad_sch"), sheet("ldo.kicad_sch"));
    await writeFile(join(dir, "hw", "power", "ldo.kicad_sch"), "(kicad_sch ldo-a)");
    await writeFile(join(root, "common", "x.kicad_sch"), "(kicad_sch x-a)");
    const h0 = await designHash(dir);
    expect(Object.keys(h0.files)).toEqual(expect.arrayContaining(["hw/power/psu.kicad_sch", "hw/power/ldo.kicad_sch", "../common/x.kicad_sch"]));
    await writeFile(join(dir, "hw", "power", "ldo.kicad_sch"), "(kicad_sch ldo-b)");
    const h1 = await designHash(dir);
    expect(h1.design).not.toBe(h0.design);
    await writeFile(join(root, "common", "x.kicad_sch"), "(kicad_sch x-b)");
    expect((await designHash(dir)).design).not.toBe(h1.design);
    await rm(join(root, "common", "x.kicad_sch"));
    expect((await designHash(dir)).files["../common/x.kicad_sch"]).toBe("MISSING");
  });
  test("locateProject refuses a board outside the project, keeps absolute paths inside it", async () => {
    const root = await mkdtemp(join(tmpdir(), "lp-"));
    const dir = join(root, "proj");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "board.kicad_pcb"), "(kicad_pcb)");
    await writeFile(join(root, "other.kicad_pcb"), "(kicad_pcb)");
    expect((await locateProject(dir, join(dir, "board.kicad_pcb"))).stem).toBe("board");
    await expect(locateProject(dir, "../other.kicad_pcb")).rejects.toThrow(/outside the project/);
    await expect(locateProject(dir, join(root, "other.kicad_pcb"))).rejects.toThrow(/outside the project/);
    await symlink(join(root, "other.kicad_pcb"), join(dir, "link.kicad_pcb"));
    await expect(locateProject(dir, "link.kicad_pcb")).rejects.toThrow(/outside the project/);
  });
  test("automatic discovery confines both the default name and the only board", async () => {
    const root = await mkdtemp(join(tmpdir(), "lp-auto-"));
    const dir = join(root, "proj");
    await mkdir(dir);
    const outside = join(root, "other.kicad_pcb");
    await writeFile(outside, "(kicad_pcb)");
    for (const name of ["board.kicad_pcb", "panel.kicad_pcb"]) {
      const link = join(dir, name);
      await symlink(outside, link);
      await expect(locateProject(dir)).rejects.toThrow(/outside the project/);
      await rm(link);
    }
  });
});
