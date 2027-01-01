import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CAM_MACHINES } from "@fabdesk/protocol";
import { PcbMillView } from "./PcbMillPanel";
import {
  DEFAULT_PCB_MILL_FORM,
  PCB_LAYERS,
  drawPcbSide,
  formCutWidth,
  parsePcbMillModel,
  pcbJobPrefix,
  settingsFromForm,
  type PcbPreviewModel,
} from "./pcb-mill-model";

const model: PcbPreviewModel = {
  schema: 1,
  kind: "pcb_mill",
  name: "demo",
  machine: { id: "carvera_air", label: "Makera Carvera Air", workAreaMm: { x: 300, y: 200, z: 130 } },
  stock: { w: 40, h: 30, thicknessMm: 1.6 },
  flip: { axis: "x", at: 20 },
  board: [[[10, 10], [30, 10], [30, 20], [10, 20]]],
  sides: [
    {
      side: "top",
      copper: [[[12, 12], [18, 12], [18, 14], [12, 14]]],
      ops: [
        { id: "reg-3", kind: "registration", title: "pins", toolNumber: 4, cuts: [], holes: [{ x: 20, y: 3, d: 3, kind: "registration", rivet: false }, { x: 20, y: 25.5, d: 3, kind: "registration", rivet: false }] },
        { id: "iso-top", kind: "isolation", title: "iso", toolNumber: 1, cuts: [[[11.9, 11.9], [18.1, 11.9], [18.1, 14.1]]], holes: [] },
        { id: "drill-1.1", kind: "drill", title: "vias", toolNumber: 3, cuts: [], holes: [{ x: 15, y: 15, d: 1.1, kind: "via", rivet: true }] },
        { id: "drill-0.8", kind: "drill", title: "comp", toolNumber: 2, cuts: [], holes: [{ x: 25, y: 15, d: 0.8, kind: "component", rivet: false }] },
      ],
    },
    {
      side: "bottom",
      copper: [],
      ops: [{ id: "cutout", kind: "cutout", title: "cut", toolNumber: 5, cuts: [[[9, 9], [31, 9], [31, 21], [9, 21], [9, 9]]], holes: [] }],
    },
  ],
  files: [
    { name: "00-registration.nc", title: "Registration pin holes", side: "top", opIds: ["reg-3"] },
    { name: "01-top-isolation.nc", title: "Top copper isolation", side: "top", opIds: ["iso-top"] },
  ],
  tools: [{ number: 1, name: "30° V-bit" }],
  warnings: ["19 via pad(s) are no wider than the 1.1 mm rivet hole"],
};

describe("PCB milling preview model", () => {
  test("finds the job folder and parses only PCB models", () => {
    expect(pcbJobPrefix([{ path: "cam/jobs/x/job.json" }, { path: "cam/pcb/demo/toolpaths.json" }])).toBe("cam/pcb/demo/");
    expect(pcbJobPrefix([{ path: "cam/pcb/demo/inputs/a.gbr" }])).toBeNull();
    expect(parsePcbMillModel(JSON.stringify({ model }))?.name).toBe("demo");
    expect(parsePcbMillModel(JSON.stringify({ model: { ...model, kind: "3axis" } }))).toBeNull();
    expect(parsePcbMillModel("{")).toBeNull();
  });

  test("Y points up and rivet / registration holes get their own layers", () => {
    const all = new Set(PCB_LAYERS.map((l) => l.id));
    const d = drawPcbSide(model, "top", all, 10, 0);
    expect(d.counts).toEqual({ isolation: 1, drill: 1, rivet: 1, registration: 2, cutout: 0 });
    const pin = d.holes.find((h) => h.layer === "registration")!;
    // y = 3 mm on a 30 mm blank is near the bottom of the picture.
    expect(pin.cy).toBeCloseTo((30 - 3) * 10, 6);
    expect(d.holes.find((h) => h.layer === "rivet")!.r).toBeCloseTo(5.5, 6);
  });

  test("layer toggles hide paths and holes but keep counts", () => {
    const d = drawPcbSide(model, "top", new Set(["drill"]), 10, 0);
    expect(d.paths).toEqual([]);
    expect(d.holes.map((h) => h.layer)).toEqual(["drill"]);
    expect(d.counts.rivet).toBe(1);
  });

  test("bottom view mirrors the board outline about the flip line", () => {
    const off = { ...model, board: [[[0, 10], [5, 10], [5, 20], [0, 20]] as Array<[number, number]>] };
    const d = drawPcbSide(off, "bottom", new Set(), 1, 0);
    expect(d.board.startsWith("M40.0 20.0")).toBe(true);
  });

  test("form settings map to cam_pcb_mill settings", () => {
    const s = settingsFromForm({ ...DEFAULT_PCB_MILL_FORM, toolKind: "endmill", endmillMm: 0.3, overlapPct: 50, flipAxis: "y" });
    expect(s).toMatchObject({ isolation: { tool: { kind: "endmill", diameterMm: 0.3 }, overlap: 0.5 }, flipAxis: "y", autoLevel: { mode: "controller" } });
    expect(formCutWidth(DEFAULT_PCB_MILL_FORM)).toBeCloseTo(0.1536, 3);
  });
});

describe("PcbMillView", () => {
  const props = {
    machines: CAM_MACHINES,
    machineId: "carvera_air",
    onMachine: () => {},
    form: DEFAULT_PCB_MILL_FORM,
    onForm: () => {},
    running: false,
    error: null,
    onGenerate: () => {},
  };

  test("shows the Carvera Air profile with its limits", () => {
    const html = renderToStaticMarkup(<PcbMillView {...props} model={null} />);
    expect(html).toContain("Makera Carvera Air");
    expect(html).toContain("300 × 200 × 130 mm");
    expect(html).toContain("3,000–13,000 rpm");
    expect(html).toContain("manual — M6 pauses for each bit");
    expect(html).toContain("Generate G-code");
  });

  test("renders the preview, run order and warnings", () => {
    const html = renderToStaticMarkup(<PcbMillView {...props} model={model} />);
    expect(html).toContain('aria-label="Toolpath preview, top"');
    expect(html).toContain("00-registration.nc");
    expect(html).toContain("19 via pad(s)");
    expect(html).toContain("Regenerate G-code");
    expect(html).toContain("Bottom (flipped)");
  });
});
