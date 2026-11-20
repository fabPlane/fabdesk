import {readFile,writeFile} from "node:fs/promises";
import { expect, test } from "bun:test";
import { evaluateSave, saveCheckLine, type SaveBundle, type SaveRuntime } from "../src/save/evaluate";
const bundle: SaveBundle = { pcb: "board.kicad_pcb", files: { "board.kicad_pcb": '(kicad_pcb (version 20260101))', "board.kicad_pro": '{}' } };
const finding = (type: string, id = 0, net = "A") => ({ type, severity: "error", items: [{ uuid: `${id}`, net, description: `Pad ${id} [${net}]`, pos: { x: id, y: 0 } }] });
const run = (before: any, after: any, extra = {}) => {
  let n = 0;
  const runtime: SaveRuntime = { version: "test-native", measure: async () => ({... (n++ === 0 ? before : after),filledBoard:bundle.files[bundle.pcb]!}) };
  return evaluateSave(bundle, bundle, { requestedNets: ["A"], sourceFresh: true, ...extra }, runtime);
};
const drc = (violations: any[] = [], unconnected_items: any[] = []) => ({ violations, unconnected_items });
test("same-class growth and class swaps are new native errors, independent of open gains", async () => {
  expect((await run(drc([finding("clearance")]), drc(Array.from({length:20}, (_,i)=>finding("clearance",i))))).verdict).toBe("not-saveable");
  expect((await run(drc([finding("clearance")]), drc([finding("shorting_items")]))).verdict).toBe("not-saveable");
  expect((await run(drc([finding("clearance"),finding("clearance",1)]), drc([finding("shorting_items")]))).verdict).toBe("not-saveable");
});
test("unchanged valid and advisory pair regression are saveable", async () => {
  expect((await run(drc(),drc())).verdict).toBe("saveable");
  expect((await run(drc(),drc(),{ rules:[{id:"coupling",source:"inferred pair guidance",provenance:"inferred",value:0.6}], measurements:{coupling:{before:0.6,after:0.57,pass:false}} })).verdict).toBe("saveable");
});
test("19 and 20 opens both allow progress without cutoff", async () => {
  for (const count of [19,20]) expect((await run(drc([],Array.from({length:count},(_,i)=>finding("unconnected",i))),drc([],[finding("unconnected")]))).verdict).toBe("saveable-unfinished");
});
test("request opens become durable debt; unrelated opens or growing debt fail", async () => {
  const first = await run(drc(),drc([],[finding("unconnected")]));
  expect(first.verdict).toBe("saveable-unfinished");
  expect((await run(drc(),drc([],[finding("unconnected",0,"B")]))).verdict).toBe("not-saveable");
  expect((await run(drc([],[finding("unconnected")]),drc([],[finding("unconnected"),finding("unconnected",1)]),{previousToFinish:first.toFinish})).verdict).toBe("not-saveable");
  expect((await run(drc([],[finding("unconnected")]),drc(),{previousToFinish:first.toFinish})).verdict).toBe("saveable");
});
test("missing native evidence is unknown; project rules affect the binding", async () => {
  expect((await evaluateSave(bundle,bundle,{requestedNets:[],sourceFresh:true},null)).verdict).toBe("unknown");
  const a = await run(drc(),drc());
  const b = await evaluateSave({...bundle,files:{...bundle.files,"board.kicad_pro":'{"changed":true}'}},bundle,{requestedNets:["A"],sourceFresh:true},{version:"test-native",measure:async()=>drc()});
  expect(a.inputHash).not.toBe(b.inputHash);
});
test("missing arrays never mean zero; uncertain identity never passes", async () => {
  expect((await run({},{})).verdict).toBe("unknown");
  expect((await run(drc([{type:"clearance",severity:"error"}]),drc([{type:"clearance",severity:"error"}]))).verdict).toBe("unknown");
});
import { resolveSaveRules } from "../src/save/provenance";
test("provenance does not promote generated anchors or field presence; exact confirmations bind values", () => {
  const r = resolveSaveRules({requirements:{width:0.2},intent:{constraints:[{kind:"hard",text:"generated"}],decisions:[{id:"D1",by:"owner",decision:"keep connector",source:"board_review intent_decide"}]}},{"requirements/width":{source:"owner request",value:0.2,confirmed:true}});
  expect(r.find(x=>x.id==="requirements/width")?.provenance).toBe("owner-confirmed");
  expect(r.find(x=>x.id==="intent/constraints")?.provenance).not.toBe("owner-confirmed");
  expect(r.find(x=>x.id==="intent/decisions/D1")?.provenance).toBe("unresolved");
  expect(resolveSaveRules({requirements:{width:0.3}},{"requirements/width":{source:"owner request",value:0.2,confirmed:true}})[0]?.provenance).toBe("unresolved");
});
test("same UUID with a changed net is a new error; confirmed unmeasured rules are unknown", async () => {
  expect((await run(drc([finding("clearance",0,"A")]),drc([finding("clearance",0,"B")]))).verdict).toBe("not-saveable");
  expect((await run(drc(),drc(),{rules:[{id:"owner-limit",source:"owner request",provenance:"owner-confirmed",value:0.2}]})).verdict).toBe("unknown");
});
import nativeFixture from "./fixtures/save-stickhub-native.json";
test("native StickHub inherited errors remain visible, including after UUID churn", async () => {
 const churn=structuredClone(nativeFixture);
 for(const f of churn.violations) for(const i of f.items) i.uuid=`churn-${i.uuid}`;
 const e=await run(nativeFixture,churn);
 expect(e.verdict).toBe("saveable-unfinished");
 const rule=e.rules.find(r=>r.id==="no-new-native-errors")!;
 expect((rule.before as unknown[]).length).toBeGreaterThan(0);
 expect(rule.after).toEqual(churn.violations.filter(x=>x.severity==="error"));
});
test("project-warning dangling and explicit excluded findings are not native error gates", async()=>{
 const raw=drc([{...finding("track_dangling"),severity:"warning"},{...finding("clearance"),excluded:true}]);
 expect((await run(drc(),raw)).verdict).toBe("saveable");
 expect((await run(drc(),drc([finding("track_dangling")]))).verdict).toBe("not-saveable");
});

