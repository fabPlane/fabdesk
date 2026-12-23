import {test,expect} from 'bun:test';
import {mkdtemp,mkdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readConnectRuns} from '../src/tools/edit-output';
import {savedBoardFacts, viaProcessFacts} from '../src/board-save-facts';
test('connect history reads executed KRT stages and selected fill nets',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'connect-history-'));
 const put=async(name:string,files:Record<string,unknown>)=>{const p=join(dir,'.lastmile',name);await mkdir(p,{recursive:true});for(const [n,v] of Object.entries(files))await writeFile(join(p,n),JSON.stringify(v));};
 await put('connect-krt',{'plan.json':{stages:[{name:'run',args:['--nets','A','B','--layers','F.Cu']},{name:'not-run',args:['--nets','C']} ]},'krt.json':{stages:[{name:'run'}]}});
 await put('connect-fill',{'route-result.json':{engine:'fab_router',nets:['C','D']}});
 await put('connect-old',{'route-result.json':{engine:'freerouting',pair_measurements:[{pair:['UNRELATED_P','UNRELATED_N']}]}});
 expect(await readConnectRuns(dir)).toEqual(expect.arrayContaining([{net:'A',router:'krt'},{net:'B',router:'krt'},{net:'C',router:'fab_router'},{net:'D',router:'fab_router'}]));
 expect(await readConnectRuns(dir)).toHaveLength(4);
});
test('save reports named poses and actual rewritten fields',()=>{
 const b=(x:number,value='V')=>`(kicad_pcb (footprint "lib" (at ${x} 0) (layer "F.Cu") (uuid "id") (property "Reference" "J1") (property "Value" "${value}")))`;
 const r=savedBoardFacts(b(0),b(10),b(10,'changed'));
 expect(r.changed).toContain('moved J1');
 expect(r.residual).toBe("Saved footprint fields differ from the candidate: J1 (property).");
});

test('KRT outcome uses routing result even when its gate accepts',async()=>{
 const {krtConnectOutcome}=await import('../src/candidate-copper');
 expect(krtConnectOutcome('N',['  Single-ended:  0/1 routed (1 FAILED)','JSON_IMPROVEMENT_GATE: {"verdict":"accept"}'])).toBe('KRT N: Single-ended:  0/1 routed (1 FAILED)');
});

test('save distinguishes pose representation normalization from a zone field difference',()=>{
 const b=(pose:string,zone:number)=>`(kicad_pcb (footprint "lib" ${pose} (layer "F.Cu") (uuid "id") (property "Reference" "J1") (zone (polygon (pts (xy ${zone} 0) (xy 2 0) (xy 2 2))))))`;
 const before=b('(at 0 0)',0),candidate=b('(at 10 0)',0);
 expect(savedBoardFacts(before,candidate,b('(transform (translate 10 0) (rotate 0) (scale 1 1))',0)).residual).toContain('KiCad save normalization');
 expect(savedBoardFacts(before,candidate,b('(at 10 0)',1)).residual).toContain('J1 (zone)');
});

test('public impact reply does not expose its internal continuation status',async()=>{
 const {describeEdit}=await import('../src/tools/board-edit');
 expect(describeEdit({stage:'impact',mode:'impact',verdict:'PASS impact',impactLines:[],stop:false} as any,null)).toStartWith('Edit preview\n');
});

test('archived J7 absolute and relative keepout coordinates are save normalization',async()=>{
 const fixture=await Bun.file(new URL('./fixtures/save-j7-format.json',import.meta.url)).json();
 const facts=savedBoardFacts(fixture.candidate,fixture.candidate,fixture.saved);
 expect(facts.changed).toBe('Parts: none.');
 expect(facts.residual).toContain('KiCad save normalization');
 expect(facts.residual).not.toContain('differ');
});

test('post-save detailed readback failures return one plain line',async()=>{
 const {readSavedBoardFacts}=await import('../src/board-save-facts');
 for(const read of [async()=>{throw new Error('read failed');},async()=>['invalid','invalid','invalid'] as [string,string,string]]) {
   const result=await readSavedBoardFacts(read);
   expect(result.available).toBe(false);
   expect(result.changed.split('\n')).toHaveLength(1);
   expect(result.changed).toContain('details unavailable');
 }
});
test('board_eco description is concise and factual',async()=>{
 const {board_eco}=await import('../src/v2/pcb');
 expect(board_eco.description).not.toMatch(/contracts|STOP|budget|allowance|proposed by rank|a verdict/);
 expect(board_eco.description.length).toBeLessThan(1200);
});

test('zone coordinates compare in board space with footprint rotation',()=>{
 const b=(version:number,pts:string)=>`(kicad_pcb (version ${version}) (footprint "lib" (at 10 20 90) (uuid "id") (property "Reference" "J1") (zone (polygon (pts ${pts})))))`;
 const a=b(20260206,'(xy 12 19) (xy 12 18) (xy 13 18)');
 expect(savedBoardFacts(a,a,b(20260901,'(xy 1 2) (xy 2 2) (xy 2 3)')).residual).toContain('KiCad save normalization');
 expect(savedBoardFacts(a,a,b(20260901,'(xy 2 2) (xy 2 2) (xy 2 3)')).residual).toContain('J1 (zone)');
});

