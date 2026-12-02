/** board_edit on a board nobody has checked yet: it sets the board up itself, and the unedited board stays the baseline. */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readIndex, readOnboardRecord } from "@fabdesk/board-workflow";
import { readRequirements } from "../../board-workflow/test/native-fixture";
import { BOARD, PRO, SHEET } from "../../board-workflow/test/edit-fixture";
import { createRegistry, type CoreServices } from "../src";
import { prepareBoardForEdit } from "../src/tools/board-check";
import { contextFactory, mockServices, tempProject } from "./mock-services";

const LEGACY_BOARD = `(kicad_pcb
	(version 20241229)
	(generator "pcbnew")
	(layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
	(net 0 "")
	(net 1 "A")
	(footprint "R_0402" (layer "F.Cu") (at 10 10 0)
		(property "Reference" "R1" (at 0 0 0) (layer "F.SilkS"))
		(pad "1" smd roundrect (at -0.5 0) (size 0.5 0.6) (layers "F.Cu") (net 1 "A")))
	(segment
		(start 9.5 10)
		(end 5 10)
		(width 0.25)
		(layer "F.Cu")
		(net 1)
		(uuid "s1")
	)
	(gr_rect (start 0 0) (end 30 20) (layer "Edge.Cuts"))
)
`;

const empty = { removed: {}, added: {}, changed: {} };
const adoptResult = (): BoardAdoptResult => ({ delta: { removed: { KOT_PCB_FOOTPRINT: 1 }, added: {}, changed: {} }, residual: empty, targetSha256Before: "a".repeat(64), targetSha256After: "b".repeat(64), timingsMs: { commit: 5 }, kicadCli: "kicad-cli" });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

async function setup(board = BOARD, opts: { editFails?: boolean } = {}) {
  const project = await tempProject("edit-first-use");
  await writeFile(join(project.dir, "board.kicad_pcb"), board);
  await writeFile(join(project.dir, "board.kicad_pro"), PRO);
  await writeFile(join(project.dir, "board.kicad_sch"), SHEET);
  const base = mockServices([project]);
  const drcRuns: string[] = [];
  const faults = { drc: 0, cancelDrc: false, touchDuringDrc: false };
  const abort = new AbortController();
  const adopted: string[] = [];
  const services: CoreServices = {
    ...base,
    boardAdopt: { adopt: async (i) => (adopted.push(i.target), adoptResult()) },
    ...(opts.editFails ? { runChild: async () => { throw new Error("edit process died"); } } : {}),
    kicad: {
      ...base.kicad,
      runDrc: async (_cli, o) => {
        if (faults.cancelDrc) {
          abort.abort();
          throw new Error("aborted");
        }
        if (faults.touchDuringDrc) await writeFile(join(project.dir, "board.kicad_pro"), `${PRO}\n`);
        if (faults.drc > 0) {
          faults.drc--;
          throw new Error("kicad-cli crashed");
        }
        drcRuns.push(o.board);
        await mkdir(join(o.outFile, ".."), { recursive: true });
        await writeFile(o.outFile, JSON.stringify({ violations: [], unconnected_items: [{ excluded: true }], schematic_parity: [] }));
        return { violations: [], unconnected: [], schematicParity: [] } as never;
      },
    },
  };
  const def = createRegistry().get("board_edit")!;
  const context = () => contextFactory(services, project)({ def, projectRef: undefined, signal: abort.signal, progress: () => {} } as never);
  const run = async (args: object) => {
    const ctx = await context();
    return (def.handler as unknown as (a: object, c: unknown) => Promise<{ text: string; json: Record<string, unknown> }>)({ mode: "full", adopt: false, ...args }, ctx);
  };
  const history = async () =>
    JSON.parse(await readFile(join(project.dir, ".fabdesk/board/kicad/index.json"), "utf8")) as Array<{ pcb: string; sha256: string }>;
  return { project, run, context, drcRuns, history, faults, adopted };
}

