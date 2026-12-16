import { expect, test } from "bun:test";
import { lastmile as L, parseBoard } from "../src/index";
const pair = {p:"P",n:"N",class:"USB",w:0.2,gap:0.25,neck_w:0.2,reach:0.5625};
const fixture = (broken=false) => parseBoard(`(kicad_pcb (layers (0 "F.Cu" signal) (2 "B.Cu" signal)) ${["P","N"].map((net,y)=>`
${[["J",0,0],["U",10,0],["D",4,2],["TP",7,0]].map(([ref,x,dy])=>`(footprint "x" (layer "F.Cu") (at ${x} ${y*4+Number(dy)}) (property "Reference" "${ref}${net}") (pad "1" smd circle (at 0 0) (size 0.2 0.2) (layers "F.Cu") (net "${net}")))`).join("\n")}
(segment (start 0 ${y*4}) (end ${broken?6:10} ${y*4}) (width 0.2) (layer "F.Cu") (net "${net}"))
(segment (start 4 ${y*4}) (end 4 ${y*4+2}) (width 0.2) (layer "F.Cu") (net "${net}"))`).join("\n")} )`);
test("four-pad members name terminals and report shunt branch lengths",()=>{
 const rows=L.measurePairPaths(fixture(),[pair],["F.Cu","B.Cu"]);
 for(const m of [rows[0]!.p,rows[0]!.n]) {
  expect("error" in m).toBe(false); if("error" in m)continue;
  expect(m.pads).toEqual([`J${m.net}.1`,`U${m.net}.1`]);
  expect(m.connected_path_mm).toBeCloseTo(10);
  expect(m.branches).toEqual([{pad:`D${m.net}.1`,branch_mm:2},{pad:`TP${m.net}.1`,branch_mm:0}]);
 }
 expect(L.pairPathLines(rows).join("\n")).toContain("JP.1 -> UP.1");
});
test("disconnected copper reports islands",()=>{
 expect(L.pairPathLines(L.measurePairPaths(fixture(true),[pair],["F.Cu","B.Cu"])).join("\n")).toContain("not connected: 3 islands");
});
test("spacing states class dimensions and coupling sampling tolerance",()=>{
 const lines=L.measureLines(L.measurePairs(fixture(),[pair],["F.Cu","B.Cu"]),false).join("\n");
 expect(lines).toContain("0.45 mm centre spacing = net class USB width 0.2 + gap 0.25");
 expect(lines).toContain("<= 0.5625 mm");
 expect(lines).not.toContain("target");
});
test("next actions require scope and never include untouched pairs or a threshold recipe",()=>{
 const m=L.measurePairs(fixture(),[pair,{...pair,p:"OTHER_P",n:"OTHER_N"}],["F.Cu","B.Cu"]);
 expect(L.pairsNext(m)).toEqual([]);
 const next=L.pairsNext(m,["P / N"],"explicit pairs").join("\n");
 expect(next).toContain("bundle:"); expect(next).toContain('"action":"pairs"');
 expect(next).not.toContain("OTHER"); expect(next).not.toContain("pairs-all");expect(next).not.toContain("0.5");
 expect(next).toContain("explicit pairs");
 expect(L.changedPairKeys(fixture(),fixture(),[pair])).toEqual([]);
 expect(L.changedPairKeys(fixture(),fixture(true),[pair])).toEqual(["P / N"]);
});

test("explicit pad paths remain measurable on a partially routed net",()=>{
 const b=fixture(true);
 const m=L.measureNetPath(b,"P",b.copperLayers,["JP.1","DP.1"]);
 expect(m.connected_path_mm).toBeCloseTo(6);
 expect(m.islands).toBe(3);
});

