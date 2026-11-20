/** board_edit on a board nobody has checked yet: it sets the board up itself, and the unedited board stays the baseline. */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readIndex, readOnboardRecord, readRequirements } from "@fabdesk/board-workflow";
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
    JSON.parse(await readFile(join(project.dir, ".fabdesk/board/accept/index.json"), "utf8")) as Array<{ boardHash: string; sha256: string }>;
  return { project, run, context, drcRuns, history, faults, adopted };
}

describe("board_edit on a board that has not been onboarded", () => {
  test("the first writing edit reports facts even when a baseline already exists", async () => {
    const { run } = await setup();
    await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } });
    const first = await run({ mode: "apply", plan: { id: "rm", remove: ["C3"] } });
    expect(first.text).toStartWith("KiCad project facts");
  });
  test("impact onboards it, records the untouched board as the baseline and changes no design file", async () => {
    const { project, run, drcRuns, history } = await setup();
    const r = await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } });

    expect(r.json["stage"]).toBe("impact");
    expect(r.text).toContain("PASS impact");
    expect(r.text).toContain("KiCad project facts");
    expect(r.text).toContain("The unedited board was measured first");
    expect(r.text).not.toContain("Nothing was written");
    expect(r.text).toContain("The plan wrote nothing");
    expect((await fullResult(r,project)).projectFacts).toMatchObject({ lockedFootprints: [] });

    expect(await readRequirements(project.dir)).not.toBeNull();
    expect(drcRuns).toEqual([join(project.dir, "board.kicad_pcb")]);
    const [entry] = await history();
    expect(entry!.sha256).toBe(sha(BOARD));
    expect(entry!.boardHash).toBe((await readOnboardRecord(project.dir))!.boardHash);
    expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(BOARD);
    expect(await readFile(join(project.dir, "board.kicad_sch"), "utf8")).toBe(SHEET);
  });

  test("owner acceptance without a record is kept when the requirement set is incomplete", async () => {
    const { project, run, drcRuns } = await setup();
    const dir = join(project.dir, ".fabdesk/board/requirements");
    await mkdir(dir, { recursive: true });
    const owner = '{"owner": "keep my numbers"}';
    await writeFile(join(dir, "acceptance.json"), owner);
    await expect(run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } })).rejects.toThrow('board_check {"onboard": "refresh"}');
    expect(await readFile(join(dir, "acceptance.json"), "utf8")).toBe(owner);
    expect(drcRuns).toHaveLength(0);
  });

  test("complete owner requirements without a record are measured before adoption", async () => {
    const { project, run, drcRuns, history } = await setup();
    await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } });
    await rm(join(project.dir, ".fabdesk/board/onboard.json"));
    await rm(join(project.dir, ".fabdesk/board/accept"), { recursive: true });
    drcRuns.length = 0;
    await run({ plan: { id: "rm", remove: ["C3"] }, adopt: true });
    expect(drcRuns[0]).toBe(join(project.dir, "board.kicad_pcb"));
    expect((await history())[0]!.sha256).toBe(sha(BOARD));
  });

  test("the second edit does not onboard or measure again", async () => {
    const { project, run, drcRuns, history } = await setup();
    await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } });
    const again = await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } });
    expect(again.text).not.toContain("Onboarded");
    expect(again.text).toContain("Nothing was written");
    expect((await fullResult(again,project)).onboarding).toBeUndefined();
    expect(drcRuns).toHaveLength(1);
    expect(await history()).toHaveLength(1);
  });

  test("full with adopt keeps the board as it was before the edit as the baseline", async () => {
    const { project, run, history, adopted } = await setup();
    const r = await run({ plan: { id: "rm", remove: ["C3"] }, adopt: true });
    expect(r.json["stage"]).toBe("proof");
    expect(r.text).toContain("KiCad project facts");
    expect(adopted).toEqual([join(project.dir, "board.kicad_pcb")]);
    expect((await history())[0]!.sha256).toBe(sha(BOARD));
  });

  test("native facts replace onboarding homework in the reply", async () => {
    const { project, run } = await setup();
    const r = await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } });
    const { review } = (await readOnboardRecord(project.dir))!;
    expect(review.length).toBeGreaterThan(0);
    expect(r.text).not.toContain("Onboarding proposals to review");
    expect(r.text).not.toContain('board_check {"confirm": true}');
    for (const line of review) expect(r.text).not.toContain(`- ${line}`);
  });

  test("a failed first measurement omits homework, and the next writing edit still records the baseline", async () => {
    const { project, run, drcRuns, history, faults } = await setup();
    faults.drc = 1;
    const failed = await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } }).catch((e: Error) => e);
    expect((failed as Error).message).toContain("kicad-cli crashed");
    expect((failed as Error).message).not.toContain("Onboarding proposals to review");
    expect(await readRequirements(project.dir)).not.toBeNull();

    const impact = await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } });
    expect(impact.text).toContain("Nothing was written");
    expect(drcRuns).toEqual([]);

    const full = await run({ plan: { id: "rm", remove: ["C3"] }, adopt: true });
    expect(full.text).toContain("The unedited board was measured first");
    expect(full.text).not.toContain("Onboarded");
    expect(drcRuns[0]).toBe(join(project.dir, "board.kicad_pcb"));
    expect((await history())[0]!.sha256).toBe(sha(BOARD));
  });

  test("a project file changing after a failed measurement still leaves the unedited board as baseline", async () => {
    const { project, run, drcRuns, history, faults } = await setup();
    faults.drc = 1;
    await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } }).catch(() => null);
    await writeFile(join(project.dir, "board.kicad_pro"), `${PRO}\n`);
    await run({ plan: { id: "rm", remove: ["C3"] }, adopt: true });
    expect(drcRuns[0]).toBe(join(project.dir, "board.kicad_pcb"));
    expect((await history())[0]!.sha256).toBe(sha(BOARD));
  });

  test("a nested board with the same file name is not taken for the onboarded board", async () => {
    const { project, run, faults } = await setup();
    await mkdir(join(project.dir, "daughter"));
    for (const [name, text] of [["board.kicad_pcb", `${BOARD}\n`], ["board.kicad_pro", PRO], ["board.kicad_sch", SHEET]] as const)
      await writeFile(join(project.dir, "daughter", name), text);
    faults.drc = 1;
    await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } }).catch(() => null);
    await run({ mode: "apply", pcb: "daughter/board.kicad_pcb", plan: { id: "rm", remove: ["C3"] } });
    expect(await readIndex(project.dir)).toEqual([]);
  });

  test("the edited board is compared by its own path, so the onboarded board is still measured when named", async () => {
    const { project, run, drcRuns, faults } = await setup();
    await writeFile(join(project.dir, "alt.kicad_pcb"), `${BOARD}\n`);
    faults.drc = 1;
    await run({ mode: "impact", pcb: "alt.kicad_pcb", plan: { id: "rm", remove: ["C3"] } }).catch(() => null);
    await run({ mode: "apply", pcb: "alt.kicad_pcb", plan: { id: "rm", remove: ["C3"] } });
    expect(drcRuns[0]).toBe(join(project.dir, "alt.kicad_pcb"));
  });

  test("a proof that adopts records the unedited board first; a plain proof measures nothing extra", async () => {
    const { project, run, drcRuns, history, faults } = await setup();
    faults.drc = 1;
    await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } }).catch(() => null);
    const applied = await run({ mode: "apply", plan: { id: "rm", remove: ["C3"] } });
    const candidate = join(project.dir,(applied.json["candidate"] as { dir: string }).dir);
    await rm(join(project.dir, ".fabdesk/board/accept"), { recursive: true, force: true });
    drcRuns.length = 0;
    await run({ mode: "proof", plan: { id: "rm", remove: ["C3"] }, candidate });
    expect(drcRuns).not.toContain(join(project.dir, "board.kicad_pcb"));
    await run({ mode: "proof", plan: { id: "rm", remove: ["C3"] }, candidate, adopt: true });
    expect(drcRuns).toContain(join(project.dir, "board.kicad_pcb"));
    expect((await history())[0]!.sha256).toBe(sha(BOARD));
  });

  test("unreadable requirements are refused, not overwritten", async () => {
    const { project, run, drcRuns } = await setup();
    await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } });
    const file = join(project.dir, ".fabdesk/board/requirements/acceptance.json");
    const broken = `${(await readFile(file, "utf8")).trimEnd()},`;
    await writeFile(file, broken);
    await expect(run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } })).rejects.toMatchObject({ code: "precondition" });
    expect(await readFile(file, "utf8")).toBe(broken);
    expect(drcRuns).toHaveLength(1);
  });

  test("editing another board does not record it as the onboarded board's baseline", async () => {
    const { project, run, faults } = await setup();
    await writeFile(join(project.dir, "alt.kicad_pcb"), `${BOARD}\n`);
    faults.drc = 1;
    await run({ mode: "impact", pcb: "alt.kicad_pcb", plan: { id: "rm", remove: ["C3"] } }).catch(() => null);
    await run({ mode: "full", pcb: "board.kicad_pcb", plan: { id: "rm", remove: ["C3"] } });
    expect(await readIndex(project.dir)).toEqual([]);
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
    const r = await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } });
    expect(r.text).toContain("design files changed while the check ran");
  });

  test("a bad plan is invalid input on an onboarded board too", async () => {
    const { run } = await setup();
    await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } });
    await expect(run({ mode: "impact", plan: { id: "mv", move: [{ ref: "C3" }] } })).rejects.toMatchObject({ code: "invalid_args" });
  });

  test("a plan that cannot run costs no onboarding", async () => {
    const { project, run, drcRuns } = await setup();
    await expect(run({ mode: "impact", plan: { id: "mv", move: [{ ref: "C3" }] } })).rejects.toThrow();
    expect(await readRequirements(project.dir)).toBeNull();
    expect(drcRuns).toEqual([]);
  });

  test("an edit that fails after onboarding still reports native facts", async () => {
    const { run } = await setup(BOARD, { editFails: true });
    const failed = await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } }).catch((e: Error) => e);
    expect((failed as Error).message).toContain("KiCad project facts");
    expect((failed as Error).message).not.toContain("Onboarding proposals to review");
    expect((failed as Error).message).toContain("edit process died");
  });

  test("the pcb argument selects the board that is onboarded and measured", async () => {
    const { project, run, drcRuns, history } = await setup();
    const alt = `${BOARD}\n`;
    await writeFile(join(project.dir, "alt.kicad_pcb"), alt);
    await run({ mode: "impact", pcb: "alt.kicad_pcb", plan: { id: "rm", remove: ["C3"] } });
    expect((await readOnboardRecord(project.dir))!.source).toBe(join(project.dir, "alt.kicad_pcb"));
    expect(drcRuns).toEqual([join(project.dir, "alt.kicad_pcb")]);
    expect((await history())[0]!.sha256).toBe(sha(alt));
  });

  test("proof still needs an onboarded board, and creates no requirements", async () => {
    const { project, run, drcRuns } = await setup();
    await expect(run({ mode: "proof", plan: { id: "rm", remove: ["C3"] } })).rejects.toThrow(/no requirements/);
    expect(await readRequirements(project.dir)).toBeNull();
    expect(drcRuns).toEqual([]);
  });

  test("a pre-10 board is refused with the way out and nothing is recorded", async () => {
    const { project, run, drcRuns } = await setup(LEGACY_BOARD);
    await expect(run({ mode: "impact", plan: { id: "rm", remove: ["R1"] } })).rejects.toThrow(/"upgrade": true/);
    expect(await readRequirements(project.dir)).toBeNull();
    expect(drcRuns).toEqual([]);
    await expect(stat(join(project.dir, ".fabdesk/board/accept/index.json"))).rejects.toThrow();
  });
});

async function fullResult(r: {json:Record<string,unknown>}, project: {dir:string}): Promise<any> {
 return JSON.parse(await readFile(join(project.dir,(r.json.files as {result:string}).result),"utf8"));
}
