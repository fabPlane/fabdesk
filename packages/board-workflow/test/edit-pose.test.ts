import { expect, test } from "bun:test";
import { footprintSpans, pose, setPose } from "../src/edit/text";
import { planMoves } from "../src/edit/move";
import { BOARD } from "./edit-fixture";

for (const side of ["F", "B"]) for (const spelling of ["at", "transform"]) {
  for (const to of [[12, 15, 30], [10, 11, 90], [12, 15, 90]] as Array<[number, number, number]>) {
    test(`${side} ${spelling}: writes ${to}`, () => {
      const b = `(footprint "x" (locked yes) (placed yes) (layer "${side}.Cu")
        (fp_text user "before" (at 99 88 20))
        ${spelling === "at" ? "(at 10 11 30)" : "(transform (translate 10 11) (rotate 30) (scale 1 1))"}
        (fp_text reference "R1" (at 0 1 30))
        (pad "1" smd rect (at 1 2 45) (size 1 2) (layers "${side}.Cu")))`;
      const result = setPose(b, ...to);
      expect(pose(result)).toEqual(to);
      expect(result).toContain(`(at 1 2 ${45 + to[2] - 30})`);
      expect(setPose(b, 10, 11, 390)).toBe(b);
    });
  }
}
test("missing parent pose cannot be mistaken for a child's pose", () => {
  expect(() => setPose('(footprint "x" (pad "1" smd rect (at 1 2)))', 8, 9, 10)).toThrow(/pose/);
});
test("omitted angles and transform rotation", () => {
  for (const p of ["(at 1 2)", "(transform (translate 1 2) (scale 1 1))"]) {
    const b = `(footprint "x" ${p} (property "Reference" "R1" (at 0 1)))`;
    expect(pose(setPose(b, 3, 4, 90))).toEqual([3, 4, 90]);
  }
});
test("no-op neither cuts copper nor claims movement", () => {
  const result = planMoves(BOARD, () => false, [{ ref: "R1", to: [20, 10, 360] }], null, []);
  expect(result.text).toBe(BOARD);
  expect(result.led.moved).toEqual([]);
  expect(result.led.copper_removed).toBe(0);
  expect(result.led.cut_nets).toEqual([]);
});
test("both spellings produce the same moved and carried poses", () => {
  for (const b of [BOARD, BOARD.replace(/\(transform\s+\(translate ([^)]+)\)\s+\(rotate ([^)]+)\)\s+\(scale 1 1\)\s*\)/g, "(at $1 $2)")]) {
    const r = planMoves(b, () => false, [{ ref: "R1", to: [15, 10, 0], carry: ["R2"] }], null, []);
    expect(r.led.moved[0]?.to).toEqual([15, 10, 0]);
    for (const entry of [...r.led.moved, ...r.led.carried]) {
      const s = footprintSpans(r.text).get(entry.ref)!;
      expect(pose(r.text.slice(s.start, s.end))).toEqual(entry.to);
    }
  }
});

test("unlocked child angles keep their flag and unrelated at nodes stay unchanged", () => {
  const b = '(footprint "x" (at 1 2) (property "Reference" "R1" (at 0 0 unlocked)) (model "x" (at 8 9 10)))';
  expect(setPose(b, 3, 4, 90)).toContain('(at 0 0 90 unlocked)');
  expect(setPose(b, 3, 4, 90)).toContain('(model "x" (at 8 9 10))');
});

import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { onboard, runAcceptance } from "../src/index";
import { runEdit } from "../src/edit/pipeline";
import { PRO, SHEET } from "./edit-fixture";
import { moveEntries } from "../src/edit/move-effects";