test("scope compares arcs and zones, and ignores reordered or reversed tracks",()=>{
 const text=(extra:string)=>`(kicad_pcb (layers (0 "F.Cu" signal)) (segment (start 0 0) (end 1 0) (width 0.2) (layer "F.Cu") (net "P")) ${extra})`;
 const original=text('');
 expect(L.changedPairKeys(original,original.replace('(start 0 0) (end 1 0)','(start 1 0) (end 0 0)'),[pair])).toEqual([]);
 expect(L.changedPairKeys(original,text('(arc (start 0 0) (mid 1 1) (end 2 0) (width 0.2) (layer "F.Cu") (net "N"))'),[pair])).toEqual(["P / N"]);
 const zone=(x:number)=>`(zone (net "P") (layer "F.Cu") (polygon (pts (xy 0 0) (xy ${x} 0) (xy 0 1))))`;
 expect(L.changedPairKeys(text(zone(1)),text(zone(2)),[pair])).toEqual(["P / N"]);
});

function sharedParts(longBranch = true, missingConnector = false) {
 const b = fixture();
 // Put both members on the same connector/IC/protection footprints.
 for (const p of b.pads) { p.ref = p.ref.slice(0,-1); p.pad = p.net === 'P' ? '1' : '2'; }
 const shunt = b.pads.find(p=>p.net==='N' && p.ref==='D')!;
 if(longBranch) {
  shunt.y = 24;
  b.segments.find(s=>s.net==='N' && s.a[0]===4 && s.b[1]===6)!.b[1]=24;
 }
 if(missingConnector) b.pads.find(p=>p.net==='N' && p.ref==='J')!.ref='OTHER';
 return b;
}
test('a longer partner shunt is measured between the first member terminal parts',()=>{
 const b=sharedParts();
 expect(L.measureNetPath(b,'N',b.copperLayers).pads).toContain('D.2');
 const row=L.measurePairPaths(b,[pair],b.copperLayers)[0]!;
 expect('pads' in row.n && row.n.pads).toEqual(['J.2','U.2']);
 expect(row.mismatch_mm).toBeCloseTo(0);
 expect(L.pairPathLines([row]).join('\n')).toContain('path pad-to-pad mismatch 0.000 mm; segment-sum mismatch 18.000 mm');
});
test('different terminal parts never produce a precise path mismatch',()=>{
 const b=sharedParts(true,true);
 const row=L.measurePairPaths(b,[pair],b.copperLayers)[0]!;
 expect(row.mismatch_mm).toBeNull();
 expect(L.pairPathLines([row]).join('\n')).toContain('not comparable (P: J.1→U.1, N:');
});
test('terminal selection basis is a single legend for many pairs',()=>{
 const b=sharedParts();
 const rows=L.measurePairPaths(b,[pair,pair],b.copperLayers);
 const lines=L.pairPathLines(rows).join('\n');
 expect(lines.match(/longest shortest/g)).toHaveLength(1);
 expect(lines).toContain('N uses pads on the same two footprints as P');
});


test('matching footprint names without connected copper are not comparable',()=>{
 const b=sharedParts(false);
 b.segments=b.segments.filter(s=>s.net!=='N' || s.b[1]!==4);
 const row=L.measurePairPaths(b,[pair],b.copperLayers)[0]!;
 expect(row.comparable).toBe(false);
 expect(row.mismatch_mm).toBeNull();
 const lines=L.pairPathLines([row]).join('\n');
 expect(lines).toContain('not connected:');
 expect(lines).toContain('not comparable (P: J.1→U.1, N: J.2→U.2)');
});

test("explicit endpoints compare different branches even with equal segment sums", () => {
  const terminals = { p: ["JP.1", "UP.1"], n: ["JN.1", "DN.1"] };
  const rows = L.measurePairPaths(fixture(), [{ ...pair, terminals }], ["F.Cu", "B.Cu"]);
  expect(rows[0]?.segment_mismatch_mm).toBe(0);
  expect(rows[0]?.mismatch_mm).toBeCloseTo(4);
  const text = L.pairPathLines(rows).join("\n");
  expect(text).toContain("JN.1 -> DN.1");
  expect(text).toContain("zero barrel length");
  expect(L.measurePairPaths(fixture(true), [{ ...pair, terminals }], ["F.Cu", "B.Cu"])[0]?.mismatch_mm).toBeNull();
  terminals.n[1] = "missing.1";
  const invalid = L.measurePairPaths(fixture(), [{ ...pair, terminals }], ["F.Cu", "B.Cu"]);
  expect(invalid[0]?.mismatch_mm).toBeNull();
  expect(L.pairPathLines(invalid).join("\n")).toContain("not measured");
});

