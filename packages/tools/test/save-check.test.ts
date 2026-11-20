import { expect,test } from "bun:test";
import { mkdtemp,mkdir,readFile,writeFile,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { edit } from "@fabdesk/board-workflow";
import { saveBoardPoint } from "../src/board-history";
import type { ProjectHandle } from "../src/registry";
import { reportSaveCheck,storeSaveCheck } from "../src/save-check";
import type { ToolContext } from "../src/registry";
test("edit and router adapters share an evaluation; native refill only modifies private copies; debt is durable",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"save-adapters-"));
 try {
  const text='(kicad_pcb (version 20260101))';
  await writeFile(join(dir,"board.kicad_pcb"),text);
  await writeFile(join(dir,"board.kicad_pro"),'{}');
  const origin=await edit.designFileHashes(dir);
  const candidates=[join(dir,".fabdesk/board/edits/plain"),join(dir,".fabdesk/board/lastmile/plain")];
  for(const d of candidates){await mkdir(d,{recursive:true});await writeFile(join(d,"board.kicad_pcb"),text);await writeFile(join(d,"origin.json"),JSON.stringify({project:dir,files:origin}));}
  const ctx={requireProject:()=>({dir}),services:{kicad:{resolveCli:async()=>({path:"test",version:"native-test"}),runDrc:async(_:unknown,o:any)=>{
   expect(o.board.startsWith(dir)).toBe(false);
   expect(o.severity).toBe("project");
   await writeFile(o.board,'(kicad_pcb normalized)');
   await writeFile(o.outFile,JSON.stringify({source:o.board,date:new Date().toISOString(),violations:[],unconnected_items:[]}));
   return {violations:[],unconnected:[],schematicParity:[],counts:{errors:0,warnings:0,unconnected:0}};
  }}}} as unknown as ToolContext;
  const a=await reportSaveCheck(ctx,join(candidates[0]!,"board.kicad_pcb"),"board.kicad_pcb");
  const b=await reportSaveCheck(ctx,join(candidates[1]!,"board.kicad_pcb"),"board.kicad_pcb",origin);
  expect(a).toEqual(b);expect(a.verdict).toBe("saveable");
  expect(await readFile(join(candidates[0]!,"board.kicad_pcb"),"utf8")).toBe(text);
  expect(await readFile(join(dir,"board.kicad_pcb"),"utf8")).toBe(text);
  const file=await storeSaveCheck(ctx,a);expect(JSON.parse(await readFile(join(dir,file),"utf8"))).toEqual(a);
  const changed={...a,inputHash:"another-policy",verdict:"saveable-unfinished" as const,unfinishedCount:1};
  await storeSaveCheck(ctx,changed);
  expect(JSON.parse(await readFile(join(dir,file),"utf8"))).toEqual(a); // old receipt remains immutable
  const point=await saveBoardPoint({dir} as ProjectHandle,"board.kicad_pcb","Save status",file,{verdict:a.verdict,unfinishedCount:a.unfinishedCount});
  const saved=JSON.parse(await readFile(join(dir,".fabdesk/board-history",`${point.ref.slice(6)}.json`),"utf8"));
  expect(saved.saveCheck).toBe(file);expect(saved.saveStatus).toEqual({verdict:"saveable",unfinishedCount:0});
 }finally{await rm(dir,{recursive:true,force:true});}
});
test("report is read-only, reuses native evidence, invalidates project rules, and propagates cancel",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"save-cache-"));
 try {
  await writeFile(join(dir,"board.kicad_pcb"),'(kicad_pcb (version 20260101))');
  await writeFile(join(dir,"board.kicad_pro"),'{}');
  let calls=0;const controller=new AbortController();
  const ctx={signal:controller.signal,requireProject:()=>({dir}),services:{kicad:{resolveCli:async()=>({path:"test",version:"cache-test"}),runDrc:async(_:unknown,o:any)=>{
   calls++;await writeFile(o.outFile,JSON.stringify({violations:[],unconnected_items:[]}));return {violations:[],unconnected:[],schematicParity:[],counts:{errors:0,warnings:0,unconnected:0}};
  }}}} as unknown as ToolContext;
  const origin=await edit.designFileHashes(dir);
  expect((await reportSaveCheck(ctx,join(dir,"board.kicad_pcb"),"board.kicad_pcb",origin)).verdict).toBe("saveable");
  await reportSaveCheck(ctx,join(dir,"board.kicad_pcb"),"board.kicad_pcb",origin);expect(calls).toBe(1);
  expect(await readFile(join(dir,"save-check.json"),"utf8").catch(()=>null)).toBeNull();
  await writeFile(join(dir,"board.kicad_pro"),'{"changed":true}');
  await reportSaveCheck(ctx,join(dir,"board.kicad_pcb"),"board.kicad_pcb",await edit.designFileHashes(dir));expect(calls).toBe(2);
  await mkdir(join(dir,"parts.pretty"));
  await writeFile(join(dir,"parts.pretty","part.kicad_mod"),"(footprint test)");
  await reportSaveCheck(ctx,join(dir,"board.kicad_pcb"),"board.kicad_pcb",await edit.designFileHashes(dir));expect(calls).toBe(3);
  await writeFile(join(dir,"parts.pretty","part.kicad_mod"),"(footprint changed)");
  await reportSaveCheck(ctx,join(dir,"board.kicad_pcb"),"board.kicad_pcb",await edit.designFileHashes(dir));expect(calls).toBe(4);
  controller.abort();await expect(reportSaveCheck(ctx,join(dir,"board.kicad_pcb"),"board.kicad_pcb",origin)).rejects.toThrow();
 }finally{await rm(dir,{recursive:true,force:true});}
});
test("cancel during native save measurement stops preflight before adoption",async()=>{
 const {adoptionPreflight}=await import("../src/board-adopt");
 const dir=await mkdtemp(join(tmpdir(),"save-cancel-"));
 try {
  await writeFile(join(dir,"board.kicad_pcb"),'(kicad_pcb (version 20260101))');
  const controller=new AbortController();let adopts=0,runs=0;
  const ctx={signal:controller.signal,requireProject:()=>({dir}),services:{boardAdopt:{adopt:async()=>{adopts++;}},kicad:{resolveCli:async()=>({path:"test",version:"cancel-test"}),runDrc:async()=>{
   runs++;controller.abort(new DOMException("cancelled during save check","AbortError"));throw controller.signal.reason;
  }}}} as unknown as ToolContext;
  await expect(adoptionPreflight(ctx,{candidate:join(dir,"board.kicad_pcb"),board:"board.kicad_pcb",reason:"cancel test"})).rejects.toThrow("cancelled during save check");
  expect(runs).toBe(1);expect(adopts).toBe(0);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test("native evidence keys include DRC options and nested project library files",async()=>{
 const {nativeSaveKey,SAVE_DRC_PROFILE}=await import("../src/save-native-cache");
 const dir=await mkdtemp(join(tmpdir(),"save-key-"));
 try {
  await mkdir(join(dir,"boards"));const board=join(dir,"boards","board.kicad_pcb");
  await writeFile(board,"(kicad_pcb)");
  const cli={path:"test",version:"10.99"};
  const key=await nativeSaveKey(cli,board,SAVE_DRC_PROFILE,dir);
  expect(await nativeSaveKey(cli,board,{...SAVE_DRC_PROFILE,parity:true},dir)).not.toBe(key);
  expect(await nativeSaveKey(cli,board,{...SAVE_DRC_PROFILE,allSeverities:true},dir)).not.toBe(key);
  expect(await nativeSaveKey(cli,board,{...SAVE_DRC_PROFILE,saveBoard:false},dir)).not.toBe(key);
  await writeFile(join(dir,"fp-lib-table"),"(fp_lib_table)");
  expect(await nativeSaveKey(cli,board,SAVE_DRC_PROFILE,dir)).not.toBe(key);
 }finally{await rm(dir,{recursive:true,force:true});}
});
