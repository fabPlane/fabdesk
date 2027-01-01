import { expect, test } from "bun:test";
import { BoardSettings } from "./api";
import {
  BoardGeometry,
  BoardStackup,
  CoilSpec,
  KICAD_COPPER_LAYER_LIMIT,
  NATIVE_COPPER_LAYER_LIMIT,
  defaultStackup,
  emptyGeometry,
  generateCoil,
  generateNativeCam,
  groupCopperLayers,
  kicadCompatibility,
  kicadCopperName,
  parseCoilRequest,
  stackupCrossSectionSvg,
  stackupIsometricSvg,
  validateStackup,
  visibleCopper,
} from "./stackup";

test("default 2-layer and 32-layer stacks stay KiCad-compatible", () => {
  for (const n of [1, 2, 4, 6, 8, 16, 32]) {
    const stackup = defaultStackup(n);
    expect(BoardStackup.parse(stackup).copper).toHaveLength(n);
    expect(kicadCopperName(0, n)).toBe("F.Cu");
    if (n > 1) expect(kicadCopperName(n - 1, n)).toBe("B.Cu");
    if (n === 4) {
      expect(kicadCopperName(1, n)).toBe("In1.Cu");
      expect(kicadCopperName(2, n)).toBe("In2.Cu");
    }
    const compat = kicadCompatibility(stackup);
    expect(compat.kicadCompatible).toBe(true);
    expect(compat.omitted).toHaveLength(0);
    expect(compat.projected).toHaveLength(n);
    expect(validateStackup(stackup).ok).toBe(true);
  }
});

test("a 160-layer stackup keeps every copper layer and reports KiCad extras", () => {
  const stackup = defaultStackup(NATIVE_COPPER_LAYER_LIMIT);
  expect(stackup.copper).toHaveLength(160);
  expect(stackup.dielectrics).toHaveLength(159);
  expect(stackup.copper[0]?.kicadName).toBe("F.Cu");
  expect(stackup.copper[30]?.kicadName).toBe("In30.Cu");
  expect(stackup.copper[31]?.kicadName).toBeUndefined();
  expect(stackup.copper[158]?.name).toBe("In158.Cu");
  expect(stackup.copper[159]?.kicadName).toBe("B.Cu");
  const compat = kicadCompatibility(stackup);
  expect(compat.kicadCompatible).toBe(false);
  expect(compat.kicadLayerLimit).toBe(KICAD_COPPER_LAYER_LIMIT);
  expect(compat.projected).toHaveLength(32);
  expect(compat.omitted).toHaveLength(128);
  expect(compat.omitted.some((layer) => layer.index === 31)).toBe(true);
  expect(compat.summary).toContain("would be dropped");
  expect(compat.summary).not.toContain("silently");
  const parsed = BoardStackup.parse(stackup);
  expect(parsed.copper.map((l) => l.index)).toEqual([...Array(160).keys()]);
  const issues = validateStackup(stackup);
  expect(issues.ok).toBe(true);
  expect(issues.issues.some((issue) => issue.code === "kicad_limit")).toBe(true);
});

test("project board.layers accepts 160 and still accepts existing 2-32 boards", () => {
  expect(BoardSettings.parse({ layers: 2 }).layers).toBe(2);
  expect(BoardSettings.parse({ layers: 32 }).layers).toBe(32);
  expect(BoardSettings.parse({ layers: 160 }).layers).toBe(160);
  expect(BoardSettings.safeParse({ layers: 161 }).success).toBe(false);
});

test("rejects a stackup above 160 copper layers", () => {
  const stackup = defaultStackup(160);
  const extra = {
    ...stackup,
    copper: [...stackup.copper, { index: 160, name: "In160.Cu", role: "signal" as const, thicknessUm: 35 }],
  };
  expect(BoardStackup.safeParse(extra).success).toBe(false);
});

