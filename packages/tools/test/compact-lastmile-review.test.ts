// Preserve action output on edit workspaces, based on the reviewer probe.
import { expect, test, beforeEach, afterEach } from "bun:test";
import { mkdir, readFile, writeFile, cp } from "node:fs/promises";
import { join } from "node:path";
import { createRegistry, type CoreServices } from "../src";
import { contextFactory, mockServices, tempProject } from "./mock-services";
let savedKrt: string | undefined;
beforeEach(() => {
  savedKrt = process.env.FABDESK_KRT_DIR;
  delete process.env.FABDESK_KRT_DIR;
});
afterEach(() => {
  if (savedKrt === undefined) delete process.env.FABDESK_KRT_DIR;
  else process.env.FABDESK_KRT_DIR = savedKrt;
});
const BOARD = `(kicad_pcb (version 20250114)
	(layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
	(gr_rect (start 0 0) (end 40 30) (layer "Edge.Cuts"))
	(footprint "L:J1" (layer "F.Cu") (at 5 5) (property "Reference" "J1") (property "Value" "x")
		(pad "1" smd rect (at 0 0) (size 0.4 0.4) (layers "F.Cu") (net "USB_DP"))
		(pad "2" smd rect (at 0 0.9) (size 0.4 0.4) (layers "F.Cu") (net "USB_DN")))
	(footprint "L:U1" (layer "F.Cu") (at 25 5) (property "Reference" "U1") (property "Value" "y")
		(pad "1" smd rect (at 0 0) (size 0.4 0.4) (layers "F.Cu") (net "USB_DP"))
		(pad "2" smd rect (at 0 0.9) (size 0.4 0.4) (layers "F.Cu") (net "USB_DN")))
	(segment (start 5 5) (end 25 5) (width 0.15) (layer "F.Cu") (net "USB_DP") (uuid "a1b2c3d4-0000-4000-8000-000000000001"))
	(segment (start 5 5.9) (end 25 5.9) (width 0.15) (layer "F.Cu") (net "USB_DN") (uuid "a1b2c3d4-0000-4000-8000-000000000002"))
)`;
const PRO = JSON.stringify({
  net_settings: {
    classes: [
      { name: "Default", track_width: 0.15, clearance: 0.13 },
      { name: "USB", track_width: 0.15, diff_pair_width: 0.15, diff_pair_gap: 0.2 },
    ],
    netclass_patterns: [{ pattern: "USB_*", netclass: "USB" }],
  },
  board: { design_settings: { rules: { min_track_width: 0.1, min_clearance: 0.1 } } },
});
async function setup() {
  const project = await tempProject("lmprobe");
  await writeFile(join(project.dir, "board.kicad_pcb"), BOARD);
  await writeFile(join(project.dir, "board.kicad_pro"), PRO);
  const empty = { removed: {}, added: {}, changed: {} };
  const services: CoreServices = {
    ...mockServices([project]),
    boardAdopt: {
      adopt: async () => ({
        delta: empty,
        residual: empty,
        targetSha256Before: "a".repeat(64),
        targetSha256After: "b".repeat(64),
        timingsMs: {},
        kicadCli: "kicad-cli",
      }),
    },
  };
  services.kicad.runDrc = async (_cli, o) => {
    const raw = {
      violations: [],
      schematic_parity: [],
      unconnected_items: [
        {
          items: [
            { description: "Pad [USB_DP]", pos: { x: 5, y: 5 } },
            { description: "Pad [USB_DP]", pos: { x: 25, y: 5 } },
          ],
        },
      ],
    };
    await mkdir(join(o.outFile, ".."), { recursive: true });
    await writeFile(o.outFile, JSON.stringify(raw));
    return { violations: [], unconnected: raw.unconnected_items, schematicParity: [] } as never;
  };
  const def = createRegistry().get("board_route")!;
  const call = async (args: Record<string, unknown>) => {
    const ctx = await contextFactory(
      services,
      project,
    )({
      def,
      projectRef: undefined,
      signal: new AbortController().signal,
      progress: () => {},
    } as never);
    return def.handler(
      {
        why: true,
        side: "both",
        router: "fab_router",
        noAccept: false,
        slackA8: 0,
        maxRounds: 6,
        adopt: true,
        refresh: false,
        full: false,
        seeds: "0-7",
        all: false,
        until: "route",
        ...args,
      } as never,
      ctx,
    ) as Promise<{ text: string; json: any }>;
  };
  return { project, call };
}
test("L1 inspection actions on an edit workspace", async () => {
  const { project, call } = await setup();
  await call({ action: "new" });
  const actions: Record<string, unknown>[] = [
    { action: "info", items: ["J1", "USB_DP"] },
    { action: "why", nets: ["USB_DP"] },
    { action: "pairs" },
    { action: "try", actions: ["tighten"], noAccept: true },
    { action: "help" },
  ];
  const plain: Record<string, any> = {};
  for (const a of actions)
    plain[a.action as string] = await call(a).catch((e) => ({
      text: "ERR " + e.message,
      json: {},
    }));
  await writeFile(join(project.dir, ".fabdesk/board/lastmile/edit.json"), "{}");
  for (const a of actions) {
    const r = await call(a).catch((e) => ({ text: "ERR " + e.message, json: {} }));
    const p = plain[a.action as string];
    if (a.action === "info" || a.action === "why")
      expect(r.text).toContain(p.text);
    if (a.action === "pairs") {
      expect(r.text).toContain("baseline unavailable; no action suggestions");
      expect(r.text).toContain("connected path pad to pad");
      for (const k of ["pairs", "paths", "next"]) expect(r.json[k]).toEqual(p.json[k]);
    }
    if (a.action === "try") expect(r.json.candidates[0].figures).toBeDefined();
  }
});

