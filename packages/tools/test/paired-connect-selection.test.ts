import { afterAll, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connect, connectCandidate, krtConnectOutcome } from "../src/candidate-copper";
const dirs: string[] = [];
afterAll(async () => { for (const dir of dirs) await rm(dir, {recursive:true,force:true}); });
const board = (length: number) => `(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal))
${["LINK_P","LINK_N"].map((net,i)=>`(footprint "X" (layer "F.Cu") (at 0 ${i}) (property "Reference" "J${i}") (pad "1" smd rect (at 0 0) (size .2 .2) (layers "F.Cu") (net "${net}"))) (segment (start 0 ${i}) (end ${i ? 10 : length} ${i}) (width .2) (layer "F.Cu") (net "${net}") (uuid "seg-${i}"))`).join("\n")})`;
for (const variants of [false,true,"plan","equals"] as const) test(`no-move pair connect reaches KRT, variants=${variants}`,async()=>{
 const dir=await mkdtemp(join(tmpdir(),"link-pair-")); dirs.push(dir);
 const pcb=join(dir,"board.kicad_pcb"); await writeFile(pcb,board(10));
 await writeFile(join(dir,"board.kicad_pro"),JSON.stringify({net_settings:{classes:[{name:"Default",diff_pair_width:.2,diff_pair_gap:.2}]}}));
 await writeFile(join(dir,"edit.json"),JSON.stringify({plan:{id:"no-moves"},scope:{nets:[]}}));
 const krt=join(dir,"krt");await mkdir(join(krt,"src/plugins"),{recursive:true});
 const calls:string[][]=[];
 const host:any={tools:{krt,tracemaker:null,kicadCli:null},spawn:async(cmd:string[],opts:any)=>{
  if(cmd.some(s=>s.endsWith("inspect-options.py"))){await writeFile(opts.log,'CONNECT_OPTIONS:{}\n');return {code:0,wallS:0};}
  calls.push(cmd);const i=cmd.findIndex(s=>s.endsWith("/route_diff.py"));expect(i).toBeGreaterThanOrEqual(0);
  await writeFile(cmd[i+2]!,await readFile(cmd[i+1]!,"utf8"));await writeFile(opts.log,'JSON_SUMMARY: {"successful":1,"failed":0}\n');return {code:0,wallS:0};
 },scoreDrc:async(_:string,out:string)=>{await writeFile(out,JSON.stringify({violations:[],unconnected_items:[]}));return {violations:[],unconnected:0,parity:0};},courtyardDrc:async()=>[],memAvailableGiB:async()=>30,diskFreeGiB:async()=>30};
 if (typeof variants === "string") {
  const req=await readOperationInputs(dir);
  await layout.routeKrt(host,{placed:dir,out:join(dir,"out"),stem:"board",req,score:false,plan:{stages:[{name:"named-pair",tool:"route_diff",args:variants === "equals" ? ["--nets=LINK_P"] : ["--nets","LINK_P","LINK_N"]}]}});
 } else await connectCandidate({requireProject:()=>({dir})} as any,dir,pcb,Connect.parse({net:"LINK_P",paired:true,...(variants?{variants:[{router_options:{}}]}:{})}),{host} as any);
 expect(calls).toHaveLength(1);expect(calls[0]).toContain("LINK_P");if(variants!=="equals") expect(calls[0]).toContain("LINK_N");
});
test("skipped KRT stages preserve stage name and recorded reason",()=>{
 expect(krtConnectOutcome("LINK_P",[],undefined,[{name:"connect-pair",tool:"route_diff",skipped:"nothing selected"}])).toContain("connect-pair (route_diff) skipped: nothing selected");
});
import { edit, lastmile, layout, readOperationInputs } from "@fabdesk/board-workflow";
test("pair facts retain task start after a save and a new plan",()=>{
 const diff=edit.diffBoards(board(16),board(18));
 const pairs=diff.pair_lengths!.map(p=>({...p,task_start:0}));
 const line=lastmile.pairLengthLines(pairs,false,[]).join("\n");
 expect(line).toContain("before edit → now: length difference 6 → 8 mm");
 expect(line).toContain("task start length difference 0 mm");
 expect(lastmile.pairLengthLines(diff.pair_lengths!,false,[]).join("\n")).not.toContain("task start");
});
import { ensureEditTaskStart, retainTaskCheckpoint, readTaskStartBoard } from "../src/task-checkpoints";
import { addTaskStartFacts } from "../src/task-start-facts";
import { editPresentation, editWireSize } from "../src/tools/edit-output";
test("retained first-edit board survives an intermediate save and a new plan",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"link-task-start-"));dirs.push(dir);
 const project={id:"link-task",dir} as any;
 await writeFile(join(dir,"board.kicad_pcb"),board(10));
 await ensureEditTaskStart(project,null);
 await retainTaskCheckpoint(project,{name:"before save",reason:"test save",role:"checkpoint"},null);
 await writeFile(join(dir,"board.kicad_pcb"),board(16));
 await ensureEditTaskStart(project,null);
 const candidate=join(dir,"new-plan");await mkdir(join(candidate,"before"),{recursive:true});
 await writeFile(join(candidate,"before/board.kicad_pcb"),board(16));
 const result:any={stage:"proof",planId:"new-plan",impact:{board:join(dir,"board.kicad_pcb")},candidate:{dir:candidate,pcb:join(candidate,"board.kicad_pcb")},diff:edit.diffBoards(board(16),board(18)),proof:{contract:{violations:[],widening:null},figures:{open:0,drc:{}}}};
 const without=editPresentation(result,dir,"record.json");
 await addTaskStartFacts(project,result);
 expect(result.diff.pair_lengths[0].task_start).toBe(0);
 expect(result.diff.task_start_copper_mm.LINK_P).toBe(10);
 const withStart=editPresentation(result,dir,"record.json");
 expect(withStart.proofText).toContain("task start length difference 0 mm");
 expect(withStart.proofText).toContain("task start 10 mm");
 expect(editWireSize(withStart.proofText,withStart.json)-editWireSize(without.proofText,without.json)).toBeLessThan(160);
 result.diff=edit.diffBoards(board(10),board(18));
 await writeFile(join(candidate,"before/board.kicad_pcb"),board(10));
 await addTaskStartFacts(project,result);
 expect(result.diff.pair_lengths[0]).not.toHaveProperty("task_start");
 await rm(join(dir,".fabdesk"),{recursive:true,force:true});
 expect(await readTaskStartBoard(project,"board.kicad_pcb")).toBeNull();
 await retainTaskCheckpoint(project,{name:"old save",reason:"not a baseline",role:"checkpoint"},null);
 await ensureEditTaskStart(project,null);
 expect(await readTaskStartBoard(project,"board.kicad_pcb")).toBeNull();
});

test("router skip without JSON summary reports its log's own words",()=>{
 const tail=["KRT s1-connect-pair.log (last 2 lines):","  Skipping 2 already-routed net(s): Already fully connected","  All nets are already fully connected - nothing to route!"];
 const line=krtConnectOutcome("LINK_P",tail,undefined,[{name:"connect-pair",tool:"route_diff",exit:0}]);
 expect(line).toContain("s1-connect-pair.log");expect(line).toContain("All nets are already fully connected - nothing to route!");
 expect(krtConnectOutcome("LINK_P",[])).toContain("no stages recorded");
});
