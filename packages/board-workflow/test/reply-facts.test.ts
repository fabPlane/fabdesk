import { test, expect } from 'bun:test';
import { compareNativeFindings } from '../src/native-diff';
import { changeFacts, diffBoards, editContractReply, nativeCleanup, adaptRoutingKeep } from '../src/edit';

test('moved same UUID and semantics is inherited, changed length is new', () => {
 const f=(x:number,description='Footprint J1')=>({type:'footprint_symbol_mismatch',items:[{uuid:'id',description,pos:{x,y:0}}]});
 expect(compareNativeFindings([f(1)],[f(5)]).added).toHaveLength(0);
 expect(compareNativeFindings([f(1,'Track length 1 mm')],[f(1,'Track length 2 mm')]).added).toHaveLength(1);
 expect(compareNativeFindings([f(1)],[{...f(5),items:[{description:'Footprint J1',pos:{x:5,y:0}}]}]).added).toHaveLength(1);
});
test('pair line includes unchanged partner using the per-net track measure', () => {
 const b=(n:number)=>`(kicad_pcb (net 1 "USB_DP") (net 2 "USB_DN") (segment (start 0 0) (end ${n} 0) (width .2) (layer "F.Cu") (net "USB_DP")) (segment (start 0 2) (end 4 2) (width .2) (layer "F.Cu") (net "USB_DN")))`;
 expect(changeFacts(diffBoards(b(3),b(8))).join('\n')).toContain('Pair USB_DP / USB_DN track length difference 1 → 4 mm (USB_DP 3 → 8, USB_DN 4 → 4) (segment sums)');
});
test('next calls include every open net and only routers not run for it', () => {
 const r=editContractReply({violations:[],widening:null},'ws',{candidate:'c',planId:'p',scopeNets:['A','B'],routers:['krt','fab_router'],opens:['A','B'].map(net=>({net,endpoints:[]})),connectRuns:[{net:'A',router:'krt'}]} as any);
 const connects=r.next_calls.filter(c=>(c.arguments as any).connect).map(c=>(c.arguments as any).connect);
 expect(connects).toEqual([{net:'B',router:'krt'},{net:'A',nets:['B'],router:'fab_router'}]);
 for(const c of r.next_calls) expect(r.text).toContain(`${c.tool} ${JSON.stringify(c.arguments)}`);
 expect(r.text).not.toMatch(/board_route|plan.stack|points.*\[\[/);
});
test('cleanup reports the measured connection a kept item would open',async()=>{
 const text='(kicad_pcb (segment (start 0 0) (end 1 0) (net "N") (uuid "stub")))';
 const r=await nativeCleanup('',text,new Set(['N']),{},async t=>({violations:t.includes('stub')?[{type:'track_dangling',items:[{uuid:'stub'}]}]:[],unconnected_items:t.includes('stub')?[]:[{type:'unconnected_items',items:[{description:'Pad 1 [N] of J1'},{description:'Pad 2 [N] of J2'}]}]}));
 expect((r as any).kept[0].reason).toContain('removing it opens N between Pad 1 [N] of J1 and Pad 2 [N] of J2');
});
test('routing notices only contain current explicit facts',()=>{
 const a=adaptRoutingKeep({ledger:{plan:{id:'p'},scope:{version:1,nets:['N']}} as any,rules:{}},'krt',{acceptance:{schema:'KiCad project inputs',net_classes:{classes:{}},manufacturing_rules:{adopted:{}}}} as any,undefined,{net:'N',width:.3});
 expect(a.notices).toEqual(['krt: connect requests 0.3 mm on N.']);
});

test('KRT progress names stage nets opens and time without JSON or calls',async()=>{
 const {krtStageProgress}=await import('../src/layout/route');
 expect(krtStageProgress('connect',['--nets','A','B','--layers','F.Cu'],1.2,{JSON_SUMMARY_MIN:{pad_pairs_open:{count:1}},JSON_IMPROVEMENT_GATE:{verdict:'accept'}})).toBe('KRT connect; nets A, B; open 1; 1.2s');
});

test('worse measured clearance between the same moved items is new',()=>{
 const f=(actual:string,x:number)=>({type:'clearance',description:`Clearance violation (required 0.2000 mm; actual ${actual} mm)`,items:[{uuid:'track',description:'Track [N] on F.Cu',pos:{x,y:0}},{uuid:'pad',description:'Pad 1 [M] of U1',pos:{x,y:1}}]});
 expect(compareNativeFindings([f('0.1900',10)],[f('0.0100',60)]).added).toHaveLength(1);
});

test('router-present next steps are bounded, batched and contain no ready clear recipe',()=>{
 const nets=Array.from({length:8},(_,i)=>i===0?'GND':`SIGNAL_${i}`);
 const context={candidate:'edit',planId:'p',scopeNets:nets,routers:['krt','freerouting','fab_router','tracemaker'],opens:nets.map(net=>({net,endpoints:[]}))};
 const reply=editContractReply({violations:[],widening:null},'ws',context);
 expect(reply.text.split('\n').filter(l=>l.startsWith('Connect '))).toHaveLength(11);
 expect(reply.text.split('Next steps\n')[1]!.split('\n').length).toBeLessThanOrEqual(15);
 expect(reply.text.length).toBeLessThan(3500);
 expect(reply.next_calls.some(c=>(c.arguments as any).draw)).toBe(false);
 expect(reply.text).toContain('open nets: GND, SIGNAL_1');
 const calls=reply.text.split('\n').filter(l=>l.includes('board_edit {')).map(l=>l.slice(l.indexOf('board_edit ')));
 expect(calls).toEqual(reply.next_calls.map(c=>`${c.tool} ${JSON.stringify(c.arguments)}`));
 const many=editContractReply({violations:[],widening:null},'ws',{...context,opens:[...context.opens,{net:'EXTRA',endpoints:[]}]});
 expect(many.next_calls.filter(c=>(c.arguments as any).connect?.router==='krt')).toHaveLength(8);
 expect(many.text).toContain('1 more untried open nets');
 const capped=editContractReply({violations:[],widening:null},'ws',{...context,netLimit:2});
 expect(capped.next_calls.filter(c=>(c.arguments as any).connect?.router==='krt')).toHaveLength(2);
 const history=editContractReply({violations:[],widening:null},'ws',{...context,connectRuns:[{net:'GND',router:'fab_router'}]});
 expect((history.next_calls.find(c=>(c.arguments as any).connect?.router==='fab_router')!.arguments as any).connect).toEqual({net:'SIGNAL_1',nets:nets.slice(2),router:'fab_router'});
});
