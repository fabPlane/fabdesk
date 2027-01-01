import { describe, expect, test } from "bun:test";
import {
  DEFAULT_PCB_MILL_FORM,
  formCutWidth,
  formFromSettings,
  parsePcbMillJob,
  parsePcbMillModel,
  pcbJobPrefix,
  settingsFromForm,
  type PcbMillForm,
} from "./pcb-mill";

describe("PCB milling job data", () => {
  test("finds the job folder and reads the preview model", () => {
    expect(pcbJobPrefix([{ path: "cam/pcb/b/toolpaths.json" }, { path: "cam/pcb/a/toolpaths.json" }])).toBe("cam/pcb/a/");
    expect(pcbJobPrefix([{ path: "cam/pcb/a/job.json" }])).toBeNull();
    expect(parsePcbMillModel(JSON.stringify({ model: { kind: "pcb_mill", sides: [], name: "x" } }))?.name).toBe("x");
    expect(parsePcbMillModel(JSON.stringify({ model: { kind: "other", sides: [] } }))).toBeNull();
    expect(parsePcbMillModel("not json")).toBeNull();
  });

  test("the form starts from a saved job's settings and round-trips through settingsFromForm", () => {
    const saved = {
      machine: "carvera_air",
      settings: {
        isolation: { tool: { kind: "endmill", diameterMm: 0.25 }, depthMm: 0.07, passes: 4, overlap: 0.55, feedMmMin: 220 },
        rivets: { outerDiameterMm: 0.8 },
        flipAxis: "y",
        autoLevel: { mode: "in_file" },
        cutout: { toolDiameterMm: 2, tabs: { count: 6 } },
        stock: { thicknessMm: 0.8 },
      },
    };
    const job = parsePcbMillJob(JSON.stringify(saved))!;
    expect(job.machine).toBe("carvera_air");
    const form = formFromSettings(job.settings);
    expect(form).toEqual({
      ...DEFAULT_PCB_MILL_FORM,
      toolKind: "endmill",
      endmillMm: 0.25,
      depthMm: 0.07,
      passes: 4,
      overlapPct: 55,
      rivetOdMm: 0.8,
      flipAxis: "y",
      autoLevel: "in_file",
      tabs: 6,
    });
    // Only what the form shows goes back: stock, feeds and the cutout tool are not sent (so they are kept).
    const sent = settingsFromForm(form);
    expect(sent).toEqual({
      isolation: { tool: { kind: "endmill", diameterMm: 0.25 }, depthMm: 0.07, passes: 4, overlap: 0.55 },
      rivets: { outerDiameterMm: 0.8 },
      flipAxis: "y",
      autoLevel: { mode: "in_file" },
      cutout: { tabs: { count: 6 } },
    });
    expect(JSON.stringify(sent)).not.toContain("thicknessMm");
    expect(JSON.stringify(sent)).not.toContain("feedMmMin");
  });

  test("bad or partial saved data falls back to the defaults", () => {
    expect(parsePcbMillJob("{")).toBeNull();
    expect(parsePcbMillJob(JSON.stringify({ settings: [] }))).toBeNull();
    expect(formFromSettings(null)).toEqual(DEFAULT_PCB_MILL_FORM);
    expect(formFromSettings({ isolation: { passes: "3", tool: { kind: "laser" } }, flipAxis: "z" })).toEqual(DEFAULT_PCB_MILL_FORM);
  });

  test("cut width follows the V-bit angle and depth", () => {
    expect(formCutWidth(DEFAULT_PCB_MILL_FORM)).toBeCloseTo(0.1536, 3);
    const end: PcbMillForm = { ...DEFAULT_PCB_MILL_FORM, toolKind: "endmill", endmillMm: 0.3 };
    expect(formCutWidth(end)).toBe(0.3);
  });
});