test("recorded intent waiver remains visible without becoming a save constraint",async()=>{
 const rules=resolveSaveRules({intent:{decisions:[{id:"D1",by:"owner",source:"intent_decide",decision:"accept A8"}]}});
 const e=await run(drc(),drc(),{rules});
 expect(e.verdict).toBe("saveable");expect(e.recordedDecisions).toHaveLength(1);expect(e.rules.some(r=>r.id.endsWith("D1"))).toBe(false);expect(e.unresolvedProvenance.some(r=>r.id.endsWith("D1"))).toBe(true);
});
test("indistinguishable duplicates preserve multiplicity without ambiguity",async()=>{
 const f=finding("clearance");
 expect((await run(drc([f,f]),drc([f,f]))).verdict).toBe("saveable");
 expect((await run(drc([f]),drc([f,f]))).verdict).toBe("not-saveable");
});

test("uncertified partitions use labelled per-net counts, including previous debt",async()=>{
 const raw=drc([],[finding("unconnected")]);
 const candidate={...bundle,files:{...bundle.files,[bundle.pcb]:bundle.files[bundle.pcb]+"\n"}};
 const result=await evaluateSave(candidate,bundle,{requestedNets:[],sourceFresh:true},{version:"count-test",measure:async()=>({...raw,filledBoard:bundle.files[bundle.pcb]!})});
 expect(result.verdict).toBe("saveable-unfinished");
 expect(result.rules.find(r=>r.id==="open-connections")?.reason).toContain("by count: A");
 expect(saveCheckLine(result)).toContain("by count");
 expect((await run(raw,raw,{requestedNets:[],previousToFinish:[]})).verdict).toBe("not-saveable");
 expect((await run(drc([],[{type:"unconnected",items:[]}]),drc([],[{type:"unconnected",items:[]}]))).verdict).toBe("unknown");
});

test("missing filled board with native opens remains unknown",async()=>{
 const raw=drc([],[finding("unconnected")]);
 const e=await evaluateSave(bundle,bundle,{requestedNets:[],sourceFresh:true},{version:"no-fill",measure:async()=>raw});
 expect(e.verdict).toBe("unknown");expect(e.rules.find(r=>r.id==="native-evidence")?.reason).toContain("Filled board missing");
});

