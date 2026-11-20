import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMeasurement, readAcceptanceState as legacyState, readIndex, designHash, onboard } from "@fabdesk/board-workflow";
import { createRegistry } from "../src";
import { contextFactory, mockServices, tempProject } from "./mock-services";
import { acceptanceSatisfied, projectHasPlacedBoard, readAcceptanceState, initDoneMode, readDoneMode, readOnboardingCheck, readBoardOverview, releaseAdvisories, confirmOnboarding, readReviewGate, recordAcceptance, recordReviewGate, writeDoneMode } from "../src/board-state";

async function project(board: string, index?: unknown) {
  const dir = await mkdtemp(join(tmpdir(), "acc-"));
  await writeFile(join(dir, "board.kicad_pcb"), board);
  if (index) {
    await mkdir(join(dir, ".fabdesk/board/accept"), { recursive: true });
    await writeFile(join(dir, ".fabdesk/board/accept/index.json"), JSON.stringify(index));
  }
  return dir;
}
async function withBaseline(dir: string) {
  const file = join(dir, ".fabdesk/board/accept/index.json");
  const index = JSON.parse(await readFile(file, "utf8"));
  index[0].boardHash = "onboarded-design";
  await writeFile(file, JSON.stringify(index));
  await writeFile(join(dir, ".fabdesk/board/onboard.json"), JSON.stringify({ boardHash: "onboarded-design", pcb: "board.kicad_pcb" }));
  return dir;
}
const BOARD = `(kicad_pcb (version 20241229) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal))
  (footprint "R_0402" (layer "F.Cu") (at 10 10 90)
    (property "Reference" "R1" (at 0 0 0) (layer "F.SilkS"))
    (pad "1" smd roundrect (at -0.5 0) (size 0.5 0.6) (layers "F.Cu") (net 1 "A"))
    (pad "2" smd roundrect (at 0.5 0) (size 0.5 0.6) (layers "F.Cu") (net 2 "B")))
  (gr_rect (start 0 0) (end 30 20) (stroke (width 0.05)) (layer "Edge.Cuts")))`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("projectHasPlacedBoard", () => {
  test("recognizes a project's sole board with a custom name", async () => {
    const dir = await project(BOARD);
    await rename(join(dir, "board.kicad_pcb"), join(dir, "panel.kicad_pcb"));
    expect(await projectHasPlacedBoard(dir)).toBe(true);
  });
  test("a blank board is not an existing board, one with a footprint is", async () => {
    expect(await projectHasPlacedBoard(await project("(kicad_pcb (version 1))"))).toBe(false);
    expect(await projectHasPlacedBoard(await project('(kicad_pcb\n  (footprint "R:0603"\n))'))).toBe(true);
    expect(await projectHasPlacedBoard(await mkdtemp(join(tmpdir(), "nob-")))).toBe(false);
  });
});

