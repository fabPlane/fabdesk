// Regressions based on the compact-reply reviewer probes.
import { expect, test, beforeEach, afterEach } from "bun:test";
import { copyFile, mkdir, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { join } from "node:path";

import { onboard } from "../../board-workflow/test/native-fixture";
import { createRegistry, type BoardAdoptResult, type CoreServices } from "../src";
import { BOARD, PRO, SHEET } from "../../board-workflow/test/edit-fixture";
import { editWireSize } from "../src/tools/edit-output";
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
const ROUTED_MARKER = '(property "test-router-reconnected" "yes")';
const empty = { removed: {}, added: {}, changed: {} };
const adoptResult = (): BoardAdoptResult => ({
  delta: { removed: { KOT_PCB_FOOTPRINT: 1 }, added: {}, changed: {} },
  residual: empty,
  targetSha256Before: "a".repeat(64),
  targetSha256After: "b".repeat(64),
  timingsMs: { commit: 5 },
  kicadCli: "kicad-cli",
});
async function setup(route?: (dir: string) => Promise<void>) {
  const project = await tempProject("probe");
  await writeFile(join(project.dir, "board.kicad_pcb"), BOARD);
  await writeFile(join(project.dir, "board.kicad_pro"), PRO);
  await writeFile(join(project.dir, "board.kicad_sch"), SHEET);
  await onboard(project.dir, { name: "t" });
  const adopted: Array<{ target: string; candidate: string }> = [];
  const base = mockServices([project]);
  base.design.status = async () => ({ok:true, routers:{fab_router:{ok:true}}}) as any;
  const services: CoreServices = {
    ...base,
    ...(route
      ? {
          design: {
            ...base.design,
            route: async (dir: string) => (await route(dir), { message: "routed" }),
          },
        }
      : {}),
    boardAdopt: {
      adopt: async (i) => {
        adopted.push(i);
        await copyFile(i.candidate, i.target);
        return adoptResult();
      },
    },
    kicad: {
      ...base.kicad,
      runDrc: async (_cli, o) => {
        const text = await readFile(o.board, "utf8");
        const cut = text.includes("(translate 50.0000 30.0000)") && !text.includes(ROUTED_MARKER);
        await mkdir(join(o.outFile, ".."), { recursive: true });
        await writeFile(
          o.outFile,
          JSON.stringify({
            violations: [],
            unconnected_items: cut ? ["GND","VIN"].map(net=>({items:[{description:`Pad 1 [${net}]`,pos:{x:50,y:30}},{description:`Pad 2 [${net}]`,pos:{x:29,y:20}}]})) : [{ excluded: true }],
            schematic_parity: [],
            filledBoard:text,
          }),
        );
        return { violations: [], unconnected: [], schematicParity: [] } as never;
      },
    },
  };
  const def = createRegistry().get("board_edit")!;
  const run = async (args: object) => {
    const ctx = await contextFactory(
      services,
      project,
    )({
      def,
      projectRef: undefined,
      signal: new AbortController().signal,
      progress: () => {},
    } as never);
    return (def.handler as any)({ mode: "full", adopt: false, ...args }, ctx) as Promise<{
      text: string;
      json: any;
    }>;
  };
  return { project, run, adopted, services };
}

test("P1 save failure after adoption: does the reply survive?", async () => {
  const { project, run, adopted } = await setup();
  await mkdir(join(project.dir, ".fabdesk/board"), { recursive: true });
  await writeFile(join(project.dir, ".fabdesk/board/replies"), "not a directory"); // mkdir/write of replies fails
  let err: unknown = null,
    r: any = null;
  try {
    r = await run({ plan: { id: "rm", remove: ["C3"] }, adopt: true });
  } catch (e) {
    err = e;
  }
  expect(err).toBeNull();
  expect(r.json.files.result).toBeNull();
  expect(r.text).toContain("full result not saved:");
  const sch = await readFile(join(project.dir, "board.kicad_sch"), "utf8");
  expect(adopted).toHaveLength(1);
  expect(sch).not.toContain('"C3"');
  expect(r.text).toContain("Saved board.kicad_pcb");
});

test("P1b impact with replies unwritable", async () => {
  const { project, run } = await setup();
  await mkdir(join(project.dir, ".fabdesk/board"), { recursive: true });
  await writeFile(join(project.dir, ".fabdesk/board/replies"), "x");
  let err: unknown = null;
  try {
    await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } });
  } catch (e) {
    err = e;
  }
  expect(err).toBeNull();
});

test("P2 impact FAIL: text vs structured next_calls", async () => {
  const { run } = await setup();
  const r = await run({ mode: "impact", plan: { id: "bad", remove: ["NOPE9"] } });
  expect(r.json.next_calls).toEqual([]);
});

test("P3 apply stage: text vs structured candidate path", async () => {
  const { project, run } = await setup();
  const r = await run({ mode: "apply", plan: { id: "rm", remove: ["C3"] } });
  expect(r.text).toContain(`board_edit ${JSON.stringify(r.json.next_calls[0].arguments)}`);
  expect(r.text).not.toContain(project.dir);
});

