import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { edit, parseBoard, layout } from "@fabdesk/board-workflow";
import { createRegistry } from "../src";
import { editSummary, editPresentation } from "../src/tools/edit-output";
import { topLevelSpans } from "../../board-workflow/src/sexpr";
const interfBoard = layout.nameCopperNets(
  readFileSync(
    new URL(
      "../../../vendor/fab_pcb/e2e/fixtures/boards/interf_u/interf_u.kicad_pcb",
      import.meta.url,
    ),
    "utf8",
  ),
).text;
const publicBoard = layout.nameCopperNets(
  readFileSync(
    new URL(
      "../../../vendor/fab_pcb/e2e/fixtures/boards/stickhub/StickHub.kicad_pcb",
      import.meta.url,
    ),
    "utf8",
  ),
).text;
for (const [label, before] of [
  [
    "synthetic",
    `(kicad_pcb ${Array.from({ length: 8 }, (_, i) => `(segment (start 0 ${i}) (end 20 ${i}) (width .4) (layer "F.Cu") (net "SIGNAL_${i}"))`).join("")})`,
  ],
  ["public StickHub", publicBoard],
  ["public interf_u", interfBoard],
])
  test(`${label}: complete wire result fits with several measured findings`, () => {
    const nets = [...new Set(parseBoard(before!).segments.map((s) => s.net))].slice(
      0,
      label === "synthetic" ? 8 : Infinity,
    );
    const ledger: any = {
      plan: { id: "compact" },
      impact: {},
      applied: { swaps: [], adds: [], net_changes: [] },
    };
    ledger.scope = edit.recordEditScope(
      before!,
      before!,
      { ...ledger, plan: { id: "compact", also_change: { nets, reason: "repair" } } },
      [],
    );
    let after = before!;
    for (const span of topLevelSpans(before!, "segment").reverse()) {
      const raw = before!.slice(span.start, span.end);
      if (nets.some((n) => raw.includes(`(net "${n}")`)))
        after =
          after.slice(0, span.start) +
          raw.replace(/\(width ([\d.]+)\)/, (_, w) => `(width ${Number(w) / 2})`) +
          after.slice(span.end);
    }
    if (label !== "synthetic")
      after = before!.replace(/\(width ([\d.]+)\)/g, (_, w) => `(width ${Number(w) / 2})`);
    const contract = edit.measureEdit(before!, after, ledger);
    expect(contract.advice!.length).toBeGreaterThan(3);
    if (label === "public StickHub") expect(contract.advice!.length+contract.violations.length).toBe(44);
    if (label === "public interf_u") expect(contract.advice!.length+contract.violations.length).toBe(110);
    const dir = ".fabdesk/board/edits/compact";
    const verdict = edit.editContractMessage(contract, dir + "/.lastmile", {
      candidate: dir,
      planId: "compact",
      record: dir + "/proof.json",
    });
    const full: any = {
      stage: "proof",
      planId: "compact",
      verdict,
      stop: false,
      candidate: { dir, pcb: dir + "/board.kicad_pcb", origin: dir + "/origin.json" },
      proof: { pass: false, contract, figures: { open: 0, drc: {}, a7: 0, a8: 0 } },
    };
    full.opens = Array.from({ length: 30 }, () => ({
      net: nets[0],
      endpoints: [
        { x: 1, y: 2, layers: ["F.Cu"] },
        { x: 3, y: 4, layers: ["B.Cu"] },
      ],
    }));
    full.proof.figures.open = 30;
    const presentation = editPresentation(full, "/project", ".fabdesk/board/replies/full.json");
    const summary = presentation.json;
    const wire = JSON.stringify({
      content: [{ type: "text", text: presentation.proofText }],
      structuredContent: { ...summary, _contract: createRegistry().contract() },
    });
    const previousWire = JSON.stringify({
      content: [{ type: "text", text: presentation.proofText }],
      structuredContent: { ...full, _contract: createRegistry().contract() },
    });
    console.log(
      `${label} findings ${contract.violations.length}, simulated opens 30, complete wire: ${previousWire.length} -> ${wire.length} chars`,
    );
    expect(previousWire.length).toBeGreaterThan(wire.length);
    // KiCad's report is never shortened (30 simulated opens all listed); the options shrink instead
    expect(wire.length).toBeLessThan(10000);
    const capabilities = editPresentation({...full,opens:full.opens.map((o:any)=>({...o,endpoints:o.endpoints.map((e:any)=>({...e,layers:["F.Cu"]}))}))},"/project","record.json",undefined,{routers:[{id:"krt",installsOnFirstUse:true},{id:"freerouting",installsOnFirstUse:true},{id:"tracemaker",installsOnFirstUse:true},"fab_router"],scopeNets:nets,repairWidths:ledger.scope.repair_widths});
    const capabilityWire=JSON.stringify({content:[{type:"text",text:capabilities.proofText}],structuredContent:{...capabilities.json,_contract:createRegistry().contract()}});
    console.log(`${label} all-router wire (same-layer draw, authorized clear): ${capabilityWire.length} chars`);
    expect(capabilities.proofText).not.toContain("Advice:");
    expect(capabilities.proofText).toContain("Draw syntax:");
    expect(capabilityWire.length).toBeLessThan(10000);

    // a proof's structured findings are KiCad's lines, not the edit contract's verdicts
    expect(summary.findings.every((f: any) => f.kind === "kicad")).toBe(true);
    expect(summary.finding_count).toBe(summary.findings.length);
    expect(
      summary.next_calls.every((c) =>
        presentation.proofText.includes(`${c.tool} ${JSON.stringify(c.arguments)}`),
      ),
    ).toBe(true);
    expect(summary).not.toHaveProperty("proof");
    expect(JSON.stringify(summary)).not.toContain(
      "repair copper is narrower than the recorded width",
    );
  });