// This fake runtime materializes a small set of defaults, as a native save does.
// Product code obtains these from KiCad, never from this test table.
const normalizeProject = async (board:string) => {
 const path=board.replace('.kicad_pcb','.kicad_pro'), pro=JSON.parse(await readFile(path,'utf8'));
 pro.board ??= {}; pro.board.design_settings ??= {};
 const ds=pro.board.design_settings;
 ds.rules={min_clearance:0,min_track_width:0.2,...ds.rules};
 ds.rule_severities={hole_aspect_ratio:'error',copper_outside_board:'warning',...ds.rule_severities};
 await writeFile(path,JSON.stringify(pro));
};
test("KiCad project serialization defaults preserve effective DRC policy",async()=>{
 const baseline={...bundle,files:{...bundle.files,"board.kicad_pro":JSON.stringify({board:{design_settings:{rules:{min_clearance:0.1}}}})}};
 const candidate={...baseline,files:{...baseline.files,"board.kicad_pro":JSON.stringify({board:{design_settings:{rules:{min_clearance:0.1},rule_severities:{hole_aspect_ratio:"error",copper_outside_board:"warning"}},idf_export:{units:0}},schematic:{bom_presets:[]}})}};
 const runtime:SaveRuntime={version:"test",normalizeProject,measure:async()=>drc()};
 expect((await evaluateSave(candidate,baseline,{requestedNets:[],sourceFresh:true},runtime)).verdict).toBe("saveable");
 for(const change of [{rule_severities:{hole_aspect_ratio:"ignore"}},{rules:{}},{drc_exclusions:["new"]}]) {
  const changed={...candidate,files:{...candidate.files,"board.kicad_pro":JSON.stringify({board:{design_settings:change}})}};
  expect((await evaluateSave(changed,baseline,{requestedNets:[],sourceFresh:true},runtime)).verdict).toBe("unknown");
 }
});

test("unverifiable native saves name the CLI configuration and upgrade recovery",async()=>{
 for(const message of ['KiCad could not open this newer file format; upgrade to 10.99','kicad-cli cannot run: ENOENT']) {
  const e=await evaluateSave(bundle,bundle,{requestedNets:[],sourceFresh:true},{version:'older',measure:async()=>{throw new Error(message);}});
  expect(e.verdict).toBe('unknown');
  const rule=e.rules.find(r=>r.id==='native-evidence')!;
  expect(rule.reason).toContain(message);
  expect(rule.reason).toContain('Settings → KiCad CLI');
  expect(rule.reason).toContain('upgrade KiCad');
 }
});


test("explicit native rule defaults are equivalent to omitted defaults; custom rule removal refuses",async()=>{
 const runtime:SaveRuntime={version:'test',normalizeProject,measure:async()=>drc()};
 const candidate={...bundle,files:{...bundle.files,'board.kicad_pro':JSON.stringify({board:{design_settings:{rules:{min_clearance:0,min_track_width:0.2}}}})}};
 expect((await evaluateSave(candidate,bundle,{requestedNets:[],sourceFresh:true},runtime)).verdict).toBe('saveable');
 const baseline={...bundle,files:{...bundle.files,'board.kicad_dru':'(version 1) (rule "owner clearance" (constraint clearance (min 0.3)))'}};
 expect((await evaluateSave(bundle,baseline,{requestedNets:[],sourceFresh:true},runtime)).verdict).toBe('unknown');
});

import {exclusionPolicy} from '../src/save/native-policy';
test('a stale exclusion cannot authorize hiding a new finding after a move',()=>{
 const uuid='00000000-0000-4000-8000-000000000001', nil='00000000-0000-0000-0000-000000000000';
 const pcb=(x:number)=>`(kicad_pcb (footprint "X" (layer "F.Cu") (uuid "${uuid}") (at ${x} 0 0) (property "Reference" "U1")))`;
 const pro=(x:number)=>JSON.stringify({board:{design_settings:{drc_exclusions:[[`clearance|${x}|0|${uuid}|${nil}`,'old']]}}});
 const b={pcb:bundle.pcb,files:{[bundle.pcb]:pcb(0),'board.kicad_pro':pro(0)}};
 const a={pcb:bundle.pcb,files:{[bundle.pcb]:pcb(1),'board.kicad_pro':pro(1000000)}};
 const finding={type:'clearance',severity:'error',excluded:true,items:[{uuid}]};
 expect(exclusionPolicy(b,a,{violations:[finding]},{violations:[finding]}).pass).toBe(true);
 expect(exclusionPolicy(b,a,{violations:[]},{violations:[finding]}).pass).toBe(false);
});
