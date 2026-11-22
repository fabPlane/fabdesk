import {test,expect} from 'bun:test';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runConnectExperiments} from '../src/connect-experiments';
import {Connect} from '../src/candidate-copper';
import {edit} from '@fabdesk/board-workflow';
import {readConnectRuns} from '../src/tools/edit-output';
for(const keep of [undefined,1]) test(`variants copy, compare, ledger and keep ${keep}`,async()=>{
 const dir=await mkdtemp(join(tmpdir(),'connect-variants-')),pcb=join(dir,'board.kicad_pcb');
 const text='(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)))';
 await writeFile(pcb,text);await writeFile(join(dir,'edit.json'),JSON.stringify({plan:{id:'test'},scope:{nets:['A']}}));
 const host={diskFreeGiB:async()=>30,memAvailableGiB:async()=>30,scoreDrc:async(file:string,out:string)=>{await writeFile(out,JSON.stringify({violations:[],unconnected_items:[]}));}};
 let active=0,peak=0;const folders:string[]=[];
 const reply=await runConnectExperiments({requireProject:()=>({dir})} as any,dir,pcb,Connect.parse({net:'A',variants:[{router_options:{'grid-step':.05}},{router_options:{'grid-step':.025}}],...(keep===undefined?{}:{keep})}),{host} as any,async(ctx,folder,file,input)=>{
  folders.push(folder);expect(await readFile(file,'utf8')).toBe(text);active++;peak=Math.max(peak,active);
  await Bun.sleep(10);await writeFile(file,text.replace(')))',`)))\n;grid ${input.router_options!['grid-step']}`));active--;return 'router finished';
 });
 expect(peak).toBe(2);expect(folders.every(f=>f!==dir)).toBe(true);
 expect(reply).toContain('[0]');expect(reply).toContain('[1]');expect(reply).toContain('KiCad errors 0');
 if(keep===undefined){expect(await readFile(pcb,'utf8')).toBe(text);await runConnectExperiments({requireProject:()=>({dir})} as any,dir,pcb,Connect.parse({net:'A',keep:0}),undefined,async()=>{throw Error('must not rerun');});expect(await readFile(pcb,'utf8')).toContain(';grid 0.05');}else expect(await readFile(pcb,'utf8')).toContain(';grid 0.025');
 const ledger=await edit.readEditLedger(dir);expect(ledger?.connect_attempts).toHaveLength(2);
 const tried=await readConnectRuns(dir);expect(tried.map(t=>t.settings)).toEqual([{'grid-step':.05},{'grid-step':.025}]);
 const context={candidate:dir,planId:'test',scopeNets:['A'],routers:['krt'],connectRuns:tried,opens:[{net:'A',endpoints:[]}]};
 const result=edit.editContractReply({violations:[],widening:null},'ws',context);
 expect(result.text).toContain('Settings already tried A:');expect(result.next_calls.some(c=>JSON.stringify(c.arguments).includes('"router":"krt"'))).toBe(false);
});
test('variants serialize TraceMaker and refuse a low disk before copying',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'connect-resource-')),pcb=join(dir,'board.kicad_pcb');
 await writeFile(pcb,'(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)))');
 const input=Connect.parse({net:'A',router:'tracemaker',variants:[{router_options:{}},{router_options:{}}]});
 const host={diskFreeGiB:async()=>9,memAvailableGiB:async()=>100,scoreDrc:async(_:string,out:string)=>writeFile(out,JSON.stringify({violations:[],unconnected_items:[]}))};
 let active=0,peak=0;
 const run=async()=>{active++;peak=Math.max(peak,active);await Bun.sleep(5);active--;return 'done';};
 await expect(runConnectExperiments({requireProject:()=>({dir})} as any,dir,pcb,input,{host} as any,run)).rejects.toThrow('10 GiB');
 expect(peak).toBe(0);host.diskFreeGiB=async()=>30;
 const reply=await runConnectExperiments({requireProject:()=>({dir})} as any,dir,pcb,input,{host} as any,run);
 expect(peak).toBe(1);expect(reply).toContain('sequentially');
});
test('whole suggestion, default header once, and exact tried combination',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'connect-hint-')),pcb=join(dir,'board.kicad_pcb');
 await writeFile(pcb,'(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)))');
 await writeFile(join(dir,'edit.json'),JSON.stringify({plan:{id:'hint'},scope:{nets:['A']}}));
 const ctx={requireProject:()=>({dir})} as any;
 const host={diskFreeGiB:async()=>30,memAvailableGiB:async()=>30,scoreDrc:async(_:string,out:string)=>writeFile(out,JSON.stringify({violations:[],unconnected_items:[]}))};
 const hint='try a finer grid, e.g. --grid-step 0.05 --clearance 0.15 --track-width 0.15';
 const run=async(_:any,folder:string)=>{
  const {mkdir}=await import('node:fs/promises');const out=join(folder,'.lastmile','connect-fake');await mkdir(out,{recursive:true});
  const stage={args:['--escalation','off'],env:{},router_observations:[hint]};
  await writeFile(join(out,'route-result.json'),JSON.stringify({stages:[stage]}));await writeFile(join(out,'krt.json'),JSON.stringify({stages:[stage]}));await writeFile(join(out,'plan.json'),JSON.stringify({stages:[stage]}));
  const options=join(folder,'.lastmile','.options-connect-fake');await mkdir(options,{recursive:true});await writeFile(join(options,'option-defaults.json'),JSON.stringify({escalation:{default:'fab'}}));return 'failed';
 };
 const reply=await runConnectExperiments(ctx,dir,pcb,Connect.parse({net:'A',variants:[{router_options:{'grid-step':.05}},{router_options:{'grid-step':.025}}]}),{host} as any,run);
 expect(reply.match(/Fabdesk sets/g)).toHaveLength(1);expect(reply).toContain('escalation off (fab)');
 const line=reply.split('\n').find(l=>l.startsWith('[0]'))!;expect(line).toContain('"grid-step":0.05');expect(line).not.toContain('KICAD_');
 const call=JSON.parse(reply.split('Retry board_edit: ')[1]!);expect(call.connect.variants[1].router_options).toEqual({'grid-step':.05,clearance:.15,'track-width':.15});expect(call.connect.variants[2].router_options.escalation).toBe('fab');
 expect((await readConnectRuns(dir))[0]?.suggestion_tried).toBe(false);
 await runConnectExperiments(ctx,dir,pcb,Connect.parse({net:'A',router_options:{'grid-step':.05,clearance:.15,'track-width':.15}}),{host} as any,run);
 expect((await readConnectRuns(dir))[0]?.suggestion_tried).toBe(true);
});


