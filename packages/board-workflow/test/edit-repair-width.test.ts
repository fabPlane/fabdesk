import { expect, test } from "bun:test";
import { recordRepairWidths, widthViolations } from "../src/edit/repair-width";
const board = (s: string) => `(kicad_pcb ${s})`;
const track = (w: number, a = 0, b = 10, net = "N") =>
  `(segment (start ${a} 0) (end ${b} 0) (width ${w}) (layer "F.Cu") (net "${net}"))`;
test("removed narrow copper records a budget under the trunk width; new nets have no history", () => {
  expect(
    recordRepairWidths(board(track(0.3) + track(0.5, 10, 40)), board(track(0.5, 10, 40)), [
      "N",
      "NEW",
    ]),
  ).toEqual({ N: { width: 0.5, minimum: 0.3, removed_narrow: [{width:0.3,length:10}] } });
  expect(recordRepairWidths(board(track(0.25)), board(track(0.25)), ["N"])).toEqual({
    N: { width: 0.25, minimum: 0.25 },
  });
});
test("a trunk cannot be replaced at its neck width", () => {
  const before = board(track(0.5) + track(0.2, 10, 10.5));
  const widths = recordRepairWidths(before, board(""), ["N"]);
  expect(widthViolations(before, board(track(0.2)), widths, 0)).toHaveLength(1);
});
test("named narrower exception requires reason", async () => {
  const { parsePlan } = await import("../src/edit/plan");
  expect(() => parsePlan({ id: "x", allow_narrower: true })).toThrow();
  expect(() => parsePlan({ id: "x", allow_narrower: { nets: ["N"], reason: " " } })).toThrow();
});
const pad = `(footprint "x" (at 0 0) (layer "F.Cu") (pad "1" smd rect (at 0 0) (size .4 .4) (layers "F.Cu") (net "N")))`;
test("legal pad neck passes; splitting a long narrow branch does not", () => {
  const before = board(pad + track(0.5, 1, 10) + track(0.2, 0, 1)),
    widths = { N: { width: 0.5, minimum: 0.2 } };
  expect(widthViolations(before, board(pad + track(0.2, 0, 0.4)), widths, 0.5)).toEqual([]);
  expect(
    widthViolations(before, board(pad + track(0.2, 0, 0.4) + track(0.2, 0.4, 0.8)), widths, 0.5),
  ).toHaveLength(1);
  expect(widthViolations(before, board(pad + track(0.1, 0, 0.3)), widths, 0.5)).toHaveLength(1);
});
test("width exception names only the accepted net and reports measured cost", async () => {
  const { checkEditContract } = await import("../src/edit/contract");
  const before = board(track(0.5)),
    now = board(track(0.2));
  const ledger: any = {
    plan: { id: "x", allow_narrower: { nets: ["OTHER"], reason: "approved" } },
    scope: { version: 1, nets: ["N"], repair_widths: { N: { width: 0.5, minimum: 0.2 } } },
    applied: { swaps: [], adds: [], net_changes: [] },
  };
  expect(checkEditContract(before, now, ledger).violations.some((v) => v.kind === "width")).toBe(
    true,
  );
  ledger.plan.allow_narrower.nets = ["N"];
  const result = checkEditContract(before, now, ledger);
  expect(result.violations.some((v) => v.kind === "width")).toBe(false);
  expect(result.narrowing?.nets).toEqual([{ net: "N", old: 0.5, new: 0.2 }]);
});
test("stronger native class and custom minimum win", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises"),
    { tmpdir } = await import("node:os"),
    { join } = await import("node:path");
  const { classWidthFloors } = await import("../src/edit/width-rules"),
    { krtWidthArgs } = await import("../src/edit/width-args");
  const dir = await mkdtemp(join(tmpdir(), "edit-width-rule-"));
  try {
    await writeFile(
      join(dir, "board.kicad_pro"),
      JSON.stringify({ net_settings: { classes: [{ name: "Default", track_width: 0.4 }] } }),
    );
    expect(await classWidthFloors(dir, "board", ["N"])).toEqual({ N: 0.4 });
    await writeFile(
      join(dir, "board.kicad_dru"),
      `(version 1) (rule "min" (condition "A.NetName == 'N'") (constraint track_width (min .6mm)))`,
    );
    const rules = await classWidthFloors(dir, "board", ["N"]);
    expect(rules).toEqual({ N: 0.6 });
    expect(krtWidthArgs([], { N: 0.3 }, rules)).toContain("0.6");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("arc length participates in main width and cannot evade the neck length", () => {
  const arc = `(arc (start 0 0) (mid 5 5) (end 10 0) (width .5) (layer "F.Cu") (net "N"))`;
  expect(recordRepairWidths(board(arc + track(0.2, 0, 12)), board(""), ["N"]).N?.width).toBe(0.5);
  expect(
    widthViolations(
      board(arc + track(0.2, 20, 21)),
      board(pad + arc.replace("width .5", "width .2")),
      { N: { width: 0.5, minimum: 0.2 } },
      1,
    ),
  ).toHaveLength(1);
});
test("outer pad bounds cannot authorize a disconnected neck", () => {
  const large = pad.replace("size .4 .4", "size 4 .2");
  const narrow = `(segment (start 0 1) (end .2 1) (width .2) (layer "F.Cu") (net "N"))`;
  expect(
    widthViolations(board(large), board(large + narrow), { N: { width: 0.5, minimum: 0.2 } }, 1),
  ).toHaveLength(1);
});
test("older edit scopes cannot silently accept new copper without width history", async () => {
  const { checkEditContract } = await import("../src/edit/contract");
  const ledger: any = {
    plan: { id: "old" },
    scope: { version: 1, nets: ["N"] },
    applied: { swaps: [], adds: [], net_changes: [] },
  };
  expect(
    checkEditContract(board(track(0.5)), board(track(0.2)), ledger).violations.some(
      (v) => v.kind === "width",
    ),
  ).toBe(true);
});
test("saved-width predicates compare wildcard and backslash net names literally", async () => {
  const { widthRuleOverlay } = await import("../src/edit/width-args");
  const a = widthRuleOverlay([
    { net: "BUS*?", widthMm: 0.4 },
    { net: "A\\B", widthMm: 0.5 },
    { net: "O'NET", widthMm: 0.6 },
  ]);
  expect(a).toContain("'BUS*?' == A.NetName");
  expect(a).toContain(JSON.stringify("'A\\B' == A.NetName"));
  expect(a).toContain(JSON.stringify("'O\\'NET' == A.NetName"));
});
test("true arc length decides a mode near the tessellated chord sum",()=>{
 const arc='(arc (start 0 0) (mid 5 5) (end 10 0) (width .5) (layer "F.Cu") (net "N"))';
 expect(recordRepairWidths(board(arc+track(0.2,0,15.707)),board(""),["N"]).N?.width).toBe(
    0.5,
  );
});
test("allow_narrower removes only the named router floor",async()=>{
 const {mkdtemp,writeFile,rm}=await import("node:fs/promises"),{tmpdir}=await import("node:os"),{join}=await import("node:path");
 const {readRoutingKeep,adaptRoutingKeep}=await import("../src/edit/routing-keep");const dir=await mkdtemp(join(tmpdir(), "width-exception-"));
 try{await writeFile(join(dir, "edit.json"),JSON.stringify({plan:{allow_narrower:{nets:["N"]}},scope:{repair_widths:{N:{width: 0.5},OTHER:{width: 0.4}}},
      }),
    );expect(adaptRoutingKeep(await readRoutingKeep(dir,"board"),"fab_router",{acceptance:{net_classes:{classes:{}}}} as never).perNet).toEqual([{net:"N",widthMm:0},{net:"OTHER",widthMm:.4}]);}finally{await rm(dir,{recursive:true,force:true});}
});
test("a mainly wide repair still has a finite total neck budget",()=>{
 const now=board(pad+track(0.2,0,2)+track(0.5,2,20));
 expect(widthViolations(board(pad),now,{N:{width: 0.5,minimum: 0.2}},1)).toHaveLength(1);
});
test("the final contract itself rejects unapproved narrowing",async()=>{
 const {checkEditContract}=await import("../src/edit/contract");
 const result=checkEditContract(board(track(0.5)),board(track(0.2)),{plan:{id: "width" },applied:{swaps:[],adds:[],net_changes:[]} as never,impact:{} as never,scope:{version:1,nets:["N"],repair_widths:{N:{width: 0.5,minimum: 0.2}}},
  });
 expect(result.violations.filter((v) =>v.kind=== "width")).toHaveLength(1);
});
test("the explicit router neck setting accepts a 1.6 mm entry at 2 mm, and refuses it at .9 mm",()=>{
 const now=board(pad+track(0.2,0,1.6));
 expect(widthViolations(board(pad),now,{N:{width: 0.5,minimum: 0.2}},2)).toEqual([]);
 expect(widthViolations(board(pad),now,{N:{width: 0.5,minimum: 0.2}}, 0.9)).toHaveLength(1);
});
test("mainly wide compares aggregate lengths above the floor, independent of wider width bins",()=>{
 const via='(via (at 0 0) (size .6) (layers "F.Cu" "B.Cu") (net "N"))';
 const now=board(via+track(0.2,0,4)+track(0.5,4,7)+track(0.6,7,10));
 expect(widthViolations(board(via),now,{N:{width: 0.5,minimum: 0.2}},4)).toEqual([]);
 expect(widthViolations(board(via),board(via+track(0.2, 0.1, 0.5)),{N:{width: 0.5,minimum: 0.2}},
      0.9,
    ),
  ).toEqual([]);
});
