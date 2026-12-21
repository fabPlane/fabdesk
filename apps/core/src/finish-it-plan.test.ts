import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDoneMode } from "@fabdesk/tools";
import {
  boardHasRoutedCopper,
  boardPlacedByOwner,
  finishItPrompt,
  inspectProject,
  milestoneDone,
  milestoneForTool,
  planMilestones,
  remainingMilestones,
  snapshotNote,
} from "./finish-it-plan";
import { boardChecksApply } from "./finish-it";

const NETLIST = {
  netlist: {
    components: [{ ref: "R1", value: "1k", footprint: "Resistor_SMD:R_0402_1005Metric" }],
    nets: [{ name: "N1", nodes: [{ ref: "R1", pin: "1" }] }],
  },
};

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "fabdesk-finish-it-"));
}

describe("inspectProject / planMilestones", () => {
  test("empty project needs every milestone", async () => {
    const dir = await tempDir();
    const snap = await inspectProject(dir);
    expect(snap).toMatchObject({
      hasNetlist: false,
      hasBoard: false,
      routed: false,
      drcErrors: null,
    });
    expect(planMilestones(snap).map((m) => [m.id, m.status])).toEqual([
      ["schematic", "pending"],
      ["build", "pending"],
      ["route", "pending"],
      ["verify", "pending"],
    ]);
    expect(remainingMilestones(planMilestones(snap))).toEqual([
      "schematic",
      "build",
      "route",
      "verify",
    ]);
  });

  test("skips completed prefix and keeps verify until DRC/ERC are clean", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "circuit.netlist.json"), JSON.stringify(NETLIST));
    await writeFile(join(dir, "board.kicad_pcb"), "(kicad_pcb (version 20240101))\n");
    await writeFile(join(dir, "board.kicad_sch"), "(kicad_sch (version 20240101))\n");
    await mkdir(join(dir, "reports"), { recursive: true });
    await writeFile(
      join(dir, "reports", "route.json"),
      JSON.stringify({ ok: true, open: 0 }),
    );
    await writeFile(
      join(dir, "reports", "drc.json"),
      JSON.stringify({ counts: { errors: 2, warnings: 0, unconnected: 1 } }),
    );
    const snap = await inspectProject(dir);
    expect(milestoneDone("schematic", snap)).toBe(true);
    expect(milestoneDone("build", snap)).toBe(true);
    expect(milestoneDone("route", snap)).toBe(true);
    expect(milestoneDone("verify", snap)).toBe(false);
    expect(remainingMilestones(planMilestones(snap))).toEqual(["verify"]);
    const running = planMilestones(snap).map((m) => (m.id === "verify" ? { ...m, status: "running" as const } : m));
    expect(remainingMilestones(running)).toEqual(["verify"]);
  });

  test("verify requires ERC when a schematic exists, and honors lastRoute", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "circuit.netlist.json"), JSON.stringify(NETLIST));
    await writeFile(join(dir, "board.kicad_pcb"), "(kicad_pcb)\n");
    await writeFile(join(dir, "board.kicad_sch"), "(kicad_sch)\n");
    await mkdir(join(dir, "reports"), { recursive: true });
    await writeFile(
      join(dir, "reports", "drc.json"),
      JSON.stringify({ counts: { errors: 0, warnings: 0, unconnected: 0 } }),
    );
    const withoutRoute = await inspectProject(dir);
    expect(milestoneDone("route", withoutRoute)).toBe(false);
    const withRoute = await inspectProject(dir, {
      lastRoute: { status: "completed", open: 0, applied: true },
    });
    expect(milestoneDone("route", withRoute)).toBe(true);
    expect(milestoneDone("verify", withRoute)).toBe(false);
    await writeFile(
      join(dir, "reports", "erc.json"),
      JSON.stringify({ counts: { errors: 0, warnings: 0 } }),
    );
    const clean = await inspectProject(dir, {
      lastRoute: { status: "completed", open: 0, applied: true },
    });
    expect(milestoneDone("verify", clean)).toBe(true);
    expect(remainingMilestones(planMilestones(clean))).toEqual([]);
  });

  test("ignores DRC/route reports older than the board", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "circuit.netlist.json"), JSON.stringify(NETLIST));
    await writeFile(join(dir, "board.kicad_pcb"), "(kicad_pcb old)\n");
    await mkdir(join(dir, "reports"), { recursive: true });
    await writeFile(join(dir, "reports", "route.json"), JSON.stringify({ ok: true, open: 0 }));
    await writeFile(
      join(dir, "reports", "drc.json"),
      JSON.stringify({ counts: { errors: 0, warnings: 0, unconnected: 0 } }),
    );
    const past = new Date(Date.now() - 120_000);
    const now = new Date();
    await utimes(join(dir, "reports", "route.json"), past, past);
    await utimes(join(dir, "reports", "drc.json"), past, past);
    await writeFile(join(dir, "board.kicad_pcb"), "(kicad_pcb moved footprint)\n");
    await utimes(join(dir, "board.kicad_pcb"), now, now);
    const snap = await inspectProject(dir);
    expect(milestoneDone("route", snap)).toBe(false);
    expect(milestoneDone("verify", snap)).toBe(false);
    expect(snap.drcErrors).toBeNull();
    expect(remainingMilestones(planMilestones(snap))).toEqual(["route", "verify"]);
  });

  test("build is incomplete when the netlist is newer than the board", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "board.kicad_pcb"), "(kicad_pcb old)\n");
    const past = new Date(Date.now() - 120_000);
    await utimes(join(dir, "board.kicad_pcb"), past, past);
    await writeFile(join(dir, "circuit.netlist.json"), JSON.stringify(NETLIST));
    const snap = await inspectProject(dir);
    expect(snap.hasBoard).toBe(false);
    expect(milestoneDone("build", snap)).toBe(false);
  });

  test("a git-checkout mtime skew of a few ms does not mark the board stale", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "board.kicad_pcb"), "(kicad_pcb)\n");
    await writeFile(join(dir, "circuit.netlist.json"), JSON.stringify(NETLIST));
    const t0 = Date.now();
    await utimes(join(dir, "board.kicad_pcb"), new Date(t0), new Date(t0));
    await utimes(join(dir, "circuit.netlist.json"), new Date(t0 + 40), new Date(t0 + 40));
    const snap = await inspectProject(dir);
    expect(snap.hasBoard).toBe(true);
    expect(milestoneDone("build", snap)).toBe(true);
  });

  test("ignores ERC older than the schematic", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "circuit.netlist.json"), JSON.stringify(NETLIST));
    await writeFile(join(dir, "board.kicad_pcb"), "(kicad_pcb)\n");
    await writeFile(join(dir, "board.kicad_sch"), "(kicad_sch old)\n");
    await mkdir(join(dir, "reports"), { recursive: true });
    await writeFile(
      join(dir, "reports", "drc.json"),
      JSON.stringify({ counts: { errors: 0, warnings: 0, unconnected: 0 } }),
    );
    await writeFile(join(dir, "reports", "erc.json"), JSON.stringify({ counts: { errors: 0 } }));
    const past = new Date(Date.now() - 120_000);
    await utimes(join(dir, "reports", "erc.json"), past, past);
    await writeFile(join(dir, "board.kicad_sch"), "(kicad_sch edited)\n");
    const snap = await inspectProject(dir, {
      lastRoute: { status: "completed", open: 0, applied: true },
    });
    expect(snap.ercErrors).toBeNull();
    expect(milestoneDone("verify", snap)).toBe(false);
  });

  test("a completed route that was not applied does not finish routing", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "circuit.netlist.json"), JSON.stringify(NETLIST));
    await writeFile(join(dir, "board.kicad_pcb"), "(kicad_pcb)\n");
    const snap = await inspectProject(dir, { lastRoute: { status: "completed", open: 0 } });
    expect(milestoneDone("route", snap)).toBe(false);
    const applied = await inspectProject(dir, {
      lastRoute: { status: "completed", open: 0, applied: true },
    });
    expect(milestoneDone("route", applied)).toBe(true);
  });

  test("final PCB connectivity proves routing after cleanup changes the router revision", async () => {
    const dir = await tempDir();
    const pcb = "(kicad_pcb final-cleanup)\n";
    await writeFile(join(dir, "circuit.netlist.json"), JSON.stringify(NETLIST));
    await writeFile(join(dir, "board.kicad_pcb"), pcb);
    await mkdir(join(dir, "reports"), { recursive: true });
    const report = {
      counts: { errors: 0, unconnected: 0 },
      schematicParityChecked: true,
      pcbRevision: { sha256: createHash("sha256").update(pcb).digest("hex") },
    };
    await writeFile(join(dir, "reports/drc.json"), JSON.stringify(report));
    const snap = await inspectProject(dir, {
      lastRoute: { status: "completed", open: 0, applied: true, pcbRevision: "old-router-revision" },
    });
    expect(remainingMilestones(planMilestones(snap))).toEqual([]);
    expect(snap.routeOpen).toBe(0);

    // A stale or incomplete check must never suppress real remaining work.
    for (const invalid of [
      { ...report, pcbRevision: { sha256: "different-board" } },
      { ...report, schematicParityChecked: false },
      { ...report, counts: { errors: 0, unconnected: 1 } },
    ]) {
      await writeFile(join(dir, "reports/drc.json"), JSON.stringify(invalid));
      expect((await inspectProject(dir)).routed).toBe(false);
    }
  });

  test("rejects a netlist that does not parse", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "circuit.netlist.json"), JSON.stringify({ not: "a netlist" }));
    const snap = await inspectProject(dir);
    expect(snap.hasNetlist).toBe(false);
    expect(milestoneDone("schematic", snap)).toBe(false);
  });
});

