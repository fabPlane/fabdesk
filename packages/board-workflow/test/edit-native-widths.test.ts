import {expect, test} from 'bun:test';
import {adaptRoutingKeep, type RoutingKeep} from '../src/edit/routing-keep';
import {recordEditScope, type EditLedger} from '../src/edit/measurements';
const req = {acceptance:{schema:'KiCad project inputs', net_classes:{classes:{Default:{nets:['N','NEW'],track_width:.2}}},manufacturing_rules:{adopted:{min_track_width:.15}}}} as never;
const before = '(kicad_pcb (segment (start 0 0) (end 10 0) (width .25) (layer "F.Cu") (net "N")))';
const ledger = {plan:{id:'width',also_change:{nets:['N','NEW'],reason:'fixture'}},applied:{net_changes:[]}} as unknown as EditLedger;
const scope = recordEditScope(before,'(kicad_pcb)',ledger,[]);
const keep = {ledger:{...ledger,scope},rules:{}} as RoutingKeep;
test('native receipt records widths as measurements of the unedited board',()=>{
 expect((scope as any).measured_widths.N).toMatchObject({width:.25,source:'pre_edit_copper',method:'length_weighted_mode'});
 expect((scope as any).measured_widths.NEW).toBeUndefined();
});
for(const entry of ['full repair','connect','fab_router','freerouting','tracemaker']) test(`${entry} keeps measured trunk and floor above Default class`,()=>{
 const krt = entry==='full repair'||entry==='connect';
 const r=adaptRoutingKeep(keep,krt?'krt':entry,req,krt?{name:'finish',tool:'route',args:[]}:undefined,entry==='connect'?{net:'N'}:undefined);
 expect(r.perNet).toContainEqual({net:'N',widthMm:.25});
 if(krt) expect(r.stages[0]!.args).toContain('0.25');
 if(krt) expect(r.stages[0]!.args![r.stages[0]!.args!.indexOf('--track-width')+1]).toBe('0.25');
});
test('new copper uses class width as its floor; explicit connect width wins',()=>{
 const stage={name:'connect',tool:'route',args:[]};
 expect(adaptRoutingKeep(keep,'fab_router',req).perNet).toContainEqual({net:'NEW',widthMm:.2});
 const r=adaptRoutingKeep(keep,'krt',req,stage,{net:'N',width:.18});
 expect(r.perNet).toContainEqual({net:'N',widthMm:.18});
 expect(r.stages[0]!.args![r.stages[0]!.args!.indexOf('--track-width')+1]).toBe('0.18');
});
test('stage width defaults cannot bypass the measured floor',()=>{
 const r=adaptRoutingKeep(keep,'krt',req,{name:'route',tool:'route',args:['--track-width','.15']});
 expect(r.stages[0]!.args![r.stages[0]!.args!.indexOf('--track-width')+1]).toBe('0.25');
});
test('explicit draw width takes precedence without altering the measurement',()=>{
 const copy=structuredClone(keep);copy.ledger.scope!.requested_widths={N:{width:.18,source:'agent_draw'}};
 expect(adaptRoutingKeep(copy,'fab_router',req).perNet).toContainEqual({net:'N',widthMm:.18});
 expect(copy.ledger.scope!.measured_widths!.N!.width).toBe(.25);
});
test('mixed widths choose total length, with a wider tie-break and no history for a new net',()=>{
 const track=(w:number,b:number)=>`(segment (start 0 0) (end ${b} 0) (width ${w}) (layer "F.Cu") (net "N"))`;
 const s=recordEditScope(`(kicad_pcb ${track(.25,10)} ${track(.15,2)})`,'(kicad_pcb)',ledger,[]);
 expect(s.measured_widths!.N!.width).toBe(.25);
 const tie=recordEditScope(`(kicad_pcb ${track(.25,10)} ${track(.3,10)})`,'(kicad_pcb)',ledger,[]);
 expect(tie.measured_widths!.N!.width).toBe(.3);
});
test('full edit moves a .25 mm net and hands repair its immutable width above Default .2',async()=>{
 const {mkdtemp,writeFile,readFile,rm}=await import('node:fs/promises');
 const {join}=await import('node:path'); const {tmpdir}=await import('node:os');
 const {BOARD,PRO,SHEET}=await import('./edit-fixture');const {runEdit}=await import('../src/edit/pipeline');
 const {readRoutingKeep}=await import('../src/edit/routing-keep');
 const dir=await mkdtemp(join(tmpdir(),'native-width-full-'));
 try {
  await writeFile(join(dir,'board.kicad_pcb'),BOARD.replaceAll('(width 0.2)','(width 0.25)'));
  await writeFile(join(dir,'board.kicad_pro'),PRO.replace('0.15','0.2'));
  await writeFile(join(dir,'board.kicad_sch'),SHEET);
  let called=false;
  const r=await runEdit({projectDir:dir,mode:'full',plan:{id:'width-move',move:[{ref:'C3',to:[50,30,0]}]},runners:{
   drc:async()=>({violations:[],unconnected_items:[],schematic_parity:[]}),
   repair:async input=>{
    called=true;
    const k=await readRoutingKeep(input.candidateDir,'board');
    const nativeReq={acceptance:{schema:'KiCad project inputs',net_classes:{classes:{Default:{nets:['VIN','GND'],track_width:.2}}},manufacturing_rules:{adopted:{min_track_width:.15}}}} as never;
    for(const router of ['krt','fab_router']) {
     const adapted=adaptRoutingKeep(k,router,nativeReq,router==='krt'?{name:'finish',tool:'route',args:[]}:undefined);
     expect(adapted.perNet).toContainEqual({net:'VIN',widthMm:.25});
    }
    const text=await readFile(input.pcb,'utf8');
    await writeFile(input.pcb,text.replace(/\)\s*$/, '(segment (start 49.5 30) (end 29 20) (width .25) (layer "F.Cu") (net "VIN")))'));
    return {note:'fixture router consumed measured widths'};
   }
  }});
  expect(called).toBe(true);expect(r.stage).toBe('proof');
  expect(r.proof!.contract.advice?.filter(v=>v.kind==='width')).toEqual([]);
 } finally {await rm(dir,{recursive:true,force:true});}
});
test('fill engine writes the measured width back to the candidate after copper is cleared',async()=>{
 const {mkdtemp,mkdir,writeFile,readFile,rm}=await import('node:fs/promises');const {join}=await import('node:path');const {tmpdir}=await import('node:os');
 const {createStepEngine}=await import('../src/lastmile/engine');const {recordRepairWidths}=await import('../src/edit/repair-width');
 const dir=await mkdtemp(join(tmpdir(),'native-width-fill-'));
 try {
  const cur=join(dir,'cur'),out=join(dir,'out');await mkdir(join(cur,'before'),{recursive:true});
  await writeFile(join(cur,'before','board.kicad_pcb'),before);
  const {fpT}=await import('./edit-fixture');
  await writeFile(join(cur,'board.kicad_pcb'),`(kicad_pcb ${fpT('J1',0,0,[['1','N',0,0],['2','NEW',2,0]])})`);
  await writeFile(join(cur,'board.kicad_pro'),JSON.stringify({net_settings:{classes:[{name:'Default',track_width:.2}]}}));
  await writeFile(join(cur,'edit.json'),JSON.stringify(keep.ledger));
  const engine=createStepEngine({req,layout:{} as never,drc:async()=>{throw Error("unused DRC")},scorer:{score:async()=>{throw Error("unused scorer")}},fallbackRouter:"fab_router",fill:async(_router,scratch,options)=>{
   expect(options.perNet).toContainEqual({net:'N',widthMm:.25});
   expect(options.perNet).toContainEqual({net:'NEW',widthMm:.2});
   const tracks=options.perNet!.map(w=>`(segment (start 0 0) (end 10 0) (width ${w.widthMm}) (layer "F.Cu") (net "${w.net}"))`).join('');
   await writeFile(join(scratch,'board.kicad_pcb'),`(kicad_pcb ${tracks})`);return {};
  }});
  const result=await engine.run({type:'fill',router:'fab_router',nets:['N','NEW']},{cur,out,start:cur,pcb:'board.kicad_pcb',signal:new AbortController().signal});
  expect('error' in result).toBe(false);
  expect(recordRepairWidths(await readFile(join(out,'board.kicad_pcb'),'utf8'),'(kicad_pcb)',['N','NEW'])).toMatchObject({N:{width:.25},NEW:{width:.2}});
 } finally {await rm(dir,{recursive:true,force:true});}
});
test('mixed trunk and 2 mm neck retain separate measured trunk and minimum',()=>{
 const mixed='(kicad_pcb (segment (start 0 0) (end 10 0) (width .5) (layer "F.Cu") (net "N")) (segment (start 10 0) (end 12 0) (width .3) (layer "F.Cu") (net "N")))';
 const copy=structuredClone(keep);copy.ledger.scope=recordEditScope(mixed,'(kicad_pcb)',ledger,[]);
 expect(copy.ledger.scope.measured_widths!.N).toMatchObject({width:.5,minimum:.3});
 const r=adaptRoutingKeep(copy,'krt',req,{name:'finish',tool:'route',args:[]});
 const a=r.stages[0]!.args!;
 expect(a[a.indexOf('--track-width')+1]).toBe('0.3');
 expect(a[a.indexOf('--power-nets-widths')+1]).toBe('0.5');
});
test('saved board without receipt measures its current copper for board_route',async()=>{
 const {mkdtemp,writeFile,rm}=await import('node:fs/promises');const {join}=await import('node:path');const {tmpdir}=await import('node:os');
 const {readRoutingKeep}=await import('../src/edit/routing-keep');
 const dir=await mkdtemp(join(tmpdir(),'saved-widths-'));
 try {
  await writeFile(join(dir,'board.kicad_pcb'),before);
  const measured=await readRoutingKeep(dir,'board');
  expect(measured?.baselineWidths?.N?.source).toBe('current_board');
  const r=adaptRoutingKeep(measured,'krt',req,{name:'saved',tool:'route',args:[]});
  expect(r.perNet).toContainEqual({net:'N',widthMm:.25});
  expect(r.stages[0]!.args![r.stages[0]!.args!.indexOf('--track-width')+1]).toBe('0.25');
 } finally {await rm(dir,{recursive:true,force:true});}
});
test('pair retains measured trunk and neck and states mismatch with native class',()=>{
 const copy=structuredClone(keep);copy.ledger.scope!.pairs=[{p:'N',n:'NEW',class:'pair',w:.5,gap:.15,neck_w:.3}] as never;
 copy.ledger.scope!.measured_widths={N:{width:.5,minimum:.3,source:'pre_edit_copper',method:'length_weighted_mode'},NEW:{width:.5,minimum:.35,source:'pre_edit_copper',method:'length_weighted_mode'}};
 const pairReq={acceptance:{schema:'KiCad project inputs',net_classes:{classes:{pair:{pairs:[['N','NEW']],diff_pair_width:.2,diff_pair_gap:.15}}}}} as never;
 const r=adaptRoutingKeep(copy,'native',pairReq);
 expect(r.pairs[0]).toMatchObject({w:.5,neck_w:.3});
 expect(r.notices.join(' ')).toContain('measured track width 0.5 mm');
 expect(r.notices.join(' ')).toContain('diff_pair_width 0.2 mm');
});
