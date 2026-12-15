import { describe, expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createV2Registry } from "../src/v2/index";
import { contextFactory, mockServices, tempProject } from "./mock-services";

const SAMPLE_PCB = `(kicad_pcb
  (version 20241229)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "LED_A")
  (net 2 "GND")
  (gr_rect (start 0 0) (end 50 40) (stroke (width 0.1) (type default)) (layer "Edge.Cuts") (uuid "edge-1"))
  (segment (start 5 5) (end 20 5) (width 0.35) (layer "F.Cu") (net "LED_A") (uuid "seg-1"))
)\n`;

const SAMPLE_PRO = JSON.stringify({
  meta: { filename: "board.kicad_pro", version: 3 },
  board: {
    design_settings: {
      rules: { min_track_width: 0.15, min_clearance: 0.15, min_via_diameter: 0.5 },
    },
  },
  net_settings: {
    classes: [{ name: "Default", clearance: 0.2, track_width: 0.25, via_diameter: 0.6, via_drill: 0.3 }],
  },
});

async function makeV2Fixture(name: string) {
  const project = await tempProject(name);
  await writeFile(join(project.dir, "board.kicad_pcb"), SAMPLE_PCB);
  await writeFile(join(project.dir, "board.kicad_pro"), SAMPLE_PRO);
  await writeFile(join(project.dir, "board.kicad_sch"), '(kicad_sch (version 20231120))\n');
  const services = mockServices([project]);
  const reg = createV2Registry({ includeCad: true, includeSim: true });
  const factory = contextFactory(services, project);
  const invoke = (toolName: string, args: Record<string, unknown> = {}) =>
    reg.invoke(toolName, args, (ref) => factory({ def: reg.get(toolName)!, projectRef: ref }));
  return { project, services, reg, invoke };
}

