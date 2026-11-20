import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { nameCopperNets } from "../src/layout/text";
import { parseBoard } from "../src/board";
import { checkEditContract, editContractMessage, recordEditScope } from "../src/edit/contract";

const synthetic = `(kicad_pcb ${Array.from({ length: 18 }, (_, i) => `(segment (start 0 ${i}) (end 20 ${i}) (width .4) (layer "F.Cu") (net "SIGNAL_${i}"))`).join("")})`;
const publicBoard = nameCopperNets(
  readFileSync(
    new URL(
      "../../../vendor/fab_pcb/e2e/fixtures/boards/stickhub/StickHub.kicad_pcb",
      import.meta.url,
    ),
    "utf8",
  ),
).text;
for (const [label, before] of [
  ["synthetic", synthetic],
  ["public StickHub", publicBoard],
] as const) {
  test(`${label}: multi-finding proof is compact and keeps full evidence`, () => {
    const ledger: any = {
      plan: { id: "compact" },
      impact: {},
      applied: { swaps: [], adds: [], net_changes: [], before: { A1_connectivity: true } },
    };
    ledger.scope = recordEditScope(before, before, ledger, []);
    ledger.scope.nets = [...new Set(parseBoard(before).segments.map((s) => s.net))];
    // Record actual source widths for all nets, then narrow the routed copy.
    ledger.scope = recordEditScope(
      before,
      before,
      {
        ...ledger,
        plan: { id: "compact", also_change: { nets: ledger.scope.nets, reason: "repair" } },
      },
      [],
    );
    const after = before.replace(/\(width ([\d.]+)\)/g, (_, w) => `(width ${Number(w) / 2})`);
    const result = checkEditContract(before, after, ledger);
    expect(result.advice!.length).toBeGreaterThan(3);
    const full = JSON.stringify(result);
    const message = editContractMessage(result, "edits/compact/.lastmile", {candidate:"edits/compact",planId:"compact",scopeNets:ledger.scope.nets});
    expect(message.length).toBeLessThan(4000);
    expect(message.match(/Next steps/g)?.length ?? 0).toBeLessThanOrEqual(1);
    expect(message).toContain("Advice:");
    expect(message).not.toContain('"allow_narrower"');
    expect(message).toContain("→");
    expect(JSON.stringify(result)).toBe(full);
  });
}

test("one allowance call groups pairs and widths; calls have real context and opens are capped", () => {
  const result = {
    pass: false,
    widening: null,
    violations: [
      {
        kind: "width",
        subject: "POWER",
        detail: "complete width evidence",
        summary: "0.4 → 0.2 mm; below recorded width",
        next: { narrower: true },
      },
      ...["A", "B"].map((n) => ({
        kind: "pair",
        subject: `${n}_P / ${n}_N`,
        detail: "complete pair evidence",
        summary: "skew 1 → 3 mm (max 2 mm, over limit)",
        next: { pair: [`${n}_P`, `${n}_N`] as [string, string], tune: `tighten:^${n}_P$` },
      })),
    ],
  };
  const message = editContractMessage(result, "edit/bench", {
    candidate: 'edit/"quoted"',
    planId: 'plan"id',
    record: "edit/proof.json",
    scopeNets:["POWER"],
    opens: Array.from({ length: 30 }, () => ({
      net: "POWER",
      endpoints: [
        { x: 1, y: 2, layers: ["F.Cu"] },
        { x: 3, y: 4, layers: ["B.Cu"] },
      ],
    })),
  });
  expect(message.match(/Open POWER:/g)).toHaveLength(8);
  expect(message).toContain("22 more open connections");
  expect(message).toContain("(1,2 F.Cu) → (3,4 B.Cu)");
  expect(message).toContain("Full detail: edit/proof.json");
  expect(message).toContain("over limit");
  expect(message).not.toContain("complete pair evidence");
  const line = message.split("\n").find((l) => l.startsWith("Accept measured"))!;
  const call = JSON.parse(line.slice(line.indexOf("{")));
  expect(call.candidate).toBe('edit/"quoted"');
  expect(call.plan.id).toBe('plan"id');
  expect(call.plan.allow_pair_change.pairs).toEqual([
    ["A_P", "A_N"],
    ["B_P", "B_N"],
  ]);
  expect(call.plan.allow_narrower.nets).toEqual(["POWER"]);
  expect(message.match(/Next steps/g)).toHaveLength(1);
  expect(message.match(/"allow_pair_change"/g)).toHaveLength(1);
  expect(message).not.toContain("CANDIDATE_FOLDER");
  expect(message.length).toBeLessThan(4000);
});

test("reconnect names open ends and offers exact general copper calls",()=>{
 const {next_calls,text}=require("../src/edit/reply").editContractReply({pass:false,violations:[],widening:null},"edit/.lastmile",{candidate:"edit",planId:"move",scopeNets:["P"],routers:["krt","freerouting","fab_router","tracemaker"],opens:[{net:"P",endpoints:[{x:1,y:2,layers:["F.Cu"]},{x:3,y:4,layers:["F.Cu"]}]}]});
 expect(text).toContain("Open P:");
 expect(next_calls.some((c:any)=>c.arguments.draw?.clear_nets?.includes("P"))).toBe(true);
 for(const router of ["freerouting","fab_router","tracemaker"]) expect(next_calls.some((c:any)=>c.arguments.connect?.router===router)).toBe(true);
 expect(next_calls.some((c:any)=>c.arguments.draw?.tracks)).toBe(true);
 expect(next_calls.some((c:any)=>c.arguments.action==="view")).toBe(true);
});


