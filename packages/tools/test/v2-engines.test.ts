import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  exportDrill,
  exportGerbers,
  exportOwnedSchematicSvg,
  findKicadCli,
  inspectSchematicHierarchy,
  runDrc,
} from "@fabdesk/kicad";
import { isOwnedStagingDir, withNewRouteStage } from "../src/mutation-kernel";
import { createV2Registry, V2_INSTRUCTIONS } from "../src/v2/index";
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
    expect(res.text).toContain("Drill screen: unassessed");
    expect(res.text).toContain("This drill screen excludes copper clearances");
    const screened = await invoke("board_check", { drillProfile: "jlcpcb-2layer-1oz", erc: false });
    expect(screened.json).toMatchObject({
      drillScreen: { status: "no_measurements" },
      coverage: { drc: "measured", erc: "skipped", camReadback: "unchecked", returnPaths: "unchecked" },
    });
    const report = JSON.parse(await readFile(join(project.dir, "reports/drc.json"), "utf8"));
    expect(report.drillScreen).toEqual((screened.json as typeof report).drillScreen);
    const absent = await invoke("board_check", { erc: false, camDir: "missing", railAmps: { LED_A: 1 } });
    expect(absent.json).toMatchObject({
      coverage: { camReadback: "unavailable", electricalScreen: "screened", returnPaths: "unchecked" },
      electrical: { power: expect.arrayContaining([expect.objectContaining({ net: "LED_A", amps: 1 })]) },
    });
    expect(absent.text).toContain("CAM screen unavailable");
    await expect(invoke("board_check", { erc: false, camDir: "../outside" })).rejects.toThrow();
    await expect(invoke("board_check", { drillProfile: "jlcpcb-2layer-1oz", drc: false })).rejects.toThrow("requires drc");
    expect(await readFile(join(project.dir, "reports/drc.json"), "utf8")).toContain("clearance");
    expect(await readFile(join(project.dir, "reports/erc.json"), "utf8")).toContain("pin_not_connected");
  });

  test("board_check reads split CAM exports and records their exact inputs", async () => {
    const { project, services, invoke } = await makeV2Fixture("v2-cam-screen");
    services.kicad.runDrc = async () => ({
      violations: [], unconnected: [], schematicParity: [],
      counts: { errors: 0, warnings: 0, unconnected: 0 },
    });
    const pcb = SAMPLE_PCB.trim().slice(0, -1) +
      '(footprint "test" (at 0 0)(property "Reference" "J1")' +
      '(pad "1" smd circle (at 5 5)(size 1 1)(layers "F.Cu")(net "LED_A"))))';
    await writeFile(join(project.dir, "board.kicad_pcb"), pcb);
    const dir = join(project.dir, "exports", "cam");
    for (const sub of ["gerbers", "drill"]) await mkdir(join(dir, sub), { recursive: true });
    for (const [i, layer] of ["F", "B"].entries()) {
      const data = `%TF.FileFunction,Copper,L${i + 1},${i ? "Bot" : "Top"}*%
%FSLAX46Y46*%
%MOMM*%
%ADD10C,1*%
D10*
X5000000Y-5000000D03*
M02*`;
      await writeFile(join(dir, "gerbers", "board-" + layer + "_Cu.gbr"), data);
    }
    const drill = "M48\nMETRIC\n%\nG90\nM30";
    for (const type of ["PTH", "NPTH"]) await writeFile(join(dir, "drill", "board-" + type + ".drl"), drill);
    const result = await invoke("board_check", { erc: false, camDir: "exports/cam" });
    expect(result.json).toMatchObject({
      coverage: { camReadback: "screened", returnPaths: "unchecked" },
      cam: { probes: 1, missingCount: 0, shorts: [], opens: [] },
    });
    const report = JSON.parse(await readFile(join(project.dir, "reports/drc.json"), "utf8"));
    expect(Object.keys(report.cam.inputs)).toHaveLength(4);
    expect(Object.values(report.cam.inputs)).toContain(createHash("sha256").update(drill).digest("hex"));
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
    const saved = await invoke("board_revision", { action: "save", label: "pre-route", reason: "before routing" });
    expect(saved.isError).not.toBe(true);

    const listed = await invoke("board_revision", { action: "list" });
    expect((listed.json as { checkpoints: unknown[] }).checkpoints.length).toBe(1);

    const jobs = await invoke("job_control", { action: "list" });
    expect(jobs.isError).not.toBe(true);
  });
});

function zipEntryNames(bytes: Uint8Array): string[] {
  // Parse ZIP central directory local filenames (PK\x01\x02 headers).
  const names: string[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i <= bytes.byteLength - 46; i++) {
    if (view.getUint32(i, true) === 0x02014b50) {
      const nameLen = view.getUint16(i + 28, true);
      const nameStart = i + 46;
      names.push(new TextDecoder().decode(bytes.subarray(nameStart, nameStart + nameLen)));
    }
  }
  return names.sort();
}

function attachMockBoardAdopt(services: ReturnType<typeof mockServices>) {
  const empty = { removed: {}, added: {}, changed: {} };
  const adoptedTargets: string[] = [];
  services.boardAdopt = {
    adopt: async ({ target, candidate }) => {
      adoptedTargets.push(target);
      const before = createHash("sha256").update(await readFile(target)).digest("hex");
      await copyFile(candidate, target);
      const after = createHash("sha256").update(await readFile(target)).digest("hex");
      return {
        zoneRefill: { refilled: true },
        delta: empty,
        residual: empty,
        targetSha256Before: before,
        targetSha256After: after,
        timingsMs: { adopt: 1 },
        kicadCli: "kicad-cli",
      };
    },
  };
  return adoptedTargets;
}

const VALID_KICAD_BOARD_WITH_HOLES = `(kicad_pcb
  (version 20241229)
  (generator "pcbnew")
  (generator_version "9.0")
  (general (thickness 1.6))
  (paper "A4")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (36 "B.SilkS" user "B.Silkscreen")
    (37 "F.SilkS" user "F.Silkscreen")
    (38 "B.Mask" user)
    (39 "F.Mask" user)
    (44 "Edge.Cuts" user)
    (48 "B.Fab" user)
    (49 "F.Fab" user)
  )
  (setup (pad_to_mask_clearance 0))
  (net 0 "")
  (net 1 "VCC")
  (net 2 "GND")
  (gr_rect (start 0 0) (end 30 20) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts") (uuid "11111111-1111-4111-8111-111111111111"))
  (footprint "MountingHole:MountingHole_3.2mm_M3"
    (layer "F.Cu")
    (uuid "22222222-2222-4222-8222-222222222222")
    (at 5 5)
    (property "Reference" "H1" (at 0 0 0) (layer "F.SilkS") (uuid "22222222-2222-4222-8222-222222222223"))
    (property "Value" "M3" (at 0 0 0) (layer "F.Fab") (uuid "22222222-2222-4222-8222-222222222224"))
    (pad "" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu" "*.Mask") (uuid "22222222-2222-4222-8222-222222222225"))
  )
  (footprint "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical"
    (layer "F.Cu")
    (uuid "33333333-3333-4333-8333-333333333333")
    (at 15 10)
    (property "Reference" "J1" (at 0 0 0) (layer "F.SilkS") (uuid "33333333-3333-4333-8333-333333333334"))
    (property "Value" "Conn" (at 0 0 0) (layer "F.Fab") (uuid "33333333-3333-4333-8333-333333333335"))
    (pad "1" thru_hole rect (at 0 0) (size 1.7 1.7) (drill 1.0) (layers "*.Cu" "*.Mask") (net 1 "VCC") (uuid "33333333-3333-4333-8333-333333333336"))
    (pad "2" thru_hole oval (at 0 2.54) (size 1.7 1.7) (drill 1.0) (layers "*.Cu" "*.Mask") (net 2 "GND") (uuid "33333333-3333-4333-8333-333333333337"))
  )
)
`;