describe("milestoneForTool", () => {
  test("maps MCP and bare tool names", () => {
    expect(milestoneForTool("circuit_build")).toBe("build");
    expect(milestoneForTool("mcp__fabdesk__route_run")).toBe("route");
    expect(milestoneForTool("verify_drc")).toBe("verify");
    expect(milestoneForTool("verify_erc")).toBe("verify");
    expect(milestoneForTool("sim_run")).toBe("verify");
    expect(milestoneForTool("project_status")).toBeNull();
  });
});

describe("finishItPrompt", () => {
  test("lists remaining work and forbids step-by-step prompting", () => {
    const snap = {
      hasNetlist: true,
      netlistComponents: 1,
      hasBoard: false,
      hasSchematic: false,
      routed: false,
      routeOpen: null,
      drcErrors: null,
      drcUnconnected: null,
      ercErrors: null,
      spiceOk: null,
    };
    const prompt = finishItPrompt({
      projectName: "Blinky",
      snapshot: snap,
      remaining: ["build", "route", "verify"],
    });
    const headless=finishItPrompt({projectName:"Blinky",snapshot:snap,remaining:["build"]},{nonInteractive:true});
    expect(headless).toContain("Running non-interactively");
    expect(headless).not.toContain("Ask one question with request_user_input");
    expect(prompt).toContain("Finish it mode");
    expect(prompt).toContain("Do not ask the user step-by-step");
    expect(prompt).toContain("Ask one question with request_user_input");
    // a question's answer cannot carry a file, so a needed document is asked for as a path
    expect(prompt).toContain("save it in the project folder");
    expect(prompt).not.toContain("attach the datasheet");
    expect(prompt).toContain("circuit_build");
    expect(prompt).toContain("board_route");
    expect(prompt).toContain("board_check");
    expect(prompt).toContain("board_export");
    expect(prompt).toContain("Place footprints");
    expect(prompt).not.toContain("Finish schematic");
    expect(snapshotNote("schematic", snap)).toContain("1 component");
  });
});