import { saveEditResult, EDIT_REPLY_LIMIT } from "../src/tools/edit-output";
import { mkdtemp, readdir, mkdir, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanPlan } from "../../board-workflow/src/clean";
test("saved replies retain the newest files by mtime and participate in clean", async () => {
  const dir = await mkdtemp(join(tmpdir(), "compact-retention-"));
  const folder = join(dir, ".fabdesk/board/replies");
  await mkdir(folder, { recursive: true });
  for (let i = 0; i < 55; i++) {
    const file = join(folder, `${100 - i}.json`);
    await writeFile(file, "{}");
    await utimes(file, new Date(i * 1000), new Date(i * 1000));
  }
  const saved = await saveEditResult(dir, { important: "complete evidence" });
  expect(saved.file).not.toBeNull();
  const files = await readdir(folder);
  expect(files).toHaveLength(EDIT_REPLY_LIMIT);
  expect(files).not.toContain("100.json");
  expect(files).toContain("46.json");
  expect(
    (await cleanPlan(dir)).remove.some((r) => r.path.startsWith(".fabdesk/board/replies/")),
  ).toBe(true);
});

test("acceptance-only findings and accepted widths/costs stay visible", () => {
  const r: any = {
    stage: "proof",
    planId: "acceptance",
    verdict: "FAIL A1_connectivity",
    stop: false,
    impact: { parts: {}, nets: {}, review: [] },
    repair: { routeAgain: ["GND"] },
    candidate: {
      dir: "/p/candidate",
      pcb: "/p/candidate/board.kicad_pcb",
      origin: "/p/candidate/origin.json",
    },
    proof: {
      pass: false,
      failing: ["A1_connectivity"],
      figures: { open: 1, drc: {}, a7: 0, a8: 0 },
      contract: {
        pass: true,
        violations: [],
        widening: { nets: ["N"], reason: "repair", cost: { N: { removed: 2, added: 3 } } },
        narrowing: { reason: "reviewed", nets: [{ net: "N", old: 0.4, new: 0.2 }] },
      },
    },
  };
  const s = editPresentation(r, "/p", "result.json", undefined, {scopeNets:["GND"]}).json;
  // a proof's structured result is measurement too: no acceptance verdicts, no accepted-allowance rows
  expect(JSON.stringify(s)).not.toContain("A1_connectivity");
  expect((s as any).accepted).toBeUndefined();
  expect(s.next_calls.some((c) => (c.arguments as any).connect?.net === "GND")).toBe(false);
});

