/** Native test setup and a DRC adapter for legacy fixture callbacks. */
import { readProjectInputs, readOperationInputs } from '../src/project-inputs';
import { locateProject } from '../src/files';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DrcInput } from '../src/accept';
export const readRequirements = readOperationInputs;
export async function onboard(dir: string, _options?: unknown) {
 const facts=await readProjectInputs(dir);
 return {requirements:facts.operations,fixed:facts.lockedFootprints,counts:{pairs:facts.pairCandidates.length,footprints:0}};
}
export async function runAcceptance(dir: string, opts: {pcb?:string; drc: (opts:any)=>Promise<DrcInput>}) {
 const outFile=join(dir,'native-fixture-drc.json');
 const d=await opts.drc({board:(await locateProject(dir,opts.pcb)).pcb,parity:true,outFile});
 const raw=await readFile(outFile,'utf8').then(JSON.parse,()=>null);
 return raw ?? {violations:d.violations,unconnected_items:Array.from({length:d.unconnected},()=>({})),schematic_parity:Array.from({length:d.parity},()=>({}))};
}
