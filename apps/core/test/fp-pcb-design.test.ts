import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FpPcbCompileJob } from "@fabdesk/protocol";
import { FpPcbHealth } from "@fabdesk/protocol";
import { create } from "@bufbuild/protobuf";
import {
  BoardLayer,
  DrcErrorType,
  MarkerType,
  FootprintInstanceSchema,
  HorizontalAlignment,
  PadSchema,
  PadStackShape,
  packAny,
  SheetInstanceSchema,
  SheetPathSchema,
  SchematicSymbolInstanceSchema,
} from "@fp-pcb/proto";
import { WebSocketTransport } from "@fp-pcb/client/transport";
import { KiCad, BoardText, Footprint, SchematicSymbol, createBoardGraphic, createTrack } from "@fp-pcb/client";
import {
  createFpPcbDesign,
  evaluatePartCompatibility,
  persistDefaultNetClass,
} from "../src/fp-pcb-design";
import type { FpPcbBridgeClient } from "../src/fp-pcb-bridge";
import { FpPcbSessions, NativeRevisionConflict, type ProjectSession } from "../src/fp-pcb-session";

test("PCB inspection releases only its own clean KiCad session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pcb-inspection-"));
  const path = join(dir, "board.kicad_pcb");
  const deleted: string[] = [];
  let refuse = false;
  let dirty = false;
  let adopted = false;
  const bridge = {
    url: "http://127.0.0.1:4020",
    sessions: async () => adopted ? [{ id: "desktop", path, state: "running" }] : [],
    createSession: async () => ({ id: "inspection" }),
    deleteSession: async (id: string) => { deleted.push(id); },
  } as unknown as FpPcbBridgeClient;
  const ws = spyOn(WebSocketTransport, "connect").mockResolvedValue({ close: async () => {} } as WebSocketTransport);
  const api = spyOn(KiCad, "connect").mockResolvedValue({
    currentBoard: async () => ({ modified: async () => dirty, revision: async () => 2n }),
    currentSchematic: async () => null,
    closeAllDocuments: async (force: boolean) => {
      deleted.push(force === false ? "close" : "forced");
      if (refuse) throw new Error("close refused");
    },
  } as unknown as KiCad);
  try {
    await writeFile(path, "(kicad_pcb)");
    for (const mode of ["clean", "failed", "cached", "adopted", "dirty", "refused"]) {
      deleted.length = 0;
      refuse = mode === "refused";
      dirty = false;
      adopted = mode === "adopted";
      const sessions = new FpPcbSessions(() => bridge);
      const design = createFpPcbDesign({ bridge: () => bridge, sessions });
      if (mode === "cached") await sessions.session(dir);
      const result = design.withBoardInspection!(dir, async () => {
        await sessions.session(dir);
        dirty = mode === "dirty";
        if (mode === "failed") throw new Error("query failed");
        return 42;
      });
      if (mode === "failed") await expect(result).rejects.toThrow("query failed");
      else expect(await result).toBe(42);
      const released = mode === "clean" || mode === "failed";
      expect(deleted).toEqual(released ? ["close", "inspection"] : refuse ? ["close"] : []);
      expect(sessions.hasSession(dir)).toBe(!released);
    }
  } finally {
    api.mockRestore();
    ws.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const crossSheet of [false, true])
  test(`schematic unit 1 matches a missing unit field; cross-sheet metadata=${crossSheet}`, async () => {
    const instance = (name: string) =>
      create(SheetInstanceSchema, {
        name,
        filename: `${name}.kicad_sch`,
        path: create(SheetPathSchema, { path: [{ value: name }], pathHumanReadable: `/${name}` }),
      });
    const rootEntry = instance("root"),
      childEntry = instance("child");
    const symbol = new SchematicSymbol(
      create(SchematicSymbolInstanceSchema, {
        id: { value: "unit-one" },
        referenceField: { text: { text: "U1" } },
        valueField: { text: { text: "old" } },
      }),
    );
    const other = new SchematicSymbol(
      create(SchematicSymbolInstanceSchema, {
        id: { value: "unit-two" },
        unit: { unit: 2 },
        referenceField: { text: { text: "U1" } },
        valueField: { text: { text: "old" } },
      }),
    );
    let committed = false;
    const root = {
      getAllItems: async () => [symbol],
      commit: async (_message: string, fn: (tx: any) => Promise<void>) => {
        await fn({
          update: async (items: SchematicSymbol[]) => {
            expect(items).toEqual([symbol]);
          },
        });
        committed = true;
        return { created: [], updated: [symbol], deleted: [] };
      },
    };
    const schematic = {
      hierarchy: async () => (crossSheet ? [rootEntry, childEntry] : [rootEntry]),
      sheet: (path: any) =>
        path.path[0].value === "root" ? root : { getSymbols: async () => [other] },
      revision: async () => 1n,
    };
    const sessions = {
      ensureProject: async (_dir: string, options?: { registerLibraries?: boolean }) => {
        if (options?.registerLibraries !== false) throw new Error("library setup unavailable");
        return { schematic, session: {} };
      },
    } as unknown as FpPcbSessions;
    const design = createFpPcbDesign({ bridge: () => ({}) as never, sessions });
    expect(symbol.proto.unit).toBeUndefined();
    const edit = design.schematicEdit("/unit-default", {
      symbolUpdates: [{ reference: "U1", unit: 1, value: "new" }],
      save: false,
    });
    if (crossSheet) {
      await expect(edit).rejects.toThrow("different sheets");
      expect(committed).toBe(false);
    } else {
      const result = await edit;
      expect(result.updated.symbols).toBe(1);
      expect(symbol.value).toBe("new");
      expect(committed).toBe(true);
    }
  });

test("new schematic symbols still fail closed when required library setup is unavailable", async () => {
  const sessions = {
    ensureProject: async (_dir: string, options?: { registerLibraries?: boolean }) => {
      if (options?.registerLibraries) throw new Error("library setup unavailable");
      throw new Error("library setup was incorrectly skipped");
    },
  } as unknown as FpPcbSessions;
  const design = createFpPcbDesign({ bridge: () => ({}) as never, sessions });
  await expect(design.schematicEdit("/new-symbol", {
    symbols: [{ reference: "R1", libId: "Device:R", value: "1k", position: { x: 50.8, y: 50.8 } }],
  })).rejects.toThrow("library setup unavailable");
});

test("recovery and an entire native operation cannot run over each other", async () => {
  let finish!: () => void, entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let recovered = 0;
  const sessions = {
    release: async () => {
      entered();
      await blocked;
    },
    withSavedFilesRecovery: async (_dir: string, replace: () => Promise<unknown>) => {
      recovered++;
      return replace();
    },
  } as unknown as FpPcbSessions;
  const design = createFpPcbDesign({ bridge: () => ({}) as FpPcbBridgeClient, sessions });
  const operation = design.release("/project");
  await started;
  await expect(design.withSavedFilesRecovery!("/project", async () => {})).rejects.toThrow(
    "native operation or routing is active",
  );
  expect(recovered).toBe(0);
  finish();
  await operation;
  await design.withSavedFilesRecovery!("/project", async () => {
    await expect(design.placeFootprints("/project", [])).rejects.toThrow("recovery is active");
    await expect(design.withSavedFilesRecovery!("/project", async () => {})).rejects.toThrow(
      "native operation or routing is active",
    );
  });
  expect(recovered).toBe(1);
});

