import {expect,test,spyOn} from 'bun:test';
import * as fileIO from '../src/fs';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,relative} from 'node:path';
import {createRegistry,type CoreServices} from '../src';
import {edit} from '@fabdesk/board-workflow';
import {adoptCandidate,adoptionPreflight} from '../src/board-adopt';
import {contextFactory,mockServices,tempProject} from './mock-services';
async function setup(mode='valid') {
 const project=await tempProject('save-enforce');
 const before='(kicad_pcb (version 20260101))',after='(kicad_pcb (version 20260101) (gr_text "candidate"))';
 await writeFile(join(project.dir,'board.kicad_pcb'),before);
 const candidate=join(await mkdtemp(join(tmpdir(),'save-enforce-candidate-')),'board.kicad_pcb');await writeFile(candidate,after);
 const base=mockServices([project]);let written=false;
 const services:CoreServices={...base,boardAdopt:{adopt:async(i:any)=>{
  await writeFile(i.target,(await readFile(i.candidate,"utf8"))+(mode==="persisted-short"?"\n(normalized-short)":""));written=true;
  return {delta:{removed:{},added:{},changed:{}},residual:{removed:{},added:{},changed:{}},targetSha256Before:'a',targetSha256After:'b',timingsMs:{},kicadCli:'test'};
 }},kicad:{...base.kicad,runDrc:async(_:any,o:any)=>{
  const text=await readFile(o.board,'utf8');
  const violations=(mode==='short' && text.includes('candidate')) || (mode==='persisted-short' && text.includes('normalized-short')) ? [{type:'shorting_items',severity:'error',items:[{uuid:'short',description:'track [N]',pos:{x:0,y:0}}]}]:[];
  const count=mode==='progress' ? Number(/opens-(\d+)/.exec(text)?.[1]??0) : 0;
  const unconnected_items=Array.from({length:count},(_,n)=>({type:'unconnected_items',severity:'error',items:[{uuid:`pad-${n}`,net:'A',description:'Pad [A]',pos:{x:n,y:0}}]}));
  await writeFile(o.outFile,JSON.stringify({violations,unconnected_items,filledBoard:text}));
  return {violations:[],unconnected:[],schematicParity:[],counts:{errors:violations.length,warnings:0,unconnected:0}};
 }} as any};
 const ctx=await contextFactory(services,project)({def:createRegistry().get('board_job')!,projectRef:undefined,signal:new AbortController().signal,progress:()=>{}} as never);
 return {project,candidate,before,after,ctx,services};
}
test('bare unchanged authorized candidate saves with an enforced receipt',async()=>{
 const s=await setup();expect((await adoptionPreflight(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'valid'})).pass).toBe(true);
 const r=await adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'valid'});
 expect((r.data as any).saveStatus.verdict).toBe('saveable');expect(r.text).toContain('saved');
});
for(const mode of ['short','persisted-short']) test(`${mode} refuses, restores exact bytes, retains candidate and recovery calls`,async()=>{
 const s=await setup(mode);let error:any;
 try{await adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:mode});}catch(e){error=e;}
 expect(error).toBeDefined();expect(error.data.nextCalls.length).toBeGreaterThan(0);
 expect(await readFile(join(s.project.dir,'board.kicad_pcb'),'utf8')).toBe(s.before);
 expect(await readFile(s.candidate,'utf8')).toBe(s.after);
});
test('candidate changed during saved-file recovery is refused',async()=>{
 const s=await setup();s.services.design.withSavedFilesRecovery=async(_p,run)=>{await writeFile(s.candidate,s.after+'\n');return run();};
 await expect(adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'race'})).rejects.toThrow('changed');
 expect(await readFile(join(s.project.dir,'board.kicad_pcb'),'utf8')).toBe(s.before);
});
for(const file of ['board.kicad_pro','.fabdesk/board/review/intent.json','.fabdesk/board/save-rule-provenance.json']) test(`source dependency changed during recovery: ${file}`,async()=>{
 const s=await setup();s.services.design.withSavedFilesRecovery=async(_p,run)=>{await mkdir(join(s.project.dir,file,'..'),{recursive:true});await writeFile(join(s.project.dir,file),'{}');return run();};
 await expect(adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'stale rules'})).rejects.toThrow('changed');
 expect(await readFile(join(s.project.dir,'board.kicad_pcb'),'utf8')).toBe(s.before);
});
test('failure after writing board and project restores every backed-up design file with a readback receipt',async()=>{
 const s=await setup();const pro=join(s.project.dir,'board.kicad_pro');await writeFile(pro,'{"original":true}');
 s.services.boardAdopt!.adopt=async i=>{await writeFile(i.target,'(kicad_pcb partial)');await writeFile(pro,'{"partial":true}');throw Error('injected after project write');};
 let error:any;try{await adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'inject'});}catch(e){error=e;}
 expect(error.data.rollback.restored).toBe(true);expect(error.data.rollback.files.map((f:any)=>f.path)).toContain('board.kicad_pro');
 expect(await readFile(pro,'utf8')).toBe('{"original":true}');expect(await readFile(join(s.project.dir,'board.kicad_pcb'),'utf8')).toBe(s.before);
 expect(await readFile(s.candidate,'utf8')).toBe(s.after);
});
test('confirmed unsupported owner constraint refuses with provenance instead of silently passing',async()=>{
 const s=await setup();const dir=join(s.project.dir,'.fabdesk/board/requirements');await mkdir(dir,{recursive:true});
 await writeFile(join(dir,'acceptance.json'),'{"clearance":0.2}');
 await writeFile(join(s.project.dir,'.fabdesk/board/save-rule-provenance.json'),JSON.stringify({'.fabdesk/board/requirements/acceptance.json/clearance':{source:'owner request',value:0.2,confirmed:true}}));
 const p=await adoptionPreflight(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'owner'});expect(p.pass).toBe(false);
 await expect(adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'owner'})).rejects.toThrow('owner');
 expect(await readFile(join(s.project.dir,'board.kicad_pcb'),'utf8')).toBe(s.before);
});

