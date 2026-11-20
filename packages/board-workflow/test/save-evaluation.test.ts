import { expect, test } from "bun:test";
import { evaluateSave, saveCheckLine, type SaveBundle, type SaveRuntime } from "../src/save/evaluate";
const bundle: SaveBundle = { pcb: "board.kicad_pcb", files: { "board.kicad_pcb": '(kicad_pcb (version 20260101))', "board.kicad_pro": '{}' } };
const finding = (type: string, id = 0, net = "A") => ({ type, severity: "error", items: [{ uuid: `${id}`, net, description: `Pad ${id} [${net}]`, pos: { x: id, y: 0 } }] });
const run = (before: any, after: any, extra = {}) => {
  let n = 0;
  const runtime: SaveRuntime = { version: "test-native", measure: async () => n++ === 0 ? before : after };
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
 const result=await evaluateSave(candidate,bundle,{requestedNets:[],sourceFresh:true},{version:"count-test",measure:async()=>raw});
 expect(result.verdict).toBe("saveable-unfinished");
 expect(result.rules.find(r=>r.id==="open-connections")?.reason).toContain("by count: A");
 expect(saveCheckLine(result)).toContain("by count");
 expect((await run(raw,raw,{requestedNets:[],previousToFinish:[]})).verdict).toBe("not-saveable");
 expect((await run(drc([],[{type:"unconnected",items:[]}]),drc([],[{type:"unconnected",items:[]}]))).verdict).toBe("unknown");
});
