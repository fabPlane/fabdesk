/** Reviewer probes for the PR 1 fix round. Copied into packages/tools/test/, run, removed. */
import { expect, test } from "bun:test";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { onboard, readAcceptanceState as wfState, runAcceptance, readIndex, readRequirements } from "@fabdesk/board-workflow";
import { BOARD, PRO, SHEET } from "../../board-workflow/test/edit-fixture";
import { acceptanceSatisfied, createRegistry, readAcceptanceState as toolsState, type CoreServices } from "../src";
import { contextFactory, mockServices, tempProject } from "./mock-services";

async function setup() {
  const project = await tempProject("review-start-tools");
  await writeFile(join(project.dir, "board.kicad_pcb"), BOARD);
  await writeFile(join(project.dir, "board.kicad_pro"), PRO);
  await writeFile(join(project.dir, "board.kicad_sch"), SHEET);
  const base = mockServices([project]);
  const drcRuns: string[] = [];
  const services: CoreServices = {
    ...base,
    boardAdopt: { adopt: async () => ({ delta: { removed: {}, added: {}, changed: {} }, residual: { removed: {}, added: {}, changed: {} }, targetSha256Before: "a".repeat(64), targetSha256After: "b".repeat(64), timingsMs: {}, kicadCli: "kicad-cli" }) as never },
    kicad: {
      ...base.kicad,
      runDrc: async (_cli, o) => {
        drcRuns.push(o.board);
        await mkdir(join(o.outFile, ".."), { recursive: true });
        await writeFile(o.outFile, JSON.stringify({ violations: [], unconnected_items: [], schematic_parity: [] }));
        return { violations: [], unconnected: [], schematicParity: [] } as never;
      },
    },
  };
  const registry = createRegistry();
  const call = async (tool: string, args: object) => {
    const def = registry.get(tool)!;
    const ctx = await contextFactory(services, project)({ def, projectRef: undefined, signal: new AbortController().signal, progress: () => {} } as never);
    return (def.handler as unknown as (a: object, c: unknown) => Promise<{ text: string; json: Record<string, unknown> }>)(args, ctx);
  };
  return { project, call, drcRuns };
}

test("missing onboarding evidence is unknown to both readers and cannot satisfy no-regression", async () => {
  const { project } = await setup();
  await onboard(project.dir);
  await writeFile(join(project.dir, "board.kicad_pcb"), BOARD + "\n");
  await runAcceptance(project.dir, { drc: async () => ({ violations: [], unconnected: 1, parity: 0 }) });
  const state = await toolsState(project.dir);
  expect(acceptanceSatisfied(state, "no-regression")).toBe(false);
  expect(state).toEqual(await wfState(project.dir));
  expect(state).toMatchObject({ baseline: "unknown", regressions: [] });
  expect(state.baselineRecovery).toContain("restore the onboarded design");
  expect(state.baselineRecovery).toContain("current failures count as existing");
});

test("owner requirements without record are measured and recorded once across writing edits", async () => {
  const { project, call, drcRuns } = await setup();
  await onboard(project.dir);
  const file = join(project.dir, ".fabdesk/board/requirements/acceptance.json");
  const owner = await readFile(file, "utf8");
  await rm(join(project.dir, ".fabdesk/board/onboard.json"));
  for (let i = 0; i < 3; i++)
    await call("board_edit", { mode: "apply", adopt: false, plan: { id: `rm${i}`, remove: ["C3"] } });
  expect(drcRuns.filter(b => b === join(project.dir, "board.kicad_pcb"))).toHaveLength(1);
  expect(await Bun.file(join(project.dir, ".fabdesk/board/onboard.json")).exists()).toBe(true);
  expect(await readFile(file, "utf8")).toBe(owner);
});

test("both tools protect partial owner requirements and offer keep or refresh; keep fills only missing files", async () => {
  const { project, call } = await setup();
  await onboard(project.dir);
  const dir = join(project.dir, ".fabdesk/board/requirements");
  const file = join(dir, "acceptance.json");
  const owner = (await readFile(file, "utf8")).replace("{", '{"owner_note": "keep this",');
  await writeFile(file, owner);
  await rm(join(project.dir, ".fabdesk/board/onboard.json"));
  await rm(join(dir, "heights.json"));
  for (const [tool, args] of [["board_check", {}], ["board_edit", { mode: "impact", plan: { id: "rm", remove: ["C3"] } }]] as const) {
    await expect(call(tool, args)).rejects.toThrow('"onboard": "keep"');
    expect(await readFile(file, "utf8")).toBe(owner);
  }
  await call("board_check", { onboard: "keep" });
  expect(await readFile(file, "utf8")).toBe(owner);
  expect(await Bun.file(join(dir, "heights.json")).exists()).toBe(true);
  expect((await toolsState(project.dir))).toMatchObject({ baseline: "known" });
  await call("board_check", { onboard: "refresh" });
  expect(await readFile(file, "utf8")).not.toBe(owner);
});

for (const [name, value, field] of [
  ["acceptance", { owner: "keep my numbers" }, "stack_policy"],
  ["circuit", { components: [{}] }, "components.0.reference"],
  ["mechanical", { anchors: [{ reference: "J1", at: ["x"], rotation: [], layer: 3 }] }, "anchors.0.at"],
  ["heights", { entries: [{ ref: 3 }] }, "entries.0.ref"],
] as const) test(`keep validates ${name} before writing anything`, async () => {
  const { project, call } = await setup();
  const dir = join(project.dir, ".fabdesk/board/requirements");
  await mkdir(dir, { recursive: true });
  const owner = JSON.stringify(value);
  await writeFile(join(dir, `${name}.json`), owner);
  const snapshot = async () => Promise.all((await readdir(join(dir, ".."), { recursive: true })).sort().map(async f => [f, await readFile(join(dir, "..", f), "utf8").catch(() => null)]));
  const before = await snapshot();
  let message = "";
  try { await call("board_check", { onboard: "keep" }); } catch (e) { message = String(e); }
  expect(message).toContain(`${name}.json`);
  expect(message).toContain(field);
  expect(message).toContain("fix");
  expect(message).toContain('"onboard": "refresh"');
  expect(await snapshot()).toEqual(before);
  expect(await readRequirements(project.dir)).toBeNull();
});

test("keep reply discloses that current failures become existing failures", async () => {
  const { project, call } = await setup();
  await onboard(project.dir);
  const result = await call("board_check", { onboard: "keep" });
  expect(result.text).toContain("current failures count as existing");
});

test("ordinary reads reject an invalid file in an otherwise complete owner set", async () => {
  const { project } = await setup();
  await onboard(project.dir);
  await writeFile(join(project.dir, ".fabdesk/board/requirements/acceptance.json"), '{"owner": "keep my numbers"}');
  expect(await readRequirements(project.dir)).toBeNull();
});

test("keep rejects a pair class missing the fields needed to measure its copper", async () => {
  const { project, call } = await setup();
  await onboard(project.dir);
  const file = join(project.dir, ".fabdesk/board/requirements/acceptance.json");
  const acc = JSON.parse(await readFile(file, "utf8"));
  acc.net_classes.classes.DATA = { pairs: [["D+", "D-"]] };
  await writeFile(file, JSON.stringify(acc));
  const recordFile = join(project.dir, ".fabdesk/board/onboard.json");
  const record = await readFile(recordFile, "utf8");
  await expect(call("board_check", { onboard: "keep" })).rejects.toThrow("net_classes.classes.DATA.layers");
  expect(await readFile(recordFile, "utf8")).toBe(record);
  expect(await readRequirements(project.dir)).toBeNull();
});