import { lastmileOutput } from "../src/tools/edit-output";
test("last-mile compacts contract evidence and retains validation and adoption output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "compact-action-"));
  const figures: any = {
    open: 0,
    drc: {},
    a7: 0,
    a8: 0,
    pairs_todo: 0,
    keep: { pass: true, violations: [], widening: null },
    keepContext: { planId: "action" },
  };
  const warnings = ["Return-path warning: via changes reference plane"];
  const data = {
    return_path_warnings: warnings,
    summary: { A1_connectivity: true },
    all_pass: true,
    figures,
    paths: [{ p: 1, n: 2 }],
    rows: [{ ref: "J1" }],
    canonicalDrc: { status: "measured" },
    standing: { moved: [] },
  };
  const validated = await lastmileOutput(
    dir,
    "validate",
    dir,
    dir,
    figures,
    JSON.stringify(data),
    data,
  );
  expect(validated.text).toContain(warnings[0]!);
  expect(validated.text).not.toContain('"keep"');
  expect(validated.json).toMatchObject({
    return_path_warnings: warnings,
    paths: data.paths,
    rows: data.rows,
    canonicalDrc: data.canonicalDrc,
    standing: data.standing,
  });
  const actionText =
    "Adopted board.kicad_pcb\nSaved board now: open 0 drc 0\nCopper changed on nets: SIG";
  const adopted = await lastmileOutput(dir, "accept", dir, dir, figures, actionText, data);
  expect(adopted.text).toContain(actionText);
  expect(adopted.json.canonicalDrc).toEqual(data.canonicalDrc);
  expect(adopted.text).not.toContain("PASS edit contract");
});

test("pending impact plans survive later saves and clean",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"pending-impact-"));
 const pending=await saveEditResult(dir,{id:"pending",remove:["C1"]},".plan");
 expect(pending.file).not.toBeNull();
 await utimes(join(dir,pending.file!),new Date(0),new Date(0));
 for(let i=0;i<EDIT_REPLY_LIMIT+1;i++) await saveEditResult(dir,{id:i});
 expect(JSON.parse(await Bun.file(join(dir,pending.file!)).text()).id).toBe("pending");
 const plan=await cleanPlan(dir);expect(plan.remove.some(r=>r.path===pending.file)).toBe(false);
});


test("router options preserve proof findings, fixes, accepted rows and labels", () => {
  const r: any = {
    stage: "proof", planId: "repair", verdict: "FAIL proof", stop: false,
    candidate: {dir: "/p/edit"},
    opens: [{net: "A", endpoints: [{x:1,y:2,layers:["F.Cu"]},{x:3,y:4,layers:["F.Cu"]}]}],
    proof: {pass:false, figures:{open:1,drc:{},a7:0,a8:0}, contract:{pass:false,widening:null,
      narrowing:{reason:"reviewed",nets:[{net:"B",old:.4,new:.3}]}, violations:[
        {kind:"frozen_copper",subject:"FROZ",detail:"1 removed, 1 added"},
        {kind:"width",subject:"A",detail:"0.4 → 0.2 mm; below recorded width",next:{narrower:true}}
      ]}}
  };
  const out = editPresentation(r,"/p","record.json",undefined,{scopeNets:["A"],routers:["krt","freerouting","tracemaker","fab_router"]});
  // a proof presents measurements and options, never the tool's findings, allowance offers or restore instructions
  expect(out.proofText).toContain("Save: board_edit");
  for (const line of ["frozen_copper FROZ", "width A: 0.4", "Restore frozen copper", "Accept measured changes", "accepted_width B:", "FAIL"])
    expect(out.proofText).not.toContain(line);
  expect(JSON.stringify({content:[{type:"text",text:out.proofText}],structuredContent:{...out.json,_contract:createRegistry().contract()}}).length).toBeLessThan(6000);
  r.opens=[]; r.proof.figures.open=0;
  const closed=editPresentation(r,"/p","record.json",undefined,{routers:["fab_router"]});
  expect(closed.json.next_calls.some(c=>(c.arguments as any).connect?.router)).toBe(false);
});

import { reconnectRouters } from "../src/tools/edit-output";
import { createRouterRegistry } from "../src/routers/registry";
test("fresh desktop offers first-use routers and honours opt-out and broken overrides", async () => {
  const home=await mkdtemp(join(tmpdir(),"reconnect-catalog-"));
  let enabled=true;
  const registry=createRouterRegistry({home,env:{},settings:()=>({autoInstallEngines:enabled})});
  const ctx:any={services:{routers:registry}};
  const options=await reconnectRouters(ctx);
  expect(options).toContainEqual({id:"krt",installsOnFirstUse:true});
  const reply=edit.editContractReply({pass:false,violations:[],widening:null},"ws",{candidate:"edit",planId:"repair",routers:options,scopeNets:["A"],opens:[{net:"A",endpoints:[]}]});
  expect(reply.text).toContain("installs on first use");
  expect(reply.text).toContain("Connect krt");
  enabled=false;
  expect(await reconnectRouters(ctx)).toEqual([]);
  const broken=createRouterRegistry({home,env:{FABDESK_KRT_DIR:join(home,"missing")}});
  expect((await reconnectRouters({services:{routers:broken}} as any)).some(r=>typeof r==="string" ? r==="krt" : r.id==="krt")).toBe(false);
});

