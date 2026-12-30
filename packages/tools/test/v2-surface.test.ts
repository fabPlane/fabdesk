import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createV2Registry,
  isMcpV2Enabled,
  V2_CAD_TOOLS,
  V2_CORE_TOOL_NAMES,
  V2_CORE_TOOLS,
  V2_INSTRUCTIONS,
  V2_SIM_TOOLS,
  v2ToolsMarkdown,
} from "../src/v2/index";
import { createRegistry, createUiToolRegistry } from "../src";
import { exportGerbers } from "@fabdesk/kicad";
import { contextFactory, mockServices, tempProject } from "./mock-services";

/** Recursively find any tuple JSON Schema (`items: [...]`), which Codex silently drops. */
function findTupleSchemas(node: unknown, path = "$"): string[] {
  if (!node || typeof node !== "object") return [];
  const hits: string[] = [];
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) hits.push(...findTupleSchemas(node[i], `${path}[${i}]`));
    return hits;
  }
  const obj = node as Record<string, unknown>;
  if (Array.isArray(obj["items"])) hits.push(`${path}.items`);
  for (const [key, value] of Object.entries(obj)) {
    hits.push(...findTupleSchemas(value, `${path}.${key}`));
  }
  return hits;
}

describe("Fabdesk v2 tool surface contract", () => {
  test("plugin instructions reference current tools and cover the core registry", async () => {
    const registry = createV2Registry({
      includeCad: true, includeSim: true, includeShopping: true, includeComments: true, includeConnections: true,
    });
    const names = new Set([...registry.list().map(t => t.name), "board_viewer", "shopping_list_viewer"]);
    const guides = await Promise.all(["fabplane", "onboarding"].map(skill =>
      Bun.file(join(import.meta.dir, "../../../plugins/fabplane/skills", skill, "SKILL.md")).text()));
    // Inline tool examples can include a JSON argument object after the name.
    const references = guides.map(guide =>
      new Set(Array.from(guide.matchAll(/`([a-z][a-z0-9]*_[a-z0-9_]+)(?: |`)/g), match => match[1]!)));
    for (const name of V2_CORE_TOOL_NAMES) expect(references[0]!.has(name)).toBe(true);
    const values = new Set(["sync_bom", "bom_jlc", "laser_stencil"]);
    for (const refs of references) {
      expect([...refs].filter(name => !names.has(name) && !values.has(name))).toEqual([]);
    }
  });

  test("exposes exact flat 27 core tools with zero dynamic discovery or app_* UI tools", () => {
    const reg = createV2Registry();
    const names = reg.list().map((t) => t.name);
    expect(names).toEqual([...V2_CORE_TOOL_NAMES]);
    expect(names.length).toBe(27);
    expect(names).toContain("kicad10_compat_report");
    expect(names).toContain("kicad10_compat_export");
    expect(names).toContain("read_guide");
    expect(names).toContain("engine_setup");
    expect(names).toContain("python_info");
    expect(names).toContain("python_exec");
    expect(names).toContain("board_eco");
    expect(names).not.toContain("request_project_creation");

    // Equal first-class authoring choice
    expect(names).toContain("schematic_edit");
    expect(names).toContain("circuit_build");
    expect(names).toContain("pcb_update_from_schematic");

    // Zero dynamic discovery or retired v1 ceremony/UI tools
    for (const forbidden of [
      "capability_search",
      "capability_call",
      "load_toolset",
      "list_toolsets",
      "board_edit",
      "board_review",
      "board_release",
      "release_build",
      "verify_drc",
      "verify_erc",
      "verify_gate",
      "verify_viagrid",
      "schematic_review",
      "silk_art",
      "app_eval",
      "app_wait_for",
      "app_state",
      "render_pcb_readiness",
      "render_board_layers",
      "cad_python",
      "sim_run",
    ]) {
      expect(names).not.toContain(forbidden);
    }

    // All core tools live in toolset 'core'
    for (const def of V2_CORE_TOOLS) {
      expect(def.toolset).toBe("core");
    }
  });

  test("loads optional CAD and Sim domain tools only when requested", () => {
    const withCad = createV2Registry({ includeCad: true }).list().map((t) => t.name);
    expect(withCad).toContain("cad_python");
    expect(withCad).toContain("cad_export");
    expect(withCad).toContain("cad_enclosure");
    expect(withCad).not.toContain("sim_run");

    const withSim = createV2Registry({ includeSim: true }).list().map((t) => t.name);
    expect(withSim).toContain("sim_run");
    expect(withSim).not.toContain("cad_python");

    const withAll = createV2Registry({ includeCad: true, includeSim: true }).list();
    expect(withAll.length).toBe(V2_CORE_TOOLS.length + V2_CAD_TOOLS.length + V2_SIM_TOOLS.length);
  });

  test("every v2 tool schema has zero tuple items and zero untyped params bags", () => {
    const reg = createV2Registry({ includeCad: true, includeSim: true });
    for (const def of reg.list()) {
      const schema = reg.jsonSchema(def) as Record<string, unknown>;
      expect(findTupleSchemas(schema, def.name)).toEqual([]);

      const props = (schema["properties"] ?? {}) as Record<string, unknown>;
      expect(Object.keys(props)).not.toContain("params");
      expect(def.annotations).toBeDefined();
      expect(typeof def.annotations.readOnlyHint).toBe("boolean");
      expect(typeof def.annotations.destructiveHint).toBe("boolean");
      expect(typeof def.annotations.openWorldHint).toBe("boolean");
    }
  });

  test("parts_search and part_describe schemas contain no hardcoded power-only-usb-c role enum", () => {
    const reg = createV2Registry();
    const searchSchema = JSON.stringify(reg.jsonSchema(reg.get("parts_search")!));
    const describeSchema = JSON.stringify(reg.jsonSchema(reg.get("part_describe")!));
    expect(searchSchema).not.toContain("power-only-usb-c");
    expect(describeSchema).not.toContain("power-only-usb-c");
  });

  test("v2 instructions and markdown contain zero v1 discovery or ceremony references", () => {
    const md = v2ToolsMarkdown();
    for (const text of [V2_INSTRUCTIONS, md]) {
      expect(text).not.toContain("capability_search");
      expect(text).not.toContain("capability_call");
      expect(text).not.toContain("load_toolset");
      expect(text).not.toContain("board_edit");
      expect(text).not.toContain("verify_drc");
      expect(text).not.toContain("release_build");
    }
    expect(isMcpV2Enabled({ FABDESK_MCP_V2: "1" })).toBe(true);
    expect(isMcpV2Enabled({})).toBe(true);
    expect(V2_INSTRUCTIONS).toContain("Freedom by default");
  });
});

