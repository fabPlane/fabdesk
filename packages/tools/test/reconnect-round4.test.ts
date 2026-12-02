import { expect, test } from "bun:test";
import { edit } from "@fabdesk/board-workflow";
import { editPresentation, reconnectRouters } from "../src/tools/edit-output";
const opens = ["GND", "VIN"].map(net => ({net, endpoints:[{x:1,y:2,layers:["F.Cu"]},{x:3,y:4,layers:["F.Cu"]}]}));
const base = {candidate:"edit", planId:"move", routers:["fab_router"], opens};
const contract = {pass:false,violations:[],widening:null};
test("shortening keeps every open when there are few; options shrink instead", () => {
 const r:any={stage:"proof",planId:"move",verdict:"FAIL",stop:false,candidate:{dir:"/p/edit"},opens,proof:{pass:false,figures:{open:2,drc:{},a7:0,a8:0},contract}};
 const out=editPresentation(r,"/p",null,undefined,{scopeNets:["GND","VIN"],routers:["fab_router"]},{measure:()=>7000});
 // the opens are KiCad's unconnected items (in the KiCad report); shortening trims options, never the opens
 expect(out.json.opens).toHaveLength(2);
 expect(out.proofText).not.toContain("more open connections");
});
test("round4: wire below 6000 keeps both opens and net selections", () => {
 const r:any={stage:"proof",planId:"move",verdict:"FAIL",stop:false,candidate:{dir:"/p/edit"},opens,proof:{pass:false,figures:{open:2,drc:{},a7:0,a8:0},contract}};
 const out=editPresentation(r,"/p",null,undefined,{scopeNets:["GND","VIN"],routers:["fab_router"]},{measure:()=>5900});
 expect(out.proofText).toContain('open nets: GND, VIN');
 expect(out.proofText).toContain('"nets":["VIN"]');
});
test("round4: count every hidden row including unknown endpoints", () => {
 const reply=edit.editContractReply(contract,"ws",{...base,scopeNets:[],opens:[{net:"?",endpoints:[]},...opens],openLimit:8});
 expect(reply.text).toContain("+1 more open connections");
});
test("round4: missing ledger gives reapply guidance without calls or placeholders", () => {
 for (const includeNextSteps of [true,false]) {
 const out=edit.editContractReply(contract,"ws",{opens,includeNextSteps});
 expect(out.text).toContain("No edit ledger");
 expect(out.text).toContain("mode apply");
 expect(out.text).not.toContain("also_change");
 expect(out.text).not.toMatch(/CANDIDATE_FOLDER|ORIGINAL_PLAN_ID|outside this edit/);
 expect(out.next_calls).toEqual([]);
 }
});
test("round4: no authorization homework for nets outside the edit; they are offered like any other", () => {
 const out=edit.editContractReply(contract,"ws",{...base,scopeNets:["GND"]});
 expect(out.next_calls.find(c=>(c.arguments as any).plan?.also_change)).toBeUndefined();
 expect(out.next_calls.some(c=>(c.arguments as any).draw)).toBe(false);
 expect(out.text).toContain("open nets: GND, VIN");
 const hidden=edit.editContractReply(contract,"ws",{...base,scopeNets:["GND"],includeNextSteps:false});
 expect(hidden.text).not.toContain("outside this edit");
 expect(hidden.text).not.toContain("also_change");
});
test("round4: both bridge routers require health and synchronous status throws are caught", async () => {
 for (const status of [undefined,()=>{throw new Error("sync offline");},async()=>{throw new Error("offline");},async()=>({ok:false,routers:{fab_router:{ok:true}}}),async()=>({ok:true}),async()=>({ok:true,routers:{fab_router:{ok:false}}})]) {
 expect(await reconnectRouters({services:{...(status ? {design:{status}} : {})}} as any)).toEqual([]);
 }
 expect(await reconnectRouters({services:{design:{status:async()=>({ok:true,routers:{fab_router:{ok:true},freerouting:{ok:true}}})}}} as any)).toEqual(["fab_router","freerouting"]);
});