test('save readback names lock flags and still-locked geometry by kind, nets and UUID',()=>{
 const before=`(kicad_pcb (net 1 "USB_DP") (net 2 "USB_DN")
 (segment (locked yes) (start 1 2) (end 3 2) (net 1) (uuid "track"))
 (via locked (at 3 2) (net 2) (uuid "via"))
 (footprint "X" (locked yes) (at 4 5) (uuid "fp") (property "Reference" "J1"))
 (arc (start 0 0) (mid 1 1) (end 2 0) (uuid "arc")))`;
 const saved=before.replace('(locked yes)', '(locked no)').replace('(at 3 2)', '(at 4 2)').replace('(footprint "X" (locked yes)', '(footprint "X" (locked no)').replace('(arc (start', '(arc (locked yes) (start');
 const r=savedBoardFacts(before,before,saved);
 expect(r.lockLines).toEqual([
 'KiCad locks removed: 1 track, 1 footprint on USB_DP; footprints J1.',
 'KiCad locks added: 1 arc.',
 'KiCad locked items changed while staying locked: 1 via on USB_DN.',
 ]);
 expect(r.locks.removed.map(i=>i.uuid)).toEqual(['track','fp']);
 expect(r.locks.changed.map(i=>i.uuid)).toEqual(['via']);
 expect(savedBoardFacts(before,saved,before).lockLines).toEqual([]);
});

test('locked footprints distinguish pose changes from serialization and value changes',()=>{
 const before='(kicad_pcb (footprint "X" (locked yes) (at 1 2) (uuid "fp") (property "Reference" "J1") (property "Value" "old")))';
 const normalized=before.replace('(at 1 2)','(at 1.0 2.0 360)').replace('"old"','"new"');
 expect(savedBoardFacts(before,normalized,normalized).locks.changed).toEqual([]);
 const moved=before.replace('(at 1 2)','(at 2 2)');
 expect(savedBoardFacts(before,moved,moved).lockLines).toEqual(['KiCad locked items changed while staying locked: 1 footprint; footprints J1.']);
});

test('save lock facts include locked board graphics and rule areas',()=>{
 const a='(kicad_pcb (gr_line (locked yes) (start 0 0) (end 1 0) (layer "Dwgs.User") (uuid "drawing")) (zone (locked yes) (layer "F.CrtYd") (uuid "rule-area")))';
 const b=a.replaceAll('(locked yes)','(locked no)');
 expect(savedBoardFacts(a,b,b).locks.removed.map(i=>i.uuid)).toEqual(['drawing','rule-area']);
});

test('locked item deletion is distinct from a cleared flag',()=>{
 const before='(kicad_pcb (segment locked (net "USB_DP") (uuid "t1")) (footprint "X" locked (uuid "fp") (property "Reference" "J1")))';
 const after='(kicad_pcb (segment (net "USB_DP") (uuid "t2")))';
 const facts=savedBoardFacts(before,after,after);
 expect(facts.lockLines).toEqual(['KiCad locked items deleted: 1 track, 1 footprint on USB_DP; footprints J1.']);
 expect(facts.locks.deleted.map(i=>i.uuid)).toEqual(['t1','fp']);
});

test('save reply names new vias in solder pads and new fill/cap marks; a via rebuilt in the same pad is not new', () => {
  const pcb = (vias = '') => `(kicad_pcb (version 20260206) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal))
  (footprint "R_0402" (layer "F.Cu") (at 10 10 90)
    (property "Reference" "R1" (at 0 0 0) (layer "F.SilkS"))
    (pad "1" smd roundrect (at -0.5 0) (size 0.5 0.6) (layers "F.Cu") (net 1 "A"))
    (pad "2" smd roundrect (at 0.5 0) (size 0.5 0.6) (layers "F.Cu") (net 2 "B")))
  ${vias})`;
  const inPad = (uuid: string, extra = '') => `(via (at 10 10.5) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu")${extra} (net "A") (uuid "${uuid}"))`;
  const clear = `(via (at 25 25) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "A") (uuid "v2"))`;
  const added = viaProcessFacts(pcb(clear), pcb(clear + inPad('v1')));
  expect(added.inPad).toEqual(['R1.1']);
  expect(added.lines[0]).toStartWith('New vias in solder pads: 1 (R1.1 (A) at 10, 10.5)');
  expect(viaProcessFacts(pcb(inPad('old')), pcb(inPad('rerouted'))).lines).toEqual([]);
  expect(viaProcessFacts(pcb(clear), pcb(clear)).lines).toEqual([]);
  const filled = viaProcessFacts(pcb(inPad('v1')), pcb(inPad('v1', ' (filling yes) (capping yes)')));
  expect(filled.inPad).toEqual([]);
  expect(filled.lines).toEqual(['Vias newly marked filled or capped: 1; this adds a fabrication process step.']);
});

test("KiCad 9 numeric copper nets support pose, lock and via readback", () => {
  const board = (x: number) => `(kicad_pcb
    (version 20241229)
    (net 1 "GND")
    (footprint "lib" (at ${x} 0) (layer "F.Cu") (uuid "id") (property "Reference" "J1"))
    (via (at 10 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu")
      (net 1)
      (uuid "via1"))
  )`;
  const facts = savedBoardFacts(board(0), board(2), board(2));
  expect(facts.changed).toContain("moved J1");
  expect(facts.locks.changed).toEqual([]);
  expect(facts.vias.inPad).toEqual([]);
});