test("a duplicated pad number cannot silently pick one physical endpoint", () => {
  const board = fixture();
  board.pads.push({ ...board.pads[0]! });
  expect(() => L.measureNetPath(board, "P", ["F.Cu", "B.Cu"], ["JP.1", "UP.1"])).toThrow("multiple pads");
});

test("explicit paths do not jump from a long pad to a nearby parallel trace", () => {
  const board = fixture();
  const pin = board.pads.find(p => p.ref === "JP")!;
  pin.r = 0.8;
  board.segments = [
    ...board.segments.filter(s => s.net !== "P"),
    { net: "P", layer: "F.Cu", w: 0.1, a: [0, 0], b: [0, 0.6] },
    { net: "P", layer: "F.Cu", w: 0.1, a: [0, 0.6], b: [10, 0.6] },
    { net: "P", layer: "F.Cu", w: 0.1, a: [10, 0.6], b: [10, 0] },
  ];
  const queries = [{ ...pair, terminals: { p: ["JP.1", "UP.1"], n: ["JN.1", "UN.1"] } }];
  const stack = ["F.Cu", "B.Cu"];
  expect(L.measurePairPaths(board, queries, stack)[0]?.mismatch_mm).toBeCloseTo(1.2);
  expect(L.measurePairPaths(board, queries, stack, new Set(["P"]))[0]?.mismatch_mm).toBeNull();
  pin.x = -0.05;
  expect(L.measurePairPaths(board, queries, stack)[0]?.mismatch_mm).toBeNull();
});

test("a via joins layers but adds no invented barrel delay to planar length", () => {
  const stack = ["F.Cu", "B.Cu"];
  const pcb = `(kicad_pcb (layers (0 "F.Cu" signal) (2 "B.Cu" signal))
    (footprint "a" (layer "F.Cu") (at 0 0) (property "Reference" "J")
      (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "P")))
    (footprint "b" (layer "B.Cu") (at 3 4) (property "Reference" "U")
      (pad "1" smd rect (at 0 0) (size 1 1) (layers "B.Cu") (net "P")))
    (segment (start 0 0) (end 3 0) (width 0.2) (layer "F.Cu") (net "P"))
    (segment (start 3 0) (end 3 4) (width 0.2) (layer "B.Cu") (net "P"))
    (via (at 3 0) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "P"))) `;
  const b = parseBoard(pcb);
  const measure = () => L.measureNetPath(b, "P", stack, ["J.1", "U.1"], true, true);
  expect(measure().connected_path_mm).toBeCloseTo(7);
  const weighted = () => L.measureNetPath(b, "P", stack, ["J.1", "U.1"], true, true, 1.6);
  expect(weighted().connected_path_mm).toBeCloseTo(8.6);
  expect(weighted().via_transitions).toBe(1);
  b.vias.length = 0;
  expect(weighted().connected_path_mm).toBeNull();
  expect(measure().connected_path_mm).toBeNull();
});

test("via cost affects route selection and ignores unused and same-layer vias", () => {
  const board = parseBoard(`(kicad_pcb (layers (0 "F.Cu" signal) (2 "B.Cu" signal))
    ${[0, 10].map(x => `(footprint "a" (layer "F.Cu") (at ${x} 0) (property "Reference" "J${x}")
      (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "P")))
      (via (at ${x} 0) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "P"))
      (segment (start ${x} 0) (end ${x} 1) (width 0.2) (layer "F.Cu") (net "P"))`).join("")}
    (via (at 5 1) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "P"))
    (segment (start 0 1) (end 10 1) (width 0.2) (layer "F.Cu") (net "P"))
    (segment (start 0 0) (end 10 0) (width 0.2) (layer "B.Cu") (net "P")))`);
  const measure = (cost: number) => L.measureNetPath(board, "P", board.copperLayers, ["J0.1", "J10.1"], true, true, cost);
  expect(measure(0).connected_path_mm).toBeCloseTo(10);
  expect(measure(0.5)).toMatchObject({ connected_path_mm: 11, via_transitions: 2 });
  expect(measure(1.6)).toMatchObject({ connected_path_mm: 12, via_transitions: 0 });
});
