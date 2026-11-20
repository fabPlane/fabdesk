import { expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onboard, runAcceptance } from '../src/index';
import { runEdit } from '../src/edit/pipeline';
import { footprintSpans, pose, setPose } from '../src/edit/text';
import { moveEntries } from '../src/edit/move-effects';
import { BOARD, PRO, SHEET } from './edit-fixture';

test('saved consequences define final ledger poses while explicit destinations remain promises', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'edit-final-ledger-'));
  try {
    await fs.writeFile(join(dir, 'board.kicad_pcb'), BOARD);
    await fs.writeFile(join(dir, 'board.kicad_pro'), PRO);
    await fs.writeFile(join(dir, 'board.kicad_sch'), SHEET);
    await onboard(dir, { name: 'final ledger' });
    const write = fs.writeFile;
    const spy = spyOn(fs, 'writeFile').mockImplementation(async (...args: Parameters<typeof write>) => {
      // Stand in for a placement after an earlier ledger was collected.
      if (String(args[0]).endsWith('.kicad_pcb') && typeof args[1] === 'string') {
        const text = args[1];
        const span = footprintSpans(text).get('R2')!;
        const body = text.slice(span.start, span.end);
        const [x, y, r] = pose(body);
        if (x === 25 && y === 34) args[1] = text.slice(0, span.start) + setPose(body, x + 0.01, y, r) + text.slice(span.end);
      }
      return write(...args);
    });
    try {
      const result = await runEdit({ projectDir: dir, mode: 'apply', plan: { id: 'final', move: [{ref:'R1',to:[25,30,0],carry:['R2']}] },
        runners: { drc:async()=>({violations:[],unconnected_items:[],schematic_parity:[]}), accept: (d, pcb) => runAcceptance(d, { pcb, drc: async () => ({violations:[],unconnected:0,parity:0}) }) } });
      expect(result.verdict).toBe('PASS apply');
      expect(moveEntries(result.applied!.moves!).find(m => m.ref === 'R2')!.to).toEqual([25.01,34,0]);
      expect(moveEntries(result.applied!.moves!).find(m => m.ref === 'R1')!.to).toEqual([25,30,0]);
    } finally { spy.mockRestore(); }
  } finally { await fs.rm(dir, { recursive:true, force:true }); }
});