test("via span, annular ring, and missing dielectric fail closed", () => {
  const stackup = defaultStackup(4);
  expect(
    validateStackup({
      ...stackup,
      vias: [{ id: "V1", from: 2, to: 1, drillMm: 0.3, diameterMm: 0.5, plated: true, kind: "buried" }],
    }).ok,
  ).toBe(false);
  expect(
    validateStackup({
      ...stackup,
      vias: [{ id: "V1", from: 0, to: 3, drillMm: 0.5, diameterMm: 0.52, plated: true, kind: "through" }],
    }).issues.some((issue) => issue.code === "via_ring"),
  ).toBe(true);
  expect(
    validateStackup({
      ...stackup,
      vias: [{ id: "V1", from: 0, to: 2, drillMm: 0.2, diameterMm: 0.4, plated: true, kind: "micro" }],
    }).issues.some((issue) => issue.code === "via_span" && issue.severity === "error"),
  ).toBe(true);
  expect(validateStackup({ ...stackup, dielectrics: stackup.dielectrics.slice(1) }).ok).toBe(false);
});

test("reference-plane continuity warns on a signal without an adjacent plane", () => {
  const stackup = defaultStackup(6);
  const copper = stackup.copper.map((layer, i) =>
    i === 2 || i === 3 ? { ...layer, role: "signal" as const } : layer,
  );
  const issues = validateStackup({ ...stackup, copper });
  expect(issues.ok).toBe(true);
  expect(issues.issues.some((issue) => issue.code === "reference_plane")).toBe(true);
});

test("a 4-layer board with no planes is an error; 2-layer boards stay valid", () => {
  const four = defaultStackup(4);
  const noPlanes = { ...four, copper: four.copper.map((l) => ({ ...l, role: "signal" as const })) };
  expect(validateStackup(noPlanes).ok).toBe(false);
  expect(validateStackup(defaultStackup(2)).ok).toBe(true);
});

test("parametric coil and transformer write plated layer transitions and terminals", () => {
  const stackup = defaultStackup(4);
  const spec = CoilSpec.parse({
    kind: "coil",
    centerXMm: 10,
    centerYMm: 10,
    innerRadiusMm: 1.2,
    turns: 3,
    widthMm: 0.2,
    spacingMm: 0.2,
    copper: [0, 1, 2, 3],
    net: "COIL",
  });
  const coil = generateCoil(spec, emptyGeometry(20, 20));
  expect(coil.traces).toHaveLength(4);
  expect(coil.vias).toHaveLength(3);
  expect(coil.pads).toHaveLength(2);
  expect(coil.vias.every((via) => via.plated && via.to - via.from >= 1)).toBe(true);
  expect(BoardGeometry.parse(coil).traces[0]?.points.length).toBeGreaterThan(8);
  const via0 = coil.vias[0]!;
  const via1 = coil.vias[1]!;
  const layer0End = coil.traces[0]!.points[coil.traces[0]!.points.length - 1]!;
  const layer1End = coil.traces[1]!.points[coil.traces[1]!.points.length - 1]!;
  expect(via0.x).toBeCloseTo(layer0End.x);
  expect(via0.y).toBeCloseTo(layer0End.y);
  expect(via1.x).toBeCloseTo(layer1End.x);
  expect(via1.y).toBeCloseTo(layer1End.y);
  const rOuter = Math.hypot(via0.x - 10, via0.y - 10);
  const rInner = Math.hypot(via1.x - 10, via1.y - 10);
  expect(rInner).toBeLessThan(rOuter);
  const xf = generateCoil(
    {
      ...spec,
      kind: "transformer",
      net: "PRI",
      secondaryNet: "SEC",
    },
    emptyGeometry(20, 20),
  );
  expect(xf.traces.filter((t) => t.net === "PRI").map((t) => t.copper)).toEqual([0, 1]);
  expect(xf.traces.filter((t) => t.net === "SEC").map((t) => t.copper)).toEqual([2, 3]);
  expect(xf.vias.every((via) => via.to - via.from === 1)).toBe(true);
  expect(xf.vias.some((via) => via.from === 1 && via.to === 2)).toBe(false);
  expect(xf.pads.some((p) => p.id.endsWith("-A"))).toBe(true);
});

test("natural-language coil request fills turns, width, layers, and transformer nets", () => {
  const parsed = parseCoilRequest("8-turn 6-layer planar transformer with 0.25mm trace width and 0.2mm spacing", defaultStackup(8));
  expect(parsed.kind).toBe("transformer");
  expect(parsed.turns).toBe(8);
  expect(parsed.widthMm).toBe(0.25);
  expect(parsed.spacingMm).toBe(0.2);
  expect(parsed.copper).toEqual([0, 1, 2, 3, 4, 5]);
  expect(parsed.net).toBe("PRI");
  expect(parsed.secondaryNet).toBe("SEC");
});

