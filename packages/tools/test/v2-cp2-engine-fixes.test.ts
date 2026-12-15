import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  MAX_INLINE_SVG_BYTES,
  attachToRegistry,
  toCallToolResult,
} from "../src/adapters/mcp";
import { ResourceGovernor } from "../src/resources";
import { measuredWidthDeltaLine } from "../src/candidate-copper";
import { createRegistry } from "../src";
import { hostFill } from "../src/tools/board-lastmile-actions";
import { contextFactory, mockServices, tempProject } from "./mock-services";

describe("v2 CP2: MCP resources, review gate, native build guidance, and payload hygiene", () => {
  test("read_mcp_resource decodes URL-encoded project refs and supports current alias", async () => {
    const project = await tempProject("cp2 my board");
    const services = mockServices([project]);
    const registry = createRegistry();
    const factory = contextFactory(services, project);

    const server = new McpServer({ name: "test", version: "0.0.1" });
    attachToRegistry(server, registry, factory);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const encodedRef = encodeURIComponent(project.name);
      const manifestRes = await client.readResource({ uri: `fabdesk://project/${encodedRef}/manifest` });
      expect(manifestRes.contents[0]?.mimeType).toBe("application/json");
      const currentRes = await client.readResource({ uri: "fabdesk://project/current/board-summary" });
      expect(currentRes.contents[0]?.mimeType).toBe("application/json");
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("board_review fix returns structured stale-review facts instead of throwing precondition error", async () => {
    const registry = createRegistry();
    const project = await tempProject("cp2-stale-review");
    await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb (version 20240101))\n");
    await writeFile(join(project.dir, "board.kicad_pro"), "{}\n");
    const services = mockServices([project]);
    const makeCtx = contextFactory(services, project);

    const out = await registry.invoke(
      "board_review",
      { action: "fix", apply: false },
      (ref, def, board) =>
        makeCtx({ def, projectRef: ref, board, signal: new AbortController().signal, progress: () => {} }),
    );
    expect(out.isError).not.toBe(true);
    expect(out.json).toMatchObject({ ok: false, stale: true });
    expect(out.text).toContain("board_review");
  });

  test("circuit_build on an existing native project without circuit.netlist.json points to native editing tools", async () => {
    const registry = createRegistry();
    const project = await tempProject("cp2-native-build");
    await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb (version 20240101))\n");
    await writeFile(join(project.dir, "board.kicad_sch"), "(kicad_sch (version 20240101))\n");
    const services = mockServices([project], {
      design: {
        ...mockServices([project]).design,
        build: async () => ({
          ok: false,
          errors: [
            {
              type: "missing_entrypoint",
              message: `circuit.netlist.json not found in ${project.dir}`,
              file: "circuit.netlist.json",
            },
          ],
          warnings: [],
          counts: { components: 0, nets: 0, footprintsAdded: 0, footprintsPlaced: 0 },
          durationMs: 1,
        }),
      },
    });
    const makeCtx = contextFactory(services, project);

    const out = await registry.invoke(
      "circuit_build",
      {},
      (ref, def, board) =>
        makeCtx({ def, projectRef: ref, board, signal: new AbortController().signal, progress: () => {} }),
    );
    expect(out.text).toContain("native KiCad");
    expect(out.text).toContain("schematic_edit");
    expect(out.text).toContain("board_edit");
  });

  test("toCallToolResult omits giant raw inline SVGs while preserving structuredContent schema intact", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cp2-payload-"));
    const bigSvg = join(dir, "big.svg");
    await writeFile(bigSvg, `<svg>${"x".repeat(MAX_INLINE_SVG_BYTES + 4096)}</svg>`);

    const result = await toCallToolResult({
      text: "summary text",
      json: { ok: true, counts: { errors: 2 }, reportPath: "reports/drc.json", customField: "kept" },
      images: [{ path: bigSvg, mime: "image/svg+xml" }],
    });

    expect(result.content.some((c) => c.type === "resource")).toBe(false);
    expect(result.content.some((c) => c.type === "text" && c.text.includes("omitted inline"))).toBe(true);
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc["counts"]).toEqual({ errors: 2 });
    expect(sc["reportPath"]).toBe("reports/drc.json");
    expect(sc["customField"]).toBe("kept");
  });

  test("schematic_edit does not veto USB-C data/PD parts with hardcoded power-only-usb-c", async () => {
    const registry = createRegistry();
    const project = await tempProject("cp2-usbc");
    const services = mockServices([project]);
    let compatCalled = false;
    services.design.checkPartCompatibility = async () => {
      compatCalled = true;
      throw new Error("should not be called");
    };
    let editCalled = false;
    services.design.schematicEdit = async () => {
      editCalled = true;
      return {
        revision: "a".repeat(64),
        gridProblems: [],
        created: { symbols: 1, wires: 0, localLabels: 0, globalLabels: 0, junctions: 0, noConnects: 0, texts: 0 },
        updated: { symbols: 0 },
        deleted: 0,
        saved: true,
      };
    };
    const makeCtx = contextFactory(services, project);
    const out = await registry.invoke(
      "schematic_edit",
      {
        symbols: [
          {
            libId: "Connector:USB_C_Receptacle_USB2.0_16P",
            footprint: "Connector_USB:USB_C_Receptacle_GCT_USB4105-xx-A_16P_TopMnt_Horizontal",
            reference: "J1",
            value: "USB_C",
            position: { x: 50, y: 50 },
          },
        ],
      },
      (ref, def, board) =>
        makeCtx({ def, projectRef: ref, board, signal: new AbortController().signal, progress: () => {} }),
    );
    expect(compatCalled).toBe(false);
    expect(editCalled).toBe(true);
    expect(out.isError).not.toBe(true);
  });

  test("native_edit_transaction preview rejects invalid KiCad layers instead of passing", async () => {
    const registry = createRegistry();
    const project = await tempProject("cp2-preview");
    const services = mockServices([project]);
    const makeCtx = contextFactory(services, project);
    await expect(
      registry.invoke(
        "native_edit_transaction",
        {
          mode: "preview",
          geometry: {
            tracks: [{ net: "VCC", layer: "FOO", width: 0.25, start: { x: 0, y: 0 }, end: { x: 10, y: 0 } }],
          },
        },
        (ref, def, board) =>
          makeCtx({ def, projectRef: ref, board, signal: new AbortController().signal, progress: () => {} }),
      ),
    ).rejects.toMatchObject({ code: "invalid_args" });
  });

  test("verify_erc returns isError=false on normal ERC findings with compacted payload", async () => {
    const registry = createRegistry();
    const project = await tempProject("cp2-erc-nonerror");
    await writeFile(join(project.dir, "board.kicad_sch"), '(kicad_sch (version 20240101) (symbol (lib_id "Device:R")))\n');
    await writeFile(join(project.dir, "board.kicad_pro"), "{}\n");
    await mkdir(join(project.dir, "reports"), { recursive: true });
    const base = mockServices([project]);
    const services = mockServices([project], {
      kicad: {
        ...base.kicad,
        inspectSchematicHierarchy: async (cli: any, opts: any) => {
          const h = await base.kicad.inspectSchematicHierarchy(cli, opts);
          return { ...h, counts: { ...h.counts, components: 1, nets: 1 }, sheets: h.sheets.map((s) => ({ ...s, components: 1, nets: 1 })) };
        },
        runErc: async () => ({
          violations: Array.from({ length: 40 }, (_, i) => ({
            rule: "pin_not_connected",
            severity: "error" as const,
            description: `err ${i}`,
            items: [],
            coordinates: [],
            layers: [],
            nets: [],
            objects: [],
          })),
          counts: { errors: 40, warnings: 0 },
        }),
      },
    });
    const makeCtx = contextFactory(services, project);
    const out = await registry.invoke(
      "verify_erc",
      { limit: 10 },
      (ref, def, board) =>
        makeCtx({ def, projectRef: ref, board, signal: new AbortController().signal, progress: () => {} }),
    );
    expect(out.isError).toBe(false);
    expect((out.json as any).violations.length).toBe(10);
    expect((out.json as any).truncatedViolations).toBe(30);
    expect((out.json as any).reportPath).toBe("reports/erc.json");
  });

  test("ResourceGovernor distinguishes pre-cancelled signal from waiting-for-resources", async () => {
    const g = new ResourceGovernor(async () => ({
      memTotalGiB: 16,
      memAvailableGiB: 12,
      swapUsedGiB: 0,
      load1: 1,
      cpus: 4,
      disk: [{ path: "/", freeGiB: 50, totalGiB: 100, freeShare: 0.5 }],
    }));
    const ac = new AbortController();
    ac.abort();
    await expect(
      g.admit({ cls: "light", label: "already-aborted", paths: ["/"], signal: ac.signal }),
    ).rejects.toThrow(/^cancelled$/);
  });

  test("hostFill forwards freerouting/fab_router progress notes to ctx.progress", async () => {
    const project = await tempProject("cp2-fill-progress");
    const progressNotes: string[] = [];
    const base = mockServices([project]);
    const services = mockServices([project], {
      design: {
        ...base.design,
        route: async (_dir, _opts, hooks) => {
          hooks.onProgress?.({
            state: "running",
            log: [],
            phase: "autorouting",
            pass: 3,
            routed: 7,
            total: 10,
            violations: 2,
          });
          return {
            tracks: 1,
            vias: 0,
            claimedVias: 0,
            routed: 10,
            total: 10,
            trackLengthNm: 1000,
            elapsedMs: 10,
            wallMs: 10,
            timedOut: false,
            message: "done",
            unrouted: [],
            geometry: [],
            log: [],
          };
        },
      },
    });
    const makeCtx = contextFactory(services, project);
    const ctx = await makeCtx({
      def: createRegistry().get("board_edit")!,
      projectRef: project.id,
      signal: new AbortController().signal,
      progress: (_f, note) => {
        if (note) progressNotes.push(note);
      },
    });
    const fill = hostFill(ctx, {} as never);
    await fill("freerouting", project.dir, { signal: new AbortController().signal, timeoutMs: 5000 });
    expect(progressNotes.some((n) => n.includes("freerouting:") && n.includes("pass 3") && n.includes("7/10 routed"))).toBe(true);
  });

  test("measuredWidthDeltaLine flags trace narrowing honestly", () => {
    const before = `(kicad_pcb (version 20240101)
      (net 1 "/LED_A")
      (segment (start 0 0) (end 10 0) (width 0.25) (layer "F.Cu") (net 1))
    )`;
    const narrowed = `(kicad_pcb (version 20240101)
      (net 1 "/LED_A")
      (segment (start 0 0) (end 10 0) (width 0.2) (layer "F.Cu") (net 1))
    )`;
    const preserved = `(kicad_pcb (version 20240101)
      (net 1 "/LED_A")
      (segment (start 0 0) (end 10 0) (width 0.25) (layer "F.Cu") (net 1))
    )`;
    expect(measuredWidthDeltaLine(before, narrowed, "/LED_A", 0.25)).toContain("WARNING: narrower than expected 0.25 mm");
    expect(measuredWidthDeltaLine(before, preserved, "/LED_A", 0.25)).toContain("0.25 mm");
    expect(measuredWidthDeltaLine(before, preserved, "/LED_A", 0.25)).not.toContain("WARNING");
  });
});