describe("Finish it with KiCad evidence",()=>{
 const clean={hasNetlist:true,netlistComponents:3,hasBoard:true,hasSchematic:true,routed:true,routeOpen:0,drcErrors:0,drcUnconnected:0,ercErrors:0,spiceOk:null};
 test("verified requires current zero errors and opens, independent of legacy done mode",()=>{
  const acceptance={state:"current" as const,pass:true,failing:[],baseline:"known" as const,baselineFailing:[],regressions:[],kicad:{errors:0,unconnected:0,warnings:7,parity:2},newItems:{errors:0,unconnected:0,parity:0}};
  expect(milestoneDone("verify",{...clean,acceptance})).toBe(true);
  expect(milestoneDone("verify",{...clean,acceptance:{...acceptance,state:"stale"}})).toBe(false);
  expect(milestoneDone("verify",{...clean,doneMode:"no-regression",acceptance:{...acceptance,pass:false,kicad:{...acceptance.kicad,errors:1}}})).toBe(false);
  expect(milestoneDone("verify",{...clean,acceptance:{...acceptance,pass:false,kicad:{...acceptance.kicad,unconnected:1}}})).toBe(false);
  expect(finishItPrompt({projectName:"p",snapshot:clean,remaining:["verify"]},{boardChecks:true})).toContain("DRC errors, unconnected items, parity issues, and ERC errors are 0");
 });
});

