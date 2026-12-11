/** Native project context for board_edit. Name-based pairs are candidates, never routing limits. */
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { parseBoard } from '../board';
import { locateProject } from '../files';
import { readProjectSettings, netsByClass } from '../project';
import { findPairs } from '../net-names';
import { kid, kids, parseSexpr, type SNode } from '../sexpr';

/** A ground net by name: GND anywhere (GND, AGND, DGND, PGND, GNDA, Net-(U1-GND)) or VSS (VSS, VSSA). */
export const isGroundNet = (n: string) => /GND|VSS/i.test(n);

async function optionalText(path: string): Promise<string | null> {
  try { return await readFile(path,'utf8'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
}

export async function readEditProjectFacts(projectDir: string, pcb?: string) {
  const files = await locateProject(projectDir, pcb);
  const pcbText = await readFile(files.pcb,'utf8');
  const board = parseBoard(pcbText);
  const proText = files.pro ? await readFile(files.pro,'utf8') : '{}';
  const settings = readProjectSettings(proText);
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
  // Class membership as the project states it: every explicit assignment (KiCad allows several classes per net) and
  // every matching pattern, in file order. KiCad resolves the effective class by priority; this lists, it does not resolve.
  const ns = ((JSON.parse(proText) as Record<string, unknown>)['net_settings'] ?? {}) as Record<string, unknown>;
  const explicit = Object.entries((ns['netclass_assignments'] ?? {}) as Record<string, unknown>)
    .map(([n, c]) => [n, (Array.isArray(c) ? c : [c]).map(String)] as const);
  const patterns = ((ns['netclass_patterns'] ?? []) as Array<{ pattern?: unknown; netclass?: unknown }>)
    .filter((p) => typeof p?.pattern === 'string' && typeof p?.netclass === 'string');
  const classesOf = (n: string): string[] => {
    const out = [...(explicit.find(([e]) => e === n)?.[1] ?? [])];
    for (const p of patterns) {
      const one = netsByClass({ ...settings, patterns: [{ pattern: String(p.pattern), netclass: String(p.netclass) }], assignments: {} }, [n]);
      if (one.has(n) && !out.includes(String(p.netclass))) out.push(String(p.netclass));
    }
    return out;
  };
  // Copper zones vs rule areas (keepouts): a rule area is not copper, whatever its net field says.
  const zoneNodes = kids(parseSexpr(pcbText), 'zone').map((z) => {
    const layers = kids(z, 'layers').concat(kids(z, 'layer')).flatMap((l) => l.slice(1).map(String));
    const net = kid(z, 'net_name')?.[1] ?? kid(z, 'net')?.slice(-1)[0];
    return { keepout: !!kid(z, 'keepout'), net: net === undefined ? '' : String(net), layers };
  });
  const onLayer = (l: string, z: { layers: string[] }) => z.layers.includes(l) || z.layers.includes('*.Cu') || z.layers.includes('F&B.Cu') && (l === 'F.Cu' || l === 'B.Cu');
  // Plane layers, as KiCad states them: a copper layer whose type in the board's layer table is "power", or an inner
  // signal layer whose copper zones are all one ground net's and that carries no track of another net (a solid ground
  // plane, as onboard treated it). A "mixed" layer is never a plane; a pour of a supply net on a signal layer is not one.
  const layerTable = kid(parseSexpr(pcbText), 'layers');
  const layerType = new Map((layerTable ?? []).filter(Array.isArray).map((l) => [String(l[1]), String(l[2] ?? '')] as const));
  const zoneNetsOn = (l: string) => [...new Set(zoneNodes.filter((z) => !z.keepout && onLayer(l, z)).map((z) => z.net))];
  const planes = board.copperLayers.flatMap((l) => {
    if (layerType.get(l) === 'power') return [{ layer: l, net: zoneNetsOn(l).length === 1 ? zoneNetsOn(l)[0]! : null, basis: 'KiCad layer type power' }];
    const zn = zoneNetsOn(l);
    if (!/^In\d+\.Cu$/.test(l) || layerType.get(l) === 'mixed' || zn.length !== 1 || !zn[0] || !isGroundNet(zn[0])) return [];
    if (board.segments.some((sg) => sg.layer === l && sg.net !== zn[0])) return [];
    return [{ layer: l, net: zn[0], basis: `only ${zn[0]} zones and no other-net tracks` }];
  });
  return {
    copperLayers: board.copperLayers,
    zones: Object.fromEntries(board.copperLayers.map(l=>[l,zoneNodes.filter(z=>!z.keepout&&onLayer(l,z)).map(z=>z.net || '(no net)')])),
    /** Plane layers (see above), with the plane's net when it has one and why the layer counts as a plane. */
    planeLayers: planes,
    ruleAreas: Object.fromEntries(board.copperLayers.map(l=>[l,zoneNodes.filter(z=>z.keepout&&onLayer(l,z)).length])),
    lockedFootprints: [...board.footprints.values()].filter(f=>f.locked).map(f=>f.ref).sort(),
    settings,
    /** Net -> classes the project names for it (explicit, then matching patterns); [] means only KiCad's Default applies. */
    netClasses: Object.fromEntries(nets.map(n=>[n,classesOf(n)])),
    /** Pads per net. */
    padCounts: board.pads.reduce<Record<string, number>>((m, p) => (p.net ? ((m[p.net] = (m[p.net] ?? 0) + 1), m) : m), {}),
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
    ...(f.planeLayers.length ? [`Plane layers (routers keep tracks off them unless layers are given explicitly): ${f.planeLayers.map(p=>`${p.layer} (${p.basis})`).join('; ')}.`] : []),
    ...(Object.values(f.ruleAreas).some(Boolean) ? [`Rule areas (keepouts): ${Object.entries(f.ruleAreas).map(([l,n])=>`${l}: ${n}`).join('; ')}.`] : []),
    ...f.settings.classes.map(c=>`Net class ${c.name}: track width ${mm(c.track_width)}, clearance ${mm(c.clearance)}, diff-pair width/gap/via gap ${mm(c.diff_pair_width)}/${mm(c.diff_pair_gap)}/${mm(c.diff_pair_via_gap)}, via size/drill ${mm(c.via_diameter)}/${mm(c.via_drill)}.`),
    ...(!f.settings.classes.length ? ['Net classes: none set.'] : []),
    `Board minimum track width/clearance: ${mm(f.settings.minTrackWidth)}/${mm(f.settings.minClearance)}.`,
    `Custom rules (.kicad_dru): ${f.customRules.present ? `present (${f.customRules.names.join(', ') || 'no named rules'})` : 'absent'}.`,
    `Differential-pair candidates (net names): ${f.pairCandidates.map(p=>p.join(' / ')).join(', ') || 'none'}.`,
    f.lengthSkewConstraints.length ? 'Skew / length constraints are set in custom rules; KiCad evaluates their expressions.' : 'no skew / length limit set in this project.',
  ];
  return lines;
}