test("native CAM writes a Gerber for every copper layer plus drills on a 160-layer coil board", () => {
  const stackup = defaultStackup(160);
  const geometry = generateCoil(
    {
      kind: "coil",
      centerXMm: 8,
      centerYMm: 8,
      innerRadiusMm: 1,
      turns: 2,
      widthMm: 0.15,
      spacingMm: 0.15,
      copper: [0, 1, 159],
      net: "COIL",
    },
    emptyGeometry(16, 16),
  );
  const cam = generateNativeCam(stackup, geometry);
  const copper = cam.files.filter((f) => f.role === "copper");
  expect(copper).toHaveLength(160);
  expect(copper[0]?.name).toBe("board-F_Cu.gbr");
  expect(copper[31]?.name).toBe("board-In31_Cu.gbr");
  expect(copper[159]?.name).toBe("board-B_Cu.gbr");
  expect(copper.every((f) => f.contents.includes("%MOMM*%") && f.contents.includes("M02*"))).toBe(true);
  expect(cam.files.some((f) => f.name === "board-PTH-L0-L1.drl" && f.contents.includes("M48"))).toBe(true);
  expect(cam.files.some((f) => f.name === "board-PTH-L1-L159.drl" && f.contents.includes("M48"))).toBe(true);
  expect(cam.files.some((f) => f.name === "board-PTH.drl")).toBe(false);
  const through = generateNativeCam(stackup, {
    ...geometry,
    vias: [
      ...geometry.vias,
      {
        id: "through",
        net: "GND",
        x: 1,
        y: 1,
        from: 0,
        to: 159,
        drillMm: 0.3,
        diameterMm: 0.6,
        plated: true,
      },
    ],
  });
  expect(through.files.some((f) => f.name === "board-PTH.drl" && f.contents.includes("M48"))).toBe(true);
  expect(cam.report.omitted).toHaveLength(128);
  expect(cam.files.find((f) => f.role === "report")?.contents).toContain("kicadCompatible");
});

test("layer panel grouping, hide, and isolate scale to 160 layers", () => {
  const stackup = defaultStackup(160);
  const groups = groupCopperLayers(stackup);
  expect(groups.find((g) => g.role === "all")?.layers).toHaveLength(160);
  expect(groups.find((g) => g.role === "signal")?.layers.length).toBeGreaterThan(0);
  expect(groups.find((g) => g.role === "ground")?.layers.length).toBeGreaterThan(0);
  const hidden = new Set([1, 2, 3]);
  expect(visibleCopper(stackup, { hidden, isolated: null, group: "all" })).toHaveLength(157);
  expect(visibleCopper(stackup, { hidden, isolated: 40, group: "all" }).map((l) => l.index)).toEqual([40]);
  expect(visibleCopper(stackup, { hidden: new Set(), isolated: null, group: "power" }).every((l) => l.role === "power")).toBe(true);
  const section = stackupCrossSectionSvg(stackup, { hidden: new Set(), isolated: null, group: "all" });
  const iso = stackupIsometricSvg(stackup, { hidden: new Set(), isolated: 0, group: "all" });
  expect(section).toContain("F.Cu");
  expect(section).toContain("B.Cu");
  expect(iso).toContain("F.Cu");
  expect(iso).not.toContain("In40.Cu");
});

test("geometry connectivity warns when a net is split across unconnected copper", () => {
  const stackup = defaultStackup(2);
  const geometry = BoardGeometry.parse({
    contract: "fabplane.board-geometry.v1",
    version: 1,
    widthMm: 10,
    heightMm: 10,
    traces: [
      { id: "t0", copper: 0, net: "N1", widthMm: 0.2, points: [{ x: 0, y: 0 }, { x: 1, y: 0 }] },
      { id: "t1", copper: 1, net: "N1", widthMm: 0.2, points: [{ x: 0, y: 2 }, { x: 1, y: 2 }] },
    ],
    vias: [],
    pads: [
      { id: "a", copper: 0, net: "N1", x: 0, y: 0, widthMm: 0.4, heightMm: 0.4 },
      { id: "b", copper: 1, net: "N1", x: 0, y: 2, widthMm: 0.4, heightMm: 0.4 },
    ],
    polygons: [],
  });
  const issues = validateStackup(stackup, geometry);
  expect(issues.issues.some((issue) => issue.code === "connectivity")).toBe(true);
});