test('managed progress saves keep or shrink durable debt and refuse growth',async()=>{
 const s=await setup('progress');const dir=join(s.candidate,'..');
 for(const [count,save] of [[2,true],[1,true],[3,false]] as const) {
  const before=await readFile(join(s.project.dir,'board.kicad_pcb'),'utf8');
  await mkdir(join(dir,'before'),{recursive:true});await writeFile(join(dir,'before/board.kicad_pcb'),before);
  await writeFile(join(dir,'origin.json'),JSON.stringify({project:s.project.dir,files:await edit.designFileHashes(s.project.dir)}));
  await writeFile(join(dir,'edit.json'),JSON.stringify({plan:{id:'progress'},impact:{},applied:{net_changes:[],swaps:[],adds:[],symbols:0},scope:{version:1,nets:['A']}}));
  await writeFile(s.candidate,`(kicad_pcb (version 20260101) ; opens-${count}\n)`);
  if(save) {
   const r=await adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'progress'});
   expect(r.data.saveStatus).toMatchObject({verdict:'saveable-unfinished',unfinishedCount:count,byCount:true});
   expect(r.text).toContain(`saved, unfinished: ${count} to go`);
   const point=JSON.parse(await readFile(join(s.project.dir,'.fabdesk/board-history',`${r.data.timelinePoint!.slice(6)}.json`),'utf8'));
   expect(point.toFinish).toHaveLength(count);
  } else {
   await expect(adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'growth'})).rejects.toThrow('open-connections');
   expect(await readFile(join(s.project.dir,'board.kicad_pcb'),'utf8')).toBe(before);
  }
 }
});

for(const failAt of [1,2,3,4]) test(`rollback reads back all files after injected design write ${failAt}`,async()=>{
 const s=await setup();const dir=join(s.candidate,'..');
 const originals:Record<string,string>={'a.kicad_sch':'original a','b.kicad_sch':'original b','board.kicad_pro':'{}','board.kicad_pcb':s.before};
 for(const [path,text] of Object.entries(originals)) if(path!=='board.kicad_pcb') await writeFile(join(s.project.dir,path),text);
 await writeFile(join(dir,'origin.json'),JSON.stringify({project:s.project.dir,files:await edit.designFileHashes(s.project.dir)}));
 await writeFile(join(dir,'a.kicad_sch'),'changed a');await writeFile(join(dir,'b.kicad_sch'),'changed b');
 s.services.boardAdopt!.adopt=async i=>{
  await fileIO.writeAtomic(i.target,await readFile(i.candidate));
  await fileIO.writeAtomic(join(s.project.dir,'board.kicad_pro'),'{}');
  throw Error('all design writes completed without injected failure');
 };
 const originalWrite=fileIO.writeAtomic;let writes=0;
 const fault=spyOn(fileIO,'writeAtomic').mockImplementation(async(path,bytes)=>{
  await originalWrite(path,bytes);
  if(Object.hasOwn(originals,relative(s.project.dir,path)) && ++writes===failAt) throw Error(`injected after write ${failAt}`);
 });
 try {
  let error:any;try{await adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'each write'});}catch(e){error=e;}
  expect(error.message).toContain(`injected after write ${failAt}`);expect(error.data.rollback.restored).toBe(true);
  for(const [path,text] of Object.entries(originals)) expect(await readFile(join(s.project.dir,path),'utf8')).toBe(text);
  expect(await readFile(s.candidate,'utf8')).toBe(s.after);
 }finally{fault.mockRestore();}
});

test('bare and recognized edit candidates enforce the same save verdict for the same board',async()=>{
 const s=await setup();await writeFile(s.candidate,s.before);
 const bare=await adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'bare'});
 const dir=join(s.candidate,'..');await mkdir(join(dir,'before'),{recursive:true});
 await writeFile(join(dir,'before/board.kicad_pcb'),s.before);
 await writeFile(join(dir,'origin.json'),JSON.stringify({project:s.project.dir,files:await edit.designFileHashes(s.project.dir)}));
 await writeFile(join(dir,'edit.json'),JSON.stringify({plan:{id:'same'},impact:{},applied:{net_changes:[],swaps:[],adds:[],symbols:0},scope:{version:1,nets:[]}}));
 const recognized=await adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'recognized'});
 expect(recognized.data.saveStatus).toEqual(bare.data.saveStatus);
});
