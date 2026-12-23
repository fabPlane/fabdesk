import {expect,test,spyOn} from 'bun:test';
import * as fileIO from '../src/fs';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,relative} from 'node:path';
import {createRegistry,type CoreServices} from '../src';
import {edit} from '@fabdesk/board-workflow';
import {adoptCandidate} from '../src/board-adopt';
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
  const live=(v:any)=>({rule:v.type,severity:v.severity,description:v.type,items:v.items,coordinates:[],layers:[],nets:[],objectIds:[],affectedGeometry:[],signature:v.type});
  return {violations:violations.map(live),unconnected:unconnected_items.map(live),schematicParity:[],counts:{errors:violations.length,warnings:0,unconnected:unconnected_items.length}};
 }} as any};
 const ctx=await contextFactory(services,project)({def:createRegistry().get('board_job')!,projectRef:undefined,signal:new AbortController().signal,progress:()=>{}} as never);
 return {project,candidate,before,after,ctx,services};
}
test('a bare candidate saves',async()=>{
 const s=await setup();
 const r=await adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'valid'});
 expect(r.text).toStartWith('Saved board.kicad_pcb');expect(await readFile(join(s.project.dir,'board.kicad_pcb'),'utf8')).toBe(s.after);
});
for(const mode of ['short','persisted-short']) test(`${mode}: a KiCad error on the saved board is reported, not refused`,async()=>{
 const s=await setup(mode);
 const r=await adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:mode});
 expect(r.text).toContain('KiCad DRC of the saved board: 1 errors');
 expect(r.text).toContain('shorting_items: track [N] @(0, 0)');
 expect(await readFile(s.candidate,'utf8')).toBe(s.after);
});
test('candidate changed during saved-file recovery is refused',async()=>{
 const s=await setup();s.services.design.withSavedFilesRecovery=async(_p,run)=>{await writeFile(s.candidate,s.after+'\n');return run();};
 await expect(adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'race'})).rejects.toThrow('changed');
 expect(await readFile(join(s.project.dir,'board.kicad_pcb'),'utf8')).toBe(s.before);
});
test('replaceNewer cannot approve an edit made while waiting for the save',async()=>{
 const s=await setup();let edits=0;s.services.design.withSavedFilesRecovery=async(_p,run)=>{await writeFile(join(s.project.dir,'board.kicad_pcb'),`(kicad_pcb user ${++edits})`);return run();};
 await expect(adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'race'})).rejects.toThrow('board.kicad_pcb changed in the project while the save was waiting');
 expect(await readFile(join(s.project.dir,'board.kicad_pcb'),'utf8')).toBe('(kicad_pcb user 1)');
 await expect(adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'race',replaceNewer:true})).rejects.toThrow('board.kicad_pcb changed');
 expect(await readFile(join(s.project.dir,'board.kicad_pcb'),'utf8')).toBe('(kicad_pcb user 2)');
 expect(await readFile(s.candidate,'utf8')).toBe(s.after);
 s.services.design.withSavedFilesRecovery=async(_p,run)=>run();
 await adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'reviewed',replaceNewer:true});
 expect(await readFile(join(s.project.dir,'board.kicad_pcb'),'utf8')).toBe(s.after);
});
test('failure after writing board and project restores every backed-up design file with a readback receipt',async()=>{
 const s=await setup();const pro=join(s.project.dir,'board.kicad_pro');await writeFile(pro,'{"original":true}');
 s.services.boardAdopt!.adopt=async i=>{await writeFile(i.target,'(kicad_pcb partial)');await writeFile(pro,'{"partial":true}');throw Error('injected after project write');};
 let error:any;try{await adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'inject'});}catch(e){error=e;}
 expect(error.data.rollback.restored).toBe(true);expect(error.data.rollback.files.map((f:any)=>f.path)).toContain('board.kicad_pro');
 expect(await readFile(pro,'utf8')).toBe('{"original":true}');expect(await readFile(join(s.project.dir,'board.kicad_pcb'),'utf8')).toBe(s.before);
 expect(await readFile(s.candidate,'utf8')).toBe(s.after);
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

test('unfinished progress saves: each save reports KiCad\'s unconnected items, whatever the count',async()=>{
 const s=await setup('progress');
 for(const count of [2,1,3]) {
  await writeFile(s.candidate,`(kicad_pcb (version 20260101) ; opens-${count}\n)`);
  const r=await adoptCandidate(s.ctx,{candidate:s.candidate,board:'board.kicad_pcb',reason:'progress'});
  expect(r.text).toContain(`KiCad DRC of the saved board: 0 errors, ${count} unconnected`);
  expect(r.text.match(/^unconnected_items: Pad \[A\]/gm)).toHaveLength(count);
 }
});
