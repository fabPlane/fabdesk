import { test, expect } from 'bun:test';
import { mkdtemp, writeFile, rm, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEditEnv } from '../src/edit/env';
import { parsePlan } from '../src/edit/plan';
import { designFileHashes } from '../src/edit/pipeline';
test('edit loads native project facts without generated files; ignores legacy policy', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'native-edit-'));
 try {
 await writeFile(join(dir,'test.kicad_pcb'), '(kicad_pcb (version 20260101) (layers (0 "F.Cu" signal) (31 "B.Cu" signal)))');
 await writeFile(join(dir,'test.kicad_pro'), '{}');
 const env = await loadEditEnv(dir);
 expect(env.fixed.size).toBe(0);
 await mkdir(join(dir,'.fabdesk/board/requirements'),{recursive:true});
 const file=join(dir,'.fabdesk/board/requirements/acceptance.json');
 const legacy='{"edit_policy":{"forbid_choices":["stack.board_setup"]}}';
 await writeFile(file,legacy);
 await loadEditEnv(dir);
 expect(Object.keys(await designFileHashes(dir)).some(p=>p.includes('requirements'))).toBe(false);
 expect(await readFile(file,'utf8')).toBe(legacy);
 } finally { await rm(dir,{recursive:true,force:true}); }
});
for (const field of ['acceptance','classes','split_classes','remove_acceptance_paths'])
 test(`retired plan.stack.${field} names supported native alternative`, () => {
 expect(()=>parsePlan({id:'retired',stack:{[field]:field==='remove_acceptance_paths'?[]:{}}})).toThrow(`plan.stack.${field} is retired`);
 });

test('edit measurement keeps request readback and copper facts without a verdict', async () => {
 const { BOARD } = await import('./edit-fixture');
 const { measureEdit, recordEditScope } = await import('../src/edit/measurements');
 const after=BOARD.replace('(translate 20 10)','(translate 22 10)');
 const ledger:any={plan:{id:'readback',move:[{ref:'R1',to:[22,10,0]}]},impact:{},applied:{swaps:[],adds:[],net_changes:[],symbols:0}};
 ledger.scope=recordEditScope(BOARD,after,ledger,[]);
 const missing=measureEdit(BOARD,BOARD,ledger);
 expect(missing.request_readback?.some(v=>v.subject==='move')).toBe(true);
 const measured=measureEdit(BOARD,after,ledger);
 expect(measured.request_readback).toEqual([]);
 expect(measured.copper).toBeDefined();
 expect(measured.pass).toBeUndefined();
 expect(measured.violations).toEqual([]);
});