for(const keep of [undefined,0]) test(`throwing unknown-net variant cannot be kept: ${keep}`,async()=>{
 const dir=await mkdtemp(join(tmpdir(),"variant-error-")),pcb=join(dir,"board.kicad_pcb");
 const text='(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)))';
 await writeFile(pcb,text);
 const host={diskFreeGiB:async()=>30,memAvailableGiB:async()=>30,scoreDrc:async(_:string,out:string)=>writeFile(out,JSON.stringify({violations:[],unconnected_items:[]}))};
 const ctx={requireProject:()=>({dir})} as any;
 const run=async()=>{throw Error("Unknown connect net MISSING");};
 const trial=runConnectExperiments(ctx,dir,pcb,Connect.parse({net:"MISSING",variants:[{router_options:{}}],...(keep===undefined?{}:{keep})}),{host} as any,run);
 if(keep===undefined) {
  const reply=await trial;
  expect(reply).toContain("Unknown connect net MISSING");
  expect(reply).not.toContain(": connected;");
 } else await expect(trial).rejects.toThrow("Cannot keep failed variant 0");
 const manifest=JSON.parse(await readFile(join(dir,"connect-variants.json"),"utf8"));
 expect(manifest.variants[0].error).toBe(true);
 await expect(runConnectExperiments(ctx,dir,pcb,Connect.parse({net:"MISSING",keep:0}),undefined,run)).rejects.toThrow("keep requires a completed variant");
 expect(await readFile(pcb,"utf8")).toBe(text);
});