test("connect router capabilities use bridge health for Freerouting", async () => {
 const home=await mkdtemp(join(tmpdir(),"bridge-router-catalog-"));
 const registry=createRouterRegistry({home,env:{}});
 const ctx:any={services:{routers:registry,design:{status:async()=>({ok:true,routers:{freerouting:{ok:true}}})}}};
 const options=await reconnectRouters(ctx);
 expect(options).toContain("freerouting");
 expect(options).not.toContainEqual({id:"freerouting",installsOnFirstUse:true});
 ctx.services.design.status=async()=>({ok:true,routers:{freerouting:{ok:false}}});
 expect((await reconnectRouters(ctx)).some(r=>(typeof r==="string" ? r : r.id)==="freerouting")).toBe(false);
});

test("shortened proof measures attempts and final envelope and keeps evidence", () => {
 const nets=Array.from({length:8},(_,i)=>`LONG_SIGNAL_NAME_${i}_REPAIR`);
 const r:any={stage:"proof",planId:"budget",verdict:"FAIL proof",stop:false,candidate:{dir:"/p/edit"},
 opens:nets.map(net=>({net,endpoints:[{x:1,y:2,layers:["F.Cu"]},{x:3,y:4,layers:["F.Cu"]}]})),
 repair:{attempts:Array.from({length:8},()=>({action:"fill",engines:["freerouting"],reasons:["routing attempt failed: "+"x".repeat(140)]}))},
 proof:{pass:false,figures:{open:8,drc:{},a7:0,a8:0},contract:{pass:false,widening:null,
 narrowing:{reason:"reviewed",nets:[{net:"B",old:.4,new:.3}]},violations:[
 {kind:"frozen_copper",subject:"FROZ",detail:"1 removed, 1 added"},
 {kind:"width",subject:nets[0],detail:"0.4 → 0.2 mm",next:{narrower:true}}]}}};
 const out=editPresentation(r,"/p","record.json",undefined,{scopeNets:nets,routers:["krt","fab_router","freerouting","tracemaker"]});
 const wire=JSON.stringify({content:[{type:"text",text:out.proofText}],structuredContent:{...out.json,_contract:createRegistry().contract()}});
 expect(out.proofText).toContain("Connect fab_router");
 expect(out.proofText).not.toContain("KRT pair:");
 expect(out.proofText).toContain("fill (freerouting):");
 for(const line of ["frozen_copper FROZ:","Restore frozen copper", "accepted_width B:","Accept measured changes"]) expect(out.proofText).not.toContain(line);
 expect(out.json.next_calls.filter(c=>(c.arguments as any).connect)).toHaveLength(11);
 expect(out.proofText).toContain('"nets":[');
 expect(out.json.next_calls.every(c=>out.proofText.includes(`${c.tool} ${JSON.stringify(c.arguments)}`))).toBe(true);
});

test("shortening sees outer proof summary and contract envelope", () => {
 const r:any={stage:"proof",planId:"outer",verdict:"FAIL",stop:false,candidate:{dir:"/p/edit"},
 opens:[{net:"A",endpoints:[{x:1,y:2,layers:["F.Cu"]},{x:3,y:4,layers:["F.Cu"]}]}],
 proof:{pass:false,figures:{open:1,drc:{},a7:0,a8:0},contract:{pass:false,widening:null,violations:[]}}};
 let measured=false;
 const out=editPresentation(r,"/p","record.json",undefined,{scopeNets:["A"],routers:["krt","fab_router","freerouting"]}, {
   measure:(text:string,json:unknown)=>{measured=true;return JSON.stringify({content:[{type:"text",text:"outer proof summary "+"x".repeat(2800)+text}],structuredContent:{...json as object,_contract:createRegistry().contract()}}).length;}
 });
 expect(measured).toBe(false); // calls and evidence stay identical under an outer budget
 expect(out.proofText).toContain("Connect fab_router");
});

