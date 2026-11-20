import { expect, test } from 'bun:test';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onboard, runAcceptance } from '../src/index';
import { readProjectSettings } from '../src/project';
import { loadEditEnv } from '../src/edit/env';
import { runEdit } from '../src/edit/pipeline';
import { BOARD, PRO, SHEET } from './edit-fixture';

async function project(fn: (dir: string) => Promise<void>, board = BOARD, pro = PRO) {
  const dir = await mkdtemp(join(tmpdir(), 'edit-facts-'));
  try {
    await writeFile(join(dir,'board.kicad_pcb'),board);
    await writeFile(join(dir,'board.kicad_pro'),pro);
    await writeFile(join(dir,'board.kicad_sch'),SHEET);
    await onboard(dir,{name:'facts'});
    await fn(dir);
  } finally { await rm(dir,{recursive:true,force:true}); }
}
const runners = {drc:async()=>({violations:[],unconnected_items:[],schematic_parity:[]}),accept:(dir:string,pcb:string)=>runAcceptance(dir,{pcb,drc:async()=>({violations:[],unconnected:0,parity:0})})};
test('zero project minima: facts keep 0, generated files keep their former values; absent stays null', async()=>{
  const pro = JSON.stringify({board:{design_settings:{rules:{min_clearance:0,min_track_width:0}}}});
  expect(readProjectSettings(pro)).toMatchObject({minClearance:0,minTrackWidth:0});
  expect(readProjectSettings('{}')).toMatchObject({minClearance:null,minTrackWidth:null});
  await project(async dir=>{
    const acc=JSON.parse(await readFile(join(dir,'.fabdesk/board/requirements/acceptance.json'),'utf8'));
    // generated files feed other tools' routing and rule writes: their values are unchanged until 3b
    expect(acc.manufacturing_rules.adopted).toMatchObject({min_clearance:0.1,min_track_width:0.1});
    expect(acc.net_classes.class_clearance).toBe(0.1);
    expect(acc.net_classes.router_width_rules.neck_floor_mm).toBe(0.1);
    const {readEditProjectFacts,projectFactsLines}=await import('../src/edit/project-facts');
    expect(projectFactsLines(await readEditProjectFacts(dir)).join('\n')).toContain('Board minimum track width/clearance: 0/0.');
  },BOARD,pro);
});
for (const flag of ['', 'locked', '(locked yes)', '(locked no)']) test(`only KiCad lock decides fixed: ${flag}`,async()=>{
  const board=BOARD.replace('(footprint "Lib:JX"',`(footprint "Lib:JX" (property "Long metadata" "${'x'.repeat(500)}") ${flag}`);
  await project(async dir=>{
    const env=await loadEditEnv(dir);
    expect(env.fixed.has('J1')).toBe(flag==='locked'||flag==='(locked yes)');
    const r=await runEdit({projectDir:dir,mode:'apply',plan:{id:'connector',move:[{ref:'J1',to:[8,5,0]}]},runners});
    expect(r.candidate).toBeDefined();
    expect(r.impactLines.join('\n')).toContain(`locked: ${flag==='locked'||flag==='(locked yes)'?'yes':'no'}`);
  },board);
});
test('explicit overlap makes a candidate and names both footprint boxes',async()=>project(async dir=>{
  const r=await runEdit({projectDir:dir,mode:'apply',plan:{id:'overlap',move:[{ref:'R1',to:[20,14,0]}]},runners});
  expect(r.candidate).toBeDefined();
  expect(r.impactLines.join('\n')).toMatch(/overlap.*R1.*R2/);
  expect(r.impactLines.join('\n')).toMatch(/bounding box/);
}));
test('single-pad net is reported without accept_unconnected',async()=>project(async dir=>{
  const r=await runEdit({projectDir:dir,mode:'apply',plan:{id:'single',remove:['R2']},runners});
  expect(r.candidate).toBeDefined();
  expect(r.impact.unconnected_pins).toContain('R1.2 (SIG2)');
}));

