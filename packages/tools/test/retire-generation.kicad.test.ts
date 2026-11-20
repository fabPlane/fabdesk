import { test, expect } from 'bun:test';
import { existsSync } from 'node:fs';
import { cp, mkdir, writeFile, readFile, readdir, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRegistry, type CoreServices } from '../src';
import { contextFactory, mockServices, tempProject } from './mock-services';
import { runDrc } from '../../kicad/src/drc';
import { parseBoard, edit } from '@fabdesk/board-workflow';
const binary='/home/shane/fabdesk-combined-toolfacts/dist/pcb/linux-x64/kicad/kicad-cli';
const seeds='/home/shane/fabdesk-evals/seeds/core-suite-recovered-2026-11-17';
for(const seed of ['555-move-led','io-swap-usba']) for(const legacy of [false,true])
 test.skipIf(!existsSync(binary)||!existsSync(seeds))(`${seed}: check, move and save; legacy=${legacy}`,async()=>{
 const project=await tempProject('retire-native');
 await cp(join(seeds,seed),project.dir,{recursive:true});
 const home=join(project.dir,'.fabdesk/board');
 const records:Record<string,string>={};
 if(legacy){
  for(const name of ['acceptance','circuit','mechanical','heights']) records[`requirements/${name}.json`]=JSON.stringify({legacy:name,edit_policy:{forbid_choices:['stack.board_setup']}});
  records['onboard.json']='{"legacy":true}';records['onboard-confirmed.json']='{"by":"owner","legacy":true}';
  for(const [name,text] of Object.entries(records)){await mkdir(join(home,name,'..'),{recursive:true});await writeFile(join(home,name),text);}
 }
 const base=mockServices([project]);
 const cli={path:binary,version:'10.99'};
 // Native CLI measures both the candidate and the saved board. The test transport copies
 // the candidate at the IPC boundary because the sandbox cannot open the bridge socket.
 const services:CoreServices={...base,kicad:{...base.kicad,resolveCli:async()=>cli,runDrc},boardAdopt:{adopt:async({target,candidate})=>{
  await copyFile(candidate,target);return {delta:{removed:{},added:{},changed:{}},residual:{removed:{},added:{},changed:{}},targetSha256Before:'',targetSha256After:'',timingsMs:{},kicadCli:binary};
 }}};
 const registry=createRegistry();
 const call=async(tool:string,args:object)=>{
  const def=registry.get(tool)!;
  const ctx=await contextFactory(services,project)({def,projectRef:undefined,signal:new AbortController().signal,progress:()=>{}} as never);
  return def.handler(args as never,ctx) as Promise<any>;
 };
 await call('board_check',{});
 const text=await readFile(join(project.dir,'board.kicad_pcb'),'utf8');
 const fp=[...parseBoard(text).footprints.values()].find(f=>!f.locked&&f.pins&&Object.keys(f.pins).length)!;
 const applied=await call('board_edit',{mode:'apply',plan:{id:'move-native',move:[{ref:fp.ref,to:[fp.x+.2,fp.y,fp.rot]}]},adopt:true});
 const full=JSON.parse(await readFile(join(project.dir,applied.json.files.result),'utf8'));
 const result=await call('board_edit',{mode:'proof',candidate:full.candidate.dir,plan:{id:'move-native'},adopt:true});
 expect(result.text).toContain('Saved');
 expect(parseBoard(await readFile(join(project.dir,'board.kicad_pcb'),'utf8')).footprints.get(fp.ref)!.x).toBeCloseTo(fp.x+.2,5);
 const generated=(await readdir(home,{recursive:true})).filter(p=>/requirements\/|onboard(?:-confirmed)?\.json$/.test(p));
 expect(generated.sort()).toEqual(Object.keys(records).sort());
 for(const [name,bytes] of Object.entries(records)) expect(await readFile(join(home,name),'utf8')).toBe(bytes);
 },120000);
