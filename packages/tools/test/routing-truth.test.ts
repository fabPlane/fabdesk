import {test, expect} from "bun:test";
import {mkdtemp, mkdir, readFile, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createRouterRegistry} from "../src/routers/registry";
import * as copper from "../src/candidate-copper";
import {readOperationInputs, layout, parseBoard} from "@fabdesk/board-workflow";
import {reconnectRouters, routerReadinessLine} from "../src/tools/edit-output";
import {routeSummaries} from "../../board-workflow/src/layout/engines";
const {connectCandidate, Connect, pairedConnectPlan, krtConnectOutcome, krtConnectFacts} = copper;

test("bridge-only Freerouting readiness follows connect's bridge", async()=>{
 const home=await mkdtemp(join(tmpdir(),"routing-truth-"));
 const registry=createRouterRegistry({home,env:{}});
 expect(registry.get("freerouting").ready).toBe(false);
 expect(registry.readinessLine!({ok:true,routers:{freerouting:{ok:true}}})).toContain("Freerouting ready (PCB bridge)");
 expect(registry.readinessLine!({ok:false})).not.toContain("Freerouting ready");
});
test("paired connect selects and merges both members from native project inputs, only the requested pair", async()=>{
 const dir=await mkdtemp(join(tmpdir(),"paired-truth-"));
 const pads=["USB_A_DP","USB_A_DN","USB_A2_DP","USB_A2_DN"].map((n,i)=>`(pad "${i}" smd rect (at ${i} 0) (size 1 1) (layers "F.Cu") (net "${n}"))`).join("\n");
 const unchanged=["USB_A2_DP","USB_A2_DN"].map((net,i)=>`(segment (start 0 ${i}) (end 3 ${i}) (width 0.2) (layer "F.Cu") (net "${net}") (uuid "unchanged-${net}"))`).join("");
 const board=`(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (footprint "X" (layer "F.Cu") (at 0 0) (property "Reference" "J1") ${pads}) ${unchanged})`;
 await writeFile(join(dir,"board.kicad_pcb"),board);
 await writeFile(join(dir,"board.kicad_pro"),JSON.stringify({net_settings:{classes:[{name:"Default",track_width:0.2,diff_pair_width:0.2,diff_pair_gap:0.2}]}}));
 const req=await readOperationInputs(dir);
 const selected=pairedConnectPlan(req,Connect.parse({net:"USB_A_DN",paired:true}));
 expect(selected.nets.sort()).toEqual(["USB_A_DN","USB_A_DP"]);
 expect(selected.plan.stages).toHaveLength(1);
 expect(selected.plan.stages[0]!.tool).toBe("route_diff");
 expect(JSON.stringify(selected.plan)).not.toContain("USB_A2");
 const routed=board.slice(0,-1)+selected.nets.map((net,i)=>`(segment (start 0 ${i}) (end 4 ${i}) (width 0.2) (layer "F.Cu") (net "${net}"))`).join("")+")";
 const merged=layout.replaceCopper(board,routed,new Set(selected.nets)).text;
 expect(merged).toContain('(net "USB_A_DP"))');
 expect(merged).toContain('(net "USB_A_DN"))');
 const krt=join(dir,"fake-krt");
 await mkdir(join(krt,"src/plugins"),{recursive:true});
 const commands:string[][]=[];
 const summaries=JSON.parse(await readFile(new URL("./fixtures/krt-pair-summaries.json",import.meta.url),"utf8"));
 const host:layout.LayoutHost={
   tools:{krt,tracemaker:null,kicadCli:null},
   spawn:async(cmd,opts)=>{
     if(cmd.some(s=>s.endsWith("inspect-options.py"))){await writeFile(opts.log,'CONNECT_OPTIONS:{}\n');return {code:0,wallS:0};}
     commands.push(cmd);
     const i=cmd.findIndex(s=>s.endsWith(".py"));
     const before=await readFile(cmd[i+1]!,"utf8");
     const additions=["USB_A_DP","USB_A_DN","USB_A2_DP","USB_A2_DN"].map((net,i)=>`(segment (start 0 ${i}) (end 5 ${i}) (width 0.2) (layer "F.Cu") (net "${net}"))`).join("");
     await writeFile(cmd[i+2]!,before.replace(/\)\s*$/,additions+")"));
     await writeFile(opts.log,`FAB NOTE: detail\nVIA_IN_PAD_JSON: {}\nJSON_SUMMARY: ${JSON.stringify(summaries[1])}\n`);
     return {code:0,wallS:0};
   },
   courtyardDrc:async()=>[],scoreDrc:async()=>({violations:[],unconnected:0,parity:0}),
   memAvailableGiB:async()=>30,diskFreeGiB:async()=>30,
 };
 const ctx={requireProject:()=>({dir}),signal:new AbortController().signal} as import("../src/registry").ToolContext;
 const reply=await connectCandidate(ctx,dir,join(dir,"board.kicad_pcb"),Connect.parse({net:"USB_A_DP",router:"krt",paired:true}),{ws:join(dir,".lastmile"),host,deps:()=>{throw new Error("fill not expected");}});
 expect(commands).toHaveLength(1);
 expect(commands[0]).toContain("USB_A_DP");
 expect(commands[0]).toContain("USB_A_DN");
 expect(commands[0]).not.toContain("USB_A2_DP");
 const saved=parseBoard(await readFile(join(dir,"board.kicad_pcb"),"utf8"));
 expect(saved.segments.map(s=>s.net).sort()).toEqual(["USB_A2_DN","USB_A2_DP","USB_A_DN","USB_A_DP"]);
 expect(await readFile(join(dir,"board.kicad_pcb"),"utf8")).toContain(unchanged);
 expect(reply).toContain("USB_A_DP / USB_A_DN: failed (member incomplete)");
 expect(reply).not.toMatch(/FAB NOTE|VIA_IN_PAD_JSON|JSON_SUMMARY/);
 const runs=await (await import("node:fs/promises")).readdir(join(dir,".lastmile"));
 const result=JSON.parse(await readFile(join(dir,".lastmile",runs.find(n=>n.startsWith("connect-"))!,"route-result.json"),"utf8"));
 expect(result.log_tail.join("\n")).toContain("VIA_IN_PAD_JSON");

});
test("recorded pair summaries describe fallback and incomplete members without log dumps",async()=>{
 const summaries=JSON.parse(await readFile(new URL("./fixtures/krt-pair-summaries.json",import.meta.url),"utf8"));
 const text=krtConnectOutcome("USB_A_DP",[],undefined,summaries.map((s:unknown)=>routeSummaries(`JSON_SUMMARY: ${JSON.stringify(s)}`)));
 expect(text).toContain("USB_A2_DP / USB_A2_DN: routed single-ended");
 expect(text).toContain("USB_A_DP / USB_A_DN: failed (member incomplete)");
 expect(text).toContain("intra-pair delta 5.2883 → 4.6187 mm");
 expect(text).toContain("intra-pair delta before 57.429 mm; after not recorded");
 expect(text).not.toContain("outcome unavailable");
 expect(text).not.toMatch(/JSON_SUMMARY|VIA_IN_PAD|FAB NOTE/);
 expect(krtConnectOutcome("N",[],undefined,[{JSON_SUMMARY:{routed_diff_pairs:["P"],failed_diff_pairs:["Q"]}}])).toContain("P: routed coupled; Q: failed");
});