describe("Finish it review milestone", () => {
  const clean = {
    hasNetlist: true, netlistComponents: 3, hasBoard: true, hasSchematic: true,
    routed: true, routeOpen: 0, drcErrors: 0, drcUnconnected: 0, ercErrors: 0, spiceOk: null,
  };
  test("planned only where the board workflow can review; done only when the gate passes on the saved board", () => {
    expect(planMilestones(clean).map((m) => m.id)).toEqual(["schematic", "build", "route", "verify"]);
    const withReview = planMilestones({ ...clean, review: { state: "open", open: 3, mustFix: 1 } });
    expect(withReview.map((m) => m.id)).toEqual(["schematic", "build", "route", "verify", "review"]);
    expect(withReview.find((m) => m.id === "review")?.status).toBe("pending");
    expect(milestoneDone("review", { ...clean, review: { state: "pass" } })).toBe(true);
    for (const state of ["none", "stale", "open", "errors"] as const)
      expect(milestoneDone("review", { ...clean, review: { state } })).toBe(false);
    expect(milestoneDone("review", clean)).toBe(false);
  });
  test("notes and tools", () => {
    expect(snapshotNote("review", { ...clean, review: { state: "open", open: 1, mustFix: 1 } })).toBe("1 finding open (1 must-fix)");
    expect(snapshotNote("review", { ...clean, review: { state: "stale" } })).toContain("stale");
    expect(milestoneForTool("mcp__fabdesk__board_review")).toBe("review");
    expect(milestoneForTool("board_review")).toBe("review");
    expect(milestoneForTool("board_release")).toBe("verify");
  });
  test("the prompt names the v2 direct-engine tools for each step without v1 ceremony", () => {
    const input = { projectName: "p", snapshot: clean, remaining: ["route" as const, "verify" as const] };
    const prompt = finishItPrompt(input, { boardChecks: true });
    expect(prompt).toContain("3. route — run board_route");
    expect(prompt).toContain("4. verify — run board_check");
    expect(prompt).not.toContain("route_run");
    expect(prompt).not.toContain("load_toolset");
    expect(prompt).not.toContain("board_review");
    expect(prompt).not.toContain("verify_drc");
  });
});