test('native project facts: two classes, rules, zones and pair candidates',async()=>project(async dir=>{
  const {readEditProjectFacts,projectFactsLines}=await import('../src/edit/project-facts');
  await writeFile(join(dir,'board.kicad_dru'),`(version 1)\n# a comment\n(rule "USB spacing" (condition "A.NetName == 'USB_DP'") (constraint clearance (min 0.15)))\n(rule "length bound" (constraint length (max 40)))`);
  const facts=await readEditProjectFacts(dir);
  expect(facts.settings.classes).toHaveLength(2);
  expect(facts.customRules.names).toEqual(['USB spacing','length bound']);
  expect(facts.pairCandidates).toEqual([['USB_DP','USB_DN']]);
  expect(facts.zones['F.Cu']).toEqual(['GND']);
  expect(projectFactsLines(facts).join('\n')).toContain('diff-pair width/gap/via gap 0.2/0.25/0.3');
  expect(projectFactsLines(facts).join('\n')).not.toContain('no skew / length limit');
},BOARD.replace('"SIG2"','"USB_DP"').replace('"SIG"','"USB_DN"').replace(/\)\s*$/,'(zone (net "GND") (layer "F.Cu")))'),JSON.stringify({net_settings:{classes:[{name:'Default',track_width:0.2},{name:'USB',diff_pair_width:0.2,diff_pair_gap:0.25,diff_pair_via_gap:0.3}],netclass_patterns:[{pattern:'USB_*',netclass:'USB'}]}})));
test('native project facts: absent classes and custom rules',async()=>project(async dir=>{
  const {readEditProjectFacts,projectFactsLines}=await import('../src/edit/project-facts');
  const facts=await readEditProjectFacts(dir);
  expect(facts.settings.classes).toEqual([]);
  expect(facts.customRules.present).toBe(false);
  expect(projectFactsLines(facts).join('\n')).toContain('no skew / length limit set in this project');
},BOARD,'{}'));

test('a footprint without a courtyard is labelled estimated',async()=>project(async dir=>{
  const r=await runEdit({projectDir:dir,mode:'apply',plan:{id:'estimated',move:[{ref:'J1',to:[8,5,0]}]},runners});
  expect(r.candidate).toBeDefined();
  expect(r.impactLines.join('\n')).toContain('estimated footprint bounding box J1');
},BOARD.replace(/\(fp_rect[^\n]+\n/g,'')));

test('native project facts: every class a net is given, explicit and by pattern',async()=>project(async dir=>{
  const {readEditProjectFacts}=await import('../src/edit/project-facts');
  const facts=await readEditProjectFacts(dir);
  expect(facts.netClasses['SIG']).toEqual(['A','B','P']);
  expect(facts.netClasses['SIG2']).toEqual(['P','Q']);
},BOARD,JSON.stringify({net_settings:{classes:[{name:'Default'},{name:'A'},{name:'B'},{name:'P'},{name:'Q'}],netclass_assignments:{SIG:['A','B']},netclass_patterns:[{pattern:'SIG*',netclass:'P'},{pattern:'SIG2',netclass:'Q'}]}})));
test('native project facts: a keepout rule area is not a copper zone',async()=>project(async dir=>{
  const {readEditProjectFacts,projectFactsLines}=await import('../src/edit/project-facts');
  const facts=await readEditProjectFacts(dir);
  expect(facts.zones['F.Cu']).toEqual(['GND']);
  expect(facts.zones['B.Cu']).toEqual(['GND']);
  expect(facts.ruleAreas).toMatchObject({'F.Cu':1,'B.Cu':1});
  const text=projectFactsLines(facts).join('\n');
  expect(text).toContain('Rule areas (keepouts): F.Cu: 1; B.Cu: 1.');
  expect(text).not.toContain('()');
},BOARD.replace(/\)\s*$/,'(zone (net "") (net_name "") (layers "F.Cu" "B.Cu") (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints allowed)))\n(zone (net "GND") (layers "F.Cu" "B.Cu")))')));
