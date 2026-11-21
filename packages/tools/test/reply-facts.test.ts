import {test,expect} from 'bun:test';
import {mkdtemp,mkdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readConnectRuns} from '../src/tools/edit-output';
import {savedBoardFacts} from '../src/board-save-facts';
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
 expect(describeEdit({stage:'impact',mode:'impact',verdict:'PASS impact',impactLines:[],stop:false} as any,null)).toStartWith('Impact\n');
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
test('board_edit description matches its factual replies',async()=>{
 const {board_edit}=await import('../src/tools/board-edit');
 expect(board_edit.description).not.toMatch(/contracts|STOP|budget|allowance|proposed by rank|a verdict/);
 expect(board_edit.description).toContain('kept item');
 expect(board_edit.description).toContain('length difference');
 expect(board_edit.description.length).toBeLessThan(2000);
});

test('zone coordinates compare in board space with footprint rotation',()=>{
 const b=(version:number,pts:string)=>`(kicad_pcb (version ${version}) (footprint "lib" (at 10 20 90) (uuid "id") (property "Reference" "J1") (zone (polygon (pts ${pts})))))`;
 const a=b(20260206,'(xy 12 19) (xy 12 18) (xy 13 18)');
 expect(savedBoardFacts(a,a,b(20260901,'(xy 1 2) (xy 2 2) (xy 2 3)')).residual).toContain('KiCad save normalization');
 expect(savedBoardFacts(a,a,b(20260901,'(xy 2 2) (xy 2 2) (xy 2 3)')).residual).toContain('J1 (zone)');
});
