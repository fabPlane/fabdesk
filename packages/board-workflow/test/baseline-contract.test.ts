import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onboard, readOnboardRecord } from "../src/onboard";
import { baselineMissing, runAcceptance, readAcceptanceState } from "../src/history";
import { BOARD, PRO } from "./edit-fixture";

test("onboarding records a relative path and distinguishes a moved nested board from the root board", async () => {
  const dir = await mkdtemp(join(tmpdir(), "baseline-path-"));
  try {
    await mkdir(join(dir, "nested"));
    await writeFile(join(dir, "board.kicad_pcb"), BOARD);
    await writeFile(join(dir, "nested/board.kicad_pcb"), BOARD);
    await onboard(dir, { pcb: "nested/board.kicad_pcb" });
    const record = (await readOnboardRecord(dir))!;
    expect(record.pcb).toBe("nested/board.kicad_pcb");
    record.source = "/old/location/nested/board.kicad_pcb";
    await writeFile(join(dir, ".fabdesk/board/onboard.json"), JSON.stringify(record));
    expect(await baselineMissing(dir, "board.kicad_pcb")).toBe(false);
    expect(await baselineMissing(dir, "nested/board.kicad_pcb")).toBe(true);
    delete record.pcb;
    await writeFile(join(dir, ".fabdesk/board/onboard.json"), JSON.stringify(record));
    expect(await baselineMissing(dir, "board.kicad_pcb")).toBe(true); // old records: basename fallback
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a first measurement after a writer changed the board never becomes the onboarded baseline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "baseline-writer-"));
  try {
    await writeFile(join(dir, "board.kicad_pcb"), BOARD);
    await writeFile(join(dir, "board.kicad_pro"), PRO);
    await onboard(dir);
    await writeFile(join(dir, "board.kicad_pcb"), BOARD + "\n");
    const drc = async () => ({ violations: [], unconnected: 1, parity: 0 });
    const first = await runAcceptance(dir, { drc });
    expect(first.baselineUnavailable ?? "").toContain("no record of the board as onboarded");
    expect(first.baselineUnavailable ?? "").toContain('board_check {"onboard": "refresh"}');
    const second = await runAcceptance(dir, { drc });
    expect(second.baseline).toBeNull();
    expect(second.previous).not.toBeNull();
    expect(await readAcceptanceState(dir)).toMatchObject({ baseline: "unknown", regressions: [] });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("acceptance is published after the record and the final design hash matches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "onboard-order-"));
  try {
    await writeFile(join(dir, "board.kicad_pcb"), BOARD);
    await mkdir(join(dir, ".fabdesk/board/onboard.json"), { recursive: true });
    await expect(onboard(dir)).rejects.toThrow();
    expect(await Bun.file(join(dir, ".fabdesk/board/requirements/acceptance.json")).exists()).toBe(false);
    await rm(join(dir, ".fabdesk/board/onboard.json"), { recursive: true });
    const result = await onboard(dir);
    const { designHash } = await import("../src/files");
    expect(result.record.designHash).toBe((await designHash(dir)).design);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a measurement of another board cannot compare against the onboarded board", async () => {
  const dir = await mkdtemp(join(tmpdir(), "baseline-other-"));
  try {
    await writeFile(join(dir, "board.kicad_pcb"), BOARD);
    await writeFile(join(dir, "other.kicad_pcb"), BOARD);
    await onboard(dir);
    const drc = async () => ({ violations: [], unconnected: 0, parity: 0 });
    await runAcceptance(dir, { drc });
    const other = await runAcceptance(dir, { drc, pcb: "other.kicad_pcb" });
    expect(other.baseline).toBeNull();
    expect(other.baselineUnavailable).toContain("no record of the board as onboarded");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("native measurement uses the first board measurement without onboarding", async()=>{
 const {runMeasurement}=await import("../src/measurement");
 const dir=await mkdtemp(join(tmpdir(),"native-baseline-"));
 const finding=(uuid:string)=>({type:"clearance",severity:"error",items:[{uuid,pos:{x:1,y:1}}]});
 try {
  await writeFile(join(dir,"board.kicad_pcb"),BOARD);
  const first=await runMeasurement(dir,{drc:async()=>({unconnected_items:[],schematic_parity:[],violations:[finding("old")]})});
  expect(first.comparison.errors.present).toHaveLength(1);
  await writeFile(join(dir,"board.kicad_pcb"),BOARD+"\n");
  const after=await runMeasurement(dir,{drc:async()=>({unconnected_items:[],schematic_parity:[],violations:[finding("old"),finding("new")]})});
  expect(after.comparison.errors.present).toHaveLength(1);
  expect(after.comparison.errors.added).toHaveLength(1);
  expect(await Bun.file(join(dir,".fabdesk/board/onboard.json")).exists()).toBe(false);
 } finally {await rm(dir,{recursive:true,force:true});}
});
