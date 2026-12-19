import { test, expect } from "bun:test";
import { readFile, writeFile, copyFile } from "node:fs/promises";
import { join } from "node:path";
import { parseBoard } from "@fabdesk/board-workflow";
import { tempProject } from "./mock-services";

// A newer bundled CLI can coexist with KiCad 9's Python module, which only has
// VIATYPE_BLIND_BURIED and cannot read the separate blind and buried forms.
const native = Bun.which("kicad-cli") && Bun.spawnSync([
  "/usr/bin/python3", "-c", "from pcbnew import VIATYPE_BLIND, VIATYPE_BURIED",
]).exitCode === 0;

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