async function withProject(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "edit-pose-"));
  try {
    await writeFile(join(dir, "board.kicad_pcb"), BOARD);
    await writeFile(join(dir, "board.kicad_pro"), PRO);
    await writeFile(join(dir, "board.kicad_sch"), SHEET);
    await onboard(dir, { name: "pose" });
    await fn(dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
const accept = (dir: string, pcb: string) => runAcceptance(dir, { pcb, drc: async () => ({ violations: [], unconnected: 0, parity: 0 }) });

test("unsupported pose stops before cutting, creating a candidate or running repair", async () => {
  await withProject(async (dir) => {
    const bad = BOARD.replace('(scale 1 1)', '(scale 2 1)');
    await writeFile(join(dir, "board.kicad_pcb"), bad);
    let repairs = 0;
    const r = await runEdit({ projectDir: dir, plan: { id: "bad", move: [{ ref: "J1", to: [8, 5, 0] }] }, runners: { accept, repair: async () => { repairs++; return null; } } });
    expect(r.verdict).toMatch(/FAIL J1:.*scaled footprint/);
    expect(r.candidate).toBeUndefined();
    expect(repairs).toBe(0);
    expect(await readFile(join(dir, "board.kicad_pcb"), "utf8")).toBe(bad);
  });
});

test("near and indirect displacement anchors use final board poses; no implicit anchors", async () => {
  await withProject(async (dir) => {
    const path = join(dir, '.fabdesk/board/requirements/mechanical.json');
    const mechanical = JSON.parse(await readFile(path, 'utf8'));
    mechanical.anchors.push({ reference: 'R2', at: ['20', '14'], rotation: ['0'], layer: 'F.Cu' });
    await writeFile(path, JSON.stringify(mechanical));
    const r = await runEdit({ projectDir: dir, mode: 'apply', plan: { id: 'indirect', move: [{ ref: 'R1', to: [20,14,0] }, {ref:'C3', near:'U1', anchor:true}, {ref:'R2',anchor:true,basis:'owner permits re-seating'}], displace: {radius:6, fixed_allowed:{R2:'owner permits re-seating'}} }, runners: {accept} });
    expect(r.verdict).toBe('PASS apply');
    expect(r.applied!.moves!.displaced.some(m=>m.ref==='R2')).toBe(true);
    const board = await readFile(r.candidate!.pcb, 'utf8');
    expectLedgerPoses(board, [r.applied!.moves]);
    const anchors = JSON.parse(await readFile(join(r.candidate!.dir,'.fabdesk/board/requirements/mechanical.json'),'utf8')).anchors;
    for(const ref of ['R2','C3']) {
      const sp = footprintSpans(board).get(ref)!;
      const p = pose(board.slice(sp.start,sp.end));
      const a = anchors.find((a: {reference:string})=>a.reference===ref);
      expect(a.at.map(Number)).toEqual(p.slice(0,2));
      expect(a.rotation.map(Number)).toEqual([p[2]]);
    }
    expect(anchors.some((a: {reference:string})=>a.reference==='R1')).toBe(false);

  });
});

test("added part landing ledger matches final direct-link placement", async () => {
  await withProject(async (dir) => {
    const r = await runEdit({projectDir:dir, mode:'apply',plan:{id:'landing',add:[{ref:'C9',like:'C1',pins:{'1':'VIN','2':'GND'},near:'U1.1',height_mm:1}],displace:{radius:6}},runners:{accept}});
    expect(r.verdict).toBe('PASS apply');
    const text=await readFile(r.candidate!.pcb,'utf8');
    expectLedgerPoses(text,[r.applied!.landing]);
    expect(moveEntries(r.applied!.landing!).some(m=>m.ref==='C9')).toBe(true);
  });
});

test("writer keeps nanometre coordinates and ledger records read-back precision", () => {
  const target: [number, number, number] = [15.1234567, 10.7654321, 33.3333333333];
  const r = planMoves(BOARD, () => false, [{ref:'R1',to:target,carry:['R2']}], null, []);
  for (const m of moveEntries(r.led)) {
    const sp=footprintSpans(r.text).get(m.ref)!;
    expect(m.to).toEqual(pose(r.text.slice(sp.start,sp.end)));
  }
  expect(r.led.moved[0]!.to).toEqual([15.123457,10.765432,33.33333333]);
});

test("a no-op pose cannot conceal a requested side change", () => {
  expect(() => planMoves(BOARD, () => false, [{ ref: 'R1', to: [20,10,0], side:'B' }], null, [])).toThrow(/side change/);
});

test("rotation does not invent a missing child at", () => {
  expect(setPose('(footprint "x" (at 1 2 30) (pad "1" smd rect (size 1 2)))', 1,2,90)).toContain('(pad "1" smd rect (size 1 2))');
});

test("saved candidate mismatch prevents proof repair and preserves origin", async () => {
  await withProject(async (dir) => {
    const plan={id:'saved',move:[{ref:'C3',to:[50,30,0]}]};
    const first=await runEdit({projectDir:dir,plan,mode:'apply',runners:{accept}});
    expect(first.verdict).toBe('PASS apply');
    const candidate=first.candidate!;
    const origin=await readFile(candidate.origin,'utf8');
    const text=await readFile(candidate.pcb,'utf8');
    await writeFile(candidate.pcb,text.replace('(translate 50.0000 30.0000)','(translate 49 30)'));
    let repairs=0;
    const result=await runEdit({projectDir:dir,plan,mode:'proof',candidate:candidate.dir,runners:{accept,repair:async()=>{repairs++;return null;}}});
    expect(result.verdict).toMatch(/FAIL C3:.*candidate changed after apply/);
    expect(repairs).toBe(0);
    expect(await readFile(candidate.origin,'utf8')).toBe(origin);
  });
});

test("legacy metadata properties remain key/value pairs during rotation", () => {
  const b='(footprint "x" (at 1 2) (property "Sheet file" "sheet.kicad_sch") (fp_text reference "R1" (at 0 1)))';
  expect(setPose(b,1,2,90)).toContain('(property "Sheet file" "sheet.kicad_sch")');
});


test("proof accepts later movement of consequences and still reports their diff", async () => {
  await withProject(async (dir) => {
    const plan={id:'consequences',move:[{ref:'R1',to:[20,14,0],carry:['C1']},{ref:'C3',near:'U1'}],displace:{radius:6}};
    const first=await runEdit({projectDir:dir,plan,mode:'apply',runners:{accept}});
    expect(first.verdict).toBe('PASS apply');
    const candidate=first.candidate!;
    const text=await readFile(candidate.pcb,'utf8');
    const ledger=first.applied!.moves!;
    expect(ledger.carried.length).toBeGreaterThan(0);
    expect(ledger.near.length).toBeGreaterThan(0);
    expect(ledger.displaced.length).toBeGreaterThan(0);
    let changed=text;
    for(const entry of [...ledger.carried,...ledger.near,...ledger.displaced]) {
      const span=footprintSpans(changed).get(entry.ref)!;
      changed=changed.slice(0,span.start)+setPose(changed.slice(span.start,span.end),entry.to[0]+0.0001,entry.to[1],entry.to[2])+changed.slice(span.end);
    }
    await writeFile(candidate.pcb,changed);
    const proof=await runEdit({projectDir:dir,plan,mode:'proof',candidate:candidate.dir,runners:{accept}});
    expect(proof.stage).toBe('proof');
    expect(proof.diff!.moved).toContain('R2');
    expect(await Bun.file(candidate.origin).exists()).toBe(true);
  });
});


test("in-process full repair also cannot shift an explicit destination", async () => {
  await withProject(async (dir) => {
    let repairs=0;
    const result=await runEdit({projectDir:dir,plan:{id:'repair-shift',move:[{ref:'C3',to:[50,30,90]}]},runners:{accept,repair:async ({pcb})=>{
      repairs++;
      await writeFile(pcb,(await readFile(pcb,'utf8')).replace('(translate 50.0000 30.0000)','(translate 49 30)'));
      return {note:'repair ran'};
    }}});
    expect(repairs).toBe(1);
    expect(result.verdict).toMatch(/FAIL C3:.*candidate changed after apply/);
    expect(result.verdict).toContain('repair moved C3');
    expect(result.verdict).toContain('move[0].to: [49, 30, 90]');
    expect(result.verdict).not.toContain('no repair run');
    expect(await Bun.file(result.candidate!.origin).exists()).toBe(true);
  });
});

import { convertTransforms, samePose } from "../src/layout/text";
import { verifyRequestedMovePoses, finalMoveLedgers } from "../src/edit/move-effects";
import { mkdir } from "node:fs/promises";
import { fpT, seg } from "./edit-fixture";

test("small real rotation writes parent and child angles", () => {
  const b = '(footprint "x" (at 1 2 0) (pad "1" smd rect (at 1 0 0)))';
  expect(pose(setPose(b, 1, 2, 0.5))).toEqual([1, 2, 0.5]);
  expect(setPose(b, 1, 2, 0.5)).toContain('(at 1 0 0.5)');
  expect(samePose([1,2,0], [1,2,0.5])).toBe(false);
});
test("new transform rotation precedes scale", () => {
  expect(convertTransforms(setPose('(footprint "x" (transform (translate 1 2) (scale 1 1)))',3,4,90)).converted).toBe(1);
});
test("no-op stays reserved against explicit and make_room moves", () => {
  expect(() => planMoves(BOARD,()=>false,[{ref:'R2',to:[20,14,0]},{ref:'R1',to:[20,14,0]}],{radius:6},[])).toThrow(/overlap/);
  const r=planMoves(BOARD,()=>false,[{ref:'R2',to:[20,14,0]},{ref:'C3',near:[20,14],make_room:true}],{radius:6},[]);
  const sp=footprintSpans(r.text).get('R2')!;
  expect(pose(r.text.slice(sp.start,sp.end))).toEqual([20,14,0]);
});
test("conflicting explicit destinations and carry cannot override intent", () => {
  for(const moves of [
    [{ref:'R1',to:[25,30,0] as [number,number,number]},{ref:'R1',to:[10,30,0] as [number,number,number]}],
    [{ref:'R2',to:[10,30,0] as [number,number,number]},{ref:'R1',to:[25,30,0] as [number,number,number],carry:['R2']}]
  ]) expect(()=>planMoves(BOARD,()=>false,moves,null,[])).toThrow(/R[12].*10, 30, 0.*25, (30|34), 0|R1.*25, 30, 0.*10, 30, 0/);
});
test("proof checks request independently of the consequence ledger", () => {
  const moved=planMoves(BOARD,()=>false,[{ref:'R1',to:[25,30,0]}],null,[]);
  expect(()=>verifyRequestedMovePoses(moved.text,{id:'intent',move:[{ref:'R1',to:[10,30,0]}]})).toThrow(/R1.*10, 30, 0.*25, 30, 0/);
});
test("final landing ledger never adds unrelated moves", () => {
  const earlier=planMoves(BOARD,()=>false,[],null,[]).led;
  const later=planMoves(BOARD,()=>false,[{ref:'R1',to:[25,30,0]}],null,[]).led;
  const result = finalMoveLedgers(BOARD,[earlier,later]).ledgers[0]!;
  expect(moveEntries(result)).toEqual([]);
  expect(result.new_courtyards).toEqual({});
});
for(const kind of ['carry','near','explicit','authorised'] as const) test(`anchor authority: ${kind}`,async()=>{
  await withProject(async dir=>{
    const path=join(dir,'.fabdesk/board/requirements/mechanical.json');
    const mechanical=JSON.parse(await readFile(path,'utf8'));
    const ref=kind==='near'?'C3':'R2';
    const original={reference:ref,at:ref==='C3'?['40','18']:['20','14'],rotation:['0'],layer:'F.Cu',basis:'owner drawing'};
    mechanical.anchors.push(original); await writeFile(path,JSON.stringify(mechanical));
    const move=kind==='near'?[{ref,near:'U1'}]:kind==='explicit'?[{ref,to:[25,30,0] as [number,number,number]}]:[{ref:'R1',to:[25,30,0] as [number,number,number],carry:[ref]},...(kind==='authorised'?[{ref,near:'U1',anchor:true}]:[])];
    const r=await runEdit({projectDir:dir,plan:{id:'authority',move},runners:{accept}});
    const a=JSON.parse(await readFile(join(r.candidate!.dir,'.fabdesk/board/requirements/mechanical.json'),'utf8')).anchors.find((x:any)=>x.reference===ref);
    expect(a.basis).toBe(kind==='authorised'?null:'owner drawing');
    if(kind!=='authorised') {expect(a).toEqual(original);expect(r.proof!.after!.A5_anchors).toBe(false);}
    else expect(a.at).not.toEqual(original.at);
  });
});
for(const outside of [false,true]) test(`swap unchanged pose keeps landing checks: outside=${outside}`,async()=>{
  await withProject(async dir=>{
    const board=BOARD.replace(/\)\s*$/,seg(18,10.9,22,10.9,'GND')+'\n)');
    await writeFile(join(dir,'board.kicad_pcb'),board);
    await mkdir(join(dir,'Parts.pretty'));
    const lib=fpT('R1',20,10,[['1','SIG',-0.5,0],['2','SIG2',0.5,outside?-12:0]],{value:'10k'}).replace(/\(transform[\s\S]*?\(scale 1 1\)\s*\)/,'').replace(/\s*\(net "[^"]*"\)/g,'').replaceAll('(size 0.6 0.6)','(size 0.9 2.4)');
    await writeFile(join(dir,'Parts.pretty/Big.kicad_mod'),lib);
    await writeFile(join(dir,'fp-lib-table'),`(fp_lib_table (lib (name "Parts") (type "KiCad") (uri "${dir}/Parts.pretty")))`);
    const r=await runEdit({projectDir:dir,mode:'apply',plan:{id:'swaplanding',swap:[{ref:'R1',footprint:'Parts:Big',height_mm:1}],...(outside?{}:{move:[{ref:'R1',to:[25,30,0] as [number,number,number]},{ref:'C3',to:[50,35,0] as [number,number,number]}]})},runners:{accept}});
    if(outside) expect(r.verdict).toMatch(/R1: pads outside/);
    else {expect(moveEntries(r.applied!.landing!).map(m=>m.ref)).toEqual(['R1']);expect(moveEntries(r.applied!.landing!)[0]!.to).toEqual([25,30,0]);expect(r.applied!.landing!.cut_nets).toContain('GND');expect(r.repair!.routeAgain).toContain('GND');expect(await readFile(r.candidate!.pcb,'utf8')).not.toContain('(start 18 10.9) (end 22 10.9)');}
  });
});

test("legacy footprint zones require file version and move outline and fill", () => {
  const b='(footprint "x" (at 10 20 0) (zone (name "do not edit (xy 1 2)") (polygon (pts (xy 11 20))) (filled_polygon (layer "F.Cu") (pts (xy 10 21)))))';
  expect(()=>setPose(b,15,23,90)).toThrow(/zone.*version/);
  const moved=setPose(b,15,23,90,20260206);
  expect(moved).toContain('(polygon (pts (xy 15 22)))');
  expect(moved).toContain('(filled_polygon (layer "F.Cu") (pts (xy 16 23)))');
  expect(moved).toContain('(name "do not edit (xy 1 2)")');
  expect(setPose(b,15,23,90,20260616)).toContain('(polygon (pts (xy 11 20)))');
});
test("A5 accepts circular angular rounding after a native precision save",async()=>{
  await withProject(async dir=>{
    const path=join(dir,'.fabdesk/board/requirements/mechanical.json');
    const m=JSON.parse(await readFile(path,'utf8'));
    m.anchors.push({reference:'R1',at:['20','10'],rotation:['0.000000001'],layer:'F.Cu'});
    await writeFile(path,JSON.stringify(m));
    expect((await accept(dir,'board.kicad_pcb')).result.results.A5_anchors!["pass"]).toBe(true);
  });
});

import { spyOn } from 'bun:test';
import * as fsPromises from 'node:fs/promises';
import * as linkModule from '../src/edit/link';
test('saved candidate is independently checked before repair',async()=>{
  await withProject(async dir=>{
    const write=fsPromises.writeFile;
    const spy=spyOn(fsPromises,'writeFile').mockImplementation(async (...args: Parameters<typeof write>)=>{
      if(String(args[0]).endsWith('.kicad_pcb') && typeof args[1]==='string') args[1]=args[1].replace('(translate 50.0000 30.0000)','(translate 49 30)');
      return write(...args);
    });
    let repairs=0;
    try {
      const r=await runEdit({projectDir:dir,mode:'apply',plan:{id:'write-corruption',move:[{ref:'C3',to:[50,30,0]}]},runners:{accept,repair:async()=>{repairs++;return null;}}});
      expect(r.verdict).toMatch(/FAIL C3:.*plan wanted.*50, 30, 0.*board now has.*49, 30, 0/);
      expect(r.candidate).toBeUndefined();expect(repairs).toBe(0);
    } finally {spy.mockRestore();}
  });
});
test('anchor stores board rounding rather than unrepresentable requested coordinates',async()=>{
  await withProject(async dir=>{
    const r=await runEdit({projectDir:dir,mode:'apply',plan:{id:'round-anchor',move:[{ref:'R1',to:[25.1234567,30,33.333333333],anchor:true}]},runners:{accept}});
    const anchors=JSON.parse(await readFile(join(r.candidate!.dir,'.fabdesk/board/requirements/mechanical.json'),'utf8')).anchors;
    expect(anchors.find((a:any)=>a.reference==='R1').at).toEqual(['25.123457','30']);
    expect(anchors.find((a:any)=>a.reference==='R1').rotation).toEqual(['33.33333333']);
  });
});
test('direct link retry retargets the earlier landing',async()=>{
  await withProject(async dir=>{
    const link=linkModule.directLink;let calls=0;
    const spy=spyOn(linkModule,'directLink').mockImplementation((...args)=>{
      if(calls++===0)return {text:args[0],log:{from:'C9.?',to:args[2],skipped:'injected blocked first landing'}};
      return link(...args);
    });
    try {
      const r=await runEdit({projectDir:dir,mode:'apply',plan:{id:'retry-link',add:[{ref:'C9',like:'C1',pins:{'1':'VIN','2':'GND'},near:'U1.1',height_mm:1}],displace:{radius:6}},runners:{accept}});
      expect(r.verdict).toBe('PASS apply');
      const log=r.applied!.adds[0]!.link!;
      expect('placed' in log).toBe(true);
      if('placed' in log)expect(moveEntries(r.applied!.landing!).find(m=>m.ref==='C9')!.to).toEqual(log.placed!);
    } finally {spy.mockRestore();}
  });
});
test('conflicts name both destinations before overlap checks',()=>{
  expect(()=>planMoves(BOARD,()=>false,[{ref:'R2',to:[25,26,0]},{ref:'R1',to:[25,26,0],carry:['R2']}],null,[])).toThrow(/R2.*25, 26, 0.*25, 30, 0/);
});
test('near cannot override an explicit destination on the same part',()=>{
  expect(()=>planMoves(BOARD,()=>false,[{ref:'R2',to:[10,30,0]},{ref:'C3',near:[45,30],carry:['R2']}],null,[])).toThrow(/R2.*10, 30, 0.*planned/);
});
test('a no-op block in a mixed plan leaves its internal copper untouched',()=>{
  const plain=planMoves(BOARD,()=>false,[{ref:'C3',to:[50,30,0]}],null,[]);
  const mixed=planMoves(BOARD,()=>false,[{ref:'R1',to:[20,10,0],carry:['R2']},{ref:'C3',to:[50,30,0]}],null,[]);
  expect(mixed.text).toBe(plain.text);
  expect(mixed.led).toEqual(plain.led);
});
test('explicit no-op preserves an existing anchor and creates none without anchor true',async()=>{
  await withProject(async dir=>{
    const path=join(dir,'.fabdesk/board/requirements/mechanical.json');const m=JSON.parse(await readFile(path,'utf8'));
    m.anchors.push({reference:'R1',at:['19','10'],rotation:['0'],layer:'F.Cu',basis:'old drawing'});await writeFile(path,JSON.stringify(m));
    const r=await runEdit({projectDir:dir,mode:'apply',plan:{id:'stay-anchor',accept_before:{A5_anchors:'owner corrects the old anchor using this explicit pose'},move:[{ref:'R1',to:[20,10,0]},{ref:'R2',to:[20,14,0]}]},runners:{accept}});
    expect(r.verdict).toBe('PASS apply');
    const anchors=JSON.parse(await readFile(join(r.candidate!.dir,'.fabdesk/board/requirements/mechanical.json'),'utf8')).anchors;
    expect(anchors.find((a:any)=>a.reference==='R1')).toEqual({reference:'R1',at:['19','10'],rotation:['0'],layer:'F.Cu',basis:'old drawing'});
    expect(anchors.some((a:any)=>a.reference==='R2')).toBe(false);
  });
});
test('legacy zone forms that cannot be transformed are refused',()=>{
  for(const geometry of ['(polygon (pts (xy 1e999 2)))','(polygon (pts (xy bad 2)))','(polygon (pts (arc (start 1 2) (mid 2 3) (end 3 4))))','(property (hatch_position (xy 1 2)))'])
    expect(()=>setPose(`(footprint "x" (at 1 2 0) (zone ${geometry}))`,3,4,90,20260206)).toThrow(/unsupported.*zone/);
});

import * as layoutText from '../src/layout/text';
test('preview read-back refuses a writer that drops the destination before copper work',()=>{
  const spy=spyOn(layoutText,'setPose').mockImplementation(body=>body);
  try {expect(()=>planMoves(BOARD,()=>false,[{ref:'R1',to:[25,30,0]}],null,[])).toThrow(/R1:.*not written.*no copper cut/);}
  finally {spy.mockRestore();}
});

import { gatherParts, pinParts } from '../src/layout/floorplan';
import { transferPoses } from '../src/layout/text';
import { seatParts } from '../src/lastmile/nudge';

const zoneGeometry = '(zone (polygon (pts (xy 21 10))) (filled_polygon (layer "F.Cu") (pts (xy 20 11))) (fill_segments (layer "F.Cu") (pts (xy 20 12) (xy 21 12))))';
function withZone() {
  const sp = footprintSpans(BOARD).get('R1')!;
  return BOARD.slice(0, sp.end - 1) + zoneGeometry + BOARD.slice(sp.end - 1);
}
for (const version of [20260206, 20260616]) test(`zone fills use board coordinates in ${version}`, () => {
  const b = `(footprint "x" (at 20 10 0) ${zoneGeometry})`;
  const moved = setPose(b, 25, 30, 90, version);
  expect(moved).toContain('(filled_polygon (layer "F.Cu") (pts (xy 26 30)))');
  expect(moved).toContain('(fill_segments (layer "F.Cu") (pts (xy 27 30) (xy 27 29))))');
  expect(moved).toContain(version < 20260616 ? '(polygon (pts (xy 25 29)))' : '(polygon (pts (xy 21 10)))');
});
for (const caller of ['planMoves', 'transferPoses', 'gatherParts', 'pinParts', 'nudge'] as const) test(`${caller} supplies board version for zone movement`, () => {
  const b = withZone().replace(/\(version \d+\)/, '(version 20260206)');
  const to: [number, number, number] = [15, 30, 0];
  const placed = pinParts(BOARD, { R1: to });
  const t = caller === 'planMoves' ? planMoves(b, () => false, [{ref:'R1',to}], null, []).text
    : caller === 'transferPoses' ? transferPoses(b, placed, ['R1']).text
    : caller === 'gatherParts' ? gatherParts(b, ['R1'], [15,30,15,30])
    : caller === 'pinParts' ? pinParts(b, {R1:to})
    : seatParts(b, {moves:[{ref:'R1',near:[15,30],radius:1}]}, {fixed:()=>false,pairs:[],ground:'GND'}).text;
  expect(t).toContain('(polygon (pts (xy 16 30)))');
  expect(t).toContain('(fill_segments (layer "F.Cu") (pts (xy 15 32) (xy 16 32))))');
});
test('gather preserves toolkit four decimal rounding', () => {
  const t = gatherParts(BOARD, ['R1'], [10.12345,10.12345,10.12345,10.12345]);
  const sp = footprintSpans(t).get('R1')!;
  expect(pose(t.slice(sp.start,sp.end))).toEqual([10.1235,10.1235,0]);
});
for (const reverse of [false,true]) for (const near of [false,true]) test(`carry conflict checked in either order (${reverse}, near ${near})`, () => {
  const moves: import('../src/edit/move').PlacementSpec[] = [near ? {ref:'C3',near:[45,30],carry:['R2']} : {ref:'R1',to:[25,30,0],carry:['R2']}, {ref:'R2',to:[10,30,0]}];
  expect(()=>planMoves(BOARD,()=>false,reverse?moves.reverse():moves,null,[])).toThrow(/R2.*conflict/);
});
for (const reverse of [false,true]) test(`equal explicit and carried destinations recorded (${reverse})`, () => {
  const moves: import('../src/edit/move').PlacementSpec[] = [{ref:'R1',to:[25,30,0],carry:['R2']},{ref:'R2',to:[25,34,0]}];
  const r = planMoves(BOARD,()=>false,reverse?moves.reverse():moves,null,[]);
  expect(r.led.carried).toContainEqual(expect.objectContaining({ref:'R2',with:'R1',to:[25,34,0]}));
});
for (const reverse of [false,true]) for (const automatic of [['R1'], ['R1','R2']]) test(`carry_auto excludes separately placed parts (${reverse}, ${automatic})`, () => {
  const moves: import('../src/edit/move').PlacementSpec[] = [{ref:'R1',to:[25,30,0],carry_auto:automatic},{ref:'R2',to:[10,30,0]}];
  const r = planMoves(BOARD,()=>false,reverse?moves.reverse():moves,null,[]);
  expect(r.led.carried.some(m=>m.ref==='R2')).toBe(false);
  expect(r.led.carry_auto?.R1).not.toContain('R2');
});
for (const basis of [undefined,'part approval']) test(`anchor authority priority, supplied basis ${basis}`, async()=> {
  await withProject(async dir=>{
    const path=join(dir,'.fabdesk/board/requirements/mechanical.json');
    const m=JSON.parse(await readFile(path,'utf8'));
    m.anchors.push({reference:'C3',at:['40','18'],rotation:['0'],layer:'F.Cu',basis:'old drawing'});
    await writeFile(path,JSON.stringify(m));
    const r=await runEdit({projectDir:dir,plan:{id:'basis',authority:'ECO approval',move:[{ref:'C3',to:[50,30,0],anchor:true,...(basis?{basis}:{})}]},runners:{accept}});
    expect(r.candidate).toBeDefined();
    const out=JSON.parse(await readFile(join(r.candidate!.dir,'.fabdesk/board/requirements/mechanical.json'),'utf8'));
    expect(out.anchors.find((a:any)=>a.reference==='C3').basis).toBe(basis??'ECO approval');
  });
});
test('added footprint at inserted pose clears landing copper and schedules it',async()=>{
  await withProject(async dir=>{
    const via='(via (at 45.9 30.58) (size 0.1) (drill 0.05) (layers "F.Cu" "B.Cu") (net "SIG2") (uuid "via-under"))';
    await writeFile(join(dir,'board.kicad_pcb'),BOARD.replace(/\)\s*$/,via+'\n)'));
    const r=await runEdit({projectDir:dir,mode:'apply',plan:{id:'added',add:[{ref:'C9',like:'C1',pins:{'1':'VIN','2':'GND'},near:[45,30],rotations:'keep',height_mm:1}]},runners:{accept}});
    expect(r.applied?.landing?.near.some(m=>m.ref==='C9')).toBe(true);
    expect(r.applied?.landing?.cut_nets).toContain('SIG2');
    expect(r.repair?.routeAgain).toContain('SIG2');
    expect(await readFile(r.candidate!.pcb,'utf8')).not.toContain('via-under');
  });
});

for (const reverse of [false, true]) test(`conflict tells which request to remove (${reverse})`, () => {
  const moves: import('../src/edit/move').PlacementSpec[] = [
    { ref: 'R1', to: [25, 30, 0], carry: ['R2'] }, { ref: 'R2', to: [10, 30, 0] },
  ];
  expect(() => planMoves(BOARD, () => false, reverse ? moves.reverse() : moves, null, []))
    .toThrow(/R2.*R1.*remove.*to.*R2.*carry|R2.*remove.*to.*R2.*R1.*carry/);
});
test('duplicate explicit poses identify both requests and a correction', () => {
  expect(() => planMoves(BOARD, () => false, [{ref:'R1',to:[25,30,0]}, {ref:'R1',to:[10,30,0]}], null, []))
    .toThrow(/move\[0\].*move\[1\].*remove/);
});
for (const kind of ['carry', 'near', 'displaced'] as const) test(`impact explains anchor authority for ${kind}`, async () => {
  await withProject(async dir => {
    const path = join(dir, '.fabdesk/board/requirements/mechanical.json');
    const mechanical = JSON.parse(await readFile(path, 'utf8'));
    const ref = kind === 'near' ? 'C3' : 'R2';
    mechanical.anchors.push({reference:ref,at:ref==='C3'?['40','18']:['20','14'],rotation:['0'],layer:'F.Cu',basis:'owner drawing'});
    await writeFile(path, JSON.stringify(mechanical));
    const move = kind === 'near' ? [{ref,near:'U1'}] : [{ref:'R1',to:(kind==='carry'?[25,30,0]:[20,14,0]) as [number,number,number],...(kind==='carry'?{carry:[ref]}:{})}];
    const r = await runEdit({projectDir:dir,mode:'impact',plan:{id:'early-anchor',move,displace:{radius:6}},runners:{accept}});
    if (kind === 'displaced') expect(r.verdict).toMatch(/R2.*displace.fixed_allowed.*R2.*reason/);
    else expect(r.impact.review.join('\n')).toMatch(new RegExp(`${ref}.*anchor.*anchor: true.*authority`));
    const authorised = await runEdit({projectDir:dir,mode:'apply',plan:{id:'authorised-anchor',authority:'owner approval',move:[...move,{ref,anchor:true}] ,displace:{radius:6,...(kind==='displaced'?{fixed_allowed:{R2:'owner approval'}}:{})}},runners:{accept}});
    expect(authorised.verdict).toBe('PASS apply');
    expect(authorised.impact.review.some(line=>line.startsWith(`${ref} is a mechanical anchor`) && line.includes('anchor: true authorises'))).toBe(true);
  });
});
test('final ledger construction reads every occurrence from the final board without adding unrelated refs', () => {
  const first = planMoves(BOARD,()=>false,[{ref:'R1',to:[25,30,0],carry:['R2']}],null,[]);
  const final = planMoves(first.text,()=>false,[{ref:'R2',to:[10,30,0]}],null,[]);
  // The same part may appear in multiple records of intent, all of which need the saved pose.
  first.led.near.push({ref:'R2',from:[20,14,0],to:[25,34,0],shift_mm:20,why:[]});
  const result = finalMoveLedgers(final.text, [first.led, final.led]);
  for (const ledger of result.ledgers) for (const entry of moveEntries(ledger!)) {
    const sp = footprintSpans(final.text).get(entry.ref)!;
    expect(entry.to).toEqual(pose(final.text.slice(sp.start, sp.end)));
  }
  expect(result.ledgers[0]!.near[0]!.shift_mm).toBe(18.87);
  expect(Object.keys(result.ledgers[1]!.new_courtyards)).toEqual(['R2']);
  expect(first.led.carried[0]!.to).toEqual([25,34,0]);
});

function expectLedgerPoses(text: string, ledgers: Array<import('../src/edit/move').MoveLedger | undefined>) {
  for (const ledger of ledgers) for (const entry of ledger ? moveEntries(ledger) : []) {
    const sp = footprintSpans(text).get(entry.ref)!;
    expect(entry.to).toEqual(pose(text.slice(sp.start, sp.end)));
  }
}

for (const kind of ['explicit','displaced'] as const) test(`owner anchor requires anchor true for ${kind}`, async () => {
  await withProject(async dir => {
    const path = join(dir,'.fabdesk/board/requirements/mechanical.json');
    const mechanical = JSON.parse(await readFile(path,'utf8'));
    const original = {reference:'R2',at:['20','14'],rotation:['0'],layer:'F.Cu',basis:'owner drawing'};
    mechanical.anchors.push(original);
    await writeFile(path,JSON.stringify(mechanical));
    const move = kind === 'explicit' ? [{ref:'R2',to:[25,30,0] as [number,number,number]}] : [{ref:'R1',to:[20,14,0] as [number,number,number]}];
    const plan = {id:'owner-constraint',authority:'plan authority',move,displace:{radius:6,fixed_allowed:{R2:'allow displacement'}}};
    const result = await runEdit({projectDir:dir,plan,runners:{accept}});
    expect(result.impact.review.join('\n')).toMatch(/R2.*mechanical anchor.*anchor: true.*basis/);
    const updated = JSON.parse(await readFile(join(result.candidate!.dir,'.fabdesk/board/requirements/mechanical.json'),'utf8'));
    expect(updated.anchors.find((a:any)=>a.reference==='R2')).toEqual(original);
    expect(result.proof!.after!.A5_anchors).toBe(false);
  });
});
for (const provenance of ['basis','authority','reason','none'] as const) test(`authorised anchor uses plan provenance: ${provenance}`, async () => {
  await withProject(async dir => {
    const path = join(dir,'.fabdesk/board/requirements/mechanical.json');
    const mechanical = JSON.parse(await readFile(path,'utf8'));
    mechanical.anchors.push({reference:'R2',at:['20','14'],rotation:['0'],layer:'F.Cu',basis:'owner drawing'});
    await writeFile(path,JSON.stringify(mechanical));
    const result = await runEdit({projectDir:dir,plan:{id:'authorised',...(provenance==='authority'?{authority:'ECO approval'}:{}),...(provenance==='reason'?{reason:'ECO reason'}:{}),move:[{ref:'R2',to:[25,30,0],anchor:true,...(provenance==='basis'?{basis:'new approval'}:{})}]},runners:{accept}});
    const updated = JSON.parse(await readFile(join(result.candidate!.dir,'.fabdesk/board/requirements/mechanical.json'),'utf8'));
    expect(updated.anchors.find((a:any)=>a.reference==='R2').basis).toBe(provenance==='basis'?'new approval':provenance==='authority'?'ECO approval':provenance==='reason'?'ECO reason':null);
    expect(result.proof!.after!.A5_anchors).toBe(true);
    expect(result.impact.review.some(line=>line.startsWith('R2 is a mechanical anchor'))).toBe(true);
  });
});
for (const reverse of [false,true]) test(`two carrier correction names only real fields (${reverse})`, () => {
  const moves: import('../src/edit/move').PlacementSpec[] = [{ref:'R1',to:[25,30,0],carry:['R2']},{ref:'C3',to:[45,20,0],carry:['R2']}];
  let message='';
  try {planMoves(BOARD,()=>false,reverse?moves.reverse():moves,null,[]);} catch(e) {message=(e as Error).message;}
  expect(message).toContain('remove R2 from R1.carry');
  expect(message).toContain('remove R2 from C3.carry');
  expect(message).not.toContain('explicit to');
});

for (const anchored of [false,true]) test(`fixed displacement advice is complete, anchored=${anchored}`, async () => {
  await withProject(async dir => {
    const mechPath=join(dir,'.fabdesk/board/requirements/mechanical.json');
    const mechanical=JSON.parse(await readFile(mechPath,'utf8'));
    if (anchored) {
      mechanical.anchors.push({reference:'R2',at:['20','14'],rotation:['0'],layer:'F.Cu',basis:'owner drawing'});
      await writeFile(mechPath,JSON.stringify(mechanical));
    } else {
      const recordPath=join(dir,'.fabdesk/board/onboard.json');
      const record=JSON.parse(await readFile(recordPath,'utf8'));
      record.fixed=[...record.fixed,'R2'];
      await writeFile(recordPath,JSON.stringify(record));
    }
    const move: import('../src/edit/move').MoveSpec[]=[{ref:'R1',to:[20,14,0]}];
    const stopped=await runEdit({projectDir:dir,mode:'impact',plan:{id:'advice',move,displace:{radius:6}},runners:{accept}});
    expect(stopped.verdict).toContain('displace.fixed_allowed');
    if (anchored) {
      expect(stopped.verdict).toContain('ref: "R2", anchor: true, basis:');
    } else {
      expect(stopped.verdict).not.toContain('anchor: true');
    }
    const allowed={radius:6,fixed_allowed:{R2:'owner permits displacement'}};
    if (anchored) {
      const warned=await runEdit({projectDir:dir,mode:'impact',plan:{id:'allowed',move,displace:allowed},runners:{accept}});
      const warning=warned.impact.review.find(s=>s.startsWith('R2 is a mechanical anchor'))!;
      expect(warning).toContain('remove R2 from displace.fixed_allowed');
      expect(warning).not.toContain('its placement request');
    }
    let repairs=0;
    const corrected=await runEdit({projectDir:dir,plan:{id:'corrected',move:[...move,...(anchored?[{ref:'R2',anchor:true,basis:'owner permits new anchor'}]:[])],displace:allowed},runners:{accept,repair:async()=>{repairs++;return null;}}});
    expect(corrected.verdict).toMatch(/^PASS all A1-A9/);
    expect(repairs).toBe(1);
    expect(corrected.proof?.after?.A5_anchors).toBe(true);
  });
});
test('displaced anchor alternative names the displacement permission', async () => {
  await withProject(async dir => {
    const path=join(dir,'.fabdesk/board/requirements/mechanical.json');
    const mechanical=JSON.parse(await readFile(path,'utf8'));
    mechanical.anchors.push({reference:'R2',at:['20','14'],rotation:['0'],layer:'F.Cu',basis:'owner drawing'});
    await writeFile(path,JSON.stringify(mechanical));
    const result=await runEdit({projectDir:dir,mode:'impact',plan:{id:'alternative',move:[{ref:'R1',to:[20,14,0]}],displace:{radius:6,fixed_allowed:{R2:'owner permits displacement'}}},runners:{accept}});
    const warning=result.impact.review.find(s=>s.startsWith('R2 is a mechanical anchor'))!;
    expect(warning).toContain('remove R2 from displace.fixed_allowed');
    expect(warning).not.toContain('its placement request');
  });
});