describe("board_edit on a board that has not been onboarded", () => {
  test("the first writing edit reports facts even when a baseline already exists", async () => {
    const { run } = await setup();
    await run({ mode: "apply", plan: { id: "rm", remove: ["C3"] } });
    const first = await run({ mode: "apply", plan: { id: "rm", remove: ["C3"] } });
    expect(first.text).toContain(": Edit preview\n");
    expect(first.text).not.toContain("PASS");
  });

  test("full with adopt keeps the board as it was before the edit as the baseline", async () => {
    const { project, run, history, adopted } = await setup();
    const r = await run({ plan: { id: "rm", remove: ["C3"] }, adopt: true });
    expect(r.json["stage"]).toBe("proof");
    expect(r.text).toContain("KiCad project facts");
    expect(adopted).toEqual([join(project.dir, "board.kicad_pcb")]);
    expect((await history())[0]!.sha256).toBe(sha(BOARD));
  });

  test("a failed first measurement omits homework, and the next writing edit still records the baseline", async () => {
    const { project, run, drcRuns, history, faults } = await setup();
    faults.drc = 1;
    const failed = await run({ mode: "apply", plan: { id: "rm", remove: ["C3"] } }).catch((e: Error) => e);
    expect((failed as Error).message).toContain("kicad-cli crashed");
    expect((failed as Error).message).not.toContain("Onboarding proposals to review");
    expect(await Bun.file(join(project.dir,".fabdesk/board/onboard.json")).exists()).toBe(false);

    const impact = await run({ mode: "apply", plan: { id: "rm", remove: ["C3"] } });
    expect(impact.text).toContain("The unedited board was measured first");
    expect(drcRuns).toHaveLength(2);

    const full = await run({ plan: { id: "rm", remove: ["C3"] }, adopt: true });
    expect(full.text).not.toContain("The unedited board was measured first");
    expect(full.text).not.toContain("Onboarded");
    expect(drcRuns[0]).toBe(join(project.dir, "board.kicad_pcb"));
    expect((await history())[0]!.sha256).toBe(sha(BOARD));
  });

  test("a project file changing after a failed measurement still leaves the unedited board as baseline", async () => {
    const { project, run, drcRuns, history, faults } = await setup();
    faults.drc = 1;
    await run({ mode: "apply", plan: { id: "rm", remove: ["C3"] } }).catch(() => null);
    await writeFile(join(project.dir, "board.kicad_pro"), `${PRO}\n`);
    await run({ plan: { id: "rm", remove: ["C3"] }, adopt: true });
    expect(drcRuns[0]).toBe(join(project.dir, "board.kicad_pcb"));
    expect((await history())[0]!.sha256).toBe(sha(BOARD));
  });

  test("a failed adopt omits onboarding homework", async () => {
    const { project, run } = await setup();
    await mkdir(join(project.dir, ".fabdesk/board"), { recursive: true });
    await writeFile(join(project.dir, ".fabdesk/board/adopt"), "not a folder");
    const failed = await run({ plan: { id: "rm", remove: ["C3"] }, adopt: true }).catch((e: Error) => e);
    expect((failed as Error).message).not.toContain("Onboarding proposals to review");
    expect((failed as Error).message).toContain("ENOTDIR");
  });

  test("cancelling the first measurement is reported as cancelled", async () => {
    // A durable job runs under its own signal, so this drives the setup step with that signal directly.
    const { project, context, faults } = await setup();
    faults.cancelDrc = true;
    await expect(prepareBoardForEdit(await context(), { path: "/mock/kicad-cli" } as never, project.dir, undefined)).rejects.toMatchObject({ code: "cancelled" });
  });

  test("a design change during the first measurement is reported", async () => {
    const { run, faults } = await setup();
    faults.touchDuringDrc = true;
    const r = await run({ mode: "apply", plan: { id: "rm", remove: ["C3"] } });
    expect(r.text).toContain("design files changed while the check ran");
  });

  test("a bad plan is invalid input on an onboarded board too", async () => {
    const { run } = await setup();
    await run({ mode: "apply", plan: { id: "rm", remove: ["C3"] } });
    await expect(run({ mode: "impact", plan: { id: "mv", move: [{ ref: "C3" }] } })).rejects.toMatchObject({ code: "invalid_args" });
  });

  test("a plan that cannot run costs no onboarding", async () => {
    const { project, run, drcRuns } = await setup();
    await expect(run({ mode: "impact", plan: { id: "mv", move: [{ ref: "C3" }] } })).rejects.toThrow();
    expect(await Bun.file(join(project.dir,".fabdesk/board/onboard.json")).exists()).toBe(false);
    expect(drcRuns).toEqual([]);
  });

  test("a pre-10 board is refused with the way out and nothing is recorded", async () => {
    const { project, run, drcRuns } = await setup(LEGACY_BOARD);
    await expect(run({ mode: "impact", plan: { id: "rm", remove: ["R1"] } })).rejects.toThrow(/"upgrade": true/);
    expect(await Bun.file(join(project.dir,".fabdesk/board/onboard.json")).exists()).toBe(false);
    expect(drcRuns).toEqual([]);
    await expect(stat(join(project.dir, ".fabdesk/board/kicad/index.json"))).rejects.toThrow();
  });
});

async function fullResult(r: {json:Record<string,unknown>}, project: {dir:string}): Promise<any> {
 return JSON.parse(await readFile(join(project.dir,(r.json.files as {result:string}).result),"utf8"));
}