for (const check of ["width", "layer", "clear"] as const) test(`reconnect ${check} respects the saved edit`,()=>{
 const {editContractReply}=require("../src/edit/reply");
 const context:any={candidate:"edit",planId:"move",routers:["fab_router"],scopeNets:["P"],repairWidths:{P:{width:.65,minimum:.4}},opens:[
   {net:"P",endpoints:[{x:1,y:2,layers:["F.Cu"]},{x:3,y:4,layers:[check === "layer" ? "B.Cu" : "F.Cu"]}]},
   {net:"FROZEN",endpoints:[{x:5,y:6,layers:["B.Cu"]},{x:7,y:8,layers:["B.Cu"]}]}
 ]};
 const result={pass:false,violations:[],widening:null};
 const reply=editContractReply(result,"ws",context);
 const args=reply.next_calls.map((c:any)=>c.arguments);
 if(check === "width") {
   expect(args.find((a:any)=>a.draw?.tracks).draw.tracks[0].width).toBe(.65);
   expect(reply.text).toContain("Draw (choose layer/width)");
 }
 if(check === "layer") expect(args.some((a:any)=>a.draw?.tracks)).toBe(false);
 if(check === "clear") {
   expect(args.find((a:any)=>a.draw?.clear_nets).draw.clear_nets).toContain("P");
   context.scopeNets=[];
   // clearing is offered for the open nets whatever the edit's scope
   expect(editContractReply(result,"ws",context).next_calls.some((c:any)=>c.arguments.draw?.clear_nets)).toBe(true);
 }
});

for (const scope of [["P"], ["P", "FROZEN"], undefined]) test(`all reconnect calls respect scope ${JSON.stringify(scope)}`, () => {
  const {editContractReply} = require("../src/edit/reply");
  const reply = editContractReply({pass:false,violations:[],widening:null}, "ws", {
    candidate:"edit", planId:"move", routers:["krt","fab_router","freerouting","tracemaker"],
    ...(scope ? {scopeNets:scope} : {}),
    opens:["FROZEN","P"].map(net=>({net,endpoints:[{x:1,y:2,layers:["F.Cu"]},{x:3,y:4,layers:["F.Cu"]}]})),
  });
  for (const {arguments:a} of reply.next_calls as any[]) {
    const named = [...(a.connect ? [a.connect.net,...(a.connect.nets ?? [])] : []), ...(a.draw?.clear_nets ?? []), ...(a.draw?.tracks?.map((t:any)=>t.net) ?? [])];
    // every open net is offered, whatever the edit's scope
    expect(named.every(n=>["FROZEN","P"].includes(n))).toBe(true);
  }
  if (scope?.length === 1) {
    expect(reply.text).not.toContain("outside this edit");
    expect((reply.next_calls as any[]).some(c=>["FROZEN","P"].includes(c.arguments.connect?.net))).toBe(true);
  }
});

const pairFinding = {pass:false,widening:null,violations:[{kind:"pair",subject:"BUS_P / BUS_N",detail:"skew 0 → 2 mm",next:{pair:["BUS_P","BUS_N"] as [string,string]}}]};
test("recovery without supplied scope retains acceptance and general calls only", () => {
  const {editContractReply} = require("../src/edit/reply");
  const reply = editContractReply({...pairFinding,violations:[...pairFinding.violations,{kind:"width",subject:"BUS_P",detail:"0.65 → 0.2 mm",next:{narrower:true}},{kind:"frozen_copper",subject:"FROZEN",detail:"changed"}]},"ws",{candidate:"edit",planId:"pair",routers:["krt","fab_router"],opens:[{net:"BUS_P",endpoints:[]}]});
  expect(reply.text).toContain("Accept measured changes");
  expect(reply.text).not.toContain("No edit ledger");
  expect(reply.text).toContain("Restore frozen copper");
  expect(reply.text).toContain("allow_narrower");
  const args = reply.next_calls.map((c:any)=>c.arguments);
  expect(args.some((a:any)=>a.plan?.allow_pair_change)).toBe(true);
  expect(args.some((a:any)=>a.adopt)).toBe(true);
  expect(args.some((a:any)=>a.action === "finish" || a.actions?.includes("finish"))).toBe(true);
  expect(args.some((a:any)=>a.action === "view")).toBe(true);
  expect(args.some((a:any)=>a.mode === "proof" && Object.keys(a.plan).length === 1 && !a.adopt)).toBe(true);
  expect(args.some((a:any)=>a.connect || a.draw || a.plan?.also_change)).toBe(false);
  expect(reply.text).not.toContain("outside this edit");
  expect(reply.text).not.toContain("Hand route");
});
test("genuinely absent or unreadable ledger reports reapply without scoped calls", () => {
  const {editContractReply} = require("../src/edit/reply");
  for (const context of [{}, {candidate:"edit",planId:"pair",scopeNets:["BUS_P"],routers:["krt","fab_router"],opens:[{net:"BUS_P",endpoints:[]}]}]) {
    const reply = editContractReply({...pairFinding,violations:[...pairFinding.violations,{kind:"scope",subject:"pair",detail:"scope unreadable"}]},"ws",context);
    expect(reply.text).toContain("No edit ledger");
    expect(reply.next_calls.some((c:any)=>c.arguments.connect || c.arguments.draw)).toBe(false);
    if (!context.candidate) expect(reply.next_calls).toEqual([]);
  }
});
