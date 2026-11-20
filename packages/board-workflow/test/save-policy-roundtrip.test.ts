import {expect,test} from 'bun:test';
import {readFile,writeFile} from 'node:fs/promises';
import {evaluateSave,type SaveBundle} from '../src/save/evaluate';
import captures from './fixtures/save-project-roundtrip.json';

for(const [name,pair] of Object.entries(captures)) test(`captured KiCad project round trip: ${name}`,async()=>{
 const pcb='board.kicad_pcb', pro='board.kicad_pro';
 const baseline:SaveBundle={pcb,files:{[pcb]:'(kicad_pcb (version 20260101))',[pro]:JSON.stringify(pair.before)}};
 const candidate={...baseline,files:{...baseline.files,[pro]:JSON.stringify(pair.after)}};
 // Replay the captured runtime save, rather than copying defaults from the candidate.
 const runtime={version:`captured-${name}`,measure:async()=>({violations:[],unconnected_items:[]}),normalizeProject:async(board:string)=>{
  const path=board.replace('.kicad_pcb','.kicad_pro');
  const current=JSON.parse(await readFile(path,'utf8'));
  if(JSON.stringify(current)===JSON.stringify(pair.before)) await writeFile(path,JSON.stringify(pair.after));
 }};
 const e=await evaluateSave(candidate,baseline,{requestedNets:[],sourceFresh:true},runtime);
 expect(e.rules.find(r=>r.id==='native-policy')?.status).toBe('pass');
 expect(e.verdict).toBe('saveable');
});

test('normalized policy caches bind all inputs and runtime; changes still refuse',async()=>{
 const pcb='board.kicad_pcb',pro='board.kicad_pro';
 const make=(settings:unknown,net_settings:unknown={},dru='(version 1)') :SaveBundle=>({pcb,files:{[pcb]:'(kicad_pcb)',[pro]:JSON.stringify({board:{design_settings:settings},net_settings}),'board.kicad_dru':dru}});
 const baseline=make({rules:{min_clearance:0.3},rule_severities:{clearance:'error'}});
 let calls=0;
 const owner={};
 const runtime={version:'runtime-1',policyCacheOwner:owner,measure:async()=>({violations:[],unconnected_items:[]}),normalizeProject:async(board:string)=>{
  calls++;
  expect(board).not.toBe(pcb);
  // No defaults are needed here; preserve each independent input's actual policy.
  const path=board.replace('.kicad_pcb','.kicad_pro');
  const pro=JSON.parse(await readFile(path,'utf8'));
  pro.meta={version:4};
  await writeFile(path,JSON.stringify(pro));
 }};
 const run=(candidate:SaveBundle,rt=runtime)=>evaluateSave(candidate,baseline,{requestedNets:[],sourceFresh:true},rt);
 expect((await run(baseline)).verdict).toBe('saveable');
 expect(calls).toBe(1);
 expect((await run(baseline)).verdict).toBe('saveable');expect(calls).toBe(1);
 for(const candidate of [
  make({rules:{min_clearance:0.3},rule_severities:{clearance:'ignore'}}),
  make({rules:{},rule_severities:{clearance:'error'}}),
  make({rules:{min_clearance:0.2},rule_severities:{clearance:'error'}}),
  make({rules:{min_clearance:0.3},rule_severities:{clearance:'error'}},{classes:[{name:'Default',clearance:0.1}]}),
  make({rules:{min_clearance:0.3},rule_severities:{clearance:'error'}},{},''),
  make({rules:{min_clearance:0.3},rule_severities:{clearance:'error'},drc_exclusions:['new error']}),
 ]) expect((await run(candidate)).verdict).toBe('unknown');
 expect(calls).toBe(7);
 await run(baseline,{...runtime,version:'runtime-2'});expect(calls).toBe(8);
 expect(baseline.files[pro]).not.toContain('meta');
 const failed=await run(baseline,{...runtime,version:'failed',normalizeProject:async()=>{throw new Error('cannot save');}});
 expect(failed.verdict).toBe('unknown');
});

test('null and empty native maps are equivalent without ignoring map contents',async()=>{
 const pcb='board.kicad_pcb';
 const make=(net_colors:unknown):SaveBundle=>({pcb,files:{[pcb]:'(kicad_pcb)','board.kicad_pro':JSON.stringify({net_settings:{net_colors}})}});
 const runtime={version:'maps',measure:async()=>({violations:[],unconnected_items:[]})};
 expect((await evaluateSave(make({}),make(null),{requestedNets:[],sourceFresh:true},runtime)).verdict).toBe('saveable');
 expect((await evaluateSave(make({A:'red'}),make(null),{requestedNets:[],sourceFresh:true},runtime)).verdict).toBe('unknown');
});
