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
import { createRegistry } from "../src";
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
  test("exposes exact flat ~20 core tools with zero dynamic discovery or app_* UI tools", () => {
    const reg = createV2Registry();
    const names = reg.list().map((t) => t.name);
    expect(names).toEqual([...V2_CORE_TOOL_NAMES]);
    expect(names.length).toBe(20);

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
    expect(isMcpV2Enabled({})).toBe(false);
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
