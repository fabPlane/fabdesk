import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Registry } from "../src/v2/index";
import { conflictingCopper } from "../src/v2/conflicts";
import { listDurableJobs } from "../src/durable";
import { createRouterRegistry } from "../src/routers/registry";
import { governor } from "../src/resources";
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
  (net 1 "SIG")
  (net 2 "D_P")
  (net 3 "D_N")
  (gr_rect (start 0 0) (end 50 40) (stroke (width 0.1) (type default)) (layer "Edge.Cuts") (uuid "edge-1"))
  (footprint "Resistor_SMD:R_0402_1005Metric"
    (layer "F.Cu")
    (at 10 10 90)
    (property "Reference" "R1" (at 0 0 0))
    (property "Value" "10k" (at 0 0 0))
    (pad "1" smd rect (at -0.5 0) (size 0.5 0.5) (layers "F.Cu") (net 1 "SIG"))
    (pad "2" smd rect (at 0.5 0) (size 0.5 0.5) (layers "F.Cu") (net 2 "D_P"))
  )
  (segment (start 5 5) (end 20 5) (width 0.25) (layer "F.Cu") (net "SIG") (uuid "seg-1"))
)\n`;

async function makeFixture(name: string, opts: { includeShopping?: boolean } = {}) {
  const project = await tempProject(name);
  await writeFile(join(project.dir, "board.kicad_pcb"), SAMPLE_PCB);
  await writeFile(join(project.dir, "board.kicad_sch"), '(kicad_sch (version 20231120))\n');
  const services = mockServices([project]);
  const reg = createV2Registry({ includeShopping: Boolean(opts.includeShopping) });
  const factory = contextFactory(services, project);
  const invoke = (toolName: string, args: Record<string, unknown> = {}, signal?: AbortSignal) =>
    reg.invoke(toolName, args, async (ref) => {
      const base = await factory({ def: reg.get(toolName)!, projectRef: ref });
      return signal ? { ...base, signal } : base;
    });
  return { project, services, reg, invoke };
}

describe("PR #127 code review regression fixes", () => {
  test("P0: shopping_list(action='sync_bom') strips action before BomSyncOptions.parse", async () => {
    const { services, invoke } = await makeFixture("v2-sync-bom", { includeShopping: true });
    services.cloud = {
      signedIn: () => true,
      client: () => {
        throw new Error("reached-cloud-client");
      },
    } as never;
    // Before the fix, BomSyncOptions.parse(args) threw ZodError ("Unrecognized key: action") before
    // ever entering shopping_list_sync_bom. Reaching cloud.client() proves BomSyncOptions parsed cleanly.
    await expect(invoke("shopping_list", { action: "sync_bom", allowPartial: true })).rejects.toThrow("reached-cloud-client");
  });

  test("P0: board_eco(apply=true, adopt=true) refuses to adopt a failed candidate", async () => {
    const { project, services, invoke } = await makeFixture("v2-eco-no-fail-adopt");
    let adoptCalls = 0;
    services.boardAdopt = {
      adopt: async () => {
        adoptCalls++;
        return {
          delta: { removed: {}, added: {}, changed: {} },
          residual: { removed: {}, added: {}, changed: {} },
          zoneRefill: { refilled: false },
          targetSha256Before: "a",
          targetSha256After: "b",
          timingsMs: {},
          kicadCli: "kicad-cli",
        };
      },
    };
    const candDir = join(project.dir, ".fabdesk/edit/eco-fail");
    await mkdir(candDir, { recursive: true });
    const candPcb = join(candDir, "board.kicad_pcb");
    await writeFile(candPcb, SAMPLE_PCB);
    services.runChild = async (_kind, input) => {
      const mode = (input as { mode: string }).mode;
      if (mode === "apply") {
        return {
          planId: "eco-fail",
          mode: "apply",
          stage: "apply",
          verdict: "PASS apply",
          stop: false,
          phases: {},
          candidate: { dir: candDir, pcb: candPcb, origin: join(candDir, "origin.json") },
          repair: { available: true, routeAgain: [] },
        };
      }
      return {
        planId: "eco-fail",
        mode: "proof",
        stage: "proof",
        verdict: "KiCad: new errors or unconnected items versus the saved board",
        stop: false,
        phases: {},
        candidate: { dir: candDir, pcb: candPcb, origin: join(candDir, "origin.json") },
        proof: { pass: false, failing: ["errors"], verdict: "KiCad: new errors or unconnected items versus the saved board" },
      };
    };

    const res = await invoke("board_eco", {
      id: "eco-fail",
      apply: true,
      adopt: true,
      repair: false,
      move: [{ ref: "R1", x: 15, y: 12 }],
    });
    expect(res.isError).not.toBe(true);
    expect(adoptCalls).toBe(0);
    expect(res.text).toContain("Candidate not adopted");
  });

  test("P1: board_eco coordinate-only move preserves existing footprint rotation and routes repair=false through runChild", async () => {
    const { project, services, invoke } = await makeFixture("v2-eco-preserve-rot");
    const capturedPlans: Array<Record<string, unknown>> = [];
    const candDir = join(project.dir, ".fabdesk/edit/eco-rot");
    await mkdir(candDir, { recursive: true });
    const candPcb = join(candDir, "board.kicad_pcb");
    await writeFile(candPcb, SAMPLE_PCB);
    services.runChild = async (_kind, input) => {
      const req = input as { mode: string; plan: Record<string, unknown> };
      capturedPlans.push(req.plan);
      if (req.mode === "apply") {
        return {
          planId: "eco-rot",
          mode: "apply",
          stage: "apply",
          verdict: "PASS apply",
          stop: false,
          phases: {},
          candidate: { dir: candDir, pcb: candPcb, origin: join(candDir, "origin.json") },
          repair: { available: false, routeAgain: [] },
        };
      }
      return {
        planId: "eco-rot",
        mode: "proof",
        stage: "proof",
        verdict: "KiCad: no new errors or unconnected items versus the saved board",
        stop: false,
        phases: {},
        candidate: { dir: candDir, pcb: candPcb, origin: join(candDir, "origin.json") },
        proof: { pass: true, failing: [] },
      };
    };

    await invoke("board_eco", {
      id: "eco-rot",
      apply: true,
      adopt: false,
      repair: false,
      move: [{ ref: "R1", x: 15, y: 12 }],
    });
    expect(capturedPlans.length).toBeGreaterThanOrEqual(2);
    const moveEntry = (capturedPlans[0]!.move as Array<{ ref: string; to: number[] }>)[0]!;
    // R1 starts at rotation 90° in SAMPLE_PCB — moving by {ref, x, y} must preserve 90°.
    expect(moveEntry.to).toEqual([15, 12, 90]);
  });

  test("P1: board_route preserves differential pair copper when nets and pairs are both specified", async () => {
    const { project, services, invoke } = await makeFixture("v2-route-nets-and-pairs");
    let routedNetsArg: string[] | undefined;
    services.design.route = async (stageDir, opts) => {
      routedNetsArg = opts.nets;
      const pcbPath = join(stageDir, "board.kicad_pcb");
      const cur = await readFile(pcbPath, "utf8");
      const withPair = cur.replace(
        /\)\s*$/,
        '  (segment (start 1 1) (end 8 1) (width 0.2) (layer "F.Cu") (net "D_P") (uuid "dp-1"))\n  (segment (start 1 2) (end 8 2) (width 0.2) (layer "F.Cu") (net "D_N") (uuid "dn-1"))\n)\n',
      );
      await writeFile(pcbPath, withPair, "utf8");
      return { routed: 3, total: 3, open: 0, vias: 0, tracks: 3, message: "ok" };
    };
    const res = await invoke("board_route", {
      router: "fab_router",
      nets: ["SIG"],
      pairs: [{ p: "D_P", n: "D_N", widthMm: 0.2, gapMm: 0.15 }],
      adopt: "never",
    });
    expect(res.isError).toBe(false);
    expect(routedNetsArg).toEqual(expect.arrayContaining(["SIG", "D_P", "D_N"]));
    const candPath = (res.json as { variants: Array<{ candidatePath: string }> }).variants[0]!.candidatePath;
    const candText = await readFile(join(project.dir, candPath), "utf8");
    expect(candText).toContain("dp-1");
    expect(candText).toContain("dn-1");
  });

  test("P1: board_route respects durable cancellation and does not launch fab_router fallback", async () => {
    const { services, invoke } = await makeFixture("v2-route-cancel");
    const routersCalled: string[] = [];
    services.design.route = async (_dir, opts) => {
      routersCalled.push(opts.router ?? "unknown");
      const running = listDurableJobs().find((j) => j.state === "running");
      if (running) running.controller.abort();
      throw new Error("route cancelled");
    };
    await expect(invoke("board_route", { router: "auto", adopt: "never" })).rejects.toThrow(/cancel/i);
    expect(routersCalled).toEqual(["freerouting"]);
  });

  test("P1: board_route(router='tracemaker') admits with exclusive tracemaker governor class", async () => {
    const { services, invoke } = await makeFixture("v2-route-tm-gov");
    let sawClass: string | null = null;
    services.kicad.runDrc = async () => {
      const active = [...governor().running.values()];
      if (active.length) sawClass = active[0]!.cls;
      return { violations: [], unconnected: [], schematicParity: [], counts: { errors: 0, warnings: 0, unconnected: 0 } };
    };
    await invoke("board_route", { router: "tracemaker", adopt: "never" });
    expect(sawClass as string | null).toBe("tracemaker");
  });

  test("P1: board_check and pcb_copper(checkDrc=true) drop excluded DRC findings", async () => {
    const { services, invoke } = await makeFixture("v2-drc-excluded");
    services.kicad.runDrc = async (_cli, opts) => {
      await writeFile(
        opts.outFile,
        JSON.stringify({
          violations: [
            { type: "clearance", severity: "error", description: "excluded short", excluded: true, items: [] },
            { type: "silk_overlap", severity: "warning", description: "live warn", excluded: false, items: [] },
          ],
          unconnected_items: [],
          schematic_parity: [],
        }),
      );
      return {
        violations: [
          { rule: "clearance", severity: "error", description: "excluded short", items: [], coordinates: [], layers: [], nets: [], objectIds: [], affectedGeometry: [], signature: "c1" },
        ],
        unconnected: [],
        schematicParity: [],
        counts: { errors: 1, warnings: 1, unconnected: 0 },
        schematicParityChecked: true,
      };
    };

    const chk = await invoke("board_check", { drc: true, erc: false, parity: false });
    expect((chk.json as { drc: { counts: { errors: number; warnings: number } } }).drc.counts).toMatchObject({
      errors: 0,
      warnings: 1,
      unconnected: 0,
    });

    const cop = await invoke("pcb_copper", {
      tracks: [{ start: { x: 1, y: 1 }, end: { x: 2, y: 1 }, width: 0.2, layer: "F.Cu", net: "SIG" }],
      checkDrc: true,
    });
    expect((cop.json as { drc: { counts: { errors: number; warnings: number } } }).drc.counts).toMatchObject({
      errors: 0,
      warnings: 1,
      unconnected: 0,
    });
  });

  test("P1: parts_search and part_describe honor explicit project selector", async () => {
    const p1 = await tempProject("v2-parts-p1");
    const p2 = await tempProject("v2-parts-p2");
    const services = mockServices([p1, p2]);
    const searchedDirs: Array<string | undefined> = [];
    const describedDirs: Array<string | undefined> = [];
    services.design.searchSymbols = async (_q, _l, dir) => {
      searchedDirs.push(dir);
      return [{ libId: "Local:Part", description: "local" }];
    };
    services.design.describePart = async (_kind, id, dir) => {
      describedDirs.push(dir);
      return { libId: id, kind: "symbol", description: "local", pins: [] };
    };
    const reg = createV2Registry();
    const factory = contextFactory(services, p1);
    const invoke = (name: string, args: Record<string, unknown>) =>
      reg.invoke(name, args, (ref) => factory({ def: reg.get(name)!, projectRef: ref }));

    await invoke("parts_search", { query: "Part", kind: "symbol", project: p2.id });
    await invoke("part_describe", { libId: "Local:Part", kind: "symbol", project: p2.id });
    expect(searchedDirs).toEqual([p2.dir]);
    expect(describedDirs).toEqual([p2.dir]);
  });

  test("P1: circuit_build does not overwrite circuit.netlist.json when validateOnly=true or invalid inline source", async () => {
    const { project, invoke } = await makeFixture("v2-build-no-clobber");
    const original = JSON.stringify({ netlist: { components: [], nets: [] } }, null, 2) + "\n";
    await writeFile(join(project.dir, "circuit.netlist.json"), original);

    const dryRun = await invoke("circuit_build", {
      validateOnly: true,
      source: {
        libraries: [{ kind: "symbol", nickname: "ExtLib", uri: "${KICAD9_SYMBOL_DIR}/Device.kicad_sym" }],
        netlist: {
          components: [{ ref: "R1", value: "10k", footprint: "Resistor_SMD:R_0402_1005Metric", libSource: { lib: "ExtLib", part: "R" } }],
          nets: [],
        },
      },
    });
    expect(dryRun.isError).toBe(false);
    expect(await readFile(join(project.dir, "circuit.netlist.json"), "utf8")).toBe(original);

    const bad = await invoke("circuit_build", {
      source: {
        netlist: {
          components: [
            { ref: "R1", value: "10k", footprint: "Resistor_SMD:R_0402_1005Metric" },
            { ref: "R1", value: "10k", footprint: "Resistor_SMD:R_0402_1005Metric" },
          ],
          nets: [],
        },
      },
    });
    expect(bad.isError).toBe(true);
    expect(await readFile(join(project.dir, "circuit.netlist.json"), "utf8")).toBe(original);
  });

  test("P1: board_export(target='zip') packages exports/cam even when standalone exports/bom.csv exists", async () => {
    const { project, invoke } = await makeFixture("v2-zip-cam-and-bom");
    await mkdir(join(project.dir, "exports/cam/gerbers"), { recursive: true });
    await writeFile(join(project.dir, "exports/cam/gerbers/board-F_Cu.gbr"), "G04 test*\n");
    await writeFile(join(project.dir, "exports/bom.csv"), "Ref,Value\nR1,10k\n");

    const res = await invoke("board_export", { target: "zip", zipFilename: "fab.zip" });
    expect(res.isError).not.toBe(true);
    expect(res.text).toContain("from exports/cam");
    expect((res.json as { files: string[] }).files).toContain("gerbers/board-F_Cu.gbr");
  });

  test("P2: conflictingCopper handles KiCad 6/7 groups without uuid and groups literally named 'locked'", () => {
    const board = `(kicad_pcb
      (net 1 "SIG")
      (group "locked" (uuid "g-named") (members "seg-unlocked"))
      (group "real-lock" (id "g-k6") (locked yes) (members "seg-locked"))
      (group "other-no-uuid" (members "seg-other"))
      (segment (start 0 0) (end 1 0) (width 0.2) (layer "F.Cu") (net "SIG") (uuid "seg-unlocked"))
      (segment (start 0 1) (end 1 1) (width 0.2) (layer "F.Cu") (net "SIG") (uuid "seg-locked"))
      (segment (start 0 2) (end 1 2) (width 0.2) (layer "F.Cu") (net "SIG") (uuid "seg-other"))
    )`;
    const out = conflictingCopper(board, ["seg-unlocked", "seg-locked", "seg-other"]);
    expect(out.removed.map((r) => r.id).sort()).toEqual(["seg-other", "seg-unlocked"]);
    expect(out.skippedLocked.map((r) => r.id)).toEqual(["seg-locked"]);
  });

  test("global and project status agree when bridge health omits router evidence", async () => {
    const { services, invoke } = await makeFixture("v2-status-unknown");
    services.design.status = async () => ({ url: "http://local", ok: true });
    const global = (await invoke("fabplane_status")).json as { capabilities: { routers: unknown } };
    const local = (await invoke("project_status")).json as { routers: unknown };
    expect(local.routers).toEqual(global.capabilities.routers);
    expect(local.routers).toMatchObject({ freerouting: { ready: false, state: "unknown" } });
  });

  test("P2: project_status reports bridge routers unavailable when PCB bridge is down", async () => {
    const { services, invoke } = await makeFixture("v2-status-bridge-down");
    services.design.status = async () => ({ url: "http://127.0.0.1:4020", ok: false, reason: "bridge stopped" });
    services.routers = {
      list: () => ({
        routers: [
          { id: "freerouting", state: "bundled", ready: true },
          { id: "fab_router", state: "bundled", ready: true },
        ],
      }),
    } as never;
    const res = await invoke("project_status");
    const routers = (res.json as { routers: Record<string, { ok: boolean; ready: boolean; state: string }> }).routers;
    expect(routers.freerouting).toMatchObject({ ok: false, ready: false, state: "unavailable" });
    expect(routers.fab_router).toMatchObject({ ok: false, ready: false, state: "unavailable" });
  });

  test("P2: RouterRegistry.install does not persist transient env-var overrides into state.json", async () => {
    const home = await mkdtemp(join(tmpdir(), "v2-router-override-"));
    try {
      const fakeBin = join(home, "tracemaker");
      await writeFile(fakeBin, "#!/bin/sh\necho tracemaker 0.9.0\n");
      await chmod(fakeBin, 0o755);
      const env: NodeJS.ProcessEnv = { TRACEMAKER_BIN: fakeBin, FABDESK_OFFLINE: "1" };
      const reg = createRouterRegistry({ home, env });
      await reg.install("tracemaker");
      const state = await readFile(join(home, "routers", "state.json"), "utf8").catch(() => null);
      expect(state).toBeNull();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
