import { test, expect } from "bun:test";
import { manualCopper, drawCopper, Draw } from "../src/candidate-copper";
import { parseBoard, edit } from "@fabdesk/board-workflow";
import { createRegistry } from "../src";
import { z } from "zod/v4";
const board = '(kicad_pcb (version 20260616) (layers (0 "F.Cu" signal) (2 "B.Cu" signal)) (segment (start 0 0) (end 1 0) (width 0.2) (layer "F.Cu") (net "N") (uuid "a")))';
test("ported manual writer validates geometry and names", () => {
 const track = { net:"N", layer:"F.Cu", points:[[1,0],[2,0]], width:0.2 };
 for (const t of [{...track,net:"X"},{...track,layer:"In1.Cu"},{...track,points:[[1,0],[1,0]]},{...track,width:0}]) expect(()=>manualCopper(board,{tracks:[t]})).toThrow();
 expect(()=>manualCopper(board,{vias:[{net:"N",position:[1,0],layers:["F.Cu","B.Cu"],diameter:0.3,drill:0.4}]})).toThrow();
 expect(drawCopper(board,{deleteIds:["missing"]}).notFound).toEqual(["missing"]);
 expect(drawCopper(board,{deleteIds:["a","a"]}).notFound).toEqual(["a"]);
 const out=manualCopper(board,{tracks:[track],vias:[{net:"N",position:[2,0],layers:["F.Cu","B.Cu"],diameter:0.6,drill:0.3}],deleteIds:["a"]});
 expect(parseBoard(out).segments).toHaveLength(1);
 expect(parseBoard(out).vias).toHaveLength(1);
 expect(edit.copperItems(out).get("N")).toHaveLength(2);
 expect(out).not.toContain('(uuid "a")');
});
test("deletion includes arcs and old unquoted UUIDs; writer retains numeric net format",()=>{
 const old='(kicad_pcb (version 20260101) (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (net 1 "N") (arc (start 0 0) (mid 1 1) (end 2 0) (width 0.2) (layer "F.Cu") (net 1) (tstamp abc)))';
 const out=manualCopper(old,{deleteIds:["abc"],tracks:[{net:"N",layer:"F.Cu",points:[[0,0],[2,0]],width:0.2}]});
 expect(out).not.toContain('(arc '); expect(out).toContain('(net 1)'); expect(edit.copperItems(out).get("N")).toHaveLength(1);
});
test("draw and connect are exposed on board_edit",()=>{
 const schema=z.object(createRegistry().get("board_edit")!.inputSchema as z.ZodRawShape);
 expect(schema.parse({plan:{id:"fix"},mode:"proof",candidate:"candidate",draw:{tracks:[]}})).toHaveProperty("draw");
 expect(schema.parse({plan:{id:"fix"},mode:"proof",candidate:"candidate",connect:{net:"N",width:0.2,layers:["F.Cu"]}})).toHaveProperty("connect");
 expect(Draw.safeParse({tracks:[{net:"N",layer:"F.Cu",points:[[NaN,0],[1,0]],width:0.2}]}).success).toBe(false);
});

test("native endpoints retain exact mm, resolve layers and ignore excluded opens",()=>{
 const raw={unconnected_items:[{items:[{uuid:"a",pos:{x:1.123456,y:0},description:"Track [N]"},{description:"Pad [N]",layer:"B.Cu",pos:{x:4,y:2}}]},{excluded:true,items:[]}]};
 const opens=edit.openConnections(board,raw);
 expect(opens).toHaveLength(1); expect(opens[0]!.net).toBe("N");
 expect(opens[0]!.endpoints[0]).toMatchObject({x:1.123456,y:0,layers:["F.Cu"]});
 expect(opens[0]!.endpoints[1]!.layer).toBe("B.Cu");
});

test("invalid copper input names valid choices and next step",()=>{
 const track={net:"N",layer:"missing",points:[[1,0],[2,0]],width:0.2};
 expect(()=>manualCopper(board,{tracks:[track]})).toThrow(/F.Cu.*B.Cu.*Use/);
 expect(()=>manualCopper(board,{tracks:[{...track,layer:"F.Cu",net:"X"}]})).toThrow(/Known nets: N.*Use/);
 const duplicate=board.replace(/\)\s*$/,'(segment (start 1 0) (end 2 0) (width .2) (layer "F.Cu") (net "N") (uuid "a")))');
 expect(()=>manualCopper(duplicate,{deleteIds:["a"]})).toThrow(/segment.*via.*arc.*Use/);
});
test("draw returns UUIDs for every track segment and via",async()=>{
 const { drawCopper }=await import("../src/candidate-copper");
 const result=drawCopper(board,{tracks:[{net:"N",layer:"F.Cu",points:[[1,0],[2,0],[3,0]],width:0.2}],vias:[{net:"N",position:[3,0],diameter:0.6,drill:0.3,layers:["F.Cu","B.Cu"]}]});
 expect(result.added.map(x=>x.kind)).toEqual(["segment","segment","via"]);
 expect(new Set(result.added.map(x=>x.uuid)).size).toBe(3);
 expect(edit.copperItems(manualCopper(result.text,{deleteIds:result.added.map(x=>x.uuid)}))).toEqual(edit.copperItems(board));
});

 test("clear named nets removes segments, arcs and vias, preserving foreign copper",()=>{
 const foreign='(segment (start 0 4) (end 4 4) (width .4) (layer "F.Cu") (net "FROZEN") (uuid "foreign"))';
 const source=board.replace(/\)\s*$/,foreign+')');
 const result=manualCopper(source,{clear_nets:["N"]} as never);
 expect(result).toContain(foreign);
 expect(edit.copperItems(result).get("N") ?? []).toHaveLength(0);
 expect(source).toContain('(uuid "a")');
 });

