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
import { conflictingCopper } from "../src/v2/conflicts";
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
  services.design.query = async (_, kind) =>
    kind === "components" ? [{ ref: "R1", x: 5, y: 5 }] : [];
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
