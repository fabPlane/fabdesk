/** Reviewer probes for the PR 1 fix round. Copied into packages/tools/test/, run, removed. */
import { expect, test } from "bun:test";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  onboard,
  readAcceptanceState as wfState,
  runAcceptance,
  readIndex,
  readRequirements,
} from "@fabdesk/board-workflow";
import { BOARD, PRO, SHEET } from "../../board-workflow/test/edit-fixture";
import {
  acceptanceSatisfied,
  createRegistry,
  readAcceptanceState as toolsState,
  type CoreServices,
} from "../src";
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
    boardAdopt: {
      adopt: async () =>
        ({
          delta: { removed: {}, added: {}, changed: {} },
          residual: { removed: {}, added: {}, changed: {} },
          targetSha256Before: "a".repeat(64),
          targetSha256After: "b".repeat(64),
          timingsMs: {},
          kicadCli: "kicad-cli",
        }) as never,
    },
    kicad: {
      ...base.kicad,
      runDrc: async (_cli, o) => {
        drcRuns.push(o.board);
        await mkdir(join(o.outFile, ".."), { recursive: true });
        await writeFile(
          o.outFile,
          JSON.stringify({ violations: [], unconnected_items: [], schematic_parity: [] }),
        );
        return { violations: [], unconnected: [], schematicParity: [] } as never;
      },
    },
  };
  const registry = createRegistry();
  const call = async (tool: string, args: object) => {
    const def = registry.get(tool)!;
    const ctx = await contextFactory(
      services,
      project,
    )({
      def,
      projectRef: undefined,
      signal: new AbortController().signal,
      progress: () => {},
    } as never);
    return (
      def.handler as unknown as (
        a: object,
        c: unknown,
      ) => Promise<{ text: string; json: Record<string, unknown> }>
    )(args, ctx);
  };
  return { project, call, drcRuns, services };
}

test("board_check ignores all legacy owner-setup fields and leaves requirement bytes alone", async () => {
  const { project, call } = await setup();
  const home = join(project.dir, ".fabdesk/board/requirements");
  await mkdir(home, { recursive: true });
  const file = join(home, "acceptance.json"),
    bytes = '{"owner":"keep"}';
  await writeFile(file, bytes);
  const r = await call("board_check", {
    confirm: true,
    onboard: "refresh",
    fixed: ["J5"],
    currents: { VIN: 2 },
    by: "owner",
    note: "legacy",
  });
  expect(r.text).toStartWith("KiCad project facts");
  expect(r.text).not.toMatch(/A1-A9|NEW FAILURES|confirm|regress/);
  expect(await readFile(file, "utf8")).toBe(bytes);
  expect(await Bun.file(join(project.dir, ".fabdesk/board/onboard-confirmed.json")).exists()).toBe(
    false,
  );
  expect((await toolsState(project.dir)).state).toBe("current");
});
test("legacy acceptance evidence remains readable but cannot satisfy native verification", async () => {
  const { project } = await setup();
  await onboard(project.dir);
  await runAcceptance(project.dir, {
    drc: async () => ({ violations: [], unconnected: 0, parity: 0 }),
  });
  expect((await wfState(project.dir)).state).toBe("current");
  expect((await toolsState(project.dir)).state).toBe("none");
  expect(acceptanceSatisfied(await toolsState(project.dir), "no-regression")).toBe(false);
});

test("moving an unlocked J5 reports old and new KiCad errors without anchor regressions", async () => {
  const { project, call, services } = await setup();
  const native = services.kicad.runDrc;
  let count = 0;
  const item = (uuid: string) => ({
    type: "clearance",
    severity: "error",
    description: uuid,
    items: [{ uuid, pos: { x: 1, y: 1 } }],
  });
  services.kicad.runDrc = async (c, o) => {
    const r = await native(c, o);
    await writeFile(
      o.outFile,
      JSON.stringify({
        violations: ++count === 1 ? [item("old")] : [item("old"), item("new")],
        unconnected_items: [],
        schematic_parity: [],
      }),
    );
    return r;
  };
  await writeFile(join(project.dir, "board.kicad_pcb"), BOARD.replaceAll("C3", "J5"));
  const first = await call("board_check", {});
  expect(first.text).toContain("locked footprints: none");
  await writeFile(
    join(project.dir, "board.kicad_pcb"),
    BOARD.replaceAll("C3", "J5").replace("90 50", "91 50"),
  );
  const r = await call("board_check", { confirm: true });
  expect(r.text).not.toMatch(/A[1-9]|regress|NEW FAILURES|confirm/);
  expect(r.text).toContain("KiCad DRC:");
  expect(r.text).toContain("clearance: old: old @(1, 1) (present before)");
  expect(r.text).toContain("clearance: new: new @(1, 1) (new)");
});