test("candidate clear records removed narrow budget, leaves the baseline and frozen net intact",async()=>{
 const fs=await import("node:fs/promises"),{tmpdir}=await import("node:os"),{join}=await import("node:path");
 const dir=await fs.mkdtemp(join(tmpdir(),"clear-candidate-"));
 try {
 const source=board.replace(/\)\s*$/,'(segment (start 1 0) (end 10 0) (width .4) (layer "F.Cu") (net "N")) (via (at 4 0) (size .6) (drill .3) (layers "F.Cu" "B.Cu") (net "N")) (arc (start 0 0) (mid 1 1) (end 2 0) (width .2) (layer "F.Cu") (net "N")) (segment (start 0 4) (end 10 4) (width .4) (layer "F.Cu") (net "FROZEN")))');
 await fs.mkdir(join(dir,"before"));await fs.writeFile(join(dir,"before/board.kicad_pcb"),source);await fs.writeFile(join(dir,"board.kicad_pcb"),source);
 const ledger:any={plan:{id:"clear",also_change:{nets:["N"],reason:"repair"}},applied:{net_changes:[]},impact:{}};ledger.scope=edit.recordEditScope(source,source,ledger,[]);
 await fs.writeFile(join(dir,"edit.json"),JSON.stringify(ledger));
 const {drawCandidate}=await import("../src/candidate-copper");
 await drawCandidate(dir,join(dir,"board.kicad_pcb"),{clear_nets:["N"]});
 const after=await fs.readFile(join(dir,"board.kicad_pcb"),"utf8"),saved=JSON.parse(await fs.readFile(join(dir,"edit.json"),"utf8"));
 expect(edit.copperItems(after).get("N")??[]).toHaveLength(0);
 expect(edit.copperItems(after).get("FROZEN")).toEqual(edit.copperItems(source).get("FROZEN"));
 expect(saved.scope.repair_widths.N.removed_narrow.length).toBeGreaterThan(0);
 expect(saved.copper_clear_history[0].nets).toEqual(["N"]);
 expect(await fs.readFile(join(dir,"before/board.kicad_pcb"),"utf8")).toBe(source);
 // any net can be cleared: the agent decides, the proof measures what changed
 await drawCandidate(dir,join(dir,"board.kicad_pcb"),{clear_nets:["FROZEN"]});
 expect(edit.copperItems(await fs.readFile(join(dir,"board.kicad_pcb"),"utf8")).get("FROZEN")??[]).toHaveLength(0);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test("restore after clear removes the narrow budget the clear recorded; the copper is back",async()=>{
 const fs=await import("node:fs/promises"),{tmpdir}=await import("node:os"),{join}=await import("node:path");
 const dir=await fs.mkdtemp(join(tmpdir(),"restore-candidate-"));
 try {
 const source=board.replace(/\)\s*$/,'(segment (start 1 0) (end 10 0) (width .4) (layer "F.Cu") (net "N")) (via (at 4 0) (size .6) (drill .3) (layers "F.Cu" "B.Cu") (net "N")) (arc (start 0 0) (mid 1 1) (end 2 0) (width .2) (layer "F.Cu") (net "N")))');
 await fs.mkdir(join(dir,"before"));await fs.writeFile(join(dir,"before/board.kicad_pcb"),source);await fs.writeFile(join(dir,"board.kicad_pcb"),source);
 const ledger:any={plan:{id:"restore",also_change:{nets:["N"],reason:"repair"}},applied:{net_changes:[]},impact:{}};ledger.scope=edit.recordEditScope(source,source,ledger,[]);
 await fs.writeFile(join(dir,"edit.json"),JSON.stringify(ledger));
 const {drawCandidate}=await import("../src/candidate-copper");
 await drawCandidate(dir,join(dir,"board.kicad_pcb"),{clear_nets:["N"]});
 expect(JSON.parse(await fs.readFile(join(dir,"edit.json"),"utf8")).scope.repair_widths.N.removed_narrow?.length).toBeGreaterThan(0);
 await drawCandidate(dir,join(dir,"board.kicad_pcb"),{restore_nets:["N"]});
 const saved=JSON.parse(await fs.readFile(join(dir,"edit.json"),"utf8"));
 expect(saved.scope.repair_widths.N.removed_narrow).toBeUndefined();
 expect(edit.copperItems(await fs.readFile(join(dir,"board.kicad_pcb"),"utf8")).get("N")).toEqual(edit.copperItems(source).get("N"));
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test("missing deleteIds are facts and remaining deletes and drawing still apply",()=>{
 const result=drawCopper(board,{deleteIds:["missing","a"],tracks:[{net:"N",layer:"F.Cu",points:[[1,0],[2,0]],width:0.2}]});
 expect(result.notFound).toEqual(["missing"]);
 expect(result.text).not.toContain('(uuid "a")');
 expect(result.added).toHaveLength(1);
 expect(result.text).toContain(result.added[0]!.uuid);
});