for (const withLedger of [true,false]) test(`last-mile reconnect scope with ledger ${withLedger}`,async()=>{
 const dir=await mkdtemp(join(tmpdir(),"lastmile-scope-"));
 if(withLedger) await writeFile(join(dir,"edit.json"),JSON.stringify({scope:{nets:["P"]},plan:{id:"scope"}}));
 const figures:any={open:2,drc:{},a7:0,a8:0,keep:{pass:false,violations:[],widening:null},keepContext:{planId:"scope"}};
 const out=await lastmileOutput(dir,"status",dir,dir,figures,"Remaining opens",{},[{dir,opens:["FROZEN","P"].map(net=>({net,endpoints:[{x:1,y:2,layers:["F.Cu"]},{x:3,y:4,layers:["F.Cu"]}]}))}],["krt","fab_router","freerouting","tracemaker"]);
 expect(out.text).toContain("FROZEN");
 if(!withLedger) expect(out.text).toContain("No edit ledger");
 expect(out.text).not.toContain("outside this edit");
 // any open net can be connected, cleared or drawn: the proof measures what changed
 const named=(out.json.next_calls as any[]).flatMap(({arguments:a})=>[...(a.connect ? [a.connect.net,...(a.connect.nets??[])] : []),...(a.draw?.clear_nets??[])]);
 if(withLedger) expect(new Set(named)).toEqual(new Set(["FROZEN","P"]));
 else expect(named).toEqual([]);
});

test("public StickHub offers only ledger-authorized reconnect nets",async()=>{
 const nets=[...new Set(parseBoard(publicBoard).segments.map(s=>s.net))].slice(0,2);
 expect(nets).toHaveLength(2);
 for (const ready of [false,true]) {
   const routers=await reconnectRouters({services:{design:{status:async()=>({ok:true,routers:{fab_router:{ok:ready}}})}}} as any);
   const out=edit.editContractReply({pass:false,violations:[],widening:null},"ws",{candidate:"edit",planId:"public",scopeNets:nets,opens:nets.map(net=>({net,endpoints:[]})),routers});
   expect(out.next_calls.some(c=>(c.arguments as any).connect?.router==="fab_router")).toBe(ready);
 }

 const ledger:any={plan:{id:"public",also_change:{nets:[nets[1]],reason:"repair authorized connection"}},impact:{},applied:{swaps:[],adds:[],net_changes:[]}};
 ledger.scope=edit.recordEditScope(publicBoard,publicBoard,ledger,[]);
 const reply=edit.editContractReply({pass:false,violations:[],widening:null},"ws",{candidate:"edit",planId:"public",scopeNets:edit.scopeNets(ledger),routers:["krt","fab_router","freerouting","tracemaker"],opens:nets.map(net=>({net,endpoints:[{x:1,y:2,layers:["F.Cu"]},{x:3,y:4,layers:["F.Cu"]}]}))});
 expect(reply.text).not.toContain("outside this edit");
 expect(reply.next_calls.some(c=>(c.arguments as any).plan?.also_change)).toBe(false);
 const missing=edit.editContractReply({pass:false,violations:[],widening:null},"ws",{candidate:"edit",planId:"public",hasLedger:false,opens:reply.opens});
 expect(missing.text).toContain("No edit ledger");
 expect(missing.next_calls.some(c=>(c.arguments as any).connect || (c.arguments as any).draw)).toBe(false);
 const hidden=edit.editContractReply({pass:false,violations:[],widening:null},"ws",{candidate:"edit",planId:"public",scopeNets:[],opens:reply.opens,includeNextSteps:false});
 expect(hidden.text).not.toContain("also_change");
 const compact=edit.editContractReply({pass:false,violations:[],widening:null},"ws",{candidate:"edit",planId:"public",scopeNets:[],opens:reply.opens,openLimit:1});
 expect(compact.text).toContain(`Open ${nets[0]}:`);
 expect(compact.text).toContain("+1 more open connections");

 for(const {arguments:a} of reply.next_calls as any[]) {
   if(a.connect?.router && a.connect.router!=="krt") expect(nets).toContain(a.connect.net);
 }
});

