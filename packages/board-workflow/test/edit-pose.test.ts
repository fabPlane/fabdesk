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
    expect(r.text).toContain("15");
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
import { verifyMoveLedgers, moveEntries } from "../src/edit/move-effects";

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
    const r = await runEdit({ projectDir: dir, mode: 'apply', plan: { id: 'indirect', move: [{ ref: 'R1', to: [20,14,0] }, {ref:'C3', near:'U1', anchor:true}], displace: {radius:6, fixed_allowed:{R2:'owner permits re-seating'}} }, runners: {accept} });
    expect(r.verdict).toBe('PASS apply');
    expect(r.applied!.moves!.displaced.some(m=>m.ref==='R2')).toBe(true);
    const board = await readFile(r.candidate!.pcb, 'utf8');
    verifyMoveLedgers(board, [r.applied!.moves]);
    const anchors = JSON.parse(await readFile(join(r.candidate!.dir,'.fabdesk/board/requirements/mechanical.json'),'utf8')).anchors;
    for(const ref of ['R2','C3']) {
      const sp = footprintSpans(board).get(ref)!;
      const p = pose(board.slice(sp.start,sp.end));
      const a = anchors.find((a: {reference:string})=>a.reference===ref);
      expect(a.at.map(Number)).toEqual(p.slice(0,2));
      expect(a.rotation.map(Number)).toEqual([p[2]]);
    }
    expect(anchors.some((a: {reference:string})=>a.reference==='R1')).toBe(false);
    expect(()=>verifyMoveLedgers(board.replace('(translate 20.0000 14.0000)','(translate 19 14)'),[r.applied!.moves])).toThrow(/R1.*not written/);
  });
});

test("added part landing ledger matches final direct-link placement", async () => {
  await withProject(async (dir) => {
    const r = await runEdit({projectDir:dir, mode:'apply',plan:{id:'landing',add:[{ref:'C9',like:'C1',pins:{'1':'VIN','2':'GND'},near:'U1.1',height_mm:1}],displace:{radius:6}},runners:{accept}});
    expect(r.verdict).toBe('PASS apply');
    const text=await readFile(r.candidate!.pcb,'utf8');
    verifyMoveLedgers(text,[r.applied!.landing]);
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
  expect(r.led.moved[0]!.to).toEqual([15.123457,10.765432,33.333333333]);
});

test("a no-op pose cannot conceal a requested side change", () => {
  expect(() => planMoves(BOARD, () => false, [{ ref: 'R1', to: [20,10,0], side:'B' }], null, [])).toThrow(/side change/);
});

test("an omitted child at means absolute zero and turns with the footprint", () => {
  expect(setPose('(footprint "x" (at 1 2 30) (pad "1" smd rect (size 1 2)))', 1,2,90)).toContain('(pad "1" smd rect (size 1 2) (at 0 0 60))');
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
    expect(result.verdict).not.toContain('no repair run');
    expect(await Bun.file(result.candidate!.origin).exists()).toBe(true);
  });
});