describe("Fabdesk v2 direct-engine tools", () => {
  test("pcb_inspect reads native .kicad_pro rules and outline bounds/edgeIds directly", async () => {
    const { services, invoke } = await makeV2Fixture("v2-inspect");
    services.design.query = async (_dir, select) => {
      if (select === "board_geometry") {
        return [{ id: "edge-1", layer: "Edge.Cuts", start: { x: 0, y: 0 }, end: { x: 50, y: 40 } }];
      }
      return [];
    };
    const res = await invoke("pcb_inspect", { kinds: ["outline"], includeRules: true });
    expect(res.isError).not.toBe(true);
    const json = res.json as {
      outline: { edgeIds: string[]; bounds: { widthMm: number; heightMm: number } };
      designRules: { copperLayers: string[]; netClasses: Array<{ name: string; track_width: number }> };
    };
    expect(json.outline.edgeIds).toEqual(["edge-1"]);
    expect(json.outline.bounds.widthMm).toBe(50);
    expect(json.outline.bounds.heightMm).toBe(40);
    expect(json.designRules.copperLayers).toEqual(["F.Cu", "B.Cu"]);
    expect(json.designRules.netClasses[0]?.track_width).toBe(0.25);
  });

  test("board_check runs project-severity refilled-zone DRC + ERC and returns isError=false on violations", async () => {
    const { project, services, invoke } = await makeV2Fixture("v2-check");
    const drcOpts: Array<Record<string, unknown>> = [];
    services.kicad.runDrc = async (_cli, opts) => {
      drcOpts.push(opts as unknown as Record<string, unknown>);
      return {
        violations: [
          {
            rule: "clearance",
            severity: "error",
            description: "clearance too small",
            items: [],
            coordinates: [],
            layers: ["F.Cu"],
            nets: ["LED_A"],
            objectIds: [],
            affectedGeometry: [],
            signature: "clearance:1",
          },
        ],
        unconnected: [],
        schematicParity: [],
        counts: { errors: 1, warnings: 0, unconnected: 0 },
        schematicParityChecked: true,
      };
    };
    services.kicad.inspectSchematicHierarchy = async () => ({
      rootFile: "board.kicad_sch",
      projectFile: "board.kicad_pro",
      aggregateRevision: "a".repeat(64),
      complete: true,
      counts: { components: 2, nets: 2, sheets: 1 },
      sheets: [],
      referencedFiles: ["board.kicad_sch"],
      orphanFiles: [],
      issues: [],
      source: {
        hierarchy: "native-kicad-project",
        electrical: "packaged-kicad-cli-netlist",
        kicadCli: { path: "kicad-cli", version: "10.0.0" },
      },
    });
    services.kicad.runErc = async () => ({
      violations: [
        {
          rule: "pin_not_connected",
          severity: "error",
          description: "unconnected pin",
          items: [],
          coordinates: [],
          layers: [],
          nets: [],
          objectIds: [],
          affectedGeometry: [],
          signature: "erc:1",
        },
      ],
      counts: { errors: 1, warnings: 0 },
    });

    const res = await invoke("board_check", {});
    expect(res.isError).toBe(false);
    expect(drcOpts[0]!["severity"]).toBe("project");
    expect(drcOpts[0]!["refillZones"]).toBe(true);
    expect(drcOpts[0]!["schematicParity"]).toBe(true);
    const json = res.json as { drc: { counts: { errors: number } }; erc: { counts: { errors: number } } };
    expect(json.drc.counts.errors).toBe(1);
    expect(json.erc.counts.errors).toBe(1);
    expect(await readFile(join(project.dir, "reports/drc.json"), "utf8")).toContain("clearance");
    expect(await readFile(join(project.dir, "reports/erc.json"), "utf8")).toContain("pin_not_connected");
  });

  test("parts_search searches both sides cleanly and part_describe supports inline pin-to-pad compatibility", async () => {
    const { services, invoke } = await makeV2Fixture("v2-parts");
    let compatCalled = false;
    services.design.searchSymbols = async () => [{ libId: "Device:R", nickname: "Device", name: "R", description: "Resistor" }];
    services.design.searchFootprints = async () => [{ libId: "Resistor_SMD:R_0603", nickname: "Resistor_SMD", name: "R_0603", description: "0603" }];
    services.design.describePart = async (kind, libId) => ({
      kind,
      libId,
      description: "Resistor",
      pins: [{ number: "1", name: "~", electricalType: "passive", position: { x: 0, y: 0 } }],
    });
    services.design.checkPartCompatibility = async (sym, fp) => {
      compatCalled = true;
      return {
        symbolLibId: sym,
        footprintLibId: fp,
        symbol: { kind: "symbol", libId: sym, description: "" },
        footprint: { kind: "footprint", libId: fp, description: "" },
        compatible: true,
        pinPad: { compatible: true, matched: ["1", "2"], missingPadsForPins: [], padsWithoutPins: [] },
        issues: [],
        warnings: [],
      };
    };

    const searchRes = await invoke("parts_search", { query: "resistor" });
    expect(searchRes.isError).not.toBe(true);
    expect((searchRes.json as { hits: unknown[] }).hits.length).toBe(2);

    const descRes = await invoke("part_describe", {
      kind: "symbol",
      libId: "Device:R",
      checkFootprintLibId: "Resistor_SMD:R_0603",
    });
    expect(compatCalled).toBe(true);
    expect((descRes.json as { compatibility: { compatible: boolean } }).compatibility.compatible).toBe(true);
  });

  test("circuit_build validateOnly validates without invoking build and guides native projects on missing netlist", async () => {
    const { project, services, invoke } = await makeV2Fixture("v2-build");
    let built = false;
    services.design.build = async () => {
      built = true;
      return { ok: true, errors: [], warnings: [], counts: { components: 1, nets: 1, footprintsAdded: 1, footprintsPlaced: 1 }, durationMs: 5 };
    };

    const valRes = await invoke("circuit_build", { validateOnly: true });
    expect(valRes.isError).toBe(false);
    expect(built).toBe(false);
    expect((valRes.json as { valid: boolean }).valid).toBe(true);

    await rm(join(project.dir, "circuit.netlist.json"));
    const missingRes = await invoke("circuit_build", {});
    expect(missingRes.isError).toBe(true);
    expect(missingRes.text).toContain("schematic_edit");
    expect((missingRes.json as { hasNativeFiles: boolean }).hasNativeFiles).toBe(true);
  });

  test("pcb_outline dispatches define vs resize cleanly with flat typed arguments", async () => {
    const { services, invoke } = await makeV2Fixture("v2-outline");
    let definedPts: unknown = null;
    let resizedReq: unknown = null;
    services.design.defineBoardOutline = async (_dir, pts) => {
      definedPts = pts;
      return { created: 4, replaced: 0, revision: 2, saved: true };
    };
    services.design.resizeBoardOutline = async (_dir, req) => {
      resizedReq = req;
      return {
        revision: 3,
        saved: true,
        edgeIds: req.edgeIds,
        bounds: { minX: 0, minY: 0, maxX: req.widthMm, maxY: req.heightMm },
        widthMm: req.widthMm,
        heightMm: req.heightMm,
      } as never;
    };

    const defRes = await invoke("pcb_outline", { widthMm: 40, heightMm: 25 });
    expect(defRes.isError).not.toBe(true);
    expect(Array.isArray(definedPts)).toBe(true);

    const resizeRes = await invoke("pcb_outline", {
      edgeIds: ["edge-1"],
      widthMm: 60,
      heightMm: 35,
      expectedSourceSha256: "b".repeat(64),
    });
    expect(resizeRes.isError).not.toBe(true);
    expect((resizedReq as { widthMm: number }).widthMm).toBe(60);
  });

  test("board_route preserves seed copper widths, compares side-by-side variants, and protects .kicad_pro", async () => {
    const { project, services, invoke } = await makeV2Fixture("v2-route");
    const routeCalls: Array<{ router: string; settings?: Record<string, unknown> }> = [];
    let drcCounter = 0;
    services.design.route = async (stageDir, opts) => {
      routeCalls.push({ router: opts.router, ...(opts.settings ? { settings: opts.settings } : {}) });
      // Simulate KiCad 10 mutating .kicad_pro inside the staging dir during route
      await writeFile(join(stageDir, "board.kicad_pro"), '{"meta":{"version":4}}');
      return {
        tracks: 4,
        vias: 1,
        claimedVias: 0,
        routed: 1,
        total: 1,
        trackLengthNm: 10000,
        elapsedMs: 50,
        wallMs: 50,
        timedOut: false,
        message: `${opts.router} routed`,
        unrouted: [],
        log: [],
      };
    };
    services.kicad.runDrc = async () => {
      drcCounter++;
      // Call 1 = baseline (2 opens), Call 2 = v0 (1 open), Call 3 = v1 (0 opens)
      const unconnected = drcCounter === 1 ? 2 : drcCounter === 2 ? 1 : 0;
      return {
        violations: [],
        unconnected: Array.from({ length: unconnected }, (_, i) => ({
          rule: "unconnected_items",
          severity: "error" as const,
          description: `open ${i}`,
          items: [],
          coordinates: [],
          layers: [],
          nets: ["LED_A"],
          objectIds: [],
          affectedGeometry: [],
          signature: `open:${i}`,
        })),
        schematicParity: [],
        counts: { errors: 0, warnings: 0, unconnected },
      };
    };

    const res = await invoke("board_route", {
      action: "route",
      adopt: "never",
      variants: [
        { label: "fr-fast", router: "freerouting", freeroutingPasses: 20 },
        { label: "fab", router: "fab_router" },
      ],
    });
    expect(res.isError).toBe(false);
    expect(routeCalls.length).toBe(2);
    // Seed width 0.35mm on LED_A was forwarded automatically into perNet
    const perNet0 = (routeCalls[0]!.settings?.["perNet"] ?? []) as Array<{ net: string; widthMm: number }>;
    expect(perNet0.find((n) => n.net === "LED_A")?.widthMm).toBe(0.35);

    const json = res.json as {
      variants: Array<{ label: string; unconnected: number; candidatePath: string }>;
      nextCall: { tool: string; arguments: { action: string; candidatePath: string } };
    };
    expect(json.variants.length).toBe(2);
    expect(json.nextCall.tool).toBe("board_route");
    expect(json.nextCall.arguments.candidatePath).toContain("v1-fab_router");
    // Staging .kicad_pro was restored verbatim to v3
    const stagedPro = await readFile(join(project.dir, json.nextCall.arguments.candidatePath.replace("board.kicad_pcb", "board.kicad_pro")), "utf8");
    expect(stagedPro).toBe(SAMPLE_PRO);

    // Unrouting all nets without confirmAll is refused
    await expect(invoke("board_route", { action: "unroute" })).rejects.toThrow("confirmAll=true");
  });

  test("render_view defaults to 1024px, respects inlineImage=false, and never inlines raw schematic SVG XML", async () => {
    const { services, invoke } = await makeV2Fixture("v2-render");
    const rasterWidths: number[] = [];
    services.kicad.inspectSchematicHierarchy = async () => ({
      rootFile: "board.kicad_sch",
      projectFile: "board.kicad_pro",
      aggregateRevision: "c".repeat(64),
      complete: true,
      counts: { components: 1, nets: 1, sheets: 1 },
      sheets: [],
      referencedFiles: ["board.kicad_sch"],
      orphanFiles: [],
      issues: [],
      source: {
        hierarchy: "native-kicad-project",
        electrical: "packaged-kicad-cli-netlist",
        kicadCli: { path: "kicad-cli", version: "10.0.0" },
      },
    });
    services.kicad.exportOwnedSchematicSvg = async () => ({
      sourceRevision: "c".repeat(64),
      sourceFiles: [],
      sheets: [{ name: "root", svg: new TextEncoder().encode("<svg width='100' height='100'></svg>") }],
    });
    services.kicad.rasterizeSvg = async (_svg, opts) => {
      rasterWidths.push(opts?.maxWidth ?? 0);
      return { png: new Uint8Array([137, 80, 78, 71]), width: opts?.maxWidth ?? 1024, height: 768 };
    };

    const schInline = await invoke("render_view", { kind: "schematic" });
    expect(rasterWidths[0]).toBe(1024);
    expect(schInline.images?.every((img) => img.mime === "image/png")).toBe(true);

    const schDiskOnly = await invoke("render_view", { kind: "schematic", inlineImage: false });
    expect(schDiskOnly.images).toBeUndefined();
  });

  test("board_export pos does not silently re-export Gerbers unless includeJlcPos=true", async () => {
    const { services, invoke } = await makeV2Fixture("v2-export");
    let gerberCalls = 0;
    services.kicad.exportGerbers = async () => {
      gerberCalls++;
      return { paths: [] };
    };
    services.kicad.exportPos = async (_cli, opts) => {
      await writeFile(opts.output, '"Ref","Val","Package","PosX","PosY","Rot","Side"\n"R1","1k","R_0603","10","10","0","top"\n');
      return { paths: [opts.output] };
    };

    const res = await invoke("board_export", { target: "pos" });
    expect(res.isError).not.toBe(true);
    expect(gerberCalls).toBe(0);
  });

  test("board_revision saves, lists, and compares checkpoints cleanly; job_control lists jobs", async () => {
    const { invoke } = await makeV2Fixture("v2-rev");
    const saved = await invoke("board_revision", { action: "save", name: "pre-route", reason: "before routing" });
    expect(saved.isError).not.toBe(true);

    const listed = await invoke("board_revision", { action: "list" });
    expect((listed.json as { checkpoints: unknown[] }).checkpoints.length).toBe(1);

    const jobs = await invoke("job_control", { action: "list" });
    expect(jobs.isError).not.toBe(true);
  });
});
