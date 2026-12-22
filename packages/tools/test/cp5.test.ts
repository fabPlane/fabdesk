import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expandPowerFlags, type NetlistFile } from "@fabdesk/protocol";
import {
  placementGeometry,
  placementSummary,
  findKicadCli,
  runDrc,
  exportPcbSvg,
} from "@fabdesk/kicad";
import { createV2Registry } from "../src/v2";
import { conflictingCopper, mergeConflictRepair } from "../src/v2/conflicts";
import { contextFactory, mockServices, tempProject } from "./mock-services";

import { board, clean, via, id } from "./cp5-fixture";

async function fixture() {
  const project = await tempProject("cp5");
  const path = join(project.dir, "board.kicad_pcb");
  await writeFile(path, board);
  await writeFile(join(project.dir, "board.kicad_pro"), "{}");
  const services = mockServices([project]);
  const reg = createV2Registry();
  const factory = contextFactory(services, project);
  const invoke = (tool: string, args: Record<string, unknown>) =>
    reg.invoke(tool, args, (projectRef) => factory({ def: reg.get(tool)!, projectRef }));
  return { project, path, services, invoke };
}

test("flag expansion is opt-in, collision-safe and idempotent", () => {
  const flag = {
    ref: "#FLG01",
    value: "PWR_FLAG",
    footprint: "",
    libSource: { lib: "power", part: "PWR_FLAG" },
  };
  const file: NetlistFile = {
    netlist: {
      components: [flag],
      nets: [
        { name: "GND", powerDriven: true, nodes: [{ ref: flag.ref, pin: "1" }] },
        { name: "VCC", powerDriven: true, nodes: [] },
        { name: "FLOAT", nodes: [] },
      ],
    },
  };
  const expanded = expandPowerFlags(file);
  expect(expanded.netlist.components).toEqual([flag, { ...flag, ref: "#FLG02" }]);
  expect(expanded.netlist.nets.map((n) => n.nodes)).toEqual([
    [{ ref: flag.ref, pin: "1" }],
    [{ ref: "#FLG02", pin: "1" }],
    [],
  ]);
  expect(expandPowerFlags(expanded)).toEqual(expanded);
  expect(file.netlist.components).toHaveLength(1);
});

test("circuit_build gathers incompatible references, connected and unused pins before build", async () => {
  const { services, invoke } = await fixture();
  let builds = 0;
  services.design.build = async () => {
    builds++;
    throw new Error("unexpected compile");
  };
  const res = await invoke("circuit_build", {
    source: {
      netlist: {
        components: [
          { ref: "J3", value: "1k", footprint: "", libSource: { lib: "Device", part: "R" } },
        ],
        nets: [{ name: "bad", nodes: [{ ref: "J3", pin: "6" }] }],
        noConnects: [{ ref: "J3", pin: "7" }],
      },
    },
  });
  expect(res.isError).toBe(true);
  expect(res.text).toContain("symbol_reference_mismatch");
  expect(res.text).toContain("unknown pin 6");
  expect(res.text).toContain("unknown pin 7");
  expect(builds).toBe(0);
});

test("inspect and placement report board-space geometry without rejecting collisions", async () => {
  const { services, invoke, path } = await fixture();
  const savedRevision = new Bun.CryptoHasher("sha256").update(board).digest("hex");
  services.design.query = async (_, kind) =>
    kind === "components" ? [{ ref: "R1", x: 5, y: 5, boardRevision: savedRevision }] : [];
  const f = placementGeometry(board).footprints[0]!;
  expect(f.padBbox).toEqual({ minX: 4, minY: 4.5, maxX: 6, maxY: 5.5 });
  expect(f.courtyardBbox).toEqual({ minX: 3, minY: 4, maxX: 7, maxY: 6 });
  const inspect = await invoke("pcb_inspect", { kinds: ["components"] });
  expect(inspect.json).toMatchObject({
    results: { components: { rows: [{ padBbox: f.padBbox, courtyardBbox: f.courtyardBbox }] } },
  });
  const second =
    '(footprint "Test:Pad" (layer "F.Cu") (at 9 5) (property "Reference" "R2") (fp_rect (start -3 -1) (end 3 1) (layer "F.CrtYd")))';
  const moved = board.slice(0, -1) + second + ")";
  await writeFile(path, moved);
  const res = await invoke("pcb_place", {
    placements: [{ reference: "R2", position: { x: 9, y: 5 } }],
    geometry: true,
  });
  expect(res.isError).toBe(false);
  expect(res.json).toMatchObject({
    geometry: {
      overlaps: [{ refs: ["R1", "R2"], overlapMm: 1 }],
      outside: [{ ref: "R2", overshootMm: 2 }],
    },
  });
  expect(placementSummary(moved.replace(second, second.replace("F.Cu", "B.Cu"))).overlaps).toEqual(
    [],
  );
});

