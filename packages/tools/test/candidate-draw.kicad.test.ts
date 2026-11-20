import { test, expect } from "bun:test";
import { readFile, writeFile, copyFile, mkdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { edit, parseBoard, parseSexpr, kids, kid, topLevelSpans } from "@fabdesk/board-workflow";
import { onboard } from "../../board-workflow/test/native-fixture";
import { runDrc } from "@fabdesk/kicad";
import { createRegistry } from "../src";
import { contextFactory, mockServices, tempProject } from "./mock-services";

const native = Bun.which("kicad-cli") && Bun.spawnSync(["/usr/bin/python3","-c","import pcbnew"]).exitCode === 0;
async function publicDraw(realConnect = false) {
 const project=await tempProject("public-draw");
 const pcb=join(project.dir,"board.kicad_pcb");
 await copyFile(join(import.meta.dir,"fixtures/candidate-draw/tracks_arcs_vias.kicad_pcb"),pcb);
 const converted=Bun.spawnSync(["/usr/bin/python3","-c","import pcbnew,sys; pcbnew.SaveBoard(sys.argv[1],pcbnew.LoadBoard(sys.argv[1]))",pcb]);
 expect(converted.exitCode).toBe(0);
 const text=await readFile(pcb,"utf8");
 await onboard(project.dir,{name:"QA tracks arcs vias"});
 const services=mockServices([project]);
 services.kicad.resolveCli=async()=>({path:Bun.which("kicad-cli")!,version:"10.0.6"});
 services.kicad.runDrc=runDrc;
 const def=createRegistry().get("board_edit")!;
 // Native DRC outlasts the short global wait used by durable-job unit tests.
 const ctx=await contextFactory(services,project)({def,projectRef:undefined,signal:new AbortController().signal,progress:()=>{},session:{id:"native-draw",durableWaitMs:()=>240000}} as never);
 const evidence=async(r:any)=>JSON.parse(await readFile(join(project.dir,r.json.files.result),"utf8"));
 const run=(a:object)=>(def.handler as (a:any,c:any)=>Promise<any>)({mode:"proof",adopt:false,...a},ctx);
 // Cut the long straight section of McNetty's loop, leaving both arc ends visible.
 const segment=kids(parseSexpr(text),"segment").find(n=>kid(n,"width")?.[1]==="0.5")!;
 const id=String(kid(segment,"uuid")?.[1]);
 const points=[kid(segment,"start")!.slice(1).map(Number),kid(segment,"end")!.slice(1).map(Number)];
 const plan={id:"public-cut",copper:{remove_items:[id]}};
 const applied=await run({mode:"apply",plan});
 expect(applied.json.stage).toBe("apply");
 const candidate=join(project.dir,applied.json.candidate.dir);
 // Keep the explicit cut as the drawing exercise: apply's existing native cleanup may also trim tails.
 const span=topLevelSpans(text,"segment").find(s=>text.slice(s.start,s.end).includes(id))!;
 const directCut=text.slice(0,span.start)+text.slice(span.end);
 await writeFile(join(candidate,"board.kicad_pcb"),directCut);
 const cut=directCut;
 const open=await run({plan,candidate:relative(project.dir,candidate)});
 expect(open.json.opens.length).toBeGreaterThan(0);
 expect(open.text).toMatch(/^unconnected_items: .*\[McNetty\]/m); expect(open.text).toContain("F.Cu");
 await writeFile(join(candidate,"board.kicad_pcb"),cut);
 const draw={tracks:[{net:"McNetty",layer:"F.Cu",points,width:0.5}]};
 const good=await run({plan,candidate:relative(project.dir,candidate),draw});
 console.log("PUBLIC GOOD",good.text);
 expect((await evidence(good)).proof.figures.open).toBe(0); expect(good.text).toMatch(/KiCad DRC of the candidate: \d+ errors, 0 unconnected/);
 expect(await readFile(pcb,"utf8")).toBe(text);
 await writeFile(join(candidate,"board.kicad_pcb"),cut);
 const narrow=await run({plan,candidate:relative(project.dir,candidate),draw:{tracks:[{...draw.tracks[0],width:0.1}]}});
 console.log("PUBLIC NARROW",narrow.text);
 expect(narrow.text).toContain("Copper changed (track length per net): McNetty");
 expect((await evidence(narrow)).proof.contract.violations.some((v:any)=>v.kind==="width")).toBe(false); // native rules can still refuse the narrow trace
 const drawnBytes=await readFile(join(candidate,"board.kicad_pcb"),"utf8");
 const accepted=await run({plan:{id:plan.id,allow_narrower:{nets:["McNetty"],reason:"short repair tradeoff"}},candidate:relative(project.dir,candidate)});
 expect((await evidence(accepted)).proof.contract.violations.some((v:any)=>v.kind==="width")).toBe(false);
 expect(await readFile(join(candidate,"board.kicad_pcb"),"utf8")).toBe(drawnBytes);
 expect(JSON.parse(await readFile(join(candidate,"edit.json"),"utf8")).allowance_history[0].reason).toBe("short repair tradeoff");
 await writeFile(join(candidate,"board.kicad_pcb"),cut);
 if (realConnect) {
   const connected=await run({plan,candidate:relative(project.dir,candidate),connect:{net:"McNetty",width:0.5,layers:["F.Cu"]}});
   console.log("PUBLIC CONNECT",connected.text);
   expect(connected.text).not.toContain("KRT connect failed");
   expect((await evidence(connected)).proof.figures.open).toBe(0);
   return;
 }
 // Deterministic offline path: never install an engine in the public fixture test.
 services.routers={get:()=>({}),executable:()=>null,ensure:async()=>({path:null,why:"KRT unavailable in test sandbox"})} as never;
 const savedKrt=process.env.FABDESK_KRT_DIR;
 delete process.env.FABDESK_KRT_DIR;
 let noKrt;
 try { noKrt=await run({plan,candidate:relative(project.dir,candidate),connect:{net:"McNetty",width:0.5,layers:["F.Cu"]}}); }
 finally { if(savedKrt !== undefined) process.env.FABDESK_KRT_DIR=savedKrt; }
 expect(noKrt.text).toContain("KRT unavailable in test sandbox");
 expect(noKrt.text).toContain("KRT connect failed"); expect(noKrt.text).toContain("draw {tracks"); expect((await evidence(noKrt)).proof).toBeDefined();
}
(native ? test : test.skip)("public KiCad QA: cut, list endpoints, draw, measure narrow repair, and offer connect alternative", ()=>publicDraw(),120000);
(native && process.env.FABDESK_KRT_DIR ? test : test.skip)("public KiCad QA real connect (requires FABDESK_KRT_DIR, kicad-cli and pcbnew)",()=>publicDraw(true),240000);

(native ? test : test.skip)("4-layer public QA vias retain through, blind and buried spans in pcbnew",async()=>{
 const {drawCopper}=await import("../src/candidate-copper");
 const project=await tempProject("four-layer-vias"), pcb=join(project.dir,"board.kicad_pcb");
 await copyFile(join(import.meta.dir,"fixtures/candidate-draw/fill_bad.kicad_pcb"),pcb);
 expect(Bun.spawnSync(["/usr/bin/python3","-c","import pcbnew,sys; pcbnew.SaveBoard(sys.argv[1],pcbnew.LoadBoard(sys.argv[1]))",pcb]).exitCode).toBe(0);
 const text=await readFile(pcb,"utf8"), board=parseBoard(text);
 const net=board.pads.find(p=>p.net)?.net ?? board.segments.find(p=>p.net)?.net;
 expect(net).toBeTruthy();
 const drawing=drawCopper(text,{vias:[["F.Cu","B.Cu"],["F.Cu","In1.Cu"],["In1.Cu","In2.Cu"]].map((layers,i)=>({net:net!,layers,position:[20+i,20],diameter:0.6,drill:0.3}))});
 await writeFile(pcb,drawing.text);
 const read=Bun.spawnSync(["/usr/bin/python3","-c",`import pcbnew,sys,json
b=pcbnew.LoadBoard(sys.argv[1]); ids=set(sys.argv[2:]); out=[]
for v in b.GetTracks():
 if v.m_Uuid.AsString() in ids: out.append({'uuid':v.m_Uuid.AsString(),'type':int(v.GetViaType()),'top':b.GetLayerName(v.TopLayer()),'bottom':b.GetLayerName(v.BottomLayer())})
print(json.dumps({'vias':out,'through':int(pcbnew.VIATYPE_THROUGH),'blind':int(pcbnew.VIATYPE_BLIND),'buried':int(pcbnew.VIATYPE_BURIED)}))
`,pcb,...drawing.added.map(x=>x.uuid)]);
 if(read.exitCode) throw new Error(read.stderr.toString());
 expect(read.exitCode).toBe(0);
 const result=JSON.parse(read.stdout.toString()); console.log("FOUR LAYER READBACK",result);
 for(const [i,span] of [["F.Cu","B.Cu"],["F.Cu","In1.Cu"],["In1.Cu","In2.Cu"]].entries()){
 const via=result.vias.find((v:any)=>v.uuid===drawing.added[i]!.uuid);
 expect(via.type).toBe(i===0?result.through:i===1?result.blind:result.buried);
 expect([via.top,via.bottom]).toEqual(span);
 }
});