describe("PR #122 root-cause regressions", () => {
  test("Item 1 (mocked): board_export gerbers -> drill -> zip writes drills.inventory.json, bundles all 15 entries, and rejects stale PCB", async () => {
    const { project, services, invoke } = await makeV2Fixture("v2-export-zip-mock");
    const gerberNames = [
      "board-F_Cu.gtl",
      "board-B_Cu.gbl",
      "board-F_Mask.gts",
      "board-B_Mask.gbs",
      "board-F_Paste.gtp",
      "board-B_Paste.gbp",
      "board-F_Silkscreen.gto",
      "board-B_Silkscreen.gbo",
      "board-Edge_Cuts.gm1",
      "board-job.gbrjob",
    ];
    const drillNames = [
      "board-PTH.drl",
      "board-NPTH.drl",
      "board-PTH-drl_map.svg",
      "board-NPTH-drl_map.svg",
      "board-drl_rpt.txt",
    ];
    services.kicad.exportGerbers = async (_cli, opts) => {
      const paths: string[] = [];
      for (const name of gerberNames) {
        const p = join(opts.outDir, name);
        await writeFile(p, `G04 ${name}*\n`);
        paths.push(p);
      }
      return { paths };
    };
    services.kicad.exportDrill = async (_cli, opts) => {
      const paths: string[] = [];
      for (const name of drillNames) {
        const p = join(opts.outDir, name);
        await writeFile(p, `drill ${name}\n`);
        paths.push(p);
      }
      return { paths };
    };

    const gRes = await invoke("board_export", { target: "gerbers" });
    expect(gRes.isError).not.toBe(true);

    const dRes = await invoke("board_export", { target: "drill" });
    expect(dRes.isError).not.toBe(true);

    const pcbSha = createHash("sha256")
      .update(await readFile(join(project.dir, "board.kicad_pcb")))
      .digest("hex");
    const drillInv = JSON.parse(
      await readFile(join(project.dir, "exports/gerbers/drills.inventory.json"), "utf8"),
    ) as { contract: string; pcbSha256: string; files: string[]; options: Record<string, unknown> };
    expect(drillInv.contract).toBe("fabplane.cam-inventory.v1");
    expect(drillInv.pcbSha256).toBe(pcbSha);
    expect(drillInv.options).toEqual({
      format: "excellon",
      separatePthNpth: true,
      mapFormat: "svg",
      report: true,
    });
    expect(drillInv.files).toEqual(drillNames);

    const zRes = await invoke("board_export", { target: "zip" });
    expect(zRes.isError).not.toBe(true);
    const zipBytes = new Uint8Array(await readFile(join(project.dir, "exports/fabrication.zip")));
    const entries = zipEntryNames(zipBytes);
    expect(entries.length).toBe(15);
    for (const expected of [...gerberNames, ...drillNames]) {
      expect(entries).toContain(`gerbers/${expected}`);
    }

    // Mutate PCB after export: zip must reject stale CAM inventory before packaging.
    await writeFile(join(project.dir, "board.kicad_pcb"), SAMPLE_PCB + "\n; edited\n");
    await expect(invoke("board_export", { target: "zip" })).rejects.toThrow(/stale/i);
  });

  test("Item 1 (real kicad-cli): board_export gerbers -> drill -> zip packages PTH/NPTH drills, maps, report, and rejects stale PCB", async () => {
    const realCli = await findKicadCli();
    if (!realCli) return;
    const { project, services, invoke } = await makeV2Fixture("v2-export-zip-real");
    await writeFile(join(project.dir, "board.kicad_pcb"), VALID_KICAD_BOARD_WITH_HOLES);
    services.kicad.resolveCli = async () => realCli;
    services.kicad.exportGerbers = (cli, opts) => exportGerbers(cli, opts);
    services.kicad.exportDrill = (cli, opts) => exportDrill(cli, opts);

    const gRes = await invoke("board_export", { target: "gerbers" });
    expect(gRes.isError).not.toBe(true);
    const dRes = await invoke("board_export", { target: "drill" });
    expect(dRes.isError).not.toBe(true);
    const zRes = await invoke("board_export", { target: "zip" });
    expect(zRes.isError).not.toBe(true);

    const entries = zipEntryNames(new Uint8Array(await readFile(join(project.dir, "exports/fabrication.zip"))));
    expect(entries.some((e) => e.endsWith("-PTH.drl"))).toBe(true);
    expect(entries.some((e) => e.endsWith("-NPTH.drl"))).toBe(true);
    expect(entries.some((e) => e.endsWith("-PTH-drl_map.svg"))).toBe(true);
    expect(entries.some((e) => e.endsWith("-NPTH-drl_map.svg"))).toBe(true);
    expect(entries.some((e) => /drl.*rpt/i.test(e) || e.endsWith(".txt"))).toBe(true);
    expect(entries.some((e) => e.includes("F_Cu"))).toBe(true);
    expect(entries.some((e) => e.includes("Edge_Cuts"))).toBe(true);

    // Editing the PCB after exporting must make zip reject the stale inventory.
    await writeFile(join(project.dir, "board.kicad_pcb"), VALID_KICAD_BOARD_WITH_HOLES + "\n");
    await expect(invoke("board_export", { target: "zip" })).rejects.toThrow(/stale/i);
  }, 60_000);

  test("Item 2: routing and unrouting nested pcb targets sub/board.kicad_pcb and keeps root board byte-identical", async () => {
    const { project, services, invoke } = await makeV2Fixture("v2-nested-pcb");
    const adoptedTargets = attachMockBoardAdopt(services);

    const rootPcb = `(kicad_pcb
  (version 20241229)
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  (net 0 "")
  (net 1 "ROOT_NET")
  (segment (start 0 0) (end 10 0) (width 0.5) (layer "F.Cu") (net "ROOT_NET") (uuid "10000000-0000-4000-8000-000000000001"))
)\n`;
    const subPcbBefore = `(kicad_pcb
  (version 20241229)
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  (net 0 "")
  (net 1 "SUB_NET")
  (segment (start 0 0) (end 10 0) (width 0.35) (layer "F.Cu") (net "SUB_NET") (uuid "20000000-0000-4000-8000-000000000001"))
)\n`;
    const subPcbRouted = `(kicad_pcb
  (version 20241229)
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  (net 0 "")
  (net 1 "SUB_NET")
  (segment (start 0 0) (end 10 0) (width 0.35) (layer "F.Cu") (net "SUB_NET") (uuid "20000000-0000-4000-8000-000000000001"))
  (segment (start 10 0) (end 20 0) (width 0.35) (layer "F.Cu") (net "SUB_NET") (uuid "20000000-0000-4000-8000-000000000002"))
)\n`;
    await writeFile(join(project.dir, "board.kicad_pcb"), rootPcb);
    await mkdir(join(project.dir, "sub"), { recursive: true });
    await writeFile(join(project.dir, "sub/board.kicad_pcb"), subPcbBefore);
    await writeFile(join(project.dir, "sub/board.kicad_pro"), SAMPLE_PRO);
    await writeFile(join(project.dir, "sub/alt.kicad_pcb"), subPcbBefore);

    let stagedText = "";
    services.design.route = async (stageDir) => {
      stagedText = await readFile(join(stageDir, "board.kicad_pcb"), "utf8");
      await writeFile(join(stageDir, "board.kicad_pcb"), subPcbRouted);
      return {
        tracks: 2,
        vias: 0,
        claimedVias: 0,
        routed: 1,
        total: 1,
        trackLengthNm: 20_000_000,
        elapsedMs: 10,
        wallMs: 10,
        timedOut: false,
        message: "routed sub",
        unrouted: [],
        log: [],
      };
    };

    let drcCalls = 0;
    services.kicad.runDrc = async () => {
      drcCalls++;
      // Call 1 = baseline (1 open), Call 2 = after route (0 opens), Call 3 = canonical adoption DRC (0 opens)
      const unconnected = drcCalls === 1 ? 1 : 0;
      return {
        violations: [],
        unconnected: unconnected
          ? [
              {
                rule: "unconnected_items",
                severity: "error",
                description: "open SUB_NET",
                items: [],
                coordinates: [],
                layers: [],
                nets: ["SUB_NET"],
                objectIds: [],
                affectedGeometry: [],
                signature: "open:SUB_NET",
              },
            ]
          : [],
        schematicParity: [],
        counts: { errors: 0, warnings: 0, unconnected },
      };
    };

    const routeRes = await invoke("board_route", {
      action: "route",
      pcb: "sub/board.kicad_pcb",
      router: "freerouting",
      adopt: "if_better",
    });
    expect(routeRes.isError).toBe(false);
    expect(stagedText).toContain("SUB_NET");
    expect(stagedText).not.toContain("ROOT_NET");
    expect(adoptedTargets).toEqual([join(project.dir, "sub/board.kicad_pcb")]);
    expect(await readFile(join(project.dir, "sub/board.kicad_pcb"), "utf8")).toBe(subPcbRouted);
    expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(rootPcb);

    // Both boards have the same basename and both hashes are in the snapshot.
    // Even replaceNewer must not authorize applying a sub-board to the default PCB.
    const candidatePath = (routeRes.json as { variants: Array<{ candidatePath: string }> }).variants[0]!.candidatePath;
    await expect(invoke("board_route", { action: "adopt", candidatePath, replaceNewer: true }))
      .rejects.toThrow(/candidate belongs to sub/i);
    const receiptPath = join(project.dir, candidatePath, "..", "origin.json");
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    delete receipt.sourcePcb;
    await writeFile(receiptPath, JSON.stringify(receipt));
    await expect(invoke("board_route", { action: "adopt", candidatePath, replaceNewer: true }))
      .rejects.toThrow(/cannot identify/i);
    expect(adoptedTargets).toHaveLength(1);
    expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(rootPcb);

    // Unroute on nested sub/board.kicad_pcb passes sub/ dir and releases it, never touching root board.
    const unroutedDirs: string[] = [];
    const releasedDirs: string[] = [];
    services.design.unroute = async (dir, _nets, approval) => {
      expect(approval).toBe("Remove locked SUB_NET");
      expect(dir).not.toBe(join(project.dir, "sub"));
      expect(await readFile(join(dir, "board.kicad_pcb"), "utf8")).toBe(subPcbRouted);
      await writeFile(join(dir, "board.kicad_pcb"), subPcbBefore);
      unroutedDirs.push(dir);
      return { tracks: 2, vias: 0 };
    };
    services.design.release = async (dir) => {
      releasedDirs.push(dir);
    };

    const unrouteRes = await invoke("board_route", {
      action: "unroute",
      locksApproved: "Remove locked SUB_NET",
      pcb: "sub/board.kicad_pcb",
      nets: ["SUB_NET"],
    });
    expect(unrouteRes.isError).not.toBe(true);
    expect(unroutedDirs).toHaveLength(1);
    expect(releasedDirs).toContain(unroutedDirs[0]!);
    expect(await readFile(join(project.dir, "sub/board.kicad_pcb"), "utf8")).toBe(subPcbBefore);
    expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(rootPcb);

    // Unsupported non-canonical basename on unroute is rejected cleanly BEFORE any mutation.
    await expect(
      invoke("board_route", { action: "unroute", pcb: "sub/alt.kicad_pcb", nets: ["SUB_NET"] }),
    ).rejects.toThrow(/board\.kicad_pcb/i);
    expect(unroutedDirs.length).toBe(1);
    expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(rootPcb);
  });

  test("Item 3: edits saved to board.kicad_sch during routing are never overwritten on adopt and reject stale adoption", async () => {
    const { project, services, invoke } = await makeV2Fixture("v2-origin-race");
    attachMockBoardAdopt(services);

    const originalSch = '(kicad_sch (version 20231120) (title_block (title "Before Route")))\n';
    const editedSch = '(kicad_sch (version 20231120) (title_block (title "Edited During Route")))\n';
    await writeFile(join(project.dir, "board.kicad_sch"), originalSch);
    const originalSchSha = createHash("sha256").update(originalSch).digest("hex");

    let stageDirUsed = "";
    services.design.route = async (stageDir) => {
      stageDirUsed = stageDir;
      // Simulate user saving a schematic edit while routing is running!
      await writeFile(join(project.dir, "board.kicad_sch"), editedSch);
      return {
        tracks: 2,
        vias: 0,
        claimedVias: 0,
        routed: 1,
        total: 1,
        trackLengthNm: 10000,
        elapsedMs: 10,
        wallMs: 10,
        timedOut: false,
        message: "routed",
        unrouted: [],
        log: [],
      };
    };

    let drcCalls = 0;
    services.kicad.runDrc = async () => {
      drcCalls++;
      return {
        violations: [],
        unconnected:
          drcCalls === 1
            ? [
                {
                  rule: "unconnected_items",
                  severity: "error",
                  description: "open",
                  items: [],
                  coordinates: [],
                  layers: [],
                  nets: ["LED_A"],
                  objectIds: [],
                  affectedGeometry: [],
                  signature: "open:1",
                },
              ]
            : [],
        schematicParity: [],
        counts: { errors: 0, warnings: 0, unconnected: drcCalls === 1 ? 1 : 0 },
      };
    };

    const routeRes = await invoke("board_route", {
      action: "route",
      router: "freerouting",
      adopt: "never",
    });
    expect(routeRes.isError).toBe(false);

    // Stage directory must NEVER contain a stale copy of board.kicad_sch.
    expect(await Bun.file(join(stageDirUsed, "board.kicad_sch")).exists()).toBe(false);

    // origin.json must record the PRE-routing schematic hash, not the post-routing edit.
    const origin = JSON.parse(await readFile(join(stageDirUsed, "origin.json"), "utf8")) as {
      files: Record<string, string>;
    };
    expect(origin.files["board.kicad_sch"]).toBe(originalSchSha);

    // Attempting to adopt the stale candidate must fail BEFORE any write and preserve editedSch.
    const candidatePath = (routeRes.json as { nextCall: { arguments: { candidatePath: string } } }).nextCall.arguments
      .candidatePath;
    await expect(invoke("board_route", { action: "adopt", candidatePath })).rejects.toThrow(/changed in the project/i);
    expect(await readFile(join(project.dir, "board.kicad_sch"), "utf8")).toBe(editedSch);
  });

  test("Item 4: default adoption rejects narrowed copper and unchanged already-connected boards, and forwards trackWidthMm + differentialPairs", async () => {
    const { project, services, invoke } = await makeV2Fixture("v2-adopt-narrow-settings");
    const adoptedTargets = attachMockBoardAdopt(services);

    const seededBoard = `(kicad_pcb
  (version 20241229)
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  (net 0 "")
  (net 1 "VCC")
  (net 2 "SIG")
  (net 3 "USB_DP")
  (net 4 "USB_DN")
  (segment (start 0 0) (end 10 0) (width 0.6) (layer "F.Cu") (net "VCC") (uuid "40000000-0000-4000-8000-000000000001"))
)\n`;
    const narrowedBoard = seededBoard.replace("(width 0.6)", "(width 0.2)");
    await writeFile(join(project.dir, "board.kicad_pcb"), seededBoard);

    const capturedSettings: Array<Record<string, unknown>> = [];
    services.design.route = async (stageDir, opts) => {
      capturedSettings.push(opts.settings ?? {});
      await writeFile(join(stageDir, "board.kicad_pcb"), narrowedBoard);
      return {
        tracks: 1,
        vias: 0,
        claimedVias: 0,
        routed: 1,
        total: 1,
        trackLengthNm: 10000,
        elapsedMs: 10,
        wallMs: 10,
        timedOut: false,
        message: "routed",
        unrouted: [],
        log: [],
      };
    };

    // Case A: Already connected (0 errors, 0 opens) -> router narrows VCC 0.6 -> 0.2mm with no improvement.
    services.kicad.runDrc = async () => ({
      violations: [],
      unconnected: [],
      schematicParity: [],
      counts: { errors: 0, warnings: 0, unconnected: 0 },
    });

    const narrowZeroRes = await invoke("board_route", {
      action: "route",
      router: "fab_router",
      widthMm: 0.3,
      pairs: [{ p: "USB_DP", n: "USB_DN", widthMm: 0.22, gapMm: 0.15, skewToleranceMm: 0.1 }],
      adopt: "if_better",
    });
    expect(narrowZeroRes.isError).toBe(false);
    expect((narrowZeroRes.json as { adopted: string | null }).adopted).toBeNull();
    expect(adoptedTargets.length).toBe(0);
    expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(seededBoard);

    // Bridge settings must use `trackWidthMm` (never `widthMm`) and `differentialPairs`!
    const s0 = capturedSettings[0]!;
    expect(s0["trackWidthMm"]).toBe(0.3);
    expect(s0["widthMm"]).toBeUndefined();
    expect(s0["differentialPairs"]).toEqual([
      { p: "USB_DP", n: "USB_DN", widthMm: 0.22, gapMm: 0.15, skewToleranceMm: 0.1 },
    ]);
    const perNet = s0["perNet"] as Array<{ net: string; widthMm: number }>;
    // Seeded VCC keeps 0.6 mm; unseeded SIG is NOT forced into perNet so trackWidthMm applies to it.
    expect(perNet.find((n) => n.net === "VCC")?.widthMm).toBe(0.6);
    expect(perNet.find((n) => n.net === "SIG")).toBeUndefined();

    // Case B: Even when opens drop (2 -> 0), unintended narrowing of VCC still blocks auto-adoption!
    let drcCalls = 0;
    services.kicad.runDrc = async () => {
      drcCalls++;
      return {
        violations: [],
        unconnected: [],
        schematicParity: [],
        counts: { errors: 0, warnings: 0, unconnected: drcCalls === 1 ? 2 : 0 },
      };
    };
    const narrowImproveRes = await invoke("board_route", {
      action: "route",
      router: "fab_router",
      adopt: "if_better",
    });
    expect((narrowImproveRes.json as { adopted: string | null }).adopted).toBeNull();
    expect(adoptedTargets.length).toBe(0);

    // Case C: Already connected (0 errors, 0 warnings, 0 opens) with NO narrowing and NO improvement -> do NOT adopt.
    services.design.route = async (stageDir) => {
      await writeFile(join(stageDir, "board.kicad_pcb"), seededBoard);
      return {
        tracks: 1,
        vias: 0,
        claimedVias: 0,
        routed: 1,
        total: 1,
        trackLengthNm: 10000,
        elapsedMs: 10,
        wallMs: 10,
        timedOut: false,
        message: "unchanged",
        unrouted: [],
        log: [],
      };
    };
    services.kicad.runDrc = async () => ({
      violations: [],
      unconnected: [],
      schematicParity: [],
      counts: { errors: 0, warnings: 0, unconnected: 0 },
    });
    const unchangedRes = await invoke("board_route", {
      action: "route",
      router: "fab_router",
      adopt: "if_better",
    });
    expect((unchangedRes.json as { adopted: string | null }).adopted).toBeNull();
    expect(adoptedTargets.length).toBe(0);

    // Lower totals cannot justify a new short, a different short, or opening a previously connected net.
    const finding = (rule: string, uuid: string, net: string) => ({
      rule, severity: "error" as const, description: rule, items: [{ uuid, description: net }],
      nets: [net], objectIds: [uuid], layers: [], coordinates: [], affectedGeometry: [], signature: rule,
    });
    const old = finding("shorting_items", "a", "SIG");
    const clearance = finding("clearance", "b", "SIG");
    const short = finding("shorting_items", "c", "VCC");
    const open = finding("unconnected_items", "d", "VCC");
    const priorOpen = finding("unconnected_items", "e", "SIG");
    for (const [violations, unconnected] of [
      [[short], []], [[old, old], []], [[], [open]],
    ] as const) {
      let first = true;
      services.kicad.runDrc = async () => {
        const errors = first ? [old, clearance] : [...violations];
        const opens = first ? [priorOpen] : [...unconnected];
        first = false;
        return { violations: errors, unconnected: opens, schematicParity: [],
          counts: { errors: errors.length, warnings: 0, unconnected: opens.length } };
      };
      const result = await invoke("board_route", { router: "fab_router", adopt: "if_better" });
      expect(result.json).toMatchObject({ adopted: null, variants: [{
        status: "candidate", newErrors: violations.length ? 1 : 0, newlyOpenNets: unconnected.length ? ["VCC"] : [],
      }] });
      expect(result.json).not.toHaveProperty("nextCall");
      expect(adoptedTargets).toHaveLength(0);
      expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(seededBoard);
    }

    // Equal counts use warnings before runtime. Labels are user supplied and may repeat.
    let call = 0;
    services.kicad.runDrc = async () => ({
      violations: [], unconnected: [], schematicParity: [],
      counts: { errors: 0, warnings: [3, 2, 1][call++]!, unconnected: 0 },
    });
    const ranked = await invoke("board_route", {
      variants: [{ label: "same", router: "fab_router" }, { label: "same", router: "fab_router" }],
      adopt: "if_better",
    });
    expect(ranked.json).toMatchObject({ variants: [
      { status: "candidate", warnings: 2 }, { status: "adopted", warnings: 1 },
    ] });
    expect(adoptedTargets).toHaveLength(1);
    adoptedTargets.length = 0;

    // Case D: Already connected (before.unconnected === 0) with DRC error reduction (2 -> 0) and no narrowing -> DOES adopt!
    let drcErrCalls = 0;
    services.kicad.runDrc = async () => {
      drcErrCalls++;
      return {
        violations: [],
        unconnected: [],
        schematicParity: [],
        counts: { errors: drcErrCalls === 1 ? 2 : 0, warnings: 0, unconnected: 0 },
      };
    };
    const errorFixedRes = await invoke("board_route", {
      action: "route",
      router: "fab_router",
      adopt: "if_better",
    });
    expect((errorFixedRes.json as { adopted: string | null }).adopted).toBe("fab_router");
    expect(adoptedTargets.length).toBe(1);
  });

  test("Item 5 (mocked + real kicad-cli): board_check persists schematicParityChecked and pcbRevision in reports/drc.json and fixes summary text", async () => {
    // Part A: mocked runDrc returning parity findings without schematicParityChecked property
    const { project, services, invoke } = await makeV2Fixture("v2-parity-meta");
    services.kicad.runDrc = async () => ({
      violations: [],
      unconnected: [],
      schematicParity: [
        {
          rule: "extra_footprint",
          severity: "warning",
          description: "Extra footprint J1",
          items: [],
          coordinates: [],
          layers: [],
          nets: [],
          objectIds: [],
          affectedGeometry: [],
          signature: "extra_footprint:J1",
        },
        {
          rule: "extra_footprint",
          severity: "warning",
          description: "Extra footprint H1",
          items: [],
          coordinates: [],
          layers: [],
          nets: [],
          objectIds: [],
          affectedGeometry: [],
          signature: "extra_footprint:H1",
        },
        {
          rule: "net_mismatch",
          severity: "error",
          description: "Net mismatch VCC",
          items: [],
          coordinates: [],
          layers: [],
          nets: ["VCC"],
          objectIds: [],
          affectedGeometry: [],
          signature: "net_mismatch:VCC",
        },
      ],
      counts: { errors: 1, warnings: 2, unconnected: 0 },
    });

    const expectedBytes = await readFile(join(project.dir, "board.kicad_pcb"));
    const expectedSha = createHash("sha256").update(expectedBytes).digest("hex");

    const res = await invoke("board_check", { erc: false });
    expect(res.isError).toBe(false);
    expect(res.text).toContain("parity=checked");
    expect(res.text).not.toContain("parity=skipped");
    expect(res.text).toContain("3 parity");

    const saved = JSON.parse(await readFile(join(project.dir, "reports/drc.json"), "utf8")) as {
      schematicParityChecked: boolean;
      pcbRevision: { sha256: string; bytes: number };
      schematicParity: unknown[];
    };
    expect(saved.schematicParityChecked).toBe(true);
    expect(saved.pcbRevision).toEqual({ sha256: expectedSha, bytes: expectedBytes.byteLength });
    expect(saved.schematicParity.length).toBe(3);

    // Part B: real kicad-cli on a valid board with an empty schematic
    const realCli = await findKicadCli();
    if (!realCli) return;
    const realFix = await makeV2Fixture("v2-parity-real");
    await writeFile(join(realFix.project.dir, "board.kicad_pcb"), VALID_KICAD_BOARD_WITH_HOLES);
    realFix.services.kicad.resolveCli = async () => realCli;
    realFix.services.kicad.runDrc = (cli, opts) => runDrc(cli, opts);

    const realRes = await realFix.invoke("board_check", { erc: false });
    expect(realRes.isError).toBe(false);
    expect(realRes.text).toContain("parity=checked");
    expect(realRes.text).not.toContain("parity=skipped");
    const realSaved = JSON.parse(
      await readFile(join(realFix.project.dir, "reports/drc.json"), "utf8"),
    ) as {
      schematicParityChecked: boolean;
      pcbRevision: { sha256: string; bytes: number };
      schematicParity: unknown[];
    };
    const realBoardBytes = await readFile(join(realFix.project.dir, "board.kicad_pcb"));
    expect(realSaved.schematicParityChecked).toBe(true);
    expect(realSaved.pcbRevision.sha256).toBe(createHash("sha256").update(realBoardBytes).digest("hex"));
    expect(realSaved.schematicParity.length).toBeGreaterThan(0);
  }, 60_000);

  test("Item 6: board_route always releases staged bridge sessions on success, failure, and cancellation", async () => {
    const { project, services, invoke, reg } = await makeV2Fixture("v2-stage-release");
    const released: string[] = [];
    const staged: string[] = [];
    services.design.release = async (dir) => {
      released.push(dir);
    };
    services.kicad.runDrc = async () => ({
      violations: [],
      unconnected: [],
      schematicParity: [],
      counts: { errors: 0, warnings: 0, unconnected: 0 },
    });

    // 1. Success path (freerouting + unrouteFirst)
    services.design.unroute = async (dir) => {
      staged.push(dir);
      return { tracks: 1, vias: 0 };
    };
    services.design.route = async (dir) => {
      if (!staged.includes(dir)) staged.push(dir);
      return {
        tracks: 1,
        vias: 0,
        claimedVias: 0,
        routed: 1,
        total: 1,
        trackLengthNm: 1000,
        elapsedMs: 5,
        wallMs: 5,
        timedOut: false,
        message: "ok",
        unrouted: [],
        log: [],
      };
    };
    const okRes = await invoke("board_route", {
      action: "route",
      router: "freerouting",
      nets: ["LED_A"],
      unrouteFirst: true,
      adopt: "never",
    });
    expect(okRes.isError).toBe(false);
    expect(released).toEqual([staged[0]!]);

    // 2. Failure path (fab_router throws)
    services.design.route = async (dir) => {
      staged.push(dir);
      throw new Error("router crashed");
    };
    const failRes = await invoke("board_route", {
      action: "route",
      router: "fab_router",
      adopt: "never",
    });
    expect(failRes.isError).toBe(true);
    expect(released).toEqual([staged[0]!, staged[1]!]);

    // 3. Cancellation path (durable job cancelled via job_control while design.route is in flight)
    let routeStarted!: () => void;
    const routeStartedPromise = new Promise<void>((r) => {
      routeStarted = r;
    });
    services.design.route = async (dir, _opts, hooks) => {
      staged.push(dir);
      routeStarted();
      await new Promise<void>((_resolve, reject) => {
        if (hooks.signal?.aborted) {
          reject(new Error("route cancelled"));
          return;
        }
        hooks.signal?.addEventListener("abort", () => reject(new Error("route cancelled")), { once: true });
      });
      throw new Error("unreachable");
    };
    const factory = contextFactory(services, project);
    const waitAc = new AbortController();
    const bgPromise = reg.invoke(
      "board_route",
      { action: "route", router: "freerouting", adopt: "never" },
      async (ref) => ({ ...(await factory({ def: reg.get("board_route")!, projectRef: ref })), signal: waitAc.signal }),
    );
    await routeStartedPromise;
    waitAc.abort();
    const running = await bgPromise;
    const jobId = (running.json as { jobId: string }).jobId;
    expect(jobId).toBeTruthy();

    const cancelled = await invoke("job_control", { action: "cancel", jobId });
    expect(cancelled.isError).not.toBe(true);
    expect(released).toEqual([staged[0]!, staged[1]!, staged[2]!]);
  });

  test("Trace Fix 1: board_route normalizes pre-KiCad-10 numeric net refs and auto-falls back from freerouting to fab_router", async () => {
    const { project, services, invoke } = await makeV2Fixture("v2-route-fixes");
    services.design.status = async () => ({
      url: "http://local", ok: true, routers: { freerouting: { ok: true }, fab_router: { ok: true } },
    });
    const pre10Board = SAMPLE_PCB.replace('(net "LED_A")', "\n    (net 1)\n  ");
    await writeFile(join(project.dir, "board.kicad_pcb"), pre10Board);

    const calls: Array<{ router: string; perNet?: Array<{ net: string; widthMm?: number }> }> = [];
    const stages: string[] = [];
    services.design.route = async (_dir, opts) => {
      expect(isOwnedStagingDir(project.dir)).toBe(false);
      expect(isOwnedStagingDir(_dir)).toBe(true);
      stages.push(_dir);
      calls.push({ router: opts.router ?? "default", perNet: opts.settings?.perNet });
      if (opts.router === "freerouting") {
        throw new Error("freerouting timed out after 300s");
      }
      return {
        tracks: 2,
        vias: 0,
        claimedVias: 0,
        routed: 1,
        total: 1,
        trackLengthNm: 2000,
        elapsedMs: 10,
        wallMs: 10,
        timedOut: false,
        message: "ok",
        unrouted: [],
        log: [],
      };
    };
    services.kicad.runDrc = async () => ({
      violations: [],
      unconnected: [],
      schematicParity: [],
      counts: { errors: 0, warnings: 0, unconnected: 0 },
    });

    const res = await invoke("board_route", { action: "route", router: "auto", adopt: "never" });
    expect(res.isError).not.toBe(true);
    expect(calls.map((c) => c.router)).toEqual(["freerouting", "fab_router"]);
    expect(stages).toHaveLength(2);
    for (const stage of stages) {
      expect(isOwnedStagingDir(stage)).toBe(false);
    }
    await expect(withNewRouteStage(project.dir, async () => {})).rejects.toThrow(/EEXIST/);
    expect(isOwnedStagingDir(project.dir)).toBe(false);
    // Must normalize numeric net `1` to declared net name `"LED_A"` (never `"1"`).
    for (const call of calls) {
      expect(call.perNet?.map((w) => w.net)).toContain("LED_A");
      expect(call.perNet?.map((w) => w.net)).not.toContain("1");
    }
  });

  test("Trace Fix 2: board_eco supports in-place rotation and does not double-join absolute candidate paths", async () => {
    const { project, invoke } = await makeV2Fixture("v2-eco-fixes");
    const boardWithFp = `(kicad_pcb
  (version 20241229)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "LED_A")
  (gr_rect (start 0 0) (end 50 40) (stroke (width 0.1) (type default)) (layer "Edge.Cuts") (uuid "edge-1"))
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (uuid "fp-u1")
    (at 20 15 0)
    (property "Reference" "U1" (at 0 0 0) (layer "F.SilkS") (uuid "p1"))
    (property "Value" "R" (at 0 0 0) (layer "F.Fab") (uuid "p2"))
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "LED_A") (uuid "pad-1"))
  )
)\n`;
    await writeFile(join(project.dir, "board.kicad_pcb"), boardWithFp);

    // Partial coordinates (x without y) should give a clean v2 error without leaking v1 tuple syntax.
    await expect(
      invoke("board_eco", {
        move: [{ ref: "U1", x: 25 }],
        adopt: false,
      }),
    ).rejects.toThrow("provide both x and y");

    // In-place rotation without x/y should succeed using current (20, 15).
    const rotRes = await invoke("board_eco", {
      move: [{ ref: "U1", rotation: 90 }],
      adopt: false,
    });
    expect(rotRes.isError).not.toBe(true);
    const rotJson = rotRes.json as { candidate?: { pcb: string } | null };
    expect(rotJson.candidate?.pcb).toBeTruthy();
    const candText = await readFile(join(project.dir, rotJson.candidate!.pcb), "utf8");
    expect(candText).toContain("(at 20 15 90)");
  });

  test("Trace Fix 3B: board_check checks pre-KiCad-10 boards on a temporary upgraded copy without mutating disk", async () => {
    const { project, services, invoke } = await makeV2Fixture("v2-check-pre10");
    const pre10Board = SAMPLE_PCB.replace('(net "LED_A")', "\n    (net 1)\n  ");
    await writeFile(join(project.dir, "board.kicad_pcb"), pre10Board);

    let checkedBoardText = "";
    let checkedBoardPath = "";
    services.kicad.runDrc = async (_cli, opts) => {
      checkedBoardPath = opts.board;
      checkedBoardText = await readFile(opts.board, "utf8");
      return {
        violations: [],
        unconnected: [],
        schematicParity: [],
        counts: { errors: 0, warnings: 0, unconnected: 0 },
        schematicParityChecked: true,
      };
    };

    const res = await invoke("board_check", { erc: false });
    expect(res.isError).toBe(false);
    expect(res.text).toContain("temporary upgraded copy");
    expect(checkedBoardPath).not.toBe(join(project.dir, "board.kicad_pcb"));
    expect(checkedBoardText).toContain('(net "LED_A")');
    expect(checkedBoardText).not.toContain("(net 1)");
    // Original board on disk must remain untouched.
    expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(pre10Board);
  });

  test("Trace Fix 4: render_view(kind='schematic') inspects hierarchy with ownedFilesOnly=true so board.kicad_pro hash matches exportOwnedSchematicSvg", async () => {
    const { project, services, invoke } = await makeV2Fixture("v2-render-sch-owned");
    let sawOwnedFilesOnly: boolean | undefined;
    services.kicad.inspectSchematicHierarchy = async (_cli, opts) => {
      sawOwnedFilesOnly = opts.ownedFilesOnly;
      return {
        rootFile: "board.kicad_sch",
        projectFile: "board.kicad_pro",
        aggregateRevision: "b".repeat(64),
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
      };
    };
    services.kicad.exportOwnedSchematicSvg = async () => ({
      sourceRevision: "b".repeat(64),
      sourceFiles: [],
      sheets: [{ name: "board.svg", svg: new TextEncoder().encode("<svg/>") }],
    });
    services.kicad.rasterizeSvg = async () => ({
      png: new Uint8Array([137, 80, 78, 71]),
      width: 640,
      height: 480,
    });

    const mockRes = await invoke("render_view", { kind: "schematic", inlineImage: false });
    expect(mockRes.isError).not.toBe(true);
    expect(sawOwnedFilesOnly).toBe(true);

    // Real kicad-cli integration check when available: verifies no aggregateRevision mismatch with board.kicad_pro!
    const realCli = await findKicadCli();
    if (!realCli) return;
    const realFix = await makeV2Fixture("v2-render-sch-real");
    await writeFile(
      join(realFix.project.dir, "board.kicad_sch"),
      '(kicad_sch (version 20231120) (generator "eeschema") (uuid "11111111-1111-1111-1111-111111111111") (paper "A4"))\n',
    );
    realFix.services.kicad.resolveCli = async () => realCli;
    realFix.services.kicad.inspectSchematicHierarchy = (cli, opts) => inspectSchematicHierarchy(cli, opts);
    realFix.services.kicad.exportOwnedSchematicSvg = (cli, opts) => exportOwnedSchematicSvg(cli, opts);
    realFix.services.kicad.rasterizeSvg = async () => ({
      png: new Uint8Array([137, 80, 78, 71]),
      width: 640,
      height: 480,
    });
    const realRes = await realFix.invoke("render_view", { kind: "schematic", inlineImage: false });
    expect(realRes.isError).not.toBe(true);
    expect(realRes.text).toContain("Rendered 1 schematic sheet(s)");
  }, 30_000);

  test("Trace Fix 5: board_revision resolves names, auto-computes expectedRevision on restore, and falls back to checkpoint diff outside git", async () => {
    const { project, services, invoke } = await makeV2Fixture("v2-revision-fixes");
    services.design.withSavedFilesRecovery = async (_dir, replace) => replace();

    const saved = await invoke("board_revision", { action: "save", name: "pre-route", reason: "baseline" });
    expect(saved.isError).not.toBe(true);

    // Mutate board on disk in this non-git temp dir (valid S-expr edit)
    await writeFile(join(project.dir, "board.kicad_pcb"), SAMPLE_PCB.replace("(width 0.35)", "(width 0.45)"));

    // Non-git diff falls back cleanly to latest checkpoint comparison
    const diffRes = await invoke("board_revision", { action: "diff" });
    expect(diffRes.isError).not.toBe(true);
    expect(diffRes.text).toContain("Project is not a git repository");

    // Restore by checkpoint name WITHOUT providing expectedRevision
    const restoreRes = await invoke("board_revision", { action: "restore", checkpointId: "pre-route" });
    expect(restoreRes.isError).not.toBe(true);
    expect(restoreRes.text).toContain("Restored checkpoint");
    expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(SAMPLE_PCB);
  });

  test("Trace Fix 6: parts_search and part_describe accept optional project, and part_describe tries footprint first for footprint libraries", async () => {
    const { services, invoke } = await makeV2Fixture("v2-parts-fixes");
    services.design.searchSymbols = async () => [{ libId: "Device:R", nickname: "Device", name: "R", description: "Resistor" }];
    services.design.searchFootprints = async () => [];
    const describeCalls: Array<{ kind: string; libId: string }> = [];
    services.design.describePart = async (kind, libId) => {
      describeCalls.push({ kind, libId });
      return { kind, libId, description: "0603", pads: [] };
    };

    const searchRes = await invoke("parts_search", { query: "R", project: "ignored-project-arg" });
    expect(searchRes.isError).not.toBe(true);

    const fpRes = await invoke("part_describe", { libId: "Resistor_SMD:R_0603_1608Metric", project: "ignored-project-arg" });
    expect(fpRes.isError).not.toBe(true);
    expect(describeCalls).toEqual([{ kind: "footprint", libId: "Resistor_SMD:R_0603_1608Metric" }]);

    await expect(invoke("part_describe", { libId: "STM32F405" })).rejects.toThrow("parts_search");
  });

  test("Trace Fix 7: pcb_inspect allows board-wide kinds with references and schematic_inspect lists available nets on unknown netNames", async () => {
    const { services, invoke } = await makeV2Fixture("v2-inspect-fixes");
    services.design.query = async (_dir, select) => {
      if (select === "components") return [{ ref: "U1", value: "MCU" }, { ref: "R1", value: "10k" }];
      if (select === "pads") return [{ component: "U1", pad: "1", net: "VCC" }];
      if (select === "board_geometry") return [{ id: "edge-1", layer: "Edge.Cuts", start: { x: 0, y: 0 }, end: { x: 50, y: 40 } }];
      if (select === "keepouts") return [{ id: "ko-1", layer: "F.Cu" }];
      return [];
    };
    const pcbRes = await invoke("pcb_inspect", {
      kinds: ["components", "board_geometry", "keepouts"],
      references: ["U1"],
    });
    expect(pcbRes.isError).not.toBe(true);
    const pcbJson = pcbRes.json as { results: Record<string, { total: number }> };
    expect(pcbJson.results["components"]?.total).toBe(1);
    expect(pcbJson.results["board_geometry"]?.total).toBe(1);
    expect(pcbJson.results["keepouts"]?.total).toBe(1);
    expect(pcbRes.text).toContain("board-wide; references filter not applied");

    services.kicad.inspectSchematicHierarchy = async () => ({
      rootFile: "board.kicad_sch",
      projectFile: "board.kicad_pro",
      aggregateRevision: "c".repeat(64),
      complete: true,
      counts: { components: 1, nets: 2, sheets: 1 },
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
    services.design.schematicInspect = async () => ({
      revision: "1",
      pcbRevision: "1",
      symbols: [],
      wires: [],
      localLabels: [],
      globalLabels: [],
      junctions: [],
      noConnects: [],
      texts: [],
      nets: [
        { name: "VCC_IN", itemIds: [] },
        { name: "GND", itemIds: [] },
      ],
      erc: { errors: 0, warnings: 0, markers: [] },
    });
    await expect(invoke("schematic_inspect", { netNames: ["VCC"] })).rejects.toThrow(
      "Available nets on this sheet: VCC_IN, GND",
    );
  });

  for (const nested of [false, true]) {
    test(`route adoption requires approval to change a group-locked track (nested=${nested})`, async () => {
      const { project, services, invoke } = await makeV2Fixture("group-lock");
      const target = join(project.dir, "board.kicad_pcb");
      const group = `(group "protected" (uuid "outer") (locked yes) (members "${nested ? "inner" : "seg-1"}"))
        ${nested ? '(group "child" (uuid "inner") (members "seg-1"))' : ""}`;
      const original = SAMPLE_PCB.replace("(segment ", group + "\n  (segment ");
      const changed = original.replace("(width 0.35)", "(width 0.55)");
      const candidatePath = ".fabdesk/v2-routes/cand-1/board.kicad_pcb";
      await mkdir(join(project.dir, ".fabdesk/v2-routes/cand-1"), { recursive: true });
      await writeFile(target, original);
      await writeFile(join(project.dir, candidatePath), changed);
      await writeFile(join(project.dir, ".fabdesk/v2-routes/cand-1/origin.json"), JSON.stringify({
        project: project.dir,
        sourcePcb: "board.kicad_pcb",
        files: { "board.kicad_pcb": createHash("sha256").update(original).digest("hex") },
      }));
      const adopted = attachMockBoardAdopt(services);
      const args = { action: "adopt", candidatePath, replaceNewer: true };
      await expect(invoke("board_route", args)).rejects.toMatchObject({
        code: "precondition",
        data: { locks: { changed: [expect.objectContaining({ uuid: "seg-1", kind: "track" })] } },
      });
      expect(adopted).toEqual([]);
      expect(await readFile(target, "utf8")).toBe(original);
      await invoke("board_route", { ...args, locksApproved: "Widen the protected LED_A track" });
      expect(adopted).toEqual([target]);
      expect(await readFile(target, "utf8")).toBe(changed);
    });
  }

  test("Trace Fix 9: board_route(action='adopt') tells agent replaceNewer: true and accepts replaceNewer=true on newer project board", async () => {
    const { project, services, invoke } = await makeV2Fixture("v2-route-replace-newer");
    const candDir = join(project.dir, ".fabdesk", "v2-routes", "cand-1");
    await mkdir(candDir, { recursive: true });
    const candBoard = join(candDir, "board.kicad_pcb");
    await writeFile(candBoard, SAMPLE_PCB.replace("(width 0.35)", "(width 0.45)"));
    await writeFile(
      join(candDir, "origin.json"),
      JSON.stringify({
        project: project.dir,
        files: { "board.kicad_pcb": createHash("sha256").update(SAMPLE_PCB).digest("hex") },
      }),
    );
    // Simulate newer edit on board.kicad_pcb after candidate creation
    await writeFile(join(project.dir, "board.kicad_pcb"), SAMPLE_PCB.replace("(width 0.35)", "(width 0.5)"));
    attachMockBoardAdopt(services);
    services.design.withSavedFilesRecovery = async (_dir, replace) => replace();
    services.kicad.runDrc = async () => ({
      violations: [],
      unconnected: [],
      schematicParity: [],
      counts: { errors: 0, warnings: 0, unconnected: 0 },
    });

    await expect(
      invoke("board_route", {
        action: "adopt",
        candidatePath: ".fabdesk/v2-routes/cand-1/board.kicad_pcb",
      }),
    ).rejects.toThrow("replaceNewer: true");

    const adopted = await invoke("board_route", {
      action: "adopt",
      candidatePath: ".fabdesk/v2-routes/cand-1/board.kicad_pcb",
      replaceNewer: true,
    });
    expect(adopted.isError).not.toBe(true);
    expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toContain("(width 0.45)");
  });

  test("Trace Fix 10: board_export(target='zip') packages CAM output directories written by board_export(target='cam')", async () => {
    const { project, invoke } = await makeV2Fixture("v2-export-zip-cam");
    const camGerbers = join(project.dir, "exports", "jlc-order", "gerbers");
    const camDrill = join(project.dir, "exports", "jlc-order", "drill");
    await mkdir(camGerbers, { recursive: true });
    await mkdir(camDrill, { recursive: true });
    await writeFile(join(camGerbers, "board-F_Cu.gbr"), "G04 test*\n");
    await writeFile(join(camDrill, "board-PTH.drl"), "M48\n");

    const autoZip = await invoke("board_export", { target: "zip", zipFilename: "order.zip" });
    expect(autoZip.isError).not.toBe(true);
    expect(autoZip.text).toContain("exports/jlc-order");
    const autoJson = autoZip.json as { files: string[]; size: number };
    expect(autoJson.files.sort()).toEqual(["drill/board-PTH.drl", "gerbers/board-F_Cu.gbr"]);
    expect(autoJson.size).toBeGreaterThan(0);

    const explicitZip = await invoke("board_export", {
      target: "zip",
      outDir: "exports/jlc-order",
      zipFilename: "explicit.zip",
    });
    expect(explicitZip.isError).not.toBe(true);
    expect(explicitZip.text).toContain("Wrote exports/explicit.zip from exports/jlc-order");
  });

  test("Round 2 Fix 1: pcb_inspect recognizes KiCad BoardLayer.BL_Edge_Cuts (47), formats human-readable layer names, and falls back to S-expr outline", async () => {
    const { services, invoke } = await makeV2Fixture("v2-outline-layer47");
    services.design.query = async (_dir, select) => {
      if (select === "board_geometry") {
        return [
          { id: "edge-47", layer: 47, kind: "rectangle", start: { x: 100, y: 100 }, end: { x: 160, y: 140 } },
          { id: "silk-40", layer: 40, kind: "segment", start: { x: 105, y: 105 }, end: { x: 115, y: 105 } },
        ];
      }
      return [];
    };
    const res = await invoke("pcb_inspect", { kinds: ["outline", "board_geometry"] });
    expect(res.isError).not.toBe(true);
    const json = res.json as {
      outline: { edgeIds: string[]; bounds: { widthMm: number; heightMm: number }; edges: Array<{ layer: string }> };
      results: { board_geometry: { rows: Array<{ id: string; layer: string }> } };
    };
    expect(json.outline.edgeIds).toEqual(["edge-47"]);
    expect(json.outline.bounds.widthMm).toBe(60);
    expect(json.outline.bounds.heightMm).toBe(40);
    expect(json.outline.edges[0]?.layer).toBe("Edge.Cuts");
    expect(json.results.board_geometry.rows.map((r) => r.layer)).toEqual(["Edge.Cuts", "F.SilkS"]);

    // Even when bridge returns empty board_geometry, S-expr fallback reads SAMPLE_PCB's 50x40 gr_rect
    services.design.query = async () => [];
    const fallbackRes = await invoke("pcb_inspect", { kinds: ["outline"] });
    const fbJson = fallbackRes.json as { outline: { bounds: { widthMm: number; heightMm: number } } };
    expect(fbJson).toMatchObject({ reader: "file", provenance: { savedRevisionConfirmed: true } });
    expect(fbJson.outline.bounds.widthMm).toBe(50);
    expect(fbJson.outline.bounds.heightMm).toBe(40);
  });

  test("Round 2 Fix 2: project_status reports each router once without contradicting bridge vs bundled snapshot", async () => {
    const { services, invoke } = await makeV2Fixture("v2-status-routers");
    services.design.status = async () => ({
      url: "http://local", ok: true, routers: { freerouting: { ok: true }, fab_router: { ok: true } },
    });
    services.routers = {
      list: () => ({
        routers: [
          { id: "fab_router", ready: true, state: "bundled" },
          { id: "freerouting", ready: true, state: "bundled" },
          { id: "krt", ready: false, state: "not_installed" },
          { id: "atlc", ready: false, state: "not_installed" },
        ],
      }),
    } as never;
    const res = await invoke("project_status", {});
    expect(res.isError).not.toBe(true);
    expect(res.text).toContain("freerouting=ready (bundled)");
    expect(res.text).toContain("fab_router=ready (bundled)");
    expect(res.text).not.toContain("freerouting=unavailable");
    expect(res.text).not.toContain("fab_router=unavailable");
    expect(res.text).not.toContain("atlc=");
  });

  test("Round 2 Fix 3: board_route scoped routing preserves non-target vias and strips exact co-located duplicate vias", async () => {
    const { project, services, invoke } = await makeV2Fixture("v2-route-scoped-vias");
    const boardWithVia = SAMPLE_PCB.replace(
      /\n\)\n$/,
      `\n  (via (at 12.5 20.5) (size 0.4) (drill 0.2) (layers "F.Cu" "B.Cu") (net "GND") (uuid "via-gnd-1"))\n)\n`,
    );
    await writeFile(join(project.dir, "board.kicad_pcb"), boardWithVia);
    services.kicad.runDrc = async () => ({
      violations: [],
      unconnected: [],
      schematicParity: [],
      counts: { errors: 0, warnings: 0, unconnected: 0 },
    });
    services.design.route = async (stageDir) => {
      const stagePcb = join(stageDir, "board.kicad_pcb");
      const cur = await readFile(stagePcb, "utf8");
      // Simulate fab_router adding a routed LED_A segment AND duplicating the existing GND via
      const mutated = cur.replace(
        /\n\)\n$/,
        `\n  (segment (start 20 5) (end 30 5) (width 0.35) (layer "F.Cu") (net "LED_A") (uuid "seg-2"))\n` +
          `  (via (at 12.5 20.5) (size 0.4) (drill 0.2) (layers "F.Cu" "B.Cu") (net "GND") (uuid "via-gnd-dup"))\n)\n`,
      );
      await writeFile(stagePcb, mutated, "utf8");
      return {
        tracks: 2,
        vias: 2,
        claimedVias: 2,
        routed: 1,
        total: 1,
        trackLengthNm: 2000,
        elapsedMs: 10,
        wallMs: 10,
        timedOut: false,
        message: "ok",
        unrouted: [],
        log: [],
      };
    };

    // Scoped route on LED_A: must keep seg-2 AND keep exactly 1 GND via (never duplicate!)
    const scopedRes = await invoke("board_route", {
      action: "route",
      router: "fab_router",
      nets: ["LED_A"],
      adopt: "never",
    });
    expect(scopedRes.isError).not.toBe(true);
    const scopedCand = (scopedRes.json as { variants: Array<{ candidatePath: string }> }).variants[0]!.candidatePath;
    const scopedText = await readFile(join(project.dir, scopedCand), "utf8");
    expect(scopedText).toContain("seg-2");
    expect((scopedText.match(/\(via /g) ?? []).length).toBe(1);

    // Full-board route (no nets): co-located duplicate via must STILL be deduplicated to 1
    const fullRes = await invoke("board_route", {
      action: "route",
      router: "fab_router",
      adopt: "never",
    });
    expect(fullRes.isError).not.toBe(true);
    const fullCand = (fullRes.json as { variants: Array<{ candidatePath: string }> }).variants[0]!.candidatePath;
    const fullText = await readFile(join(project.dir, fullCand), "utf8");
    expect((fullText.match(/\(via /g) ?? []).length).toBe(1);
  });

  test("Round 2 Fix 4 & 5: part_describe batches libIds, circuit_build accepts inline source, and V2_INSTRUCTIONS stays under Codex truncation limit", async () => {
    expect(V2_INSTRUCTIONS.length).toBeLessThanOrEqual(245);
    const { project, services, invoke } = await makeV2Fixture("v2-batch-and-inline");
    services.design.describePart = async (kind, libId) => {
      if (libId === "Device:Missing") throw new Error("not found");
      return { kind, libId, description: libId, pins: ["1","2"].map(number => ({ number, name: "~", electricalType: "passive", position: {x:0, y:0} })), pads: [] };
    };
    const batch = await invoke("part_describe", {
      libIds: ["Device:R", "Resistor_SMD:R_0603_1608Metric", "Device:Missing"],
    });
    expect(batch.isError).not.toBe(true);
    const bjson = batch.json as { parts: Array<{ kind: string; libId: string }>; errors: Array<{ libId: string }> };
    expect(bjson.parts.map((p) => `${p.kind}:${p.libId}`)).toEqual([
      "symbol:Device:R",
      "footprint:Resistor_SMD:R_0603_1608Metric",
    ]);
    expect(bjson.errors.map((e) => e.libId)).toEqual(["Device:Missing"]);

    const inlineBuild = await invoke("circuit_build", {
      source: {
        netlist: {
          components: [
            { ref: "R1", value: "1k", footprint: "Resistor_SMD:R_0603_1608Metric", libSource: { lib: "Device", part: "R" } },
          ],
          nets: [{ name: "SIG", nodes: [{ ref: "R1", pin: "1" }, { ref: "R1", pin: "2" }] }],
          noConnects: [],
        },
        board: { widthMm: 30, heightMm: 20, copperLayers: 2 },
      },
      validateOnly: true,
    });
    expect(inlineBuild.isError).not.toBe(true);
    expect(await readFile(join(project.dir, "circuit.netlist.json"), "utf8")).toContain('"ref": "R1"');
  });
});

test("board_check binds pin expectations to the checked PCB and refuses a concurrent change", async () => {
  const { project, services, invoke } = await makeV2Fixture("pin-expectations");
  const file = join(project.dir, "board.kicad_pcb");
  const pcb = '(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (footprint "x" (at 0 0) (layer "F.Cu") (property "Reference" "J1") (pad "A" smd rect (at 1 2) (size 2 1) (layers "F.Cu") (net "SDA"))))';
  await writeFile(file, pcb);
  const mating = [{ ref: "J1", side: "F.Cu", toleranceMm: 0.01, pads: [{ pad: "A", x: 1, y: 2, axisDeg: 90 }] }];
  const args = { erc: false, mating, pinChecks: [{ pad: "J1.A", net: "SCL" }] };
  const result = await invoke("board_check", args);
  expect(result.text).toContain("[PIN mismatch]");
  const report = JSON.parse(await readFile(join(project.dir,"reports/drc.json"), "utf8"));
  expect(report.pcbRevision.sha256).toBe(createHash("sha256").update(pcb).digest("hex"));
  expect(result.text).toContain("[MATING mismatch]");
  expect(report.mating[0].contacts[0].errorDeg).toBe(90);
  expect((await invoke("project_status", {})).text).toContain("same PCB bytes");
  expect(report.pinChecks[0].status).toBe("mismatch");
  await invoke("board_revision", { action: "save", name: "before-pin-fix", reason: "check recovery" });
  await writeFile(file, pcb.replace("SDA","SCL"));
  expect((await invoke("project_status", {})).text).toContain("different PCB bytes");
  expect((await invoke("board_check", args)).text).toContain("[PIN match]");
  await invoke("board_revision", { action: "restore", checkpointId: "before-pin-fix" });
  expect((await invoke("board_check", args)).text).toContain("[PIN mismatch]");
  expect(await readFile(file, "utf8")).toBe(pcb);
  const run = services.kicad.runDrc;
  services.kicad.runDrc = async (...params) => {
    const drc = await run(...params);
    await writeFile(file, pcb + "\n");
    return drc;
  };
  await expect(invoke("board_check", { erc: false, mating })).rejects.toThrow("changed during verification");
  await writeFile(file, pcb);
  await expect(invoke("board_check", args)).rejects.toThrow("changed during verification");
});

test("external edits put new PCB findings first even with limit one, preserving saved order", async () => {
  const { invoke, services, project } = await makeV2Fixture("edit-check-loop");
  const finding = (id: string) => ({
    rule: "clearance", severity: "error" as const, description: "Clearance " + id,
    items: [{ uuid: id, description: "Pad " + id, pos: { x: 1, y: 2 } }],
    coordinates: [], layers: [], nets: [], objectIds: [id], affectedGeometry: [], signature: "clearance:" + id,
  });
  let ids = ["a", "b", "b"];
  services.kicad.runDrc = async () => ({
    violations: ids.map(finding), unconnected: [], schematicParity: [],
    counts: { errors: ids.length, warnings: 0, unconnected: 0 },
  });
  const check = () => invoke("board_check", { erc: false, parity: false, limit: 1 });
  const saved = () => Bun.file(join(project.dir, "reports/drc.json")).json();
  await check();
  const initial = await saved();
  expect(initial.changes).toBeUndefined();
  await writeFile(join(project.dir, "board.kicad_pcb"), SAMPLE_PCB + "\n");
  ids = ["a", "c", "b"];
  const result = await check();
  expect(result.text).toContain("1 new, 2 repeated, 1 no longer reported");
  expect(result.text).toContain("[NEW]");
  expect(result.text).toContain("Pad c");
  const after = await saved();
  expect(after.changes).toEqual({ from: initial.pcbRevision.sha256, added: [1], retained: 2, removed: 1 });
  expect(after.violations[0].description).toBe("Clearance a");
  expect(after.projectDependencies.revision).toBe(initial.projectDependencies.revision);
  await writeFile(join(project.dir, "board.kicad_dru"), "(version 1)");
  await check();
  expect((await saved()).changes).toBeUndefined();
  services.kicad.runDrc = async () => {
    await writeFile(join(project.dir, "board.kicad_pcb"), SAMPLE_PCB);
    return after;
  };
  await expect(check()).rejects.toThrow("changed during verification");
});

test("agent ERC preserves measured desktop evidence when a later CLI fails", async () => {
  const { invoke, project, services } = await makeV2Fixture("erc-receipt");
  await writeFile(join(project.dir, "board.kicad_sch"), "(kicad_sch)");
  const report = join(project.dir, "reports/erc.json");
  await invoke("board_check", {});
  const prior = await readFile(report, "utf8");
  const drc = await Bun.file(join(project.dir, "reports/drc.json")).json();
  const erc = JSON.parse(prior);
  expect(erc.measurement.checkedRevision).toBe(drc.schematicHierarchy.aggregateRevision);
  expect(erc.measurement.revisionStable).toBe(true);
  expect(erc.projectDependencies.revision).toBe(drc.projectDependencies.revision);
  services.kicad.runErc = async (_, opts) => {
    await writeFile(opts.outFile!, "partial");
    throw Error("interrupted native check");
  };
  await expect(invoke("board_check", { drc: false, erc: true })).rejects.toThrow("interrupted");
  expect(await readFile(report, "utf8")).toBe(prior);
});

test("checking an alternate design uses its hierarchy and leaves both main reports intact", async () => {
  const { project, services, invoke } = await makeV2Fixture("alternate-reports");
  await writeFile(join(project.dir, "board.kicad_sch"), "(kicad_sch)");
  await invoke("board_check", {});
  const original = () => Promise.all(["drc", "erc"].map(name =>
    readFile(join(project.dir, "reports", name + ".json"), "utf8")));
  const saved = await original();
  const inspect = services.kicad.inspectSchematicHierarchy;
  services.kicad.inspectSchematicHierarchy = async (cli, opts) => {
    expect(opts.rootSchematic).toBe(join(project.dir, "candidate.kicad_sch"));
    return inspect(cli, opts);
  };
  await writeFile(join(project.dir, "candidate.kicad_pcb"), SAMPLE_PCB);
  await writeFile(join(project.dir, "candidate.kicad_sch"), "(kicad_sch)");
  const result = await invoke("board_check", { pcb: "candidate.kicad_pcb" });
  expect(result.text).toContain("reports/boards/");
  expect(await original()).toEqual(saved);
  await expect(invoke("board_check", { pcb:"missing.kicad_pcb", drc:false, erc:true })).rejects.toThrow();
});

test("pcb_copper and pcb_place forward owner approval to the native deletion paths", async () => {
  const { services, invoke } = await makeV2Fixture("locked-removals");
  const approvals: Array<string | undefined> = [];
  const { editBoardGeometry, placeFootprints } = services.design;
  services.design.editBoardGeometry = async (dir, edit) => {
    approvals.push(edit.locksApproved);
    expect(edit.deleteItemIds).toEqual(["track-id"]);
    expect(edit.removeNets).toEqual(["GND"]);
    return editBoardGeometry(dir, edit);
  };
  services.design.unroute = async (_dir, _nets, words) => {
    approvals.push(words);
    return { tracks: 1, vias: 0 };
  };
  services.design.placeFootprints = async (dir, placements, options) => {
    approvals.push(options?.locksApproved);
    return placeFootprints(dir, placements, options);
  };
  const locksApproved = "Remove the locked GND fan-out";
  const remove = { removeNets: ["GND"], commitRemovalOnly: true, locksApproved };
  await invoke("pcb_copper", { ...remove, deleteItemIds: ["track-id"] });
  await invoke("pcb_copper", remove);
  await invoke("pcb_place", { placements: [{ reference: "J1", rotation: 90 }], staleCopper: "remove", locksApproved });
  expect(approvals).toEqual([locksApproved, locksApproved, locksApproved]);
});

test("a waypoint file resolves pads before removing routes and uses the normal transaction", async () => {
  const { project, services, invoke } = await makeV2Fixture("path-file");
  const file = join(project.dir, "route.json");
  const calls: string[] = [];
  const pad = { component: "J1", number: "1", net: "P", x: 2, y: 3, layers: [3] };
  let pads = [pad];
  services.design.query = async () => pads;
  services.design.unroute = async () => {
    calls.push("remove");
    return { tracks: 1, vias: 0, revision: 1 };
  };
  const edit = services.design.editBoardGeometry;
  services.design.editBoardGeometry = async (dir, geometry) => {
    calls.push("edit");
    expect(geometry.tracks).toEqual([
      {start:{x:2,y:3},end:{x:4,y:3},net:"P",width:0.2,layer:3},
      {start:{x:4,y:3},end:{x:5,y:4},net:"P",width:0.2,layer:3},
    ]);
    return edit(dir, geometry);
  };
  const path = { net: "P", width: 0.2, layer: "F.Cu", points: ["J1.1",[4,3],[5,4]] };
  const apply = (input: unknown, removeNets=["P"]) => writeFile(file,JSON.stringify(input)).then(() =>
    invoke("pcb_copper",{candidateFile:"route.json",removeNets}));
  await expect(apply({paths:[path],expectedPcbRevision:"0".repeat(64)})).rejects.toThrow(/stale PCB/);
  await expect(apply({paths:[path]},["P","N"])).rejects.toThrow("No named replacement for N");
  await expect(apply({paths:[{...path,points:["J1.1",[2,3]]}]})).rejects.toThrow("Zero-length");
  await expect(apply({paths:[{...path,layer:"B.Cu"}]})).rejects.toThrow("no pad copper");
  pads = [pad,pad];
  await expect(apply({paths:[path]})).rejects.toThrow("2 matching pads");
  pads = [{...pad,net:"N"}];
  await expect(apply({paths:[path]})).rejects.toThrow("conflicts with track P");
  expect(calls).toEqual([]);
  pads = [pad];
  await apply({paths:[path]});
  expect(calls).toEqual(["remove","edit"]);
});

test("a KiCad lock permits saved reads and routing candidates but closing it never auto-adopts", async () => {
  const { project, services, invoke } = await makeV2Fixture("route-owner");
  const adopted = attachMockBoardAdopt(services);
  const lock = join(project.dir, "~board.kicad_pcb.lck");
  const board = join(project.dir, "board.kicad_pcb");
  const owner = JSON.stringify({ hostname: "bench", username: "engineer" });
  await writeFile(lock, owner);
  const status = await invoke("project_status");
  expect(status.text).toContain("~board.kicad_pcb.lck");
  expect(status.text).toContain("Saved revision");
  expect((await invoke("pcb_inspect", { kinds: ["outline"] })).isError).not.toBe(true);
  expect((await invoke("bom_extract")).isError).not.toBe(true);
  expect((await invoke("board_check", { drc: true })).isError).not.toBe(true);
  expect((await invoke("board_route", { router: "fab_router", adopt: "never" })).isError).not.toBe(true);
  expect(await readFile(lock, "utf8")).toBe(owner);

  for (const opening of [false, true]) {
    const runDrc = services.kicad.runDrc;
    let first = true;
    services.kicad.runDrc = async (cli, opts) => {
      if (first) {
        first = false;
        if (opening) await writeFile(lock, owner);
        else await rm(lock);
      }
      return runDrc(cli, opts);
    };
    const error = await invoke("board_route", { router: "fab_router", adopt: "always" })
      .then(() => null, err => err);
    expect(error?.data).toMatchObject({ code: "kicad_lock_active", adopted: false });
    expect(await Bun.file(join(project.dir, error.data.candidatePath)).exists()).toBe(true);
    expect(adopted).toHaveLength(0);
    expect(await readFile(board, "utf8")).toBe(SAMPLE_PCB);
    services.kicad.runDrc = runDrc;
  }
  expect(await readFile(lock, "utf8")).toBe(owner);
});

test("board_route releases its router governor slot before adoptCandidate admits a save slot", async () => {
  const { governor } = await import("../src/resources");
  const { services, invoke } = await makeV2Fixture("route-governor-release");
  const baseAdopt = attachMockBoardAdopt(services);
  let routerSlotsDuringAdopt = -1;
  const origAdopt = services.boardAdopt!.adopt;
  services.boardAdopt = {
    adopt: async (input) => {
      routerSlotsDuringAdopt = [...governor().running.values()].filter((j) => j.cls === "router").length;
      return origAdopt(input);
    },
  };
  let drcCalls = 0;
  services.kicad.runDrc = async () => {
    drcCalls++;
    const unconnected = drcCalls === 1 ? 1 : 0;
    return {
      violations: [],
      unconnected: unconnected
        ? [
            {
              rule: "unconnected_items",
              severity: "error" as const,
              description: "Unconnected",
              items: [{ description: "Pad 1 [SIG] of R1" }],
              coordinates: [],
              layers: [],
              nets: ["SIG"],
              objectIds: [],
              affectedGeometry: [],
              signature: "unconnected:SIG",
            },
          ]
        : [],
      schematicParity: [],
      counts: { errors: 0, warnings: 0, unconnected },
    };
  };
  const res = await invoke("board_route", { router: "fab_router", adopt: "if_better" });
  expect(res.isError).toBe(false);
  expect(baseAdopt.length).toBe(1);
  expect(routerSlotsDuringAdopt).toBe(0);
  expect(governor().running.size).toBe(0);
});

test("repair adopts an improved stage through the normal checkpointed save", async () => {
  const { project, invoke, services } = await makeV2Fixture("repair-adopt");
  const path = join(project.dir, "board.kicad_pcb");
  attachMockBoardAdopt(services);
  await writeFile(
    join(project.dir, "board.intent.json"),
    JSON.stringify({ source: "brief", minWidthMm: { LED_A: 0.4 } }),
  );
  const original = services.design.route;
  services.design.route = async (dir, opts, progress) => {
    const pcb = join(dir, "board.kicad_pcb");
    await writeFile(pcb, (await readFile(pcb, "utf8")).replace("(width 0.35)", "(width 0.4)"));
    return original(dir, opts, progress);
  };
  const result = await invoke("board_route", { action: "repair", router: "fab_router" });
  expect(result.json).toMatchObject({ adopted: true, history: [{ accepted: true }] });
  expect(result.text).toContain("checkpoint");
  expect(await readFile(path, "utf8")).toContain("(width 0.4)");
});

test("routing replies bound large lists without changing the score used for adoption", async () => {
  const { inlineScore } = await import("../src/v2/route");
  const names = Array.from({ length: 100 }, (_, i) => "N" + i);
  const score = { unconnectedItems: [], openNets: names, shortIds: names, unconnected: 321 };
  const preview = inlineScore(score);
  expect(preview.openNets).toEqual(names.slice(0, 20));
  expect(preview.shortIds).toHaveLength(20);
  expect(preview.unconnected).toBe(321);
  expect(preview).toMatchObject({ totals: { openNets: 100, shortIds: 100 } });
  expect(score.openNets).toHaveLength(100);
});

test("repair remembers stalls across registries, changing budget or geometry permits another solve", async () => {
  const { project, invoke, services } = await makeV2Fixture("repair-convergence");
  await writeFile(
    join(project.dir, "board.intent.json"),
    JSON.stringify({ source: "brief", minWidthMm: { LED_A: 0.4 } }),
  );
  const args = { action: "repair", router: "fab_router", adopt: "never" };
  for (let i = 0; i < 3; i++)
    expect((await invoke("board_route", args)).json).toMatchObject({ stop: "no progress" });
  const registry = createV2Registry();
  const factory = contextFactory(services, project);
  const run = (params: typeof args & { timeoutSeconds?: number }) =>
    registry.invoke("board_route", params, (ref) =>
      factory({ def: registry.get("board_route")!, projectRef: ref }),
    );
  expect((await run(args)).json).toMatchObject({ history: [], convergence: { shouldStop: true } });
  expect((await run({ ...args, timeoutSeconds: 50 })).json).toMatchObject({ stop: "no progress" });
  await writeFile(join(project.dir, "board.kicad_pcb"), SAMPLE_PCB.replace("(width 0.35)", "(width 0.34)"));
  expect((await run(args)).json).toMatchObject({ stop: "no progress" });
});

test("3D render reports resolved, partial and unknown model coverage without guessing from environment", async () => {
  const { services, invoke, project } = await makeV2Fixture("render-cache");
  await writeFile(join(project.dir, "board.kicad_pcb"), '(kicad_pcb (footprint "R" (property "Reference" "R1") (model "a.step")) (footprint "R" (property "Reference" "R2") (model "b.step")))');
  const render = () => invoke("render_view", { kind: "3d", inlineImage: false });
  services.kicad.prepareModels = async () => ({ warnings: [], missingModelRefs: [] });
  expect((await render()).json).toMatchObject({ modelsAvailable: true, missingModelCount: 0, warnings: [] });
  services.kicad.prepareModels = async () => ({ warnings: [], missingModelRefs: ["R2"] });
  expect((await render()).json).toMatchObject({ modelsAvailable: false, missingModelCount: 1, missingModelRefs: ["R2"] });
  services.kicad.prepareModels = async () => { throw Error("offline"); };
  expect((await render()).json).toMatchObject({ modelsAvailable: null, missingModelCount: null });
});