describe("FabPCB router health", () => {
  test.each([
    [{ capacityRouter: { name: "fab-router", ok: true } }, { ok: true }],
    [{ jsAutorouter: { ok: true } }, { ok: true }],
    [
      { capacityRouter: { ok: false, reason: "router missing" }, jsAutorouter: { ok: true } },
      { ok: false, reason: "router missing" },
    ],
  ])("preserves current health and falls back to legacy health: %j", async (fields, expected) => {
    const bridge = {
      url: "http://127.0.0.1:4020",
      health: async () => FpPcbHealth.parse({ ok: true, ...fields }),
    } as unknown as FpPcbBridgeClient;
    const design = createFpPcbDesign({
      bridge: () => bridge,
      sessions: {} as FpPcbSessions,
      readText: async () => "",
      exists: async () => false,
    });
    expect((await design.status()).routers?.fab_router).toEqual(expected);
  });
});

describe("FabPCB build recovery", () => {
  test("releases a bare session when NewProject leaves a board behind", async () => {
    const released: string[] = [];
    const job = {
      id: "compile-1",
      sessionId: "session-1",
      frontend: "netlist-json",
      state: "failed",
      startedAt: new Date().toISOString(),
      log: [],
      error: "NewProject: AS_BAD_REQUEST - request failed: Failed to load kiface library",
    } as FpPcbCompileJob;
    const bridge = {
      compile: async () => job,
    } as unknown as FpPcbBridgeClient;
    const session = { id: "session-1", path: null } as ProjectSession;
    const sessions = {
      preservingProjectLibraries: async <T>(_dir: string, _session: ProjectSession, write: () => Promise<T>) => write(),
      withRetry: async (
        _projectDir: string,
        run: (value: ProjectSession) => Promise<FpPcbCompileJob>,
      ) => run(session),
      release: async (projectDir: string) => {
        released.push(projectDir);
      },
    } as unknown as FpPcbSessions;
    const design = createFpPcbDesign({
      bridge: () => bridge,
      sessions,
      readText: async () => "{}",
      exists: async (path) =>
        path.endsWith("circuit.netlist.json") || path.endsWith("board.kicad_pcb"),
    });

    const result = await design.build({ projectDir: "/workspace/partial" });
    expect(result.ok).toBe(false);
    expect(released).toEqual(["/workspace/partial"]);
  });

  test("reports the built board's copper layer count, and survives failing to read it", async () => {
    const job = {
      id: "compile-2",
      sessionId: "session-2",
      frontend: "netlist-json",
      state: "done",
      startedAt: new Date().toISOString(),
      log: [],
      result: {
        ok: true,
        diagnostics: [],
        counts: {
          components: 1,
          nets: 1,
          viasAdded: 0,
          holesAdded: 0,
          footprintsAdded: 1,
          footprintsPlaced: 1,
        },
        durationMs: 1,
      },
    } as FpPcbCompileJob;
    const bridge = { compile: async () => job } as unknown as FpPcbBridgeClient;
    const session = { id: "session-2", path: "/workspace/four/board.kicad_pro" } as ProjectSession;
    let enabledLayers: () => Promise<{
      copperLayerCount: number;
      layers: BoardLayer[];
    }> = async () => ({ copperLayerCount: 4, layers: [] });
    const sessions = {
      preservingProjectLibraries: async <T>(_dir: string, _session: ProjectSession, write: () => Promise<T>) => write(),
      withRetry: async (
        _projectDir: string,
        run: (value: ProjectSession) => Promise<FpPcbCompileJob>,
      ) => run(session),
      board: async () => ({ enabledLayers: () => enabledLayers() }),
    } as unknown as FpPcbSessions;
    const design = createFpPcbDesign({
      bridge: () => bridge,
      sessions,
      readText: async () => "{}",
      exists: async () => true,
    });

    const built = await design.build({ projectDir: "/workspace/four" });
    expect(built.ok).toBe(true);
    expect(built.copperLayers).toBe(4);

    enabledLayers = async () => {
      throw new Error("board went away");
    };
    const unread = await design.build({ projectDir: "/workspace/four" });
    expect(unread.ok).toBe(true);
    expect(unread.copperLayers).toBeUndefined();
  });

  test("normalizes project-relative inline library URIs to ${KIPRJMOD}/... even before sym-lib-table exists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fabdesk-compile-rel-lib-"));
    try {
      let sentSource = "";
      const job = {
        id: "compile-rel-lib",
        state: "done",
        result: {
          ok: true,
          diagnostics: [],
          counts: { components: 1, nets: 1, viasAdded: 0, holesAdded: 0, footprintsAdded: 1, footprintsPlaced: 1 },
          durationMs: 1,
        },
      } as FpPcbCompileJob;
      const bridge = {
        compile: async (_sid: string, req: { source: { files: Record<string, string>; entrypoint: string } }) => {
          sentSource = req.source.files[req.source.entrypoint] ?? "";
          return job;
        },
      } as unknown as FpPcbBridgeClient;
      const session = { id: "session-rel", path: join(dir, "board.kicad_pro") } as ProjectSession;
      const sessions = {
        preservingProjectLibraries: async <T>(_d: string, _s: ProjectSession, write: () => Promise<T>) => write(),
        withRetry: async (_d: string, run: (value: ProjectSession) => Promise<FpPcbCompileJob>) => run(session),
        board: async () => ({ enabledLayers: async () => ({ copperLayerCount: 2, layers: [] }) }),
      } as unknown as FpPcbSessions;
      const netlist = {
        libraries: [
          { kind: "symbol", nickname: "RS485", uri: "libraries/RS485.kicad_sym" },
          { kind: "footprint", nickname: "LocalFp", uri: "./footprints/Local.pretty" },
          { kind: "symbol", nickname: "AlreadyMacro", uri: "${KIPRJMOD}/libraries/Macro.kicad_sym" },
          { kind: "symbol", nickname: "Bundled", uri: "${KICAD9_SYMBOL_DIR}/Device.kicad_sym" },
        ],
        netlist: { components: [], nets: [] },
      };
      const entryPath = join(dir, "circuit.netlist.json");
      await writeFile(entryPath, JSON.stringify(netlist));
      const design = createFpPcbDesign({
        bridge: () => bridge,
        sessions,
      });

      const res = await design.build({ projectDir: dir });
      expect(res.ok).toBe(true);
      const parsed = JSON.parse(sentSource) as { libraries: Array<{ nickname: string; uri: string }> };
      expect(parsed.libraries).toEqual([
        { kind: "symbol", nickname: "RS485", uri: "${KIPRJMOD}/libraries/RS485.kicad_sym" },
        { kind: "footprint", nickname: "LocalFp", uri: "${KIPRJMOD}/footprints/Local.pretty" },
        { kind: "symbol", nickname: "AlreadyMacro", uri: "${KIPRJMOD}/libraries/Macro.kicad_sym" },
        { kind: "symbol", nickname: "Bundled", uri: "${KICAD9_SYMBOL_DIR}/Device.kicad_sym" },
      ]);

      await writeFile(
        entryPath,
        JSON.stringify({
          libraries: [{ kind: "symbol", nickname: "Escape", uri: "../outside.kicad_sym" }],
          netlist: { components: [], nets: [] },
        }),
      );
      await expect(design.build({ projectDir: dir })).rejects.toThrow(/escapes/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("PCB geometry query boundaries", () => {
  test("separates board-owned shapes from explicitly requested footprint primitives", async () => {
    const boardShape = createBoardGraphic({
      geometry: {
        kind: "segment",
        start: { x: 1_000_000, y: 2_000_000 },
        end: { x: 11_000_000, y: 2_000_000 },
      },
      layer: BoardLayer.BL_Edge_Cuts,
    });
    const courtyard = createBoardGraphic({
      geometry: {
        kind: "segment",
        start: { x: 3_000_000, y: 4_000_000 },
        end: { x: 5_000_000, y: 4_000_000 },
      },
      layer: BoardLayer.BL_F_CrtYd,
    });
    const fabrication = createBoardGraphic({
      geometry: {
        kind: "segment",
        start: { x: 3_000_000, y: 5_000_000 },
        end: { x: 5_000_000, y: 5_000_000 },
      },
      layer: BoardLayer.BL_F_Fab,
    });
    const silkscreen = createBoardGraphic({
      geometry: {
        kind: "segment",
        start: { x: 3_000_000, y: 6_000_000 },
        end: { x: 5_000_000, y: 6_000_000 },
      },
      layer: BoardLayer.BL_F_Silkscreen,
    });
    const board = {
      getGroups: async () => [],
      getShapes: async () => [boardShape],
      getFootprints: async () => [{ reference: "R1", items: [courtyard, fabrication, silkscreen] }],
    };
    const sessions = {
      board: async () => board,
    } as unknown as FpPcbSessions;
    const design = createFpPcbDesign({ bridge: () => ({}) as never, sessions });

    expect(await design.query("/workspace/project", "board_geometry")).toEqual([
      expect.objectContaining({
        id: boardShape.id,
        owner: "board",
        layer: BoardLayer.BL_Edge_Cuts,
        start: { x: 1, y: 2 },
        end: { x: 11, y: 2 },
      }),
    ]);
    expect(await design.query("/workspace/project", "footprint_geometry")).toEqual([
      expect.objectContaining({
        id: courtyard.id,
        owner: "R1",
        layer: BoardLayer.BL_F_CrtYd,
        start: { x: 3, y: 4 },
        end: { x: 5, y: 4 },
      }),
      expect.objectContaining({
        id: fabrication.id,
        owner: "R1",
        layer: BoardLayer.BL_F_Fab,
        start: { x: 3, y: 5 },
        end: { x: 5, y: 5 },
      }),
    ]);
  });
});

describe("part compatibility", () => {
  const suitable = {
    role: "power-only-usb-c" as const,
    suitable: true,
    reasons: ["required pins present"],
  };
  const symbol = {
    kind: "symbol" as const,
    libId: "Connector:USB_C_PowerOnly_6P",
    description: "USB-C power-only receptacle",
    pins: ["A5", "B5", "A9", "B9", "A12", "B12"].map((number) => ({
      number,
      name: number.endsWith("5") ? "CC" : number.endsWith("9") ? "VBUS" : "GND",
      electricalType: "PT_PASSIVE",
      position: { x: 0, y: 0 },
    })),
    roleSuitability: [suitable],
  };

  test("accepts matching electrical pads and ignores shield pads", () => {
    const footprint = {
      kind: "footprint" as const,
      libId: "Connector_USB:USB_C_6P",
      description: "USB-C power-only footprint",
      pads: [
        ...symbol.pins.map(({ number }) => ({
          number,
          position: { x: 0, y: 0 },
          size: { x: 1, y: 1 },
        })),
        { number: "SH", position: { x: 0, y: 0 }, size: { x: 1, y: 1 } },
      ],
      roleSuitability: [suitable],
    };
    expect(evaluatePartCompatibility(symbol, footprint, "power-only-usb-c")).toMatchObject({
      compatible: true,
      pinPad: { compatible: true, missingPadsForPins: [], padsWithoutPins: ["SH"] },
      role: { suitable: true },
      warnings: [expect.stringContaining("shield pad SH")],
    });
  });

  test("fails closed on a missing pin mapping or unsupported requested role", () => {
    const footprint = {
      kind: "footprint" as const,
      libId: "Connector_USB:wrong",
      description: "generic connector",
      pads: [{ number: "A5", position: { x: 0, y: 0 }, size: { x: 1, y: 1 } }],
    };
    const result = evaluatePartCompatibility(symbol, footprint, "power-only-usb-c");
    expect(result).toMatchObject({
      compatible: false,
      pinPad: { compatible: false, missingPadsForPins: ["A12", "A9", "B12", "B5", "B9"] },
      role: { suitable: false },
    });
    expect(result.issues.some((issue) => issue.includes("no footprint pad"))).toBe(true);
  });
});

/** A KiCad stand-in: library commands answer only once a project is open, like the api-server. */
function fakeKicad(opts: { projectOpen: boolean }) {
  let projectOpen = opts.projectOpen;
  const calls: string[] = [];
  const kicad = {
    projectInfo: async () => {
      calls.push("projectInfo");
      if (!projectOpen) throw new Error("GetProjectInfo: AS_BAD_REQUEST - no project is open");
      return { kicadProPath: "/tmp/x.kicad_pro", files: [] };
    },
    newProject: async (path: string) => {
      calls.push(`newProject ${path.endsWith(".kicad_pro") ? "ok" : path}`);
      projectOpen = true;
      return {};
    },
    libraries: {
      nicknames: async (type: string) => {
        calls.push(`nicknames ${type}`);
        if (!projectOpen) throw new Error("GetLibraryTables: AS_UNHANDLED - no handler available");
        return ["Package_TO_SOT_SMD", "Resistor_SMD"];
      },
      entries: async (_type: string, nickname: string, filter: string) => {
        calls.push(`entries ${nickname} ${filter}`);
        return nickname === "Package_TO_SOT_SMD" && /sot-23-5/.test(filter)
          ? [{ name: "SOT-23-5", description: "5-pin SOT-23" }, { name: "SOT-23-5_HandSoldering" }]
          : [];
      },
    },
  };
  return { kicad, calls };
}

function sessionsFor(kicad: unknown): FpPcbSessions {
  const session = async () => ({ id: "s1", kicad, ws: {}, path: null });
  const withRetry = async (_dir: string, fn: (s: unknown) => Promise<unknown>) =>
    fn(await session());
  return { session, withRetry } as unknown as FpPcbSessions;
}

describe("searchFootprints", () => {
  test("gives the bare library session a scratch project before asking for library tables", async () => {
    const { kicad, calls } = fakeKicad({ projectOpen: false });
    const design = createFpPcbDesign({ bridge: () => ({}) as never, sessions: sessionsFor(kicad) });
    const hits = await design.searchFootprints("SOT-23-5", 5);
    expect(hits.map((h) => h.libId)).toEqual([
      "Package_TO_SOT_SMD:SOT-23-5",
      "Package_TO_SOT_SMD:SOT-23-5_HandSoldering",
    ]);
    expect(calls.slice(0, 3)).toEqual(["projectInfo", "newProject ok", "nicknames footprint"]);
    // The project stays open on the shared session: the second search creates nothing.
    await design.searchFootprints("R_0603", 5);
    expect(calls.filter((c) => c.startsWith("newProject"))).toHaveLength(1);
  });

  test("leaves a session that already holds a project alone", async () => {
    const { kicad, calls } = fakeKicad({ projectOpen: true });
    const design = createFpPcbDesign({ bridge: () => ({}) as never, sessions: sessionsFor(kicad) });
    await design.searchFootprints("SOT-23-5", 5);
    expect(calls.some((c) => c.startsWith("newProject"))).toBe(false);
  });

  test("ranks entries across libraries instead of stopping at the first vendor matches", async () => {
    const kicad = {
      projectInfo: async () => ({ kicadProPath: "/tmp/x.kicad_pro", files: [] }),
      libraries: {
        nicknames: async () => ["LED", "Device"],
        entries: async (_type: string, nickname: string) =>
          nickname === "LED"
            ? [
                { name: "APA102", description: "Serial RGB LED", keywords: "LED" },
                { name: "APFA3010", description: "Vendor LED", keywords: "LED" },
              ]
            : [{ name: "LED", description: "Light emitting diode", keywords: "LED diode" }],
      },
    };
    const design = createFpPcbDesign({ bridge: () => ({}) as never, sessions: sessionsFor(kicad) });
    const hits = await design.searchSymbols("LED", 10);
    expect(hits.map((hit) => hit.libId)).toEqual(["Device:LED", "LED:APA102", "LED:APFA3010"]);
  });
});

describe("searchFootprints after a bridge restart", () => {
  test("a gone library session is reconnected once and the search retried", async () => {
    const { kicad } = fakeKicad({ projectOpen: true });
    let attempts = 0;
    const gone = {
      ...kicad,
      libraries: {
        ...kicad.libraries,
        nicknames: async (type: string) => {
          attempts++;
          if (attempts === 1)
            throw new Error(
              "WebSocket ws://127.0.0.1:4020/ws?session=x closed (code 1006: Connection ended)",
            );
          return kicad.libraries.nicknames(type);
        },
      },
    };
    const sessions = new FpPcbSessions(() => ({}) as never);
    let releases = 0;
    sessions.session = async () => ({
      id: "s1",
      kicad: gone as never,
      ws: {} as never,
      path: null,
    });
    sessions.release = async () => {
      releases++;
    };
    const design = createFpPcbDesign({ bridge: () => ({}) as never, sessions });
    const hits = await design.searchFootprints("SOT-23-5", 5);
    expect(attempts).toBe(2);
    expect(releases).toBe(1);
    expect(hits[0]?.libId).toBe("Package_TO_SOT_SMD:SOT-23-5");
  });

  test("an entries call interrupted by a bridge restart retries the complete search", async () => {
    const { kicad } = fakeKicad({ projectOpen: true });
    let attempts = 0;
    const gone = {
      ...kicad,
      libraries: {
        ...kicad.libraries,
        entries: async (...args: Parameters<typeof kicad.libraries.entries>) => {
          attempts++;
          if (attempts === 1) throw new Error("WebSocket closed (code 1006: Connection ended)");
          return kicad.libraries.entries(...args);
        },
      },
    };
    const sessions = new FpPcbSessions(() => ({}) as never);
    sessions.session = async () => ({
      id: "s1",
      kicad: gone as never,
      ws: {} as never,
      path: null,
    });
    sessions.release = async () => {};
    const design = createFpPcbDesign({ bridge: () => ({}) as never, sessions });
    expect((await design.searchFootprints("SOT-23-5", 5))[0]?.libId).toBe(
      "Package_TO_SOT_SMD:SOT-23-5",
    );
    expect(attempts).toBeGreaterThan(1);
  });
});

describe("copper edits refill pours before saving", () => {
  // Reported from PCBGolf leftover routing: a via added through the agent copper path landed in
  // pours that still predated it, so native DRC reported clearance errors that were artifacts of
  // the edit rather than the design. route_run already refilled via rules.refillZones; nothing
  // else did.
  const fakeBoard = (opts: { refill?: () => Promise<void> } = {}) => {
    const calls: string[] = [];
    const created: unknown[] = [];
    return {
      calls,
      created,
      board: {
        nets: async () => [{ name: "GND", code: { value: 1 } }],
        commit: async (_msg: string, run: (tx: unknown) => Promise<unknown> | unknown) => {
          calls.push("commit");
          await run({
            create: async (items: unknown[]) => {
              created.push(...items);
              return [];
            },
            delete: async () => undefined,
          });
          return { created: [], deleted: [] };
        },
        revision: async () => 4n,
        getTracks: async () => [],
        refillZones: async () => {
          calls.push("refillZones");
          if (opts.refill) await opts.refill();
        },
        save: async () => {
          calls.push("save");
        },
      },
    };
  };

  for (const kind of ["track", "arc", "via", "group member"]) {
    test(`mixed ID and net removal checks locked ${kind} before committing`, async () => {
      const { calls, board } = fakeBoard();
      const items = [
        { id: "free", net: "A", locked: false, typeName: "track" },
        { id: "protected", net: "B", locked: kind !== "group member", typeName: kind },
      ];
      const native = {
        ...board,
        getTracks: async () => items,
        getItemsById: async (ids: string[]) => items.filter(item => ids.includes(item.id)),
        getGroups: async () => kind === "group member"
          ? [{ id: "group", items: ["protected"], locked: true }] : [],
      };
      const design = createFpPcbDesign({
        bridge: () => ({}) as never,
        sessions: { board: async () => native } as unknown as FpPcbSessions,
      });
      const edit = { removeNets: ["A"], deleteItemIds: ["protected"] };
      await expect(design.editBoardGeometry("/p", edit)).rejects.toMatchObject({
        code: "precondition",
        data: { lockedItems: [{ id: "protected", net: "B", kind }] },
      });
      expect(calls).toEqual([]);
      await design.editBoardGeometry("/p", { ...edit, locksApproved: "Remove the locked B item" });
      expect(calls).toEqual(["commit", "refillZones", "save"]);
    });
  }

  test("editBoardGeometry refills between the commit and the save", async () => {
    const { calls, board } = fakeBoard();
    const design = createFpPcbDesign({
      bridge: () => ({}) as never,
      sessions: { board: async () => board } as unknown as FpPcbSessions,
    });
    const result = await design.editBoardGeometry("/workspace/project", {
      vias: [
        {
          position: { x: 10, y: 10 },
          diameter: 0.36,
          drill: 0.2,
          layers: ["F.Cu", "B.Cu"],
          net: "GND",
        },
      ],
    } as never);
    expect(calls).toEqual(["commit", "refillZones", "save"]);
    expect(result.zoneRefill).toEqual({ refilled: true });
  });

  test("board notes keep their newlines and take the requested horizontal alignment", async () => {
    const { created, board } = fakeBoard();
    const design = createFpPcbDesign({
      bridge: () => ({}) as never,
      sessions: { board: async () => board } as unknown as FpPcbSessions,
    });
    await design.editBoardGeometry("/workspace/project", {
      texts: [
        { text: "REV A\nfabPlane", position: { x: 2, y: 3 }, layer: BoardLayer.BL_F_SilkS, align: "left" },
        { text: "right", position: { x: 2, y: 6 }, layer: BoardLayer.BL_F_SilkS, align: "right" },
        { text: "centre", position: { x: 2, y: 9 }, layer: BoardLayer.BL_F_SilkS },
      ],
    });
    const notes = created as BoardText[];
    expect(notes.map((note) => note.text)).toEqual(["REV A\nfabPlane", "right", "centre"]);
    expect(notes.map((note) => note.attributes?.horizontalAlignment)).toEqual([
      HorizontalAlignment.HA_LEFT,
      HorizontalAlignment.HA_RIGHT,
      HorizontalAlignment.HA_CENTER,
    ]);
  });

  test("a board that cannot refill still saves the copper, and says the pours are stale", async () => {
    const { calls, board } = fakeBoard({
      refill: async () => {
        throw new Error("no zones on this board");
      },
    });
    const design = createFpPcbDesign({
      bridge: () => ({}) as never,
      sessions: { board: async () => board } as unknown as FpPcbSessions,
    });
    const result = await design.editBoardGeometry("/workspace/project", {
      tracks: [
        {
          start: { x: 0, y: 0 },
          end: { x: 1, y: 1 },
          width: 0.2,
          layer: "F.Cu",
          net: "GND",
        },
      ],
    } as never);
    expect(calls).toEqual(["commit", "refillZones", "save"]);
    expect(result.zoneRefill).toEqual({ refilled: false, error: "no zones on this board" });
  });
});

describe("persistDefaultNetClass", () => {
  const io = (files: Record<string, string>) => {
    const fs = {
      files,
      writes: 0,
      readText: async (p: string) => {
        if (!(p in files)) throw new Error("ENOENT");
        return files[p]!;
      },
      writeText: async (p: string, text: string) => {
        fs.writes++;
        files[p] = text;
      },
    };
    return fs;
  };

  test("writes the Default class into a project file that has none", async () => {
    const fs = io({
      "/p/board.kicad_pro": JSON.stringify({
        board: { design_settings: { rules: { min_clearance: 0.15 } } },
        net_settings: { classes: [], meta: { version: 4 } },
      }),
    });
    expect(
      await persistDefaultNetClass(
        "/p/board.kicad_pro",
        { clearanceMm: 0.15, trackWidthMm: 0.15, viaDiameterMm: 0.45, viaDrillMm: 0.25 },
        fs,
      ),
    ).toBe(true);
    const pro = JSON.parse(fs.files["/p/board.kicad_pro"]!);
    expect(pro.net_settings.classes).toEqual([
      {
        name: "Default",
        priority: 2147483647,
        clearance: 0.15,
        track_width: 0.15,
        via_diameter: 0.45,
        via_drill: 0.25,
      },
    ]);
    expect(pro.net_settings.meta).toEqual({ version: 4 });
    expect(pro.board.design_settings.rules.min_clearance).toBe(0.15);
  });

  test("merges into an existing Default class and leaves fields the rules do not name", async () => {
    const fs = io({
      "/p/board.kicad_pro": JSON.stringify({
        net_settings: {
          classes: [
            { name: "Default", clearance: 0.2, track_width: 0.25, diff_pair_gap: 0.25 },
            { name: "Power", track_width: 0.5 },
          ],
        },
      }),
    });
    await persistDefaultNetClass("/p/board.kicad_pro", { clearanceMm: 0.1 }, fs);
    const pro = JSON.parse(fs.files["/p/board.kicad_pro"]!);
    expect(pro.net_settings.classes[0]).toEqual({
      name: "Default",
      clearance: 0.1,
      track_width: 0.25,
      diff_pair_gap: 0.25,
    });
    expect(pro.net_settings.classes[1]).toEqual({ name: "Power", track_width: 0.5 });
  });

  test("leaves a file that already holds the class untouched (the save kept it)", async () => {
    const text = JSON.stringify({
      net_settings: { classes: [{ name: "Default", clearance: 0.15, track_width: 0.15 }] },
    });
    const fs = io({ "/p/board.kicad_pro": text });
    expect(
      await persistDefaultNetClass(
        "/p/board.kicad_pro",
        { clearanceMm: 0.15, trackWidthMm: 0.15 },
        fs,
      ),
    ).toBe(true);
    expect(fs.writes).toBe(0);
    expect(fs.files["/p/board.kicad_pro"]).toBe(text);
  });

  test("does nothing without a project file", async () => {
    const fs = io({});
    expect(await persistDefaultNetClass("/p/board.kicad_pro", { clearanceMm: 0.1 }, fs)).toBe(
      false,
    );
    expect(Object.keys(fs.files)).toEqual([]);
  });
});

describe("what a successful build checks against the saved board", () => {
  type At = [ref: string, x: number, y: number];
  const pcbText = (refs: At[]) =>
    `(kicad_pcb\n${refs
      .map(
        ([ref, x, y]) =>
          `\t(footprint "R" (layer "F.Cu") (at ${x} ${y} 0)\n\t\t(property "Reference" "${ref}" (at 0 0 0))\n\t)`,
      )
      .join("\n")}\n)`;

  const setup = (opts: { file: At[]; session: At[] }) => {
    const calls: string[] = [];
    const files: Record<string, string> = {
      "/w/circuit.netlist.json": JSON.stringify({
        board: { rules: { clearanceMm: 0.15, trackWidthMm: 0.15 } },
      }),
      "/w/board.kicad_pcb": pcbText(opts.file),
      "/w/board.kicad_pro": JSON.stringify({ net_settings: { classes: [] } }),
    };
    const job = {
      id: "compile-1",
      sessionId: "session-1",
      frontend: "netlist-json",
      state: "succeeded",
      startedAt: new Date().toISOString(),
      log: [],
      result: {
        ok: true,
        diagnostics: [],
        counts: { components: 3, nets: 1, footprintsAdded: 3, footprintsPlaced: 3 },
      },
    } as unknown as FpPcbCompileJob;
    const board = {
      getFootprints: async () =>
        opts.session.map(([reference, x, y]) => ({
          reference,
          position: { x: x * 1_000_000, y: y * 1_000_000 },
        })),
      close: async () => {
        calls.push("close");
      },
    };
    const session = {
      id: "session-1",
      path: "/w/board.kicad_pro",
      kicad: {
        currentBoard: async () => board,
        openBoard: async (path: string) => {
          calls.push(`open ${path.replaceAll("\\", "/")}`);
          return board;
        },
      },
    } as unknown as ProjectSession;
    const sessions = {
      preservingProjectLibraries: async <T>(_dir: string, _session: ProjectSession, write: () => Promise<T>) => write(),
      withRetry: async <T>(_dir: string, run: (s: ProjectSession) => Promise<T>) => run(session),
      release: async () => undefined,
      board: async () => ({ enabledLayers: async () => ({ copperLayerCount: 2 }) }),
    } as unknown as FpPcbSessions;
    const design = createFpPcbDesign({
      bridge: () => ({ compile: async () => job }) as unknown as FpPcbBridgeClient,
      sessions,
      readText: async (p) => {
        p = p.replaceAll("\\", "/");
        if (!(p in files)) throw new Error("ENOENT");
        return files[p]!;
      },
      writeText: async (p, text) => {
        files[p.replaceAll("\\", "/")] = text;
      },
      exists: async (p) => p.replaceAll("\\", "/") in files,
    });
    return { calls, files, design };
  };

  test("warns when parts share one origin, whatever the compile counted", async () => {
    const at: At[] = [
      ["C1", 0, 0],
      ["C2", 0, 0],
      ["R1", 5, 5],
    ];
    const { design } = setup({ file: at, session: at });
    const result = await design.build({ projectDir: "/w" });
    expect(result.ok).toBe(true);
    const stacked = result.warnings.find((w) => w.type === "footprints_stacked");
    expect(stacked?.message).toContain("2 footprints share one position");
    expect(stacked?.message).toContain("C1, C2");
  });

  test("reopens the board only when the session's positions disagree with the file", async () => {
    const same = setup({ file: [["R1", 5, 5]], session: [["R1", 5, 5]] });
    await same.design.build({ projectDir: "/w" });
    expect(same.calls).toEqual([]);

    const stale = setup({ file: [["R1", 5, 5]], session: [["R1", 0, 0]] });
    const result = await stale.design.build({ projectDir: "/w" });
    expect(stale.calls).toEqual(["close", "open /w/board.kicad_pcb"]);
    expect(result.warnings).toEqual([]);
  });

  test("writes the netlist's rules into the project's Default net class", async () => {
    const { files, design } = setup({ file: [["R1", 5, 5]], session: [["R1", 5, 5]] });
    await design.build({ projectDir: "/w" });
    const pro = JSON.parse(files["/w/board.kicad_pro"]!);
    expect(pro.net_settings.classes[0]).toMatchObject({
      name: "Default",
      clearance: 0.15,
      track_width: 0.15,
    });
  });
});

describe("embedded footprint placement recovery", () => {
  function setup(
    options: {
      failSave?: boolean;
      staleSave?: boolean;
      failRestore?: boolean;
      unsavedSchematic?: boolean;
      unsavedPcb?: boolean;
      withCopper?: boolean;
      groupLock?: boolean;
      failDelete?: boolean;
    } = {},
  ) {
    const original = new Footprint(
      create(FootprintInstanceSchema, {
        id: { value: "connector" },
        position: { xNm: 10000000n, yNm: 20000000n },
        orientation: { valueDegrees: -90 },
        layer: BoardLayer.BL_F_Cu,
        referenceField: {
          text: {
            text: { text: "J13", position: { xNm: 10000000n, yNm: 20000000n }, attributes: {} },
          },
        },
        definition: {
          id: { libraryNickname: "Missing", entryName: "Embedded" },
          items: [
            packAny(
              PadSchema,
              create(PadSchema, {
                id: { value: "pad1" },
                number: "1",
                position: { xNm: 11000000n, yNm: 22000000n },
                net: { name: "GND", code: { value: 1 } },
                parent: { value: "connector" },
                padStack: {
                  layers: [BoardLayer.BL_F_Cu],
                  copperLayers: [
                    {
                      layer: BoardLayer.BL_F_Cu,
                      shape: PadStackShape.PSS_RECTANGLE,
                      size: { xNm: 1000000n, yNm: 1000000n },
                    },
                  ],
                },
              }),
            ),
          ],
        },
      }),
    );
    let live = original.clone();
    const originalRoutes = options.withCopper
      ? [
          createTrack({
            id: "fanout",
            start: { x: 11_000_000, y: 22_000_000 },
            end: { x: 15_000_000, y: 22_000_000 },
            width: 200_000,
            layer: BoardLayer.BL_F_Cu,
            net: { name: "GND", code: 1 },
            locked: !options.groupLock,
          }),
        ]
      : [];
    let routes = originalRoutes.map((route) => route.clone());
    const files: Record<string, string> = {
      "/p/board.kicad_pcb": "original pcb",
      "/p/board.kicad_pro": "original project",
    };
    const calls: string[] = [];
    let failSave = options.failSave ?? false;
    const board = {
      getFootprints: async () => [live],
      getGroups: async () => options.groupLock ? [
        { id: "inner", items: ["fanout"], locked: false },
        { id: "outer", items: ["inner"], locked: true },
      ] : [],
      getPads: async () => live.pads,
      getTracks: async () => routes,
      getZones: async () => [],
      enabledLayers: async () => ({
        copperLayerCount: 2,
        layers: [BoardLayer.BL_F_Cu, BoardLayer.BL_B_Cu],
      }),
      padstackPresence: async (ids: string[], layers: BoardLayer[]) =>
        new Map(
          ids.flatMap((id) =>
            layers.map(
              (layer) =>
                [`${id}|${BoardLayer[layer]}`, layer === BoardLayer.BL_F_Cu ? 1 : 2] as const,
            ),
          ),
        ),
      padShapesAsPolygons: async (ids: string[]) =>
        new Map(
          live.pads
            .filter((pad) => ids.includes(pad.id))
            .map((pad) => {
              const { x, y } = pad.position;
              const points = [
                { x: x - 500_000, y: y - 500_000 },
                { x: x + 500_000, y: y - 500_000 },
                { x: x + 500_000, y: y + 500_000 },
                { x: x - 500_000, y: y + 500_000 },
              ];
              return [
                pad.id,
                {
                  outline: {
                    closed: true,
                    nodes: points.map((point) => ({
                      geometry: {
                        case: "point" as const,
                        value: { xNm: BigInt(point.x), yNm: BigInt(point.y) },
                      },
                    })),
                  },
                  holes: [],
                },
              ];
            }),
        ),
      revision: async () => 3n,
      modified: async () => (!options.unsavedPcb ? false : true),
      updateFootprintsFromLibrary: async () => {
        throw new Error("unexpected library access");
      },
      commit: async (
        _message: string,
        run: (tx: {
          update: (items: Footprint[]) => Promise<void>;
          delete: (ids: string[]) => Promise<void>;
        }) => Promise<void>,
      ) => {
        const before = live.clone();
        const routesBefore = routes.map((route) => route.clone());
        calls.push("commit");
        try {
          await run({
            update: async (items) => {
              live = items[0]!.clone();
            },
            delete: async (items: Array<string | { id: string }>) => {
              const ids = items.map(item => typeof item === "string" ? item : item.id);
              calls.push(`delete ${ids.join(",")}`);
              if (options.failDelete) throw new Error("delete failed");
              routes = routes.filter((route) => !ids.includes(route.id));
            },
          });
        } catch (error) {
          live = before;
          routes = routesBefore;
          throw error;
        }
      },
      refillZones: async () => {
        calls.push("refill");
      },
      save: async () => {
        calls.push("save");
        if (options.staleSave) {
          files["/p/board.kicad_pcb"] = "external checkpoint";
          throw new NativeRevisionConflict("refusing stale save");
        }
        files["/p/board.kicad_pcb"] = `angle ${live.orientation}`;
        if (failSave) {
          failSave = false;
          throw new Error("save failed after write");
        }
      },
    };
    const design = createFpPcbDesign({
      bridge: () => ({}) as never,
      sessions: {
        board: async () => board,
        assertSchematicSaved: async () => {
          if (options.unsavedSchematic) throw new Error("save the open schematic");
        },
        release: async () => {
          calls.push("release");
          live = original.clone();
          routes = originalRoutes.map((route) => route.clone());
        },
      } as unknown as FpPcbSessions,
      readText: async (path) => {
        if (!(path in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return files[path]!;
      },
      writeText: async (path, text) => {
        if (options.failRestore && path.endsWith(".kicad_pcb")) throw new Error("restore failed");
        files[path] = text;
        calls.push(`restore ${path}`);
      },
    });
    return {
      design,
      original,
      files,
      calls,
      live: () => live,
      routeIds: () => routes.map((route) => route.id),
    };
  }
  for (const groupLock of [false, true]) {
    test(`unroute requires owner approval before deleting locked copper (group=${groupLock})`, async () => {
      const state = setup({ withCopper: true, groupLock });
      await state.design.unroute("/p", ["OTHER"]);
      await expect(state.design.unroute("/p", ["GND"])).rejects.toThrow("locksApproved");
      await expect(state.design.unroute("/p", undefined, " ")).rejects.toThrow("locksApproved");
      expect(state.calls).toEqual([]);
      expect(state.routeIds()).toEqual(["fanout"]);
      await state.design.unroute("/p", ["GND"], "Remove the locked GND track");
      expect(state.calls).toContain("save");
      expect(state.routeIds()).toEqual([]);
    });
  }
  test("moves and physically rotates embedded pads without accessing a library", async () => {
    const state = setup();
    const result = await state.design.placeFootprints("/p", [
      { reference: "J13", position: { x: 20, y: 30 }, rotation: 90 },
    ]);
    expect(result).toMatchObject({ moved: ["J13"], saved: true, libraryNormalized: 0 });
    expect(state.live().pads[0]?.position).toEqual({ x: 19000000, y: 28000000 });
    expect(state.original.orientation).toBe(-90);
    expect(state.original.pads[0]?.position).toEqual({ x: 11000000, y: 22000000 });
  });
  test("unknown references and invalid fields reject before any commit", async () => {
    const state = setup();
    const result = await state.design.placeFootprints("/p", [
      { reference: "J13", rotation: 90 },
      { reference: "Unknown", rotation: 90 },
    ]);
    expect(result.saved).toBe(false);
    expect(state.calls).toEqual([]);
    state.live().proto.referenceField!.text!.text!.attributes = undefined;
    await expect(
      state.design.placeFootprints("/p", [
        { reference: "J13", rotation: 90, referenceField: { sizeMm: 0.8 } },
      ]),
    ).rejects.toThrow("no editable reference field");
    expect(state.calls).toEqual([]);
    expect(state.live().orientation).toBe(-90);
  });
  test("stale placement save preserves external checkpoint and unsaved live edit", async () => {
    const state = setup({ staleSave: true });
    await expect(
      state.design.placeFootprints("/p", [{ reference: "J13", rotation: 90 }]),
    ).rejects.toThrow("refusing stale save");
    expect(state.files["/p/board.kicad_pcb"]).toBe("external checkpoint");
    expect(state.live().orientation).toBe(90);
    expect(state.calls).toEqual(["commit", "save"]);
  });

  test("save failure restores both live and saved state, and retry performs the edit", async () => {
    const state = setup({ failSave: true });
    await expect(
      state.design.placeFootprints("/p", [{ reference: "J13", rotation: 90 }]),
    ).rejects.toThrow("save failed");
    expect(state.live().equals(state.original)).toBe(true);
    expect(state.files["/p/board.kicad_pcb"]).toBe("original pcb");
    expect(state.files["/p/board.kicad_pro"]).toBe("original project");
    expect(state.calls).toEqual([
      "commit",
      "save",
      "release",
      "restore /p/board.kicad_pcb",
      "restore /p/board.kicad_pro",
    ]);
    const result = await state.design.placeFootprints("/p", [{ reference: "J13", rotation: 90 }]);
    expect(result.moved).toEqual(["J13"]);
    expect(state.live().pads[0]?.position).toEqual({ x: 9000000, y: 18000000 });
  });
  test("unsaved PCB rejects placement without a commit or restart", async () => {
    const state = setup({ unsavedPcb: true });
    await expect(
      state.design.placeFootprints("/p", [{ reference: "J13", rotation: 90 }]),
    ).rejects.toThrow("save the open PCB");
    expect(state.calls).toEqual([]);
    expect(state.live().equals(state.original)).toBe(true);
  });
  test("unsaved schematic rejects placement without a commit or restart", async () => {
    const state = setup({ unsavedSchematic: true });
    await expect(
      state.design.placeFootprints("/p", [{ reference: "J13", rotation: 90 }]),
    ).rejects.toThrow("save the open schematic");
    expect(state.calls).toEqual([]);
    expect(state.live().equals(state.original)).toBe(true);
  });
  test("a failed PCB restore still restores the project and preserves the original error", async () => {
    const state = setup({ failSave: true, failRestore: true });
    await expect(
      state.design.placeFootprints("/p", [{ reference: "J13", rotation: 90 }]),
    ).rejects.toThrow("save failed after write");
    expect(state.calls).toContain("restore /p/board.kicad_pro");
  });
  test("unknown rotation content rejects before a commit or restart", async () => {
    const state = setup();
    state.live().proto.definition!.items.push({
      $typeName: "google.protobuf.Any",
      typeUrl: "type.googleapis.com/unknown.Child",
      value: new Uint8Array(),
    });
    await expect(
      state.design.placeFootprints("/p", [{ reference: "J13", rotation: 90 }]),
    ).rejects.toThrow("unknown footprint child");
    expect(state.calls).toEqual([]);
  });
  test("equivalent angles are a no-op and reference-field edits remain independent", async () => {
    const state = setup();
    const result = await state.design.placeFootprints("/p", [{ reference: "J13", rotation: 270 }]);
    expect(result.moved).toEqual([]);
    expect(state.live().equals(state.original)).toBe(true);
    await state.design.placeFootprints("/p", [
      {
        reference: "J13",
        referenceField: { position: { x: 12, y: 23 }, sizeMm: 0.8, visible: true },
      },
    ]);
    expect(state.live().referenceField?.position).toEqual({ x: 12000000, y: 23000000 });
    expect(state.live().pads[0]?.position).toEqual(state.original.pads[0]?.position);
  });

  for (const groupLock of [false, true]) {
    test(`locked stale copper prevents placement before commit (group=${groupLock})`, async () => {
      const state = setup({ withCopper: true, groupLock });
      await expect(state.design.placeFootprints("/p", [{ reference: "J13", rotation: 90 }], {
        staleCopper: "remove",
      })).rejects.toMatchObject({
        code: "precondition",
        data: { lockedItems: [expect.objectContaining({ id: "fanout", net: "GND" })] },
      });
      expect(state.calls).toEqual([]);
      expect(state.live().equals(state.original)).toBe(true);
      expect(state.routeIds()).toEqual(["fanout"]);
    });
  }

  test("opt-in stale fan-out removal is atomic, refills before save, and reports locked copper", async () => {
    const state = setup({ withCopper: true });
    const result = await state.design.placeFootprints("/p", [{ reference: "J13", rotation: 90 }], {
      staleCopper: "remove", locksApproved: "Remove the locked GND fan-out",
    });
    expect(result.staleCopper?.J13).toMatchObject({
      staleCount: 1,
      stale: [{ id: "fanout", kind: "track", net: "GND", pad: "1", locked: true }],
    });
    expect(result.removedCopper).toEqual({ ids: ["fanout"], nets: ["GND"] });
    expect(result.zoneRefill).toEqual({ refilled: true });
    expect(state.routeIds()).toEqual([]);
    expect(state.calls).toEqual(["commit", "delete fanout", "refill", "save"]);
  });

  test("default keep reports stale fan-out without changing copper or refilling", async () => {
    const state = setup({ withCopper: true });
    const result = await state.design.placeFootprints("/p", [{ reference: "J13", rotation: 90 }]);
    expect(result.staleCopper?.J13?.staleCount).toBe(1);
    expect(result.removedCopper).toBeUndefined();
    expect(state.routeIds()).toEqual(["fanout"]);
    expect(state.calls).toEqual(["commit", "save"]);
  });

  test("a stale-copper deletion failure rolls back both move and copper", async () => {
    const state = setup({ withCopper: true, failDelete: true });
    await expect(
      state.design.placeFootprints("/p", [{ reference: "J13", rotation: 90 }], {
        staleCopper: "remove", locksApproved: "Remove the locked GND fan-out",
      }),
    ).rejects.toThrow("delete failed");
    expect(state.live().equals(state.original)).toBe(true);
    expect(state.routeIds()).toEqual(["fanout"]);
    expect(state.calls).toContain("delete fanout");
  });

  test("circuit_build enriches schematic_parity failures with concrete live DRC parity markers before restarting session", async () => {
    const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "parity-build-test-"));
    try {
      await writeFile(
        join(dir, "circuit.netlist.json"),
        JSON.stringify({
          format: "fabplane.netlist.v1",
          netlist: {
            components: [{ ref: "U1", value: "RS485", footprint: "Package_SO:SOIC-8" }],
            nets: [{ name: "GND", pins: ["U1.1"] }],
          },
        }),
      );
      const events: string[] = [];
      const job: FpPcbCompileJob = {
        id: "job-parity-1",
        state: "succeeded",
        result: {
          ok: false,
          diagnostics: [
            {
              severity: "error",
              code: "schematic_parity",
              message: "PCB does not match schematic",
            },
          ],
          counts: { components: 1, nets: 1, footprintsAdded: 0, footprintsPlaced: 0 },
        },
      };
      const bridge = {
        compile: async () => job,
      } as unknown as FpPcbBridgeClient;
      let available = true;
      const board = {
        getFootprints: async () => [{ id: "fp", reference: "J8" }],
        drc: {
          markers: async () => {
            events.push("markers");
            if (!available) throw new Error("session lost");
            return {
              markers: [
                { errorType: DrcErrorType.DRCET_MISSING_FOOTPRINT, description: "Missing footprint for U1 (SOIC-8)" },
                { errorType: DrcErrorType.DRCET_NET_CONFLICT, description: "Pad U1:3 net mismatch (schematic=TXD, pcb=GND)" },
                { markerType: MarkerType.MT_PARITY, items: [{ value: "fp" }], description: "filter mismatch" },
                { markerType: MarkerType.MT_PARITY, excluded: true, description: "excluded" },
                { errorType: DrcErrorType.DRCET_MISSING_COURTYARD, description: "Missing footprint courtyard" },
              ],
            };
          },
        },
      };
      const sessions = {
        withRetry: async (_dir: string, fn: (s: unknown) => unknown) =>
          fn({ id: "sess-1", path: join(dir, "board.kicad_pro"), kicad: { currentBoard: async () => board } }),
        board: async () => { throw Error("reconciliation would reject the dirty board"); },
        restart: async () => {
          events.push("restart");
        },
        preservingProjectLibraries: async (_dir: string, _session: unknown, fn: () => unknown) => fn(),
      } as unknown as FpPcbSessions;
      const design = createFpPcbDesign({ bridge: () => bridge, sessions });
      const res = await design.build({ projectDir: dir });
      expect(res.ok).toBe(false);
      expect(events).toEqual(["markers", "restart"]);
      expect(res.errors[0]?.message).toContain("J8: filter mismatch");
      expect(res.errors[0]?.message).not.toContain("excluded");
      expect(res.errors[0]?.message).not.toContain("courtyard");
      expect(res.errors[0]?.message).toContain("Missing footprint for U1 (SOIC-8)");
      expect(res.errors[0]?.message).toContain("Pad U1:3 net mismatch");

      available = false;
      const fallback = await design.build({ projectDir: dir });
      expect(fallback.ok).toBe(false);
      expect(fallback.errors[0]?.message).toContain("Rejected board was not saved");
      expect(events).toEqual(["markers", "restart", "markers", "restart"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("schematic_edit strips leading '/' on root-sheet connection names so KiCad does not escape them to {slash}", async () => {
    const rootEntry = create(SheetInstanceSchema, {
      name: "",
      filename: "board.kicad_sch",
      path: create(SheetPathSchema, { path: [{ value: "root" }], pathHumanReadable: "/" }),
    });
    const symbol = new SchematicSymbol(
      create(SchematicSymbolInstanceSchema, {
        id: { value: "sym-d2" },
        referenceField: { text: { text: "D2" } },
        valueField: { text: { text: "SMBJ5.0CA" } },
        position: { xNanometers: 50_800_000n, yNanometers: 50_800_000n },
      }),
    );
    Object.defineProperty(symbol, "pins", {
      value: [
        { number: "1", name: "A1", position: { x: -2_540_000, y: 0 } },
        { number: "2", name: "A2", position: { x: 2_540_000, y: 0 } },
      ],
    });
    const createdTexts: string[] = [];
    const root = {
      getAllItems: async () => [symbol],
      commit: async (_message: string, fn: (tx: any) => Promise<void>) => {
        const created: any[] = [];
        await fn({
          create: async (items: any[]) => {
            created.push(...items);
            for (const item of items) {
              const t = item?.proto?.text?.text;
              if (typeof t === "string") createdTexts.push(t);
            }
          },
        });
        return { created, updated: [], deleted: [] };
      },
    };
    const schematic = {
      hierarchy: async () => [rootEntry],
      sheet: () => root,
      revision: async () => 1n,
    };
    const sessions = {
      ensureProject: async () => ({ schematic, session: {} }),
    } as unknown as FpPcbSessions;
    const design = createFpPcbDesign({ bridge: () => ({}) as never, sessions });
    await design.schematicEdit("/slash-test", {
      connections: [
        { name: "/GND", nodes: [{ reference: "D2", pin: "1" }], label: "local" },
        { name: "/IN+", nodes: [{ reference: "D2", pin: "2" }], label: "global" },
      ],
      save: false,
    });
    expect(createdTexts).toEqual(["GND", "IN+"]);
  });

  test("schematicInspect reloads pre-KiCad-10 load-dirty schematic after ERC bumps revision so assertSchematicSaved passes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fp-pcb-erc-reload-"));
    try {
      await writeFile(join(dir, "board.kicad_sch"), "(kicad_sch)\n");
      const rootEntry = create(SheetInstanceSchema, {
        name: "",
        filename: "board.kicad_sch",
        path: create(SheetPathSchema, { path: [{ value: "root" }], pathHumanReadable: "/" }),
      });
      let revision = 10n;
      let closes = 0;
      let opens = 0;
      const makeSchematic = () => ({
        hierarchy: async () => [rootEntry],
        sheet: () => ({
          getSymbols: async () => [],
          getAllItems: async () => [],
        }),
        netlist: async () => [],
        erc: {
          run: async () => {
            // KiCad 10 ERC increments the in-memory schematic revision when adding ERC markers.
            revision += 1n;
            return { errorCount: 0, warningCount: 0, markers: [] };
          },
        },
        // Pre-KiCad-10 schematics are already marked modified() === true immediately on load.
        modified: async () => true,
        revision: async () => revision,
        close: async () => {
          closes += 1;
        },
      });
      let liveSchematic = makeSchematic();
      const sessions = new FpPcbSessions(() => ({}) as never);
      const fakeSession = {
        id: "sess-erc",
        path: join(dir, "board.kicad_pro"),
        kicad: {
          currentSchematic: async () => liveSchematic,
          openSchematic: async () => {
            opens += 1;
            revision = 10n;
            liveSchematic = makeSchematic();
            return liveSchematic;
          },
        },
      } as unknown as ProjectSession;
      sessions.session = async () => fakeSession;
      await (sessions as unknown as { recordLoadState: (d: string, f: string, doc: unknown) => Promise<void> })
        .recordLoadState(dir, "board.kicad_sch", liveSchematic);
      sessions.ensureProject = async () =>
        ({
          session: fakeSession,
          schematic: liveSchematic,
          board: { revision: async () => 1n },
        }) as never;

      // Before schematicInspect, pre-10 load-dirty schematic is NOT considered unsaved.
      await sessions.assertSchematicSaved(dir);
      const design = createFpPcbDesign({ bridge: () => ({}) as never, sessions });
      await design.schematicInspect(dir);
      // schematicInspect reloaded the ERC-dirtied schematic and re-recorded load state.
      expect(closes).toBe(1);
      expect(opens).toBe(1);
      // Subsequent pcb_place guard MUST still pass!
      await sessions.assertSchematicSaved(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("failed greenfield build cleans up newly created empty stub board files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fp-pcb-stub-cleanup-"));
    try {
      await writeFile(join(dir, "circuit.netlist.json"), JSON.stringify({ netlist: { components: [], nets: [] } }));
      const bridge = {
        compile: async () => {
          // Simulate KiCad creating empty stub files before failing ERC/compile.
          await writeFile(join(dir, "board.kicad_pcb"), "(kicad_pcb)\n");
          await writeFile(join(dir, "board.kicad_sch"), "(kicad_sch)\n");
          await writeFile(join(dir, "board.kicad_pro"), "{}\n");
          return {
            id: "job-fail",
            state: "done",
            result: {
              ok: false,
              diagnostics: [{ severity: "error", code: "erc_errors", message: "Pin not connected" }],
              counts: { components: 0, nets: 0, footprintsAdded: 0, footprintsPlaced: 0 },
            },
          };
        },
      } as unknown as FpPcbBridgeClient;
      const sessions = {
        withRetry: async (_dir: string, fn: (s: { id: string; path: string | null }) => unknown) =>
          fn({ id: "sess-1", path: null }),
        restart: async () => {},
        preservingProjectLibraries: async (_dir: string, _session: unknown, fn: () => unknown) => fn(),
      } as unknown as FpPcbSessions;
      const design = createFpPcbDesign({ bridge: () => bridge, sessions });
      const res = await design.build({ projectDir: dir });
      expect(res.ok).toBe(false);
      expect(await Bun.file(join(dir, "board.kicad_pcb")).exists()).toBe(false);
      expect(await Bun.file(join(dir, "board.kicad_sch")).exists()).toBe(false);
      expect(await Bun.file(join(dir, "board.kicad_pro")).exists()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