test("last-mile save failure preserves action output after try", async () => {
  const { project, call } = await setup();
  await call({ action: "new" });
  await writeFile(join(project.dir, ".fabdesk/board/lastmile/edit.json"), "{}");
  await writeFile(join(project.dir, ".fabdesk/board/replies"), "blocked");
  const r = await call({ action: "try", actions: ["tighten"], noAccept: true });
  expect(r.json.files.result).toBeNull();
  expect(r.text.match(/full result not saved:/g)).toHaveLength(1);
  expect(r.json.candidates[0].figures).toBeDefined();
});


test("pair action suggestions are explicit or limited to changed workspace copper", async () => {
  const { project, call } = await setup();
  await call({ action: "new" });
  const start = await call({ action: "pairs" });
  expect(start.text).toContain("workspace start: none");
  expect(start.json.next).toBeUndefined();
  const explicit = await call({ action: "pairs", pairs: "^USB_DP$" });
  expect(explicit.text).toContain("explicitly named pairs: USB_DP / USB_DN");
  expect(explicit.json.next[0]).toContain('bundle:^(USB_DP)$');
  const pcb = join(project.dir, ".fabdesk/board/lastmile/main/s0/board.kicad_pcb");
  // Preserve the workspace start and advance to a synthetic accepted step without invoking a router.
  const ws = join(project.dir, ".fabdesk/board/lastmile/main");
  await cp(join(ws,"s0"),join(ws,"s1"),{recursive:true});
  await writeFile(join(ws,"s1/board.kicad_pcb"),(await readFile(pcb,"utf8")).replace("(width 0.15)","(width 0.16)"));
  const state=JSON.parse(await readFile(join(ws,"state.json"),"utf8"));
  state.history.push({...state.history[0],dir:join(ws,"s1"),action:"synthetic edit"});state.pointer=1;
  await writeFile(join(ws,"state.json"),JSON.stringify(state));
  const changed=await call({action:"pairs"});
  expect(changed.text).toContain("workspace start: USB_DP / USB_DN");
  expect(changed.json.next[0]).toContain("bundle:^(USB_DP)$");
});