test("conflict UUIDs honor net scope and KiCad locks", () => {
  expect(conflictingCopper(board, [id], ["B"]).text).toBe(board);
  const locked = board.replace("(segment ", "(segment (locked yes) ");
  expect(conflictingCopper(locked, [id]).skippedLocked).toEqual([
    { id, net: "A", kind: "segment" },
  ]);
  expect(conflictingCopper(locked, [id], ["A"], "approved").text).not.toContain(id);
});

const cli = await findKicadCli(process.env["KICAD_CLI"]);
test.skipIf(!cli)(
  "live DRC identifies a moved pad short, staging reroutes only the colliding track",
  async () => {
    const { project, path, services, invoke } = await fixture();
    await writeFile(path, board.replace("(at 5 5 90)", "(at 5 2 90)"));
    const initial = await runDrc(cli!, { board: path, outFile: join(project.dir, "before.json") });
    expect(initial.violations.some((v) => v.rule === "shorting_items")).toBe(false);
    await writeFile(path, board);
    services.kicad.runDrc = (_, opts) => runDrc(cli!, opts);
    const route = services.design.route;
    let staged = "";
    let targets;
    services.design.route = async (dir, opts, progress) => {
      targets = opts.nets;
      const pcb = join(dir, "board.kicad_pcb");
      staged = await readFile(pcb, "utf8");
      await writeFile(
        pcb,
        staged.replace(clean, "").replace(via, "").slice(0, -1) +
          '(segment (start 1 2) (end 9 2) (width 0.2) (layer "F.Cu") (net 1)))',
      );
      return route(dir, opts, progress);
    };
    const res = await invoke("board_route", {
      router: "fab_router",
      ripConflicting: true,
      adopt: "never",
    });
    expect(res.json).toMatchObject({
      conflictReport: { removed: [{ id, net: "A", kind: "segment" }] },
    });
    expect(targets).toEqual(["A"]);
    expect(staged).not.toContain(id);
    expect(staged).toContain(clean);
    const output = res.json as { variants: { candidatePath: string }[] };
    const candidate = await readFile(join(project.dir, output.variants[0]!.candidatePath), "utf8");
    expect(candidate).toContain(clean);
    expect(candidate).toContain(via);
    expect(candidate).toContain("(start 1 2)");
    expect(await readFile(path, "utf8")).toBe(board);
  },
  30000,
);

test.skipIf(!cli)(
  "headless PCB overlay PNGs are deterministic and opt-in",
  async () => {
    const { project, services, invoke } = await fixture();
    services.kicad.exportPcbSvg = (_, opts) => exportPcbSvg(cli!, opts);
    services.kicad.runDrc = (_, opts) => runDrc(cli!, opts);
    const render = async (overlays: string[]) => {
      await invoke("render_view", {
        overlays,
        inlineImage: false,
        layers: ["F.Cu", "Edge.Cuts"],
        maxWidth: 512,
        region: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
      });
      return readFile(join(project.dir, "renders/pcb-view.png"));
    };
    const baseline = await render([]);
    for (const overlay of ["refdes", "courtyards", "ratsnest"]) {
      const png = await render([overlay]);
      expect(png.equals(baseline)).toBe(false);
      expect(png.equals(await render([overlay]))).toBe(true);
    }
  },
  30000,
);