test("P4 connect failure note visible?", async () => {
  const { project, run } = await setup();
  const plan = { id: "conn", copper: { remove_items: ["sg-19.5-10-10-10-SIG"] } };
  const applied = await run({ plan, mode: "apply" });
  const r = await run({
    plan,
    mode: "proof",
    candidate: join(project.dir, applied.json.candidate.dir),
    connect: { net: "SIG" },
  });
  expect(r.text).toContain("KRT connect failed");
  expect(r.json.routing_notes).toContainEqual(expect.objectContaining({ code: "connect_failed" }));
  const full = JSON.parse(await readFile(join(project.dir, r.json.files.result), "utf8"));
  expect(full.connectNote).toContain("KRT connect failed");
});

test("P6 proof: text next calls vs structured next_calls", async () => {
  const { run } = await setup();
  const r = await run({
    plan: { id: "mv", move: [{ ref: "C3", to: [50, 30, 90] }], displace: { radius: 3 } },
  });
  assertPresentedCalls(r);
  expect(r.text).toMatch(/KiCad DRC of the candidate: \d+ errors, 2 unconnected/);
  expect(r.text).toMatch(/^unconnected_items: .*\[GND\]|^finding: .*\[GND\]/m);
  expect(r.text).toMatch(/^unconnected_items: .*\[VIN\]|^finding: .*\[VIN\]/m);
  // Native project context shares the wire budget with optional routing choices.
  // The compact choice may name one net; both open connections must remain above.
  expect(r.text).toMatch(/"connect":\{"net":"(?:GND|VIN)"/);
  // Preserve the existing evidence/options budget plus the required short native context block.
  expect(editWireSize(r.text,r.json)).toBeLessThanOrEqual(6500);
  console.log("P6 round4 wire with contract", editWireSize(r.text,r.json), r.text);
});

test("calls agree in both directions for impact, apply and repair proof", async () => {
  const { run } = await setup();
  for (const args of [
    { mode: "impact", plan: { id: "bad", remove: ["NOPE9"] } },
    { mode: "impact", plan: { id: "rm", remove: ["C3"] } },
    { mode: "apply", plan: { id: "rm", remove: ["C3"] } },
    { plan: { id: "mv", move: [{ ref: "C3", to: [50, 30, 90] }], displace: { radius: 3 } } },
  ]) {
    const r = await run(args);
    assertPresentedCalls(r);
  }
});

test("successful adoption offers no repeated adoption call", async () => {
  const { run } = await setup();
  const r = await run({ plan: { id: "adopt-once", remove: ["C3"] }, adopt: true });
  expect(r.json.adopted).toBe(true);
  expect(r.json.next_calls.some((c: any) => c.arguments.adopt === true)).toBe(false);
  expect(r.text).not.toContain("Adopt after passing");
});
test("routing note summaries keep failure codes without repeating details", async () => {
  const { project, run } = await setup();
  const plan = { id: "notes", copper: { remove_items: ["sg-19.5-10-10-10-SIG"] } };
  const applied = await run({ plan, mode: "apply" });
  const r = await run({
    plan,
    mode: "proof",
    candidate: join(project.dir, applied.json.candidate.dir),
    connect: { net: "SIG" },
  });
  expect(r.text).toContain("KRT connect failed:");
  expect(r.json.routing_notes).toContainEqual(expect.objectContaining({ code: "connect_failed" }));
  expect(JSON.stringify(r.json.routing_notes)).not.toContain("draw {tracks");
});

/** Budgeted text may select fewer nets; full structured calls retain the complete selection. */
function assertPresentedCalls(r: any) {
  const calls = [...r.text.matchAll(/(board_edit|board_route) (\{[^\n]+\})/g)].map((m: any) => ({tool:m[1],arguments:JSON.parse(m[2])}));
  const matches = (shown: any, full: any) => {
    const a = structuredClone(shown), b = structuredClone(full);
    if (a.arguments.connect && b.arguments.connect) {
      const selected = [a.arguments.connect.net,...(a.arguments.connect.nets ?? [])];
      const all = [b.arguments.connect.net,...(b.arguments.connect.nets ?? [])];
      if (!selected.every(n => all.includes(n))) return false;
      delete a.arguments.connect.nets; delete b.arguments.connect.nets;
    }
    if (a.arguments.draw?.clear_nets && b.arguments.draw?.clear_nets) {
      if (!a.arguments.draw.clear_nets.every((n: string) => b.arguments.draw.clear_nets.includes(n))) return false;
      a.arguments.draw.clear_nets = []; b.arguments.draw.clear_nets = [];
    }
    return JSON.stringify(a) === JSON.stringify(b);
  };
  for (const call of calls) expect(r.json.next_calls.some((full: any) => matches(call,full))).toBe(true);
  for (const full of r.json.next_calls) expect(calls.some(call => matches(call,full))).toBe(true);
}