describe("CP3 underlying root-cause engine fixes", () => {
  test("exportGerbers passes --check-zones so Gerbers never plot stale zone fills", async () => {
    const commands: string[][] = [];
    const dir = await mkdtemp(join(tmpdir(), "fabdesk-gerb-zones-"));
    const outDir = join(dir, "out");
    await mkdir(outDir, { recursive: true });
    await exportGerbers(
      {
        path: "kicad-cli",
        version: "10.0.0",
        trace: async ({ command }) => {
          commands.push(command);
          await writeFile(join(outDir, "board-F_Cu.gbr"), "G04 test*\n");
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      },
      { board: join(dir, "board.kicad_pcb"), outDir },
    );
    expect(commands.length).toBe(1);
    expect(commands[0]).toContain("--check-zones");
  });

  test("project_status reports unconstrained layers when fabdesk.json leaves board.layers unset", async () => {
    const project = await tempProject("unset-layers");
    await project.updateManifest({ board: {} });
    const services = mockServices([project]);
    const reg = createV2Registry();
    const factory = contextFactory(services, project);
    const res = await reg.invoke("project_status", {}, (ref) =>
      factory({ def: reg.get("project_status")!, projectRef: ref }),
    );
    expect(res.isError).not.toBe(true);
    expect(res.text).toContain("Board: copper layers not fixed");
    expect(res.text).not.toContain("2 copper layer");
    expect((res.json as { board: { layers?: number } }).board.layers).toBeUndefined();

    await project.updateManifest({ board: { layers: 4 } });
    const pinned = await reg.invoke("project_status", {}, (ref) =>
      factory({ def: reg.get("project_status")!, projectRef: ref }),
    );
    expect(pinned.text).toContain("Board: 4 copper layer(s)");
  });

  test("project_import_kicad accepts 10-layer and 12-layer boards (1..32 range)", async () => {
    const project = await tempProject("import-12l");
    const srcBoard = join(project.dir, "incoming.kicad_pcb");
    await writeFile(srcBoard, '(kicad_pcb (version 20240108))\n');
    const services = mockServices([project]);
    services.design.withSavedFilesRecovery = async (_dir, replace) => replace();
    services.kicad.boardStats = async () => ({ copperLayers: 12 });
    const reg = createRegistry();
    const factory = contextFactory(services, project);
    const res = await reg.invoke("project_import_kicad", { path: srcBoard }, (ref) =>
      factory({ def: reg.get("project_import_kicad")!, projectRef: ref }),
    );
    expect(res.isError).not.toBe(true);
    expect((res.json as { layers?: number }).layers).toBe(12);
    expect(project.manifest().board.layers).toBe(12);
  });

  test("pcb_edit_copper(checkDrc=true) runs project-severity DRC with refillZones=true and returns isError=false", async () => {
    const project = await tempProject("copper-drc");
    await writeFile(join(project.dir, "board.kicad_pcb"), '(kicad_pcb (version 20240108))\n');
    const services = mockServices([project]);
    const drcCalls: Array<Record<string, unknown>> = [];
    services.design.editBoardGeometry = async () => ({
      created: { tracks: 1, vias: 0, zones: 0, keepouts: 0, texts: 0, graphics: 0 },
      createdIds: ["t1"],
      deletedIds: [],
      revision: 2,
      saved: true,
    });
    services.kicad.runDrc = async (_cli, opts) => {
      drcCalls.push(opts as unknown as Record<string, unknown>);
      return {
        violations: [
          {
            rule: "clearance",
            severity: "error",
            description: "clearance",
            items: [],
            coordinates: [],
            layers: ["F.Cu"],
            nets: ["N1"],
            objectIds: [],
            affectedGeometry: [],
            signature: "clearance:test",
          },
        ],
        unconnected: [],
        schematicParity: [],
        counts: { errors: 1, warnings: 0, unconnected: 0 },
      };
    };
    const reg = createRegistry();
    const factory = contextFactory(services, project);
    const res = await reg.invoke(
      "pcb_edit_copper",
      {
        mode: "apply",
        checkDrc: true,
        tracks: [{ start: { x: 0, y: 0 }, end: { x: 5, y: 0 }, width: 0.25, layer: "F.Cu", net: "N1" }],
      },
      (ref) => factory({ def: reg.get("pcb_edit_copper")!, projectRef: ref }),
    );
    expect(res.isError).toBe(false);
    expect(drcCalls.length).toBe(1);
    expect(drcCalls[0]!["severity"]).toBe("project");
    expect(drcCalls[0]!["refillZones"]).toBe(true);
  });

  test("cad_enclosure removes only the exact Enclosure group, preserving custom user objects", async () => {
    const project = await tempProject("enc-preserve");
    await writeFile(
      join(project.dir, "board.kicad_pcb"),
      `(kicad_pcb (version 20240108)
        (gr_rect (start 0 0) (end 40 30) (stroke (width 0.1) (type default)) (layer "Edge.Cuts"))
      )\n`,
    );
    const removed: string[] = [];
    const services = mockServices([project], {
      cad: {
        status: async () => ({ bridgeUrl: "http://127.0.0.1:1", reachable: true, detail: "ok", freecad: "freecad", ui: false }),
        model: async () => ({
          document: "Doc",
          path: join(project.dir, "model.FCStd"),
          modified: false,
          objects: [
            { name: "Enclosure", label: "Enclosure", type: "App::DocumentObjectGroup", status: "ok", isError: false, visibility: true, children: [], parents: [] },
            { name: "EnclosureLidCustom", label: "EnclosureLidCustom", type: "Part::Box", status: "ok", isError: false, visibility: true, children: [], parents: [] },
          ],
          undo: [],
          redo: [],
        }),
        properties: async () => [],
        addObject: async (_d, input) => ({
          name: input.name ?? "Obj",
          label: input.label ?? "Obj",
          type: input.type,
          status: "ok",
          isError: false,
          visibility: true,
          children: [],
          parents: [],
        }),
        setProperties: async () => [],
        setExpression: async () => {},
        removeObject: async (_d, name) => {
          removed.push(name);
        },
        recompute: async () => ({ recomputed: 1, errors: [] }),
        undo: async () => ({ undo: [], redo: [] }),
        save: async () => ({ path: join(project.dir, "model.FCStd") }),
        export: async () => ({ data: new Uint8Array([1]), fileName: "out.step", objects: [] }),
        python: async () => ({ stdout: "", stderr: "" }),
        view: async () => ({ bridgeUrl: "", session: "s", wsUrl: "", uiUrl: null, document: "Doc" }),
        release: async () => {},
      },
    });
    const reg = createRegistry();
    const factory = contextFactory(services, project);
    await reg.invoke("cad_enclosure", { action: "generate", applyToCad: true }, (ref) =>
      factory({ def: reg.get("cad_enclosure")!, projectRef: ref }),
    );
    expect(removed).toEqual(["Enclosure"]);
    expect(removed).not.toContain("EnclosureLidCustom");
  });
});

describe("CP4 v2 ergonomic fixes & UI registry isolation", () => {
  test("part_describe auto-resolves symbol vs footprint when kind is omitted, and parts_search clamps limit", async () => {
    const project = await tempProject("cp4-parts");
    const calls: Array<{ kind: string; libId: string }> = [];
    let searchLimit = 0;
    const base = mockServices([project]);
    const services = mockServices([project], {
      design: {
        ...base.design,
        searchSymbols: async (_q, limit) => {
          searchLimit = limit ?? 0;
          return [{ libId: "Device:R", description: "Resistor" }];
        },
        searchFootprints: async () => [],
        describePart: async (kind, libId) => {
          calls.push({ kind, libId });
          if (kind === "symbol" && (libId.startsWith("Resistor_SMD:") || libId.startsWith("CustomLib:"))) {
            throw new Error(`symbol ${libId} not found`);
          }
          return {
            kind,
            libId,
            description: `${kind} desc`,
            pins: kind === "symbol" ? [{ number: "1", name: "~", type: "passive", at: { x: 0, y: 0 } }] : [],
            pads: kind === "footprint" ? [{ number: "1", type: "smd", shape: "rect", at: { x: 0, y: 0 }, size: { x: 1, y: 1 }, layers: ["F.Cu"] }] : [],
          };
        },
      },
    });
    const reg = createV2Registry();
    const factory = contextFactory(services, project);
    const call = (name: string, args: Record<string, unknown>) =>
      reg.invoke(name, args, (ref) => factory({ def: reg.get(name)!, projectRef: ref }));

    await call("parts_search", { query: "R", kind: "symbol", limit: 500 });
    expect(searchLimit).toBe(50);

    const sym = await call("part_describe", { libId: "Device:R" });
    expect((sym.json as Record<string, unknown>)["kind"]).toBe("symbol");

    const fp = await call("part_describe", { libId: "Resistor_SMD:R_0603_1608Metric" });
    expect((fp.json as Record<string, unknown>)["kind"]).toBe("footprint");

    const customFp = await call("part_describe", { libId: "CustomLib:MyFootprint" });
    expect((customFp.json as Record<string, unknown>)["kind"]).toBe("footprint");
    expect(calls).toEqual([
      { kind: "symbol", libId: "Device:R" },
      { kind: "footprint", libId: "Resistor_SMD:R_0603_1608Metric" },
      { kind: "symbol", libId: "CustomLib:MyFootprint" },
      { kind: "footprint", libId: "CustomLib:MyFootprint" },
    ]);
  });

  test("pcb_inspect accepts optional pcb path, clamps limitPerKind, and filters nets by references", async () => {
    const project = await tempProject("cp4-inspect");
    await writeFile(
      join(project.dir, "board.kicad_pcb"),
      `(kicad_pcb (version 20260101) (layers (0 "F.Cu" signal)) (net 0 "") (net 1 "ROOT_NET")
        (footprint "R:R_0603" (layer "F.Cu") (at 10 10) (property "Reference" "R1") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "ROOT_NET"))))`,
    );
    await mkdir(join(project.dir, "sub"), { recursive: true });
    await writeFile(
      join(project.dir, "sub", "alt.kicad_pcb"),
      `(kicad_pcb (version 20260101) (layers (0 "F.Cu" signal)) (net 0 "") (net 1 "ALT_NET") (net 2 "OTHER_NET")
        (footprint "R:R_0603" (layer "F.Cu") (at 20 20) (property "Reference" "U9") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "ALT_NET"))))`,
    );
    const services = mockServices([project]);
    const reg = createV2Registry();
    const factory = contextFactory(services, project);
    const res = await reg.invoke(
      "pcb_inspect",
      { pcb: "sub/alt.kicad_pcb", kinds: ["components", "nets"], references: ["U9"], limitPerKind: 1000 },
      (ref) => factory({ def: reg.get("pcb_inspect")!, projectRef: ref }),
    );
    const json = res.json as { pcb: string; results: { components: { rows: Array<{ ref?: string; reference?: string }> }; nets: { rows: Array<{ name?: string; net?: string }> } } };
    expect(json.pcb).toBe("sub/alt.kicad_pcb");
    expect(json.results.components.rows.some((r) => (r.ref ?? r.reference) === "U9")).toBe(true);
    expect(json.results.nets.rows.map((r) => r.name ?? r.net)).toEqual(["ALT_NET"]);
  });

  test("schematic_inspect enriches unknown sheet and unknown reference errors with actionable hints", async () => {
    const project = await tempProject("cp4-sch-hints");
    await writeFile(join(project.dir, "board.kicad_sch"), `(kicad_sch (version 20260101) (uuid "root-u"))\n`);
    const base = mockServices([project]);
    const services = mockServices([project], {
      design: {
        ...base.design,
        schematicInspect: async (_dir, sheet) => {
          if (sheet === "missing-sheet") throw new Error("sheet: schematic sheet not found: missing-sheet");
          return {
            ...(await base.design.schematicInspect(project.dir)),
            symbols: [
              {
                id: "s1",
                reference: "U1",
                value: "RP2040",
                libId: "MCU:RP2040",
                footprint: "",
                position: { x: 10, y: 10 },
                rotation: 0,
                unit: 1,
                pins: [],
              },
            ],
          };
        },
      },
    });
    const reg = createV2Registry();
    const factory = contextFactory(services, project);
    await expect(
      reg.invoke("schematic_inspect", { detail: "full", sheet: "missing-sheet" }, (ref) =>
        factory({ def: reg.get("schematic_inspect")!, projectRef: ref }),
      ),
    ).rejects.toThrow(/Available sheets:/);

    await expect(
      reg.invoke("schematic_inspect", { detail: "authoring", references: ["U99"] }, (ref) =>
        factory({ def: reg.get("schematic_inspect")!, projectRef: ref }),
      ),
    ).rejects.toThrow(/References on this sheet: U1/);
  });

  test("createUiToolRegistry isolates Desktop UI RPCs cleanly from the v2 agent registry", () => {
    const ui = createUiToolRegistry();
    const agent = createV2Registry();
    for (const uiOnly of ["silk_art", "render_pcb_readiness", "shopping_list_get", "cad_fit"]) {
      expect(ui.get(uiOnly)).toBeDefined();
      expect(agent.get(uiOnly)).toBeUndefined();
    }
    for (const retired of ["board_review", "board_engines", "circuit_query", "design_inspect", "kicad_stats", "verify_viagrid", "schematic_review", "load_toolset"]) {
      expect(ui.get(retired)).toBeUndefined();
      expect(agent.get(retired)).toBeUndefined();
    }
  });

  test("optional v2 domain packs expose consolidated comments, connections, shopping, and CAD status without tuple schemas", async () => {
    const reg = createV2Registry({
      includeCad: true,
      includeSim: true,
      includeComments: true,
      includeConnections: true,
      includeShopping: true,
    });
    const names = reg.list().map((t) => t.name);
    for (const expected of [
      "cad_status",
      "cad_python",
      "cad_export",
      "cad_enclosure",
      "sim_run",
      "board_comments",
      "board_connections",
      "shopping_list",
      "inventory_search",
      "inventory_add",
    ]) {
      expect(names).toContain(expected);
      const schema = reg.jsonSchema(reg.get(expected)!);
      expect(JSON.stringify(schema)).not.toContain('"items":[');
    }

    // Round-trip board_comments pin -> list -> answer -> resolve
    const project = await tempProject("v2-comments");
    const services = mockServices([project]);
    const factory = contextFactory(services, project);
    const invoke = (args: Record<string, unknown>) =>
      reg.invoke("board_comments", args, (ref) =>
        factory({ def: reg.get("board_comments")!, projectRef: ref }),
      );
    const pinned = await invoke({ action: "pin", view: "pcb", ref: "U1", question: "Verify decoupling" });
    const id = (pinned.json as { comment: { id: string } }).comment.id;
    const listed = await invoke({ action: "list" });
    expect(listed.text).toContain("Verify decoupling");
    const answered = await invoke({ action: "answer", id, answer: "100nF C1 is 1.5mm from VCC pin" });
    expect(answered.text).toContain("Answered");
    const resolved = await invoke({ action: "resolve", id });
    expect(resolved.text).toContain("Resolved");
  });

  test("circuit_build fast-validates duplicate pin nets, noConnects conflicts, and enriches rejected schematic ERC details", async () => {
    const project = await tempProject("v2-build-validate");
    const base = mockServices([project]);
    const services = mockServices([project], {
      design: {
        ...base.design,
        build: async ({ projectDir }) => {
          const rejectedSch = join(projectDir, ".fp-pcb", "rejected", "rejected.kicad_sch");
          await mkdir(join(projectDir, ".fp-pcb", "rejected"), { recursive: true });
          await writeFile(rejectedSch, "(kicad_sch)\n");
          return {
          ok: false,
          errors: [
            {
              type: "erc_errors",
              message: "Generated schematic has 1 ERC error(s) after save/reload: Pin not connected",
            },
          ],
          warnings: [],
          counts: { components: 1, nets: 1, footprintsAdded: 0, footprintsPlaced: 0 },
          durationMs: 42,
          rejectedSchematicPath: rejectedSch,
          };
        },
      },
      kicad: {
        ...base.kicad,
        resolveCli: async () => ({ path: "kicad-cli", version: "10.0.0" }),
        runErc: async () => ({
          counts: { errors: 1, warnings: 0 },
          violations: [
            {
              rule: "pin_not_connected",
              severity: "error",
              description: "Pin not connected",
              items: [{ description: "Pin 19 (INTA) of U1", pos: { x: 10, y: 20 } }],
              coordinates: [{ x: 10, y: 20 }],
              layers: [],
              nets: [],
              objectIds: [],
              affectedGeometry: [],
              signature: "pin_not_connected:Pin 19 (INTA) of U1",
            },
          ],
          unconnected: [],
          schematicParity: [],
        }),
      },
    });
    const reg = createV2Registry();
    const factory = contextFactory(services, project);
    const invokeBuild = (args: Record<string, unknown>) =>
      reg.invoke("circuit_build", args, (ref) =>
        factory({ def: reg.get("circuit_build")!, projectRef: ref }),
      );

    // 1. Fast JS validation catches duplicate pin with both net names AND noConnects conflicts.
    const bad = await invokeBuild({
      source: {
        netlist: {
          components: [
            { ref: "U1", value: "MCU", footprint: "Package_SO:SOIC-8", libSource: { lib: "Test", part: "MCU" } },
          ],
          nets: [
            { name: "GND", nodes: [{ ref: "U1", pin: "4" }] },
            { name: "VCC", nodes: [{ ref: "U1", pin: "4" }] },
          ],
          noConnects: [
            { ref: "U1", pin: "4" },
            { ref: "U99", pin: "1" },
          ],
        },
      },
    });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("pin U1:4 appears on multiple nets (GND and VCC)");
    expect(bad.text).toContain("pin U1:4 is both on net GND and in noConnects");
    expect(bad.text).toContain("noConnect references unknown component U99");

    // 2. Rejected schematic ERC enrichment surfaces exact component/pin details.
    services.design.describePart = async (kind, libId) => ({
      kind, libId, description: "MCU", referencePrefix: "U",
      pins: [{ number: "1", name: "GND", electricalType: "power_in", position: { x: 0, y: 0 } }],
    });
    const failedErc = await invokeBuild({
      source: {
        netlist: {
          components: [
            { ref: "U1", value: "MCU", footprint: "Package_SO:SOIC-8", libSource: { lib: "Test", part: "MCU" } },
          ],
          nets: [{ name: "GND", nodes: [{ ref: "U1", pin: "1" }] }],
        },
      },
    });
    expect(failedErc.isError).toBe(true);
    expect(failedErc.text).toContain("Pin 19 (INTA) of U1");
    const retained = join(project.dir, ".fp-pcb", "rejected", "rejected.kicad_sch");
    expect(failedErc.text).toContain(retained);
    expect(await Bun.file(retained).text()).toBe("(kicad_sch)\n");
  });

  test("pcb_place surfaces actionable hint when staleCopper='keep' leaves displaced tracks", async () => {
    const project = await tempProject("v2-place-stale");
    const base = mockServices([project]);
    const services = mockServices([project], {
      design: {
        ...base.design,
        placeFootprints: async () => ({
          moved: ["D3"],
          missing: [],
          revision: 7,
          saved: true,
          staleCopper: {
            D3: { staleCount: 2, shortedCount: 1, nets: ["SW", "GND"] },
          },
        }),
      },
    });
    const reg = createV2Registry();
    const factory = contextFactory(services, project);
    const res = await reg.invoke(
      "pcb_place",
      { placements: [{ reference: "D3", position: { x: 12, y: 14 } }] },
      (ref) => factory({ def: reg.get("pcb_place")!, projectRef: ref }),
    );
    expect(res.isError).toBe(false);
    expect(res.text).toContain('staleCopper="remove"');
    expect(res.text).toContain("ripConflicting=true");
  });
});

test("board_route diagnose measures literal path pairs without net classes", async () => {
  const project = await tempProject("pair-diagnostics");
  await writeFile(join(project.dir, "board.kicad_pro"), "{}");
  const nets = ["D+[0]", "D-[0]"];
  await writeFile(join(project.dir, "board.kicad_pcb"), `(kicad_pcb (version 20260101)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal))
    ${nets.map((net, i) => `(net "${net}")
      ${["J", "R"].map((ref, j) => `(footprint "x" (layer "F.Cu") (at ${j * (10 + i)} ${i * 3})
        (property "Reference" "${ref}${i}") (pad "1" smd circle (at 0 0) (size 0.2 0.2) (layers "F.Cu") (net "${net}")))`).join("\n")}
      (segment (start 0 ${i * 3}) (end ${10 + i} ${i * 3}) (width 0.2) (layer "F.Cu") (net "${net}"))`).join("\n")})`);
  const reg = createV2Registry();
  const factory = contextFactory(mockServices([project]), project);
  const pathPairs = [{ p: nets[0], n: nets[1], pPads: ["J0.1", "R0.1"], nPads: ["J1.1", "R1.1"] }];
  const run = (args: Record<string, unknown>) => reg.invoke("board_route", args, (ref) =>
    factory({ def: reg.get("board_route")!, projectRef: ref }));
  const quick = await run({ action: "measure", pathPairs: [{ ...pathPairs[0], viaMm: 1.6 }] });
  expect(quick.text).toContain("path pad-to-pad mismatch 1.000 mm");
  expect(quick.text).toContain("via traversals 0");
  expect(quick.json).not.toHaveProperty("drc");
  await expect(run({ action: "measure" })).rejects.toThrow("requires pathPairs");
  const result = await run({ action: "diagnose", pathPairs });
  expect(result.text).toContain("path pad-to-pad mismatch 1.000 mm");
  expect((result.json as { pairPaths: unknown[] }).pairPaths).toHaveLength(1);
  expect((await run({ action: "diagnose", pairs: [{ p: nets[0], n: nets[1] }] })).text).toContain("J0.1");
});

test("compact help examples validate, and compact mode retains all argument constraints", async()=>{
 const { examples, toolHelp } = await import("../src/v2/tool-help");
 const full=createV2Registry(),compact=createV2Registry({compact:true});
 expect(compact.list().map(t=>t.name)).toEqual(full.list().map(t=>t.name));
 for(const t of compact.list()){
   const original=full.get(t.name)!;
   expect(compact.jsonSchema(t)).toEqual(full.jsonSchema(original));
   expect(t.handler).toBe(original.handler);
   expect(toolHelp(t.name,full.list())).toContain(original.description);
 }
 for(const [key,args] of Object.entries(examples)){
   const t=compact.get(key.split(".")[0]!)!;
   expect(compact.inputObject(t).parse(args)).toBeDefined();
   expect(toolHelp(key,full.list())).toContain(JSON.stringify(args));
 }
 expect(toolHelp("differential paths",full.list())).toContain("board_route");
 expect(()=>toolHelp("board_check.__proto__",full.list())).toThrow("Unknown input");
 expect(Buffer.byteLength(JSON.stringify(compact.manifest()))).toBeLessThan(60000);
});

test("target-only checks read external edits without KiCad or overwriting DRC", async () => {
  const project = await tempProject("target-only");
  const services = mockServices([project]);
  services.kicad.resolveCli = async () => { throw Error("must not launch KiCad"); };
  const reg = createV2Registry();
  const factory = contextFactory(services, project);
  const run = () => reg.invoke("board_check", {
    drc: false, pinChecks: [{pad:"J1.1", net:"A"}],
    mating: [{ref:"J1", side:"F.Cu", toleranceMm:0.01, pads:[{pad:"1", x:1, y:2}]}],
  }, ref => factory({def:reg.get("board_check")!,projectRef:ref}));
  const report = join(project.dir, "reports/drc.json");
  await mkdir(join(project.dir,"reports"), {recursive:true});
  await writeFile(report, "previous");
  for (const x of [1, 4]) {
    await writeFile(join(project.dir, "board.kicad_pcb"), `(kicad_pcb (net "A")
      (footprint "socket" (layer "F.Cu") (at ${x} 2) (property "Reference" "J1")
      (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "A"))))`);
    const result = await run();
    expect(result.text).toContain(x === 1 ? "[MATING match]" : "[MATING mismatch]");
    expect(result.text).toContain("[PIN match]");
    expect(result.json).toHaveProperty("pcbRevision.sha256");
    expect(await Bun.file(report).text()).toBe("previous");
  }
});

test("pcb_copper accepts scalar text size shorthand and normalizes to {x, y}", async () => {
  const project = await tempProject("copper-text-size");
  await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb (version 20260901))\n");
  let captured: unknown = null;
  const base = mockServices([project]);
  const services = mockServices([project], {
    design: {
      ...base.design,
      editBoardGeometry: async (_dir, edit) => {
        captured = edit;
        return { createdIds: ["txt-1"], deletedIds: [], revision: 2, saved: true };
      },
    },
  });
  const reg = createV2Registry();
  const factory = contextFactory(services, project);
  const res = await reg.invoke(
    "pcb_copper",
    {
      texts: [
        { text: "TX", position: { x: 6.5, y: 4.65 }, layer: "F.SilkS", size: 1, thickness: 0.15 },
        { text: "RX", position: { x: 6.5, y: 7.19 }, layer: "F.SilkS", size: { x: 1.2, y: 0.9 } },
      ],
    },
    (ref) => factory({ def: reg.get("pcb_copper")!, projectRef: ref }),
  );
  expect(res.isError).not.toBe(true);
  expect(captured).toMatchObject({
    texts: [
      { text: "TX", size: { x: 1, y: 1 }, thickness: 0.15 },
      { text: "RX", size: { x: 1.2, y: 0.9 } },
    ],
  });
});