test("a proof's structured result carries measurements only: no contract verdicts, allowance rows or bench rejection words", () => {
  const r: any = { stage: "proof", planId: "p", verdict: "FAIL edit contract", stop: false, candidate: { dir: "/p/edit" }, opens: [],
    repair: { routeAgain: ["N"], attempts: [{ action: "finish", engines: ["fab_router"], reasons: ["no gain"], message: "fab_router stopped after 3 passes", from: 2, open: 2, applied: false }] },
    proof: { pass: false, failing: ["A1_connectivity", "edit contract"], figures: { open: 2, drc: {}, a7: 0, a8: 0 },
      native_evidence: { before: { violations: [], unconnected_items: [] }, after: { violations: [], unconnected_items: [{ type: "unconnected_items", severity: "error", description: "Missing connection between items", items: [{ description: "Pad 1 [N] of U1", pos: { x: 1, y: 2 } }, { description: "Pad 2 [N] of U2", pos: { x: 3, y: 4 } }] }] }, board_sha256: "x" },
      contract: { pass: false, widening: null, narrowing: { reason: "r", nets: [{ net: "N", old: 0.4, new: 0.2 }] }, violations: [{ kind: "manufacturing", subject: "via_in_pad", detail: 'require manufacturing_rules.via_in_pad {allow:true,basis:"engineering reason"}' }] } },
  };
  const out = editPresentation(r, "/p", "record.json", undefined, { scopeNets: ["N"], routers: ["fab_router"] });
  const wire = JSON.stringify(out.json) + out.proofText;
  for (const word of ["no gain", "manufacturing_rules", "via_in_pad", "A1_connectivity", "accepted_width", "FAIL", "edit contract"]) expect(wire).not.toContain(word);
  expect(out.proofText).toContain("finish (fab_router): fab_router stopped after 3 passes; open 2 → 2; not applied");
  expect(out.proofText).toContain("unconnected_items: Missing connection between items: Pad 1 [N] of U1 @(1, 2) / Pad 2 [N] of U2 @(3, 4)");
  expect((out.json as any).router_attempts[0]).toEqual({ action: "finish", engines: ["fab_router"], message: "fab_router stopped after 3 passes", open_before: 2, open_after: 2, applied: false });
});

test("the candidate's KiCad report uses the project's own rule severities", async () => {
  const { editRunners } = await import("../src/tools/board-edit");
  const { mockServices, contextFactory, tempProject } = await import("./mock-services");
  const project = await tempProject("edit-severity");
  const services = mockServices([project]);
  const seen: any[] = [];
  const runDrc = services.kicad.runDrc;
  services.kicad.runDrc = async (cli, o) => { seen.push(o); return runDrc(cli, o); };
  const ctx = await contextFactory(services, project)({ def: createRegistry().get("board_edit")!, projectRef: undefined, signal: new AbortController().signal, progress: () => {} } as never);
  const dir = await mkdtemp(join(tmpdir(), "edit-sev-"));
  await writeFile(join(dir, "board.kicad_pcb"), "(kicad_pcb)");
  await editRunners(ctx, { path: "/mock/kicad-cli", version: "10" }).drc!(dir, "board.kicad_pcb");
  expect(seen[0].severity).toBe("project");
  expect(seen[0].includeDangling).toBeUndefined();
});


test("proof text reports locked copper changes even when checks pass", () => {
  const before = '(kicad_pcb (segment locked (start 1 2) (end 3 2) (width .2) (layer "F.Cu") (net "N") (uuid "locked-track")))';
  const after = before.replace('(width .2)', '(width .3)');
  const result: any = {
    stage: "proof", planId: "locked", verdict: "", stop: false,
    candidate: {dir: ".fabdesk/board/edits/locked", pcb: ".fabdesk/board/edits/locked/board.kicad_pcb"},
    proof: {pass: true, figures: {open: 0}, contract: {violations: [], widening: null}},
    diff: edit.diffBoards(before, after),
  };
  expect(editPresentation(result, "/project", null).proofText).toContain("Locked copper changed: track locked-track [N] on F.Cu @(1, 2)");
});
test('proof presents measured pair width against native class as a fact',async()=>{
 const {pairWidthFacts}=await import('../../board-workflow/src/edit/repair-width');
 const facts=pairWidthFacts({USB_DP:{width:.5,minimum:.3},USB_DN:{width:.5,minimum:.3}},{acceptance:{net_classes:{classes:{USB:{pairs:[['USB_DP','USB_DN']],diff_pair_width:.2}}}}} as never);
 const r={stage:'proof',planId:'pair-width',verdict:'Native evidence',stop:false,candidate:{dir:'candidate',pcb:'candidate/board.kicad_pcb',origin:'candidate/origin.json'},proof:{figures:{open:0,drc:{},a7:0,a8:0},contract:{violations:[],advice:[],widening:null,pair_width_facts:facts}}} as never;
 const shown=editPresentation(r,'/project','result.json').proofText;
 expect(shown).toContain('Pair USB_DP / USB_DN: measured track width 0.5 mm; KiCad class USB diff_pair_width 0.2 mm.');
 expect(shown).not.toContain('FAIL');
});
