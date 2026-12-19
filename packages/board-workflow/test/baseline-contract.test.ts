import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOnboardRecord } from "../src/onboard";



import { onboard } from "./native-fixture";
import { baselineMissing, readAcceptanceState } from "../src/history";



import { runAcceptance } from "./native-fixture";
import { BOARD, PRO } from "./edit-fixture";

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