test("mergeConflictRepair replaces moved segments on repaired nets without duplicating old copper", () => {
  const oldSeg =
    '(segment (start 1 3) (end 4 3) (width 0.2) (layer "F.Cu") (net 1) (uuid "44444444-4444-4444-8444-444444444444"))';
  const movedSeg =
    '(segment (start 1 2) (end 9 2) (width 0.2) (layer "F.Cu") (net 1) (uuid "55555555-5555-4555-8555-555555555555"))';
  const baseWithRemainingA = board.replace(
    `(segment (start 1 5) (end 9 5) (width 0.2) (layer "F.Cu") (net 1) (uuid "${id}"))`,
    oldSeg,
  );
  // Simulate router shifting Net A from oldSeg to movedSeg AND touching unrelated Net B.
  const routed = baseWithRemainingA.replace(oldSeg, movedSeg).replace(clean, "").replace(via, "");
  const merged = mergeConflictRepair(baseWithRemainingA, routed, ["A"]);
  expect(merged).not.toContain("44444444-4444-4444-8444-444444444444");
  expect(merged).toContain("55555555-5555-4555-8555-555555555555");
  expect(merged).toContain(clean);
  expect(merged).toContain(via);
});

test("board_route(ripConflicting=true) routes open nets in scope when shorting_items only references pads", async () => {
  const { services, invoke } = await fixture();
  services.kicad.runDrc = async () => ({
    counts: { errors: 1, warnings: 0, unconnected: 1 },
    violations: [
      {
        rule: "shorting_items",
        severity: "error",
        description: "Items shorting two nets",
        items: [{ description: "Pad 1 [A] of J1", uuid: "pad-only-uuid-1" }],
        coordinates: [{ x: 1, y: 5 }],
        layers: ["F.Cu"],
        nets: ["A", "B"],
        objectIds: ["pad-only-uuid-1"],
        affectedGeometry: [],
        signature: "shorting_items:pad-1",
      },
    ],
    unconnected: [
      {
        rule: "unconnected_items",
        severity: "error",
        description: "Missing connection",
        items: [{ description: "Pad 1 [A] of J1" }, { description: "Pad 1 [A] of J2" }],
        coordinates: [{ x: 1, y: 5 }, { x: 9, y: 5 }],
        layers: ["F.Cu"],
        nets: ["A"],
        objectIds: [],
        affectedGeometry: [],
        signature: "unconnected:A",
      },
    ],
    schematicParity: [],
  });
  let routedNets: string[] | undefined;
  const origRoute = services.design.route;
  services.design.route = async (dir, opts, progress) => {
    routedNets = opts.nets;
    return origRoute(dir, opts, progress);
  };
  const res = await invoke("board_route", {
    router: "fab_router",
    ripConflicting: true,
    adopt: "never",
  });
  expect(res.isError).toBe(false);
  expect(routedNets).toEqual(["A"]);
});

test("placementSummary handles zero-length Edge.Cuts segments without NaN and reports footprints missing courtyards", () => {
  const polyWithDegenerateEdge = `(kicad_pcb (version 20241229) (generator "pcbnew")
    (gr_line (start 0 0) (end 10 0) (layer "Edge.Cuts"))
    (gr_line (start 10 0) (end 10 0) (layer "Edge.Cuts"))
    (gr_line (start 10 0) (end 10 10) (layer "Edge.Cuts"))
    (gr_line (start 10 10) (end 0 10) (layer "Edge.Cuts"))
    (gr_line (start 0 10) (end 0 0) (layer "Edge.Cuts"))
    (footprint "Test:PadOnly" (layer "F.Cu") (at 12 5)
      (property "Reference" "J9")
      (pad "1" smd rect (at 0 0) (size 2 2) (layers "F.Cu"))))`;
  const summary = placementSummary(polyWithDegenerateEdge);
  expect(summary.outside).toEqual([{ ref: "J9", overshootMm: 3 }]);
  expect(summary.skippedNoCourtyard).toEqual(["J9"]);
});