describe("Finish it board checks follow the project", () => {
  const ready = { workflowReady: true, settings: {} };
  const project = async (pcb: string | null) => {
    const dir = await tempDir();
    await writeFile(join(dir, "circuit.netlist.json"), JSON.stringify(NETLIST));
    if (pcb !== null) await writeFile(join(dir, "board.kicad_pcb"), pcb);
    return dir;
  };
  const plan = async (dir: string, opts: { workflowReady: boolean; settings: { boardChecksInFinishIt?: boolean } }) => {
    const boardChecks = await boardChecksApply(dir, opts);
    return { boardChecks, ids: planMilestones(await inspectProject(dir, { boardChecks })).map((m) => m.id) };
  };
  test("(a) a fresh circuit design (no board, or a blank board) keeps the DRC/ERC plan", async () => {
    expect(await plan(await project(null), ready)).toEqual({ boardChecks: false, ids: ["schematic", "build", "route", "verify"] });
    expect(await plan(await project("(kicad_pcb (version 20260831))\n"), ready)).toEqual({ boardChecks: false, ids: ["schematic", "build", "route", "verify"] });
  });
  test("(b) a placed board gets A1-A9 and the review milestone", async () => {
    const dir = await project("(kicad_pcb (footprint \"R\"))\n");
    const r = await plan(dir, ready);
    expect(r).toEqual({ boardChecks: true, ids: ["schematic", "build", "route", "verify", "review"] });
    expect((await inspectProject(dir, { boardChecks: true })).acceptance?.state).toBe("none");
    // without the board workflow registered, the placed board keeps the old plan too
    expect((await plan(dir, { workflowReady: false, settings: {} })).boardChecks).toBe(false);
  });
  test("(c) the setting turns it off for a placed board", async () => {
    const dir = await project("(kicad_pcb (footprint \"R\"))\n");
    expect(await plan(dir, { workflowReady: true, settings: { boardChecksInFinishIt: false } })).toEqual({ boardChecks: false, ids: ["schematic", "build", "route", "verify"] });
    expect((await plan(dir, { workflowReady: true, settings: { boardChecksInFinishIt: true } })).boardChecks).toBe(true);
  });
});

describe("which board Finish it judges by no new failure", () => {
  test("routed copper is a top-level segment, arc or via; footprint graphics, zones and strings are not", () => {
    expect(boardHasRoutedCopper('(kicad_pcb\n  (footprint "R" (fp_arc (start 0 0)) (pad "1" smd))\n  (zone (net 1))\n)')).toBe(false);
    expect(boardHasRoutedCopper('(kicad_pcb (gr_text "(segment (start 0 0))") (property "x" "a \\" (via"))')).toBe(false);
    expect(boardHasRoutedCopper("(kicad_pcb\r\n\t(footprint \"R\")\r\n\t(segment\r\n\t\t(start 0 0))\r\n)")).toBe(true);
    expect(boardHasRoutedCopper("(kicad_pcb (footprint R) (via (at 1 1)))")).toBe(true);
    expect(boardHasRoutedCopper("(kicad_pcb (footprint R) (arc (start 0 0) (mid 1 1) (end 2 0)))")).toBe(true);
  });

  const board = async (pcb: string, reports: Record<string, unknown> = {}) => {
    const dir = await tempDir();
    await writeFile(join(dir, "board.kicad_pcb"), pcb);
    await mkdir(join(dir, "reports"), { recursive: true });
    for (const [name, value] of Object.entries(reports)) await writeFile(join(dir, "reports", `${name}.json`), JSON.stringify(value));
    return dir;
  };
  const routed = '(kicad_pcb (footprint "R") (segment (start 0 0) (end 1 0)))';
  const unrouted = '(kicad_pcb (footprint "R") (footprint "C"))';

  test("an owner's routed board: no new failure", async () => {
    const dir = await board(routed);
    expect(await boardPlacedByOwner(dir)).toBe(true);
    expect(await initDoneMode(dir, await boardPlacedByOwner(dir))).toBe("no-regression");
  });
  test("a placed but never-routed board (fabdesk-built or not) is strict, so its opens are never a baseline", async () => {
    for (const reports of [{}, { build: { ok: true } }]) {
      const dir = await board(unrouted, reports);
      expect(await boardPlacedByOwner(dir)).toBe(false);
      expect(await initDoneMode(dir, await boardPlacedByOwner(dir))).toBe("strict");
    }
    // ...and with A1 failing on that board, route is not done
    const snap = {
      hasNetlist: true, netlistComponents: 2, hasBoard: true, hasSchematic: true, routed: false, routeOpen: null,
      drcErrors: null, drcUnconnected: null, ercErrors: null, spiceOk: null, doneMode: "strict" as const,
      acceptance: { state: "current" as const, failing: ["A1_connectivity", "A2_drc"], pass: false, baseline: "known" as const, baselineFailing: ["A1_connectivity", "A2_drc"], regressions: [] },
    };
    expect(milestoneDone("route", snap)).toBe(false);
    expect(milestoneDone("verify", snap)).toBe(false);
  });
  test("a routed board fabdesk built here (circuit_build or a saved schematic sync) is strict", async () => {
    expect(await boardPlacedByOwner(await board(routed, { build: { ok: true } }))).toBe(false);
    expect(await boardPlacedByOwner(await board(routed, { "schematic-sync": { saved: true } }))).toBe(false);
    // a failed build or an unsaved preview did not produce the board
    expect(await boardPlacedByOwner(await board(routed, { build: { ok: false }, "schematic-sync": { saved: false } }))).toBe(true);
  });
});