test("both bridge router readiness and reconnect choices follow the same health check", async()=>{
 const home=await mkdtemp(join(tmpdir(),"bridge-readiness-"));
 const registry=createRouterRegistry({home,env:{},bundled:{krt:{version:"test"},tracemaker:{version:"test"}}});
 for (const status of [undefined, {ok:false,routers:{fab_router:{ok:true},freerouting:{ok:true}}}, {ok:true,routers:{fab_router:{ok:true},freerouting:{ok:false}}}, {ok:true,routers:{fab_router:{ok:true},freerouting:{ok:true}}}]) {
   const ctx={services:{routers:registry,design:{status:async()=>{if (!status) throw Error("bridge down");return status;}}}} as any;
   const line=await routerReadinessLine(ctx);
   const choices=await reconnectRouters(ctx);
   for(const [id,label] of [["fab_router","fab_router"],["freerouting","Freerouting"]]) {
     const ready=choices.includes(id as any);
     expect(line).toContain(`${label} ${ready ? "ready (PCB bridge)" : "unavailable (PCB bridge"}`);
     if (!ready) expect(line).not.toContain(`${label} ready`);
   }
   expect(line).toContain("KRT ready");
   expect(line).toContain("TraceMaker ready");
 }
});

test("paired failure explains suppressed retry even without blockers", async()=>{
 const summaries=JSON.parse(await readFile(new URL("./fixtures/krt-pair-summaries.json",import.meta.url),"utf8"));
 for(const blockers of [[],[{blocked_by:[{net:"OTHER",preexisting:true}]}]]) {
   const summary={...summaries[1],blockers};
   const reply=krtConnectFacts(Connect.parse({net:"USB_A_DP",paired:true}),[{JSON_SUMMARY:summary}]);
   expect(reply).toContain("No paired retry call: movable_nets is supported only for single-net KRT routing; choose a member with paired:false to retry.");
   expect(reply).not.toContain("Retry board_edit:");
   expect(reply.match(/No paired retry call:/g)).toHaveLength(1);
 }
 const coupled=krtConnectOutcome("P",[],undefined,[{JSON_SUMMARY:{routed_diff_pairs:["PAIR"],intra_pair_matching:[{pair:"PAIR",p_net:"P",n_net:"N",delta_mm:0,delta_before_mm:2}]}}]);
 expect(coupled).toContain("P / N: routed coupled (intra-pair delta 2 → 0 mm)");
 const c=Connect.parse({net:"P",paired:true});
 for (const reply of [krtConnectFacts(c,[{exit:1}]), krtConnectFacts(c,[],undefined,undefined,undefined,"stage wrote no board")])
   expect(reply).toContain("No paired retry call:");
 expect(krtConnectFacts(c,[{JSON_SUMMARY:{routed_diff_pairs:["PAIR"]}}])).not.toContain("No paired retry call:");
});