test("pcb_place, pcb_outline, and board_eco have clean single-mode schemas", () => {
  const reg = createV2Registry();
  const placeKeys = Object.keys(reg.get("pcb_place")!.inputSchema);
  const outlineKeys = Object.keys(reg.get("pcb_outline")!.inputSchema);
  const ecoKeys = Object.keys(reg.get("board_eco")!.inputSchema);
  expect(placeKeys).toContain("placements");
  expect(placeKeys).toContain("geometry");
  expect(placeKeys).not.toContain("move");
  expect(placeKeys).not.toContain("adopt");
  expect(outlineKeys).not.toContain("resizeHole");
  expect(outlineKeys).not.toContain("adopt");
  expect(ecoKeys).toContain("move");
  expect(ecoKeys).toContain("resizeHole");
  expect(ecoKeys).toContain("adopt");
});

test("saved intent is visible across checks, with manual targets and temporary overrides", async () => {
  const { project, invoke } = await fixture();
  const path = join(project.dir, "board.intent.json");
  const data = {
    source: "test brief",
    railAmps: { A: 1 },
    minWidthMm: { A: 0.3, MISSING: 0.1 },
    pairs: [{ p: "A", n: "B", maxSkewMm: 1, impedanceOhms: 90 }],
    requirements: [{ source: "R1 drawing", requirement: "Inspect body clearance" }],
    drillProfile: "jlcpcb-2layer-1oz",
  };
  await writeFile(path, JSON.stringify(data));
  expect((await invoke("project_status", {})).json).toMatchObject({ intent: { data } });
  const result = await invoke("board_check", { erc: false, railAmps: { A: 2 } });
  expect(result.json).toMatchObject({
    intent: {
      count: 3,
      manualCount: 2,
      findings: [{ status: "outside" }, { status: "unchecked" }, { actual: 4 }],
    },
    electrical: { power: expect.arrayContaining([expect.objectContaining({ net: "A", amps: 2 })]) },
    drillScreen: { profile: data.drillProfile },
  });
  expect(result.text).toContain("action=repair");
  await invoke("board_check", { erc: false });
  const report = JSON.parse(await readFile(join(project.dir, "reports/drc.json"), "utf8"));
  expect(report.intent.data).toEqual(data);
  expect(report.electrical.power.find((p: { net: string }) => p.net === "A").amps).toBe(1);
  await writeFile(path, JSON.stringify({ ...data, railAmp: 3 }));
  await expect(invoke("board_route", { action: "repair", router: "fab_router" })).rejects.toThrow(
    "Invalid board.intent.json",
  );
});

test("repair carries forward only measured improvements and keeps the previous winner on regression", async () => {
  const { project, services, path, invoke } = await fixture();
  await writeFile(
    join(project.dir, "board.intent.json"),
    JSON.stringify({ source: "brief", minWidthMm: { A: 0.3, B: 0.3 } }),
  );
  const original = services.design.route;
  const targets: string[][] = [];
  const seeds: string[] = [];
  services.design.route = async (dir, opts, progress) => {
    targets.push(opts.nets ?? []);
    const pcb = join(dir, "board.kicad_pcb");
    const seed = await readFile(pcb, "utf8");
    seeds.push(seed);
    await writeFile(pcb, seed.replaceAll("(width 0.2)", "(width 0.3)"));
    return original(dir, opts, progress);
  };
  services.kicad.runDrc = async () => ({
    violations: [],
    unconnected: [],
    schematicParity: [],
    counts: { errors: 0, warnings: targets.length === 2 ? 1 : 0, unconnected: 0 },
  });
  const result = await invoke("board_route", {
    action: "repair",
    router: "fab_router",
    adopt: "never",
  });
  expect(targets).toEqual([["A"], ["B"]]);
  expect(seeds[1]).toContain("(width 0.3)");
  expect(result.json).toMatchObject({
    adopted: false,
    stop: "regression",
    history: [{ accepted: true }, { accepted: false }],
  });
  const candidate = (result.json as { candidatePath: string }).candidatePath;
  expect(await readFile(join(project.dir, candidate), "utf8")).toEqual(seeds[1]!);
  expect(await readFile(path, "utf8")).toBe(board);
});