describe("review gate record", () => {
  test("none before any review; pass / open / stale / errors as recorded for the saved board", async () => {
    const dir = await project("board-1");
    expect(await readReviewGate(dir)).toEqual({ state: "none" });
    await recordReviewGate(dir, { current: true, open: 0, mustFix: 0 });
    expect(await readReviewGate(dir)).toMatchObject({ state: "pass", open: 0 });
    await recordReviewGate(dir, { current: true, open: 4, mustFix: 1 });
    expect(await readReviewGate(dir)).toMatchObject({ state: "open", open: 4, mustFix: 1 });
    await recordReviewGate(dir, { current: false, open: 0, mustFix: 0 });
    expect((await readReviewGate(dir)).state).toBe("stale");
    await recordReviewGate(dir, { current: true, open: 0, mustFix: 0, errors: true });
    expect((await readReviewGate(dir)).state).toBe("errors");
  });
  test("a board change after the review makes a pass stale", async () => {
    const dir = await project("board-1");
    await recordReviewGate(dir, { current: true, open: 0, mustFix: 0 });
    await writeFile(join(dir, "board.kicad_pcb"), "board-2");
    expect((await readReviewGate(dir)).state).toBe("stale");
  });
  test("the gate follows the review's one design hash: a schematic or requirements change makes a pass stale, an unrelated file does not", async () => {
    const pass = async () => {
      const dir = await project("board-1");
      await writeFile(join(dir, "board.kicad_sch"), "(kicad_sch a)");
      await mkdir(join(dir, ".fabdesk/board/requirements"), { recursive: true });
      await writeFile(join(dir, ".fabdesk/board/requirements/requirements.json"), "{\"a\":1}");
      await recordReviewGate(dir, { current: true, open: 0, mustFix: 0 });
      expect((await readReviewGate(dir)).state).toBe("pass");
      return dir;
    };
    const sch = await pass();
    await writeFile(join(sch, "board.kicad_sch"), "(kicad_sch b)");
    expect((await readReviewGate(sch)).state).toBe("stale");
    const sheet = await pass();
    await mkdir(join(sheet, "sheets"), { recursive: true });
    await writeFile(join(sheet, "sheets", "power.kicad_sch"), "(kicad_sch power)");
    expect((await readReviewGate(sheet)).state).toBe("stale");
    const req = await pass();
    await writeFile(join(req, ".fabdesk/board/requirements/requirements.json"), "{\"a\":2}");
    expect((await readReviewGate(req)).state).toBe("stale");
    const other = await pass();
    await writeFile(join(other, "notes.txt"), "bench notes");
    await mkdir(join(other, ".fabdesk/board/accept"), { recursive: true });
    await writeFile(join(other, ".fabdesk/board/accept/index.json"), "[]");
    expect((await readReviewGate(other)).state).toBe("pass");
  });
  test("a record without a design hash (board-only, older) reads as stale", async () => {
    const dir = await project("board-1");
    await mkdir(join(dir, ".fabdesk/board"), { recursive: true });
    await writeFile(join(dir, ".fabdesk/board/review-gate.json"), JSON.stringify({ state: "pass", open: 0, mustFix: 0, boardSha256: sha("board-1") }));
    expect((await readReviewGate(dir)).state).toBe("stale");
  });
});


describe("native measurement state",()=>{
 const error={type:"clearance",severity:"error",items:[{uuid:"old",pos:{x:1,y:2}}]};
 test("current counts, old errors, new identities, and stale design",async()=>{
  const dir=await project(BOARD);
  await runMeasurement(dir,{drc:async()=>({unconnected_items:[],schematic_parity:[],violations:[error]})});
  expect(await readAcceptanceState(dir)).toMatchObject({state:"current",pass:false,kicad:{errors:1},newItems:{errors:0}});
  expect(acceptanceSatisfied(await readAcceptanceState(dir),"no-regression")).toBe(false);
  await runMeasurement(dir,{drc:async()=>({unconnected_items:[],schematic_parity:[],violations:[error,{...error,items:[{uuid:"new",pos:{x:2,y:2}}]}]})});
  expect((await readAcceptanceState(dir)).newItems?.errors).toBe(1);
  await writeFile(join(dir,"board.kicad_sch"),"changed");
  expect((await readAcceptanceState(dir)).state).toBe("stale");
 });
 test("skipped parity cannot verify, requirement files do not change a native measurement",async()=>{
  const dir=await project(BOARD);
  await runMeasurement(dir,{drc:async()=>({unconnected_items:[],schematic_parity:[],violations:[],unconnected_items:[],schematic_parity:[]}),parity:false});
  expect((await readAcceptanceState(dir)).pass).toBe(false);
  await runMeasurement(dir,{drc:async()=>({unconnected_items:[],schematic_parity:[],violations:[],unconnected_items:[],schematic_parity:[]})});
  await mkdir(join(dir,".fabdesk/board/requirements"),{recursive:true});
  await writeFile(join(dir,".fabdesk/board/requirements/acceptance.json"),"{}");
  expect((await readAcceptanceState(dir)).pass).toBe(true);
  expect((await readBoardOverview(dir)).history).toHaveLength(2);
 });
 test("old accept and confirmed records remain readable without confirmation homework",async()=>{
  const dir=await project(BOARD,[{at:"old",sha256:sha(BOARD),summary:{A1:true}}]);
  expect(await readIndex(dir)).toHaveLength(1);
  await onboard(dir);
  await confirmOnboarding(dir,"old decision","owner");
  expect((await readOnboardingCheck(dir))?.confirmed).toBe(true);
  expect((await readBoardOverview(dir)).onboarding).toBeNull();
  expect((await releaseAdvisories(dir)).join(" ")).not.toMatch(/A1|confirm/);
  expect((await readAcceptanceState(dir)).state).toBe("none");
 });
 test("no native evidence is unknown, not passing",async()=>{
  const dir=await project(BOARD);
  expect((await readAcceptanceState(dir)).state).toBe("none");
  expect(await releaseAdvisories(dir)).toEqual([]);
 });
});
