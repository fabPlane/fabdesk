import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FpPcbSessions, BOARD_PCB, BOARD_PRO } from "./fp-pcb-session";
import { createFpPcbDesign, fitSchematicPaperDeclaration } from "./fp-pcb-design";
import { inspectProject, milestoneDone, snapshotNote } from "./finish-it-plan";
import { preservingAdjacentProjectFile } from "./workflow-adopt";

const SEED_PRO_V3 = JSON.stringify(
  {
    board: {
      design_settings: {
        rules: { min_clearance: 0.2, min_track_width: 0.2 },
        rule_severities: { hole_near_hole: "error" },
      },
    },
    meta: { filename: "board.kicad_pro", version: 3 },
  },
  null,
  2,
) + "\n";

const UPGRADED_PRO_V4 = JSON.stringify(
  {
    board: {
      design_settings: {
        rules: { min_clearance: 0.2, min_track_width: 0.2 },
        rule_severities: { hole_to_hole: "error" },
      },
    },
    meta: { filename: "board.kicad_pro", version: 4 },
  },
  null,
  2,
) + "\n";

describe("v2 CP2: .kicad_pro preservation across all SaveDocument paths", () => {
  test("preservingAdjacentProjectFile restores original .kicad_pro verbatim when save upgrades it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cp2-adopt-pro-"));
    try {
      const pcb = join(dir, "TC4056-Bypass.kicad_pcb");
      const pro = join(dir, "TC4056-Bypass.kicad_pro");
      await writeFile(pcb, "(kicad_pcb)\n");
      await writeFile(pro, SEED_PRO_V3);

      await preservingAdjacentProjectFile(pcb, async () => {
        // Simulate KiCad 10 SaveDocument upgrading .kicad_pro v3 -> v4 and dropping hole_near_hole.
        await writeFile(pro, UPGRADED_PRO_V4);
      });

      expect(await readFile(pro, "utf8")).toBe(SEED_PRO_V3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("project settings read and restoration failures cannot silently pass", async () => {
    const dir = await mkdtemp(join(tmpdir(), "project-settings-"));
    try {
      const pcb = join(dir, "board.kicad_pcb");
      const pro = join(dir, "board.kicad_pro");
      await writeFile(pro, SEED_PRO_V3);
      await expect(preservingAdjacentProjectFile(pcb, async () => {
        await rm(pro);
        await mkdir(pro);
      })).rejects.toThrow();
      let saved = false;
      await expect(preservingAdjacentProjectFile(pcb, async () => {
        saved = true;
      })).rejects.toThrow();
      expect(saved).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("FpPcbSessions.guardSave restores original board.kicad_pro when board.save() rewrites it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cp2-session-pro-"));
    try {
      const pcbPath = join(dir, BOARD_PCB);
      const proPath = join(dir, BOARD_PRO);
      await writeFile(pcbPath, "(kicad_pcb v1)\n");
      await writeFile(proPath, SEED_PRO_V3);

      const boardDoc = {
        modified: async () => false,
        close: async () => {},
        save: async () => {
          await writeFile(pcbPath, "(kicad_pcb v2)\n");
          await writeFile(proPath, UPGRADED_PRO_V4);
        },
      };
      const sessions = new FpPcbSessions(() => ({ sessions: async () => [] }) as never);
      const session = {
        id: "s1",
        path: pcbPath,
        ws: { close: async () => {} },
        kicad: {
          currentBoard: async () => boardDoc,
          currentSchematic: async () => null,
          openBoard: async () => boardDoc,
        },
      };
      (sessions as any).open.set(dir, Promise.resolve(session));
      const initialRev = await (sessions as any).diskRevision(pcbPath);
      (sessions as any).revisions.set(dir, new Map([[BOARD_PCB, initialRev], ["board.kicad_sch", null]]));

      const guarded = await sessions.board(dir);
      await guarded.save();

      expect(await readFile(pcbPath, "utf8")).toBe("(kicad_pcb v2)\n");
      expect(await readFile(proPath, "utf8")).toBe(SEED_PRO_V3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("design.route restores original board.kicad_pro if bridge route job rewrites it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cp2-route-pro-"));
    try {
      const pcbPath = join(dir, BOARD_PCB);
      const proPath = join(dir, BOARD_PRO);
      await writeFile(pcbPath, "(kicad_pcb v1)\n");
      await writeFile(proPath, SEED_PRO_V3);

      const boardDoc = {
        save: async () => {
          await writeFile(proPath, UPGRADED_PRO_V4);
        },
      };
      const fakeSessions = {
        board: async () => boardDoc,
        withRetry: async (_d: string, fn: (s: { id: string }) => Promise<unknown>) => fn({ id: "s1" }),
        adoptSaved: async () => {},
      };
      const fakeBridge = {
        route: async () => {
          await writeFile(pcbPath, "(kicad_pcb routed)\n");
          await writeFile(proPath, UPGRADED_PRO_V4);
          return {
            id: "j1",
            state: "completed",
            log: [],
            summary: {
              tracks: 1,
              vias: 0,
              claimedVias: 0,
              routed: 1,
              total: 1,
              trackLengthNm: 1000,
              elapsedMs: 10,
              wallMs: 10,
              timedOut: false,
              message: "ok",
              unrouted: [],
              geometry: [],
              log: [],
            },
          };
        },
      };

      const design = createFpPcbDesign({
        bridge: () => fakeBridge as never,
        sessions: fakeSessions as never,
      });
      await design.route(dir, { router: "freerouting" }, {});

      expect(await readFile(proPath, "utf8")).toBe(SEED_PRO_V3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("v2 CP2: session recovery, headless dirty buffer, and native board milestones", () => {
  test("withSavedFilesRecovery does not spawn a new bridge session when none is open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cp2-no-spawn-"));
    try {
      await writeFile(join(dir, BOARD_PCB), "(kicad_pcb)\n");
      await writeFile(join(dir, BOARD_PRO), SEED_PRO_V3);
      let created = 0;
      const sessions = new FpPcbSessions(
        () =>
          ({
            sessions: async () => [],
            createSession: async () => {
              created++;
              throw new Error("should not spawn a new session during recovery");
            },
            deleteSession: async () => {},
          }) as never,
      );
      let ran = false;
      await sessions.withSavedFilesRecovery(dir, async () => {
        ran = true;
      });
      expect(ran).toBe(true);
      expect(created).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("load-time dirty flag with unchanged revision is not treated as unsaved user edit, while real edits still refuse", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cp2-dirty-on-load-"));
    try {
      const pcbPath = join(dir, BOARD_PCB);
      await writeFile(pcbPath, "(kicad_pcb v9)\n");
      let rev = 5n;
      const closeRequests: boolean[] = [];
      let deleted = 0;
      const doc = {
        modified: async () => true,
        revision: async () => rev,
        close: async () => {},
        save: async () => {},
      };
      const sessions = new FpPcbSessions(
        () =>
          ({
            sessions: async () => [],
            deleteSession: async () => {
              deleted++;
            },
          }) as never,
      );
      const session = {
        id: "s-v9",
        path: pcbPath,
        ws: { close: async () => {} },
        kicad: {
          currentBoard: async () => doc,
          currentSchematic: async () => null,
          closeAllDocuments: async (force: boolean) => { closeRequests.push(force); },
        },
      };
      (sessions as any).open.set(dir, Promise.resolve(session));
      await (sessions as any).recordLoadState(dir, BOARD_PCB, doc);

      // Simulate a real user commit changing revision 5n -> 6n: MUST still refuse!
      rev = 6n;
      await expect(sessions.withSavedFilesRecovery(dir, async () => {})).rejects.toThrow("unsaved or unknown");
      expect(deleted).toBe(0);

      expect(closeRequests).toEqual([]);
      // With unchanged revision 5n (only KiCad's load-time format upgrade, zero commits): succeeds!
      rev = 5n;
      let replaced = false;
      await sessions.withSavedFilesRecovery(dir, async () => {
        replaced = true;
      });
      expect(replaced).toBe(true);
      expect(deleted).toBe(1);
      expect(closeRequests).toEqual([false]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("circuit_build restarts session on parity/compile failure and adopts saved revisions on success", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cp2-build-session-"));
    try {
      await writeFile(join(dir, "circuit.netlist.json"), JSON.stringify({ netlist: { components: [], nets: [] } }));
      let restarts = 0;
      const adopted: string[] = [];
      let shouldSucceed = false;
      const fakeSessions = {
        withRetry: async (_d: string, fn: (s: { id: string; path: string | null }) => Promise<unknown>) =>
          fn({ id: "s1", path: null }),
        preservingProjectLibraries: async (_d: string, _s: unknown, fn: () => Promise<unknown>) => fn(),
        restart: async () => {
          restarts++;
        },
        release: async () => {},
        adoptSaved: async (_d: string, filename: string) => {
          adopted.push(filename);
        },
        board: async () => ({ enabledLayers: async () => ({ copperLayerCount: 2 }) }),
      };
      const fakeBridge = {
        compile: async () => ({
          id: "c1",
          state: "completed",
          result: {
            ok: shouldSucceed,
            diagnostics: shouldSucceed
              ? []
              : [{ severity: "error", code: "schematic_parity", message: "1 parity conflict" }],
            counts: { components: 1, nets: 1, footprintsAdded: 1, footprintsPlaced: 1 },
          },
        }),
      };
      const design = createFpPcbDesign({
        bridge: () => fakeBridge as never,
        sessions: fakeSessions as never,
      });

      const failed = await design.build({ projectDir: dir });
      expect(failed.ok).toBe(false);
      expect(restarts).toBe(1);
      expect(adopted).toEqual([]);

      shouldSucceed = true;
      const okRes = await design.build({ projectDir: dir });
      expect(okRes.ok).toBe(true);
      expect(adopted).toContain(BOARD_PCB);
      expect(adopted).toContain("board.kicad_sch");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("schematicInspect reloads schematic if read-only ERC dirties a previously clean schematic", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cp2-sch-inspect-"));
    try {
      let dirty = false;
      let closed = 0;
      let reopened = 0;
      const schDoc = {
        modified: async () => dirty,
        close: async () => {
          closed++;
        },
        hierarchy: async () => [
          {
            path: { path: [{ value: "root" }], pathHumanReadable: "/" },
            filename: "board.kicad_sch",
            name: "root",
            children: [],
          },
        ],
        sheet: () => ({
          getSymbols: async () => [],
          getAllItems: async () => [],
        }),
        netlist: async () => [],
        erc: {
          run: async () => {
            dirty = true;
            return { errorCount: 0, warningCount: 0, markers: [] };
          },
        },
        revision: async () => 1n,
      };
      const fakeSessions = {
        ensureProject: async () => ({
          session: {
            kicad: {
              openSchematic: async () => {
                reopened++;
                dirty = false;
                return schDoc;
              },
            },
          },
          schematic: schDoc,
          board: { revision: async () => 1n },
        }),
      };
      const design = createFpPcbDesign({
        bridge: () => ({}) as never,
        sessions: fakeSessions as never,
      });

      await design.schematicInspect(dir);
      expect(closed).toBe(1);
      expect(reopened).toBe(1);
      expect(dirty).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fitSchematicPaperDeclaration expands A4 to fit out-of-bounds symbols", () => {
    const overflowing = `(kicad_sch (version 20250114) (paper "A4")
      (symbol (lib_id "Device:R") (at 50 50 0))
      (symbol (lib_id "Device:R") (at 120 340 0))
    )`;
    const resized = fitSchematicPaperDeclaration(overflowing);
    expect(resized).not.toBeNull();
    expect(resized).toContain('(paper "A2")');

    const fitsA4 = `(kicad_sch (version 20250114) (paper "A4")
      (symbol (lib_id "Device:R") (at 50 50 0))
      (symbol (lib_id "Device:R") (at 200 150 0))
    )`;
    expect(fitSchematicPaperDeclaration(fitsA4)).toBeNull();
  });

  test("finish-it-plan treats existing native board+schematic without circuit.netlist.json as having schematic", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cp2-native-finish-"));
    try {
      await writeFile(join(dir, BOARD_PCB), "(kicad_pcb (version 20240101))\n");
      await writeFile(join(dir, "board.kicad_sch"), "(kicad_sch (version 20240101))\n");
      const snap = await inspectProject(dir);
      expect(snap.hasNetlist).toBe(false);
      expect(snap.hasSchematic).toBe(true);
      expect(snap.hasBoard).toBe(true);
      expect(milestoneDone("schematic", snap)).toBe(true);
      expect(snapshotNote("schematic", snap)).toContain("board.kicad_sch");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("FpPcbSessions.isBoardUnsaved ignores KiCad 10 load-dirty state until revision changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cp2-board-load-dirty-"));
    try {
      let rev = 11n;
      const doc = {
        modified: async () => true,
        revision: async () => rev,
      };
      const sessions = new FpPcbSessions(() => ({}) as never);
      await (sessions as any).recordLoadState(dir, BOARD_PCB, doc);
      expect(await sessions.isBoardUnsaved(dir, doc as never)).toBe(false);
      rev = 12n;
      expect(await sessions.isBoardUnsaved(dir, doc as never)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("schematicInspect fails closed on isSchematicUnsaved error and does not discard unsaved edits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cp2-sch-fail-closed-"));
    try {
      let reloaded = 0;
      const fakeSchematic = {
        hierarchy: async () => [
          {
            path: { path: [{ value: "root" }], pathHumanReadable: "/" },
            filename: "board.kicad_sch",
            name: "root",
            children: [],
          },
        ],
        sheet: () => ({
          getSymbols: async () => [],
          getAllItems: async () => [],
        }),
        netlist: async () => [],
        erc: { run: async () => ({ errorCount: 0, warningCount: 0, markers: [] }) },
        revision: async () => 2n,
        modified: async () => true,
        close: async () => {
          reloaded++;
        },
      };
      const fakeSessions = {
        ensureProject: async () => ({
          session: { id: "s1", kicad: { openSchematic: async () => fakeSchematic } },
          schematic: fakeSchematic,
          board: { revision: async () => 1n },
        }),
        isSchematicUnsaved: async () => {
          throw new Error("transient rpc failure");
        },
        reloadSchematicFromDisk: async () => {
          reloaded++;
        },
      };
      const design = createFpPcbDesign({
        bridge: () => ({}) as never,
        sessions: fakeSessions as never,
      });
      await design.schematicInspect(dir);
      expect(reloaded).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