test("repair stops on unchanged copper and refuses changes to intent mid-run", async () => {
  const { project, invoke, services, path } = await fixture();
  const file = join(project.dir, "board.intent.json");
  await writeFile(file, JSON.stringify({ source: "brief", minWidthMm: { A: 0.3 } }));
  const args = { action: "repair", router: "fab_router" };
  expect((await invoke("board_route", args)).json).toMatchObject({
    adopted: false,
    stop: "no progress",
  });
  const original = services.design.route;
  services.design.route = async (dir, opts, progress) => {
    await writeFile(file, JSON.stringify({ source: "changed" }));
    return original(dir, opts, progress);
  };
  await expect(invoke("board_route", args)).rejects.toThrow("intent changed");
  expect(await readFile(path, "utf8")).toBe(board);
});

test("normal routing preserves wider seeds and rejects a DRC improvement that breaks saved skew", async () => {
  const { project, services, invoke, path } = await fixture();
  await writeFile(join(project.dir, "board.intent.json"), JSON.stringify({
    source: "test", minWidthMm: { A: 0.1 }, pairs: [{ p: "A", n: "B", maxSkewMm: 4 }],
  }));
  let routed = false;
  let settings: unknown;
  const original = services.design.route;
  services.design.route = async (dir, opts, progress) => {
    routed = true;
    settings = opts.settings;
    await writeFile(join(dir, "board.kicad_pcb"), board.replace("(end 9 5)", "(end 10 5)"));
    return original(dir, opts, progress);
  };
  services.kicad.runDrc = async () => ({
    violations: [], unconnected: [], schematicParity: [],
    counts: { errors: 0, warnings: routed ? 0 : 1, unconnected: 0 },
  });
  const result = await invoke("board_route", { router: "fab_router" });
  expect(settings).toMatchObject({ perNet: expect.arrayContaining([expect.objectContaining({net:"A",widthMm:0.2})]) });
  expect(result.json).toMatchObject({ adopted: null, regressions: [['maxSkewMm["A","B"]']] });
  expect(await readFile(path,"utf8")).toBe(board);
});

test.skipIf(!cli)("live repair resolves a measured short and checks the staged result", async () => {
  const { services, invoke, path } = await fixture();
  services.kicad.runDrc = (_, opts) => runDrc(cli!, opts);
  const route = services.design.route;
  services.design.route = async (dir, opts, progress) => {
    const pcb = join(dir, "board.kicad_pcb");
    const seed = await readFile(pcb, "utf8");
    expect(seed).not.toContain(id);
    expect(opts.nets).toEqual(["A"]);
    const tracks = ["1 5) (end 1 2", "1 2) (end 9 2", "9 2) (end 9 5"]
      .map(path => `(segment (start ${path}) (width 0.2) (layer "F.Cu") (net 1))`).join("\n");
    await writeFile(pcb, seed.trimEnd().slice(0,-1) + tracks + ")");
    return route(dir, opts, progress);
  };
  const result = await invoke("board_route", {action:"repair", router:"fab_router",adopt:"never"});
  const data = result.json as {before:{errors:number},best:{errors:number}, history:{accepted:boolean}[]};
  expect(data.best.errors).toBeLessThan(data.before.errors);
  expect(data.history[0]?.accepted).toBe(true);
  expect(await readFile(path,"utf8")).toBe(board);
},30000);

test("invalid intent preserves project diagnostics without weakening mutation checks", async () => {
  const { project, invoke } = await fixture();
  for (const bad of ["{", '{"source":"brief","railAmp":2}']) {
    await writeFile(join(project.dir, "board.intent.json"), bad);
    const result = await invoke("project_status", {});
    expect(result.text).toContain("Invalid board.intent.json");
    expect(result.json).toMatchObject({
      intent: { error: expect.any(String) },
      files: expect.any(Object),
    });
    await expect(invoke("board_route", { action: "repair" })).rejects.toThrow(
      "Invalid board.intent.json",
    );
  }
});

