import {test,expect} from 'bun:test';
import {mkdtemp,mkdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runConnectExperiments} from '../src/connect-experiments';
import {Connect,fillConnectFacts} from '../src/candidate-copper';
for(const paired of [false,true]) test(`KRT failure without suggestion offers variants (paired ${paired})`,async()=>{
 const dir=await mkdtemp(join(tmpdir(),'r11-')),pcb=join(dir,'b.kicad_pcb');
 await writeFile(pcb,'(kicad_pcb)');await writeFile(join(dir,'edit.json'),JSON.stringify({plan:{id:'test'}}));
 const reason='ROUTE FAILED - no rippable blockers found';
 const reply=await runConnectExperiments({requireProject:()=>({dir})} as any,dir,pcb,Connect.parse({net:'A',paired}),{} as any,async()=>{
  const out=join(dir,'.lastmile','connect-test');await mkdir(out,{recursive:true});
  await writeFile(join(out,'route-result.json'),JSON.stringify({log_tail:[reason],stages:[{JSON_SUMMARY:{failed:1,blockers:[{blocked_by:[{net:"BLOCKER",preexisting:true}]}]}}]}));return reason;
 });
 expect(reply).toContain(`Router: ${JSON.stringify(reason)}`);
 const call=JSON.parse(reply.split('Retry board_edit: ')[1]!);
 expect(call.connect.variants.some((v:any)=>v.movable_nets?.includes("BLOCKER"))).toBe(!paired);
 expect(call.connect.variants.some((v:any)=>v.router_options?.KICAD_RIP_PREEXISTING==="1")).toBe(true);
 expect(call.connect.paired).toBe(paired);expect(call.connect.variants.some((v:any)=>v.router_options.escalation==='fab')).toBe(true);
 expect(call.connect.variants.some((v:any)=>v.router_options['grid-step']===.05)).toBe(true);
 expect(reply.match(/Fabdesk sets/g)).toHaveLength(1);
});
test('fill facts omit unavailable fields',()=>{expect(fillConnectFacts({})).not.toContain('not recorded');});

test('proof prints one KiCad finding and one pair row',async()=>{
 const {editPresentation}=await import('../src/tools/edit-output');
 const f={type:'clearance',severity:'error',items:[{uuid:'track',description:'Track [N]',pos:{x:1,y:2}}]};
 const report={violations:[f,structuredClone(f)],unconnected_items:[],schematic_parity:[]};
 const r:any={stage:'proof',planId:'p',stop:false,candidate:{dir:'/p/c'},proof:{native_evidence:{before:{violations:[],unconnected_items:[],schematic_parity:[]},after:report},contract:{violations:[],widening:null},figures:{}},diff:{removed:[],added:[],moved:[],pin_net_changed:[],vias:[0,0],copper_changed_nets:{},pair_lengths:[{pair:['P','N'],before:[1,2],after:[3,4],difference:[1,1]}]}};
 const reply=editPresentation(r,'/p','result',undefined,{previousMeasurement:{report:{violations:[],unconnected_items:[],schematic_parity:[]},diff:r.diff}}).proofText;
 expect(reply.match(/Track \[N\]/g)).toHaveLength(1);expect(reply.match(/^Pair /gm)).toHaveLength(1);
 expect(reply).toContain('new since previous');
});
test('automatic KRT repair failure preserves the complete suggestion and settings',async()=>{
 const {editPresentation}=await import('../src/tools/edit-output');
 const r:any={stage:'proof',planId:'p',stop:false,candidate:{dir:'/p/c'},opens:[{net:'N',endpoints:[]}],repair:{attempts:[{action:'taps',engines:['krt'],message:'ROUTE FAILED; try a finer grid, e.g. --grid-step 0.03 --clearance 0.12 --track-width 0.15'}]},proof:{contract:{violations:[],widening:null},figures:{}}};
 const reply=editPresentation(r,'/p','result',undefined,{scopeNets:['N']}).proofText;
 expect(reply.match(/Fabdesk sets/g)).toHaveLength(1);
 const call=JSON.parse(reply.split('Retry board_edit: ')[1]!.split('\n')[0]!);
 expect(call.connect.variants).toContainEqual({router_options:{'grid-step':.03,clearance:.12,'track-width':.15}});
 expect(call.connect.variants).toContainEqual({router_options:{escalation:'fab'}});
});
test('apply reconnection reports settings and a ready variants call',async()=>{
 const {describeEdit}=await import('../src/tools/board-edit');
 const reply=describeEdit({stage:'apply',mode:'apply',planId:'p',verdict:'PASS apply',impact:{verdict:'PASS impact'},impactLines:[],candidate:{dir:'candidate',pcb:'candidate/board.kicad_pcb'},repair:{available:true,routeAgain:['N'],attempts:[{action:'taps',engines:['krt'],message:'ROUTE FAILED',open:1}]}} as any,null);
 expect(reply.match(/Fabdesk sets/g)).toHaveLength(1);
 const call=JSON.parse(reply.split('Retry board_edit: ')[1]!.split('\n')[0]!);
 expect(call.connect.variants).toContainEqual({router_options:{escalation:'fab'}});
});

test.skipIf(!process.env.FABDESK_KRT_DIR)('fix: installed KRT environment defaults and retry levers',async()=>{
 const {krtSettings,krtRetry}=await import('../src/connect-retry');
 const root=process.env.FABDESK_KRT_DIR!;
 const header=await krtSettings(root);
 for(const name of ['KICAD_RIP_PREEXISTING','KICAD_RECONCILE_RIP_ESCALATION','KICAD_FINALIZE_RIP']) expect(header).toContain(`${name} 0 (1)`);
 for(const paired of [false,true]) {
 const call=krtRetry({net:'A',paired,movable_nets:paired?[]:['OLD']},'ROUTE FAILED - no rippable blockers found','c','p',{},['B']);
 expect(call.connect.variants).toContainEqual({router_options:{KICAD_RIP_PREEXISTING:'1'}});
 expect(call.connect.variants.some(v=>'movable_nets' in v)).toBe(!paired);
 }
});

test('fix: distinct KiCad rule descriptions and layers survive deduplication',async()=>{
 const {edit}=await import('@fabdesk/board-workflow');
 const f=(description:string,layer:string)=>({type:'items_not_allowed',severity:'error',description,items:[{uuid:'item',pos:{x:1,y:2},layer}]});
 const a=f('keepout A','F.Cu'),b=f('keepout B','F.Cu'),c=f('keepout A','B.Cu');
 const report={violations:[a,b,c,structuredClone(a)],unconnected_items:[],schematic_parity:[]};
 const result=edit.editMeasurementComparisons(report,{violations:[],unconnected_items:[],schematic_parity:[]},undefined,undefined,null);
 expect(result.uneditedLines.filter(l=>l.startsWith('items_not_allowed'))).toHaveLength(3);
 expect(result.uneditedLines).toContain('KiCad lists 1 of these twice.');
});