test("verification uses current intent even when DRC is clean", async () => {
  const dir = await tempDir();
  const board = "(kicad_pcb)";
  const intent = JSON.stringify({source:"brief",minWidthMm:{A:0.2}});
  const hash = (s:string) => createHash("sha256").update(s).digest("hex");
  await mkdir(join(dir,"reports"));
  await writeFile(join(dir,"board.kicad_pcb"),board);
  await writeFile(join(dir,"board.intent.json"),intent);
  const report = (status:string) => writeFile(join(dir,"reports/drc.json"), JSON.stringify({
    counts:{errors:0,unconnected:0},pcbRevision:{sha256:hash(board)},
    intent:{sha256:hash(intent),checks:[{status}]},
  }));
  await report("outside");
  expect(milestoneDone("verify",await inspectProject(dir))).toBe(false);
  await report("within");
  expect(milestoneDone("verify",await inspectProject(dir))).toBe(true);
  await writeFile(join(dir,"board.intent.json"),intent.replace("0.2","0.4"));
  expect(milestoneDone("verify",await inspectProject(dir))).toBe(false);
});

test("supplier copper limits require measured CAM and unchanged artifacts", async () => {
  const dir = await tempDir();
  const board = "(kicad_pcb)";
  const intent = JSON.stringify({ source: "brief", drillProfile: "jlcpcb-2layer-1oz" });
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  await mkdir(join(dir, "reports"));
  await writeFile(join(dir, "board.kicad_pcb"), board);
  await writeFile(join(dir, "board.intent.json"), intent);
  await writeFile(join(dir, "copper.gbr"), "plot");
  const verify = async (cam?: unknown) => {
    await writeFile(
      join(dir, "reports/drc.json"),
      JSON.stringify({
        counts: { errors: 0, unconnected: 0 },
        pcbRevision: { sha256: hash(board) },
        intent: { sha256: hash(intent), checks: [] },
        drillScreen: { status: "within_limits" },
        cam,
      }),
    );
    return milestoneDone("verify", await inspectProject(dir));
  };
  const clean = {
    inputs: { "copper.gbr": hash("plot") },
    gaps: [{ below: 0 }],
    opens: [],
    shorts: [],
    missingCount: 0,
  };
  expect(await verify()).toBe(false);
  expect(await verify({ ...clean, gaps: [{ below: 1 }] })).toBe(false);
  expect(await verify({ ...clean, missingCount: 1 })).toBe(false);
  expect(await verify(clean)).toBe(true);
  await writeFile(join(dir, "copper.gbr"), "changed");
  expect(await verify(clean)).toBe(false);
});