test("saved pair routing respects scope, either explicit leg and ready KRT selection", async () => {
  const { project, invoke, services } = await fixture();
  await writeFile(
    join(project.dir, "board.intent.json"),
    JSON.stringify({ source: "brief", pairs: [{ p: "A", n: "B", maxSkewMm: 1 }] }),
  );
  const route = services.design.route;
  let settings: unknown;
  services.design.route = async (dir, opts, progress) => {
    settings = opts.settings;
    return route(dir, opts, progress);
  };
  const run = (options: Record<string, unknown>) =>
    invoke("board_route", { router: "fab_router", adopt: "never", ...options });
  await run({});
  expect(settings).toMatchObject({ differentialPairs: [{ p: "A", n: "B", skewToleranceMm: 1 }] });
  await run({ nets: ["A"] });
  expect(settings).not.toHaveProperty("differentialPairs");
  await run({ pairs: [{ p: "C", n: "B" }] });
  expect(settings).toMatchObject({ differentialPairs: [{ p: "C", n: "B" }] });
  await run({ action: "repair", pairs: [{ p: "C", n: "B" }] });
  expect(settings).not.toHaveProperty("differentialPairs");
  await run({ action: "repair", pairs: [{ p: "B", n: "A", gapMm: 0.2 }] });
  expect(settings).toMatchObject({
    differentialPairs: [{ p: "B", n: "A", gapMm: 0.2, skewToleranceMm: 1 }],
  });
  services.routers = {
    get: (id: string) => ({ ready: id === "krt", path: id === "krt" ? project.dir : null }),
    executable: () => null,
    ensure: async () => ({ path: null, why: "test stub" }),
  } as never;
  expect((await run({ router: "auto" })).json).toMatchObject({ variants: [{ router: "krt" }] });
  expect((await run({ action: "repair", router: "auto" })).json).toMatchObject({
    history: [{ router: "krt" }],
  });
});

test("repair keeps partial progress, and only permits requested narrowing", async () => {
  const { project, services, invoke } = await fixture();
  await writeFile(
    join(project.dir, "board.intent.json"),
    JSON.stringify({ source: "brief", pairs: [{ p: "A", n: "B", maxSkewMm: 1 }] }),
  );
  const route = services.design.route;
  services.design.route = async (dir, opts, progress) => {
    const path = join(dir, "board.kicad_pcb");
    const seed = await readFile(path, "utf8");
    // Keep both endpoints fixed. Add 1 mm to the shorter leg and narrow only A.
    const detour = [
      [3, 8, 3, 8.5],
      [3, 8.5, 7, 8.5],
      [7, 8.5, 7, 8],
    ]
      .map(
        ([x, y, u, v]) =>
          `(segment (start ${x} ${y}) (end ${u} ${v}) (width 0.2) (layer "F.Cu") (net 2))`,
      )
      .join("\n");
    await writeFile(
      path,
      seed.replace(clean, detour).replace("(end 9 5) (width 0.2)", "(end 9 5) (width 0.15)"),
    );
    return route(dir, opts, progress);
  };
  const args = { action: "repair", router: "fab_router", adopt: "never" };
  expect((await invoke("board_route", args)).json).toMatchObject({
    stop: "regression",
    candidatePath: null,
  });
  const result = await invoke("board_route", { ...args, perNet: [{ net: "A", widthMm: 0.15 }] });
  expect(result.json).toMatchObject({
    stop: "no progress",
    history: [{ accepted: true, checks: [{ status: "outside", actual: 3 }] }, { accepted: false }],
  });
});

test("locked short is identified even when no repair pass can run", async () => {
  const { services, invoke, path } = await fixture();
  await writeFile(path, board.replace("(segment ", "(segment (locked yes) "));
  services.kicad.runDrc = async () => ({
    counts: { errors: 1, warnings: 0, unconnected: 0 },
    unconnected: [],
    schematicParity: [],
    violations: [
      {
        rule: "shorting_items",
        severity: "error",
        description: "short",
        items: [],
        coordinates: [],
        layers: [],
        nets: ["A", "B"],
        objectIds: [id],
        affectedGeometry: [],
        signature: "short",
      },
    ],
  });
  const result = await invoke("board_route", { action: "repair" });
  expect(result.json).toMatchObject({
    skippedLocked: [{ id, net: "A" }],
    history: [],
    adopted: false,
  });
  expect(result.text).toContain(id);
});
