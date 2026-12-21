/** Opt-in integration: needs SAVE_NATIVE_CLI and permission to listen for KiCad api-server. */
import {expect,test} from 'bun:test';
import {cp,mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {edit} from '@fabdesk/board-workflow';
import {adoptCandidate} from '../src/board-adopt';
import {createRegistry} from '../src';
import {contextFactory,mockServices,tempProject} from './mock-services';
const cli=process.env.SAVE_NATIVE_CLI;
// Fixture location is configurable so the test can run outside the diagnostic worktree.
const seeds=process.env.SAVE_NATIVE_SEEDS ?? '/home/shane/fabdesk-evals/runs/diagnostics/check-alignment-2026-11-20/piece-2/frozen';
for(const seed of ['555-move-led','555-second-led','ffc-rotate','io-swap-usba','stickhub']) for(const text of [false,true]) {
 (cli?test:test.skip)(`real adoptBoard saves ${seed}, comment text ${text}`,async()=>{
  const {adoptBoard}=await import('../../../apps/core/src/workflow-adopt');
  const {runDrc}=await import('../../kicad/src');
  const project=await tempProject('save-real-adopter');
  const candidateDir=await mkdtemp(join(tmpdir(),'save-real-candidate-'));
  try {
   await cp(join(seeds,seed),project.dir,{recursive:true});
   const pcb=seed==='stickhub'?'StickHub.kicad_pcb':'board.kicad_pcb';
   let before=await readFile(join(project.dir,pcb),'utf8');
   if(!text) {
    const {topLevelSpans,parseSexpr,kid}=await import('@fabdesk/board-workflow');
    const fp=topLevelSpans(before,'footprint')[0];
    if(fp && !kid(parseSexpr(before.slice(fp.start,fp.end)),'locked')) {
     before=before.slice(0,fp.start)+before.slice(fp.start).replace(/(\(footprint\s+"[^"]*")/, '$1 (locked yes)');
     await writeFile(join(project.dir,pcb),before);
    }
   }
   const content=text?before.slice(0,before.lastIndexOf(')'))+`(gr_text "save check" (at 0 0) (layer "Cmts.User") (uuid "${randomUUID()}") (effects (font (size 1 1) (thickness 0.15))))\n)` :before;
   const candidate=join(candidateDir,pcb);
   await writeFile(candidate,content);
   await writeFile(join(candidateDir,'origin.json'),JSON.stringify({project:project.dir,files:await edit.designFileHashes(project.dir)}));
   const services=mockServices([project]);
   services.kicad.resolveCli=async()=>({path:resolve(cli!),version:'native-save-integration'});
   services.kicad.runDrc=runDrc;
   services.boardAdopt={adopt:adoptBoard};
   const ctx=await contextFactory(services,project)({def:createRegistry().get('board_job')!,projectRef:undefined,signal:new AbortController().signal,progress:()=>{}} as never);
   const saved=await adoptCandidate(ctx,{candidate,board:pcb,reason:'real adopter integration'});
   expect(saved.text).toStartWith(`Saved ${pcb}`);
   expect(saved.data.canonicalDrc.status).toBe('measured');
   expect(saved.text).toContain('KiCad DRC of the saved board:');
   if(!text && saved.data.locks) expect(saved.data.locks.changed).toEqual([]);
   if(!text) {
    expect(saved.text).not.toContain('KiCad locked items');
    expect(saved.text).not.toContain('KiCad locks');
   }
   if(text) expect(await readFile(join(project.dir,pcb),'utf8')).toContain('save check');
  } finally {await rm(candidateDir,{recursive:true,force:true});}
 },180_000);
}

const lockSeed=process.env.SAVE_LOCK_SEED;
(cli && lockSeed ? test : test.skip)('real copied FFC save reports removed USB locks',async()=>{
 const {adoptBoard}=await import('../../../apps/core/src/workflow-adopt');
 const {runDrc}=await import('../../kicad/src');
 const project=await tempProject('save-lock-real');
 const candidateDir=await mkdtemp(join(tmpdir(),'save-lock-real-'));
 try {
  await cp(lockSeed!,project.dir,{recursive:true});
  const before=await readFile(join(project.dir,'board.kicad_pcb'),'utf8');
  const {parseSexpr,kid,topLevelSpans}=await import('@fabdesk/board-workflow');
  let candidateText=before;
  const ids:string[]=[];
  for(const span of ['segment','via','arc'].flatMap(k=>topLevelSpans(before,k)).sort((a,b)=>b.start-a.start)) {
   const block=before.slice(span.start,span.end),node=parseSexpr(block);
   if(!String(kid(node,'net')?.[1]).startsWith('USB_A') || !/\(locked yes\)/.test(block))continue;
   ids.push(String(kid(node,'uuid')?.[1]));
   candidateText=candidateText.slice(0,span.start)+block.replace('(locked yes)','(locked no)')+candidateText.slice(span.end);
  }
  expect(ids.length).toBeGreaterThan(0);
  const candidate=join(candidateDir,'board.kicad_pcb');
  await writeFile(candidate,candidateText);
  const services=mockServices([project]);
  services.kicad.resolveCli=async()=>({path:resolve(cli!),version:'native-lock-save'});
  services.kicad.runDrc=runDrc; services.boardAdopt={adopt:adoptBoard};
  const ctx=await contextFactory(services,project)({def:createRegistry().get('board_job')!,projectRef:undefined,signal:new AbortController().signal,progress:()=>{}} as never);
  const saved=await adoptCandidate(ctx,{candidate,board:'board.kicad_pcb',reason:'removed USB locks regression',locks_approved:'Unlock USB'});
  expect(saved.data.locks?.removed.map(i=>i.uuid).sort()).toEqual(ids.sort());
  expect(saved.text).toContain('KiCad locks removed:');
  expect(saved.text).toContain('USB_A_DP');
  expect(saved.text).toContain('USB_A_DN');
  expect(saved.data.canonicalDrc.status).toBe('measured');
  console.log(saved.text.split('\n').filter(l=>l.startsWith('KiCad locks removed:')).join('\n'));
 } finally {await rm(candidateDir,{recursive:true,force:true});await rm(project.dir,{recursive:true,force:true});}
},180_000);
