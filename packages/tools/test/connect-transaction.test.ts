import {test,expect} from 'bun:test';
import {mkdtemp,mkdir,readFile,readdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {connectCandidate,Connect} from '../src/candidate-copper';
import type {layout} from '@fabdesk/board-workflow';

for(const router of ['krt','fab_router'] as const) for(const measurement of ['failed','success','regression','unavailable-before','unavailable-after'] as const) test(`${router} movable connect: ${measurement}`,async()=>{
 const success=measurement==='success'||measurement==='regression';
 const drcFiles:string[]=[];
 const dir=await mkdtemp(join(tmpdir(),'connect-transaction-'));
 const pcb=join(dir,'board.kicad_pcb');
 const copper=(net:string,end:number)=>`(segment (start 0 0) (end ${end} 0) (width 0.2) (layer "F.Cu") (net "${net}") (uuid "${net}"))`;
 const original=`(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (footprint "X" (layer "F.Cu") (at 0 0) (property "Reference" "U1") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "TARGET"))) ${copper('TARGET',1)} ${copper('OTHER',1)})`;
 const routed=original.replace(copper('OTHER',1),copper('OTHER',2)).replace(copper('TARGET',1),copper('TARGET',3));
 await writeFile(pcb,original);
 await writeFile(join(dir,'board.kicad_pro'),JSON.stringify({net_settings:{classes:[{name:'Default',track_width:.2}]}}));
 const krt=join(dir,'fake-krt'); await mkdir(join(krt,'src/plugins'),{recursive:true});
 const host:layout.LayoutHost={tools:{krt,tracemaker:null,kicadCli:null},
  spawn:async(cmd,opts)=>{if(cmd.some(s=>s.endsWith("inspect-options.py"))){await writeFile(opts.log,'CONNECT_OPTIONS:{"grid-step":{"default":0.1,"nargs":null},"max-ripup":{"default":5,"nargs":null}}\n');return {code:0,wallS:0};}if(measurement==='regression'){expect(cmd).toContain('0.025');expect(cmd).toContain('--max-ripup');expect(opts.env?.KICAD_RECONCILE_RIP_ESCALATION).toBe('1');}const i=cmd.findIndex(s=>s.endsWith('/route.py'));await writeFile(cmd[i+2]!,routed);await writeFile(opts.log,'Single-ended: 0/1 routed\nJSON_SUMMARY: {"successful":1,"failed":0,"scope":"reconciliation-subset"}\n');return {code:0,wallS:0};},
  scoreDrc:async(file,out)=>{drcFiles.push(out);if(measurement===`unavailable-${out.endsWith('connect-before-drc.json')?'before':'after'}`)throw Error('KiCad timed out on candidate');const changed=(await readFile(file,'utf8')).includes(copper('OTHER',2));const unconnected=success&&changed?(measurement==='regression'?[{items:[{net:'OTHER',description:'Pad 1 [OTHER]'}]}]:[]):[{items:[{description:'Pad 1 [TARGET]',pos:{x:1,y:2},layer:'F.Cu'},{description:'Pad 2 [TARGET]',pos:{x:3,y:4},layer:'F.Cu'}]}];await writeFile(out,JSON.stringify({violations:[],unconnected_items:unconnected}));return {violations:[],unconnected:unconnected.length,parity:0};},
  courtyardDrc:async()=>[],memAvailableGiB:async()=>30,diskFreeGiB:async()=>30};
 const ctx={requireProject:()=>({dir}),signal:new AbortController().signal} as any;
 const bench={ws:join(dir,'.lastmile'),host,deps:()=>({engine:{run:async({},{out}:any)=>{await mkdir(out,{recursive:true});await writeFile(join(out,'board.kicad_pcb'),routed);return {dir:out,info:{}};}}})} as any;
 const reply=await connectCandidate(ctx,dir,pcb,Connect.parse({net:'TARGET',router,movable_nets:['OTHER'],...(router==='krt' && measurement==='regression'?{router_options:{'grid-step':.025,'max-ripup':2,KICAD_RECONCILE_RIP_ESCALATION:1}}:{})}),bench);
 if(success){expect(await readFile(pcb,'utf8')).toContain(copper('OTHER',2));expect(reply.split('\n')[0]).toContain(`moved: OTHER +1.00 mm (open 0 → ${measurement==='regression'?1:0})`);}
 else {
  expect(await readFile(pcb,'utf8')).toBe(original);
  if(measurement.startsWith('unavailable')){
   expect(reply.split('\n')[0]).toContain('not applied: KiCad connectivity could not be measured (KiCad timed out on candidate); router result in .lastmile/connect-');
   expect(reply.split('\n')[0]).not.toContain('connect failed');
  } else {
   expect(reply.split('\n')[0]).toContain('connect failed; nothing else changed');
   expect(reply).toContain('1, 2 on F.Cu');
  }
 }
 const runs=await readdir(join(dir,'.lastmile'));
 expect(runs.filter(n=>n.endsWith('-before-drc.json'))).toEqual([]);
 const run=runs.find(n=>n.startsWith('connect-') && !n.endsWith('-options'))!;
 expect(drcFiles).toContain(join(dir,'.lastmile',run,'connect-before-drc.json'));
});
