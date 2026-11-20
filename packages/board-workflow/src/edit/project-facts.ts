/** Native project context for board_edit. Name-based pairs are candidates, never routing limits. */
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { parseBoard } from '../board';
import { locateProject } from '../files';
import { readProjectSettings, netsByClass } from '../project';
import { findPairs } from '../onboard';
import { kids, parseSexpr, type SNode } from '../sexpr';

async function optionalText(path: string): Promise<string | null> {
  try { return await readFile(path,'utf8'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
}

export async function readEditProjectFacts(projectDir: string, pcb?: string) {
  const files = await locateProject(projectDir, pcb);
  const board = parseBoard(await readFile(files.pcb,'utf8'));
  const settings = readProjectSettings(files.pro ? await readFile(files.pro,'utf8') : '{}');
  const nets = [...new Set(board.pads.map(p=>p.net).filter(Boolean))].sort();
  const dru = await optionalText(join(dirname(files.pcb),`${files.stem}.kicad_dru`));
  // KiCad custom rules are a sequence of top-level expressions, with # line comments.
  const withoutComments = (text: string) => {
    let out = '', quoted = false, escaped = false, comment = false;
    for (const c of text) {
      if (comment) { if (c === '\n' || c === '\r') { comment = false; out += c; } continue; }
      if (!quoted && c === '#') { comment = true; continue; }
      out += c;
      if (escaped) escaped = false;
      else if (quoted && c === '\\') escaped = true;
      else if (c === '"') quoted = !quoted;
    }
    return out;
  };
  const rules = dru === null ? [] : kids(parseSexpr(`(rules ${withoutComments(dru)})`),'rule');
  const limits: SNode[] = [];
  const visit = (n: SNode) => {
    if (n[0] === 'constraint' && (n[1] === 'length' || n[1] === 'skew')) limits.push(n);
    for (const c of n) if (Array.isArray(c)) visit(c);
  };
  for (const rule of rules) visit(rule);
  const assigned = netsByClass(settings,nets);
  return {
    copperLayers: board.copperLayers,
    zones: Object.fromEntries(board.copperLayers.map(l=>[l,board.zones.filter(z=>z.layers.includes(l)||z.layers.includes('*.Cu')).map(z=>z.net)])),
    lockedFootprints: [...board.footprints.values()].filter(f=>f.locked).map(f=>f.ref).sort(),
    settings,
    netClasses: Object.fromEntries(nets.map(n=>[n,assigned.get(n) ?? (settings.classes.some(c=>c.name==='Default') ? 'Default' : null)])),
    customRules: {present:dru!==null,names:rules.map(r=>String(r[1])),rules},
    pairCandidates: findPairs(nets),
    lengthSkewConstraints: limits,
  };
}
export type EditProjectFacts = Awaited<ReturnType<typeof readEditProjectFacts>>;

/** A compact context block; the structured result retains assignments and complete rule expressions. */
export function projectFactsLines(f: EditProjectFacts): string[] {
  const mm = (v: number | null | undefined) => v == null ? 'unset' : String(v);
  const lines = [
    `KiCad project facts (mm): copper layers ${f.copperLayers.join(', ') || 'none'}; locked footprints: ${f.lockedFootprints.join(', ') || 'none'}.`,
    `Zones: ${Object.entries(f.zones).map(([l,n])=>`${l}: ${n.length}${n.length ? ` (${n.join(', ')})` : ''}`).join('; ')}.`,
    ...f.settings.classes.map(c=>`Net class ${c.name}: track width ${mm(c.track_width)}, clearance ${mm(c.clearance)}, diff-pair width/gap/via gap ${mm(c.diff_pair_width)}/${mm(c.diff_pair_gap)}/${mm(c.diff_pair_via_gap)}, via size/drill ${mm(c.via_diameter)}/${mm(c.via_drill)}.`),
    ...(!f.settings.classes.length ? ['Net classes: none set.'] : []),
    `Board minimum track width/clearance: ${mm(f.settings.minTrackWidth)}/${mm(f.settings.minClearance)}.`,
    `Custom rules (.kicad_dru): ${f.customRules.present ? `present (${f.customRules.names.join(', ') || 'no named rules'})` : 'absent'}.`,
    `Differential-pair candidates (net names): ${f.pairCandidates.map(p=>p.join(' / ')).join(', ') || 'none'}.`,
    f.lengthSkewConstraints.length ? 'Skew / length constraints are set in custom rules; KiCad evaluates their expressions.' : 'no skew / length limit set in this project.',
  ];
  return lines;
}
