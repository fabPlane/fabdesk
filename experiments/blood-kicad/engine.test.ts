import { expect, test } from 'bun:test';
import { childSheets } from './engine';

test('extracts KiCad child sheets without following anything else', () => {
  expect(childSheets('(property "Sheetfile" "CM5.kicad_sch") (property "Sheet file" "PCIe-M2.kicad_sch") (property "Value" "other")')).toEqual(['CM5.kicad_sch', 'PCIe-M2.kicad_sch']);
});
for (const path of ['/private/original.kicad_sch', '../outside.kicad_sch', 'dir/child.kicad_sch', '${KIPRJMOD}/child.kicad_sch', '${EXTERNAL}.kicad_sch', 'C:\\outside.kicad_sch']) {
  test(`refuses unsupported sheet path ${path}`, () => {
    expect(() => childSheets(`(property "Sheetfile" ${JSON.stringify(path)})`)).toThrow();
  });
}

import { mkdtemp, writeFile, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { serve } from './engine';

test('refuses symlink child before starting KiCad', async () => {
  const dir = await mkdtemp('/tmp/fabkicad-path-test-');
  try {
    const root = join(dir, 'root.kicad_sch');
    const original = join(dir, 'original.kicad_sch');
    await writeFile(root, '(kicad_sch (sheet (property "Sheetfile" "child.kicad_sch")))');
    await writeFile(original, '(kicad_sch)');
    await symlink(original, join(dir, 'child.kicad_sch'));
    await expect(serve(root, '/must-not-start', async () => { throw new Error('engine started'); })).rejects.toThrow('Not a regular schematic');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
