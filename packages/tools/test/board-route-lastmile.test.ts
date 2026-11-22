import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { edit, readOnboardRecord, readMeasurements as readIndex, readAcceptanceState } from "@fabdesk/board-workflow";
import { onboard } from "../../board-workflow/test/native-fixture";
import { createRegistry, type CoreServices } from "../src";
import { contextFactory, mockServices, tempProject } from "./mock-services";

// These service-mock tests exercise the missing-engine path independently of host settings.
let savedKrt: string | undefined;
beforeEach(() => { savedKrt = process.env.FABDESK_KRT_DIR; delete process.env.FABDESK_KRT_DIR; });
afterEach(() => { if (savedKrt !== undefined) process.env.FABDESK_KRT_DIR = savedKrt; else delete process.env.FABDESK_KRT_DIR; });

const BOARD = `(kicad_pcb (version 20250114)
	(layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
	(gr_rect (start 0 0) (end 40 30) (layer "Edge.Cuts"))
	(footprint "L:J1" (layer "F.Cu") (at 5 5) (property "Reference" "J1") (property "Value" "x")
		(pad "1" smd rect (at 0 0) (size 0.4 0.4) (layers "F.Cu") (net "USB_DP"))
		(pad "2" smd rect (at 0 0.9) (size 0.4 0.4) (layers "F.Cu") (net "USB_DN")))
	(footprint "L:U1" (layer "F.Cu") (at 25 5) (property "Reference" "U1") (property "Value" "y")
		(pad "1" smd rect (at 0 0) (size 0.4 0.4) (layers "F.Cu") (net "USB_DP"))
		(pad "2" smd rect (at 0 0.9) (size 0.4 0.4) (layers "F.Cu") (net "USB_DN")))
	(segment (start 5 5) (end 25 5) (width 0.15) (layer "F.Cu") (net "USB_DP") (uuid "a1b2c3d4-0000-4000-8000-000000000001"))
	(segment (start 5 5.9) (end 25 5.9) (width 0.15) (layer "F.Cu") (net "USB_DN") (uuid "a1b2c3d4-0000-4000-8000-000000000002"))
)`;
const PRO = JSON.stringify({
  net_settings: {
    classes: [{ name: "Default", track_width: 0.15, clearance: 0.13 }, { name: "USB", track_width: 0.15, diff_pair_width: 0.15, diff_pair_gap: 0.2 }],
    netclass_patterns: [{ pattern: "USB_*", netclass: "USB" }],
  },
  board: { design_settings: { rules: { min_track_width: 0.1, min_clearance: 0.1 } } },
});

async function setup(stem = "board") {
  const project = await tempProject("lm");
  await writeFile(join(project.dir, `${stem}.kicad_pcb`), BOARD);
  await writeFile(join(project.dir, `${stem}.kicad_pro`), PRO);
  const seen: Array<{ target: string; candidate: string }> = [];
  const empty = { removed: {}, added: {}, changed: {} };
  const services: CoreServices = {
    ...mockServices([project]),
    boardAdopt: { adopt: async (i) => (seen.push(i), { delta: empty, residual: empty, targetSha256Before: "a".repeat(64), targetSha256After: "b".repeat(64), timingsMs: {}, kicadCli: "kicad-cli" }) },
  };
  const def = createRegistry().get("board_route")!;
  const call = async (args: Record<string, unknown>) => {
    const ctx = await contextFactory(services, project)({ def, projectRef: undefined, signal: new AbortController().signal, progress: () => {} } as never);
    return def.handler({ why: true, side: "both", router: "fab_router", noAccept: false, slackA8: 0, maxRounds: 6, adopt: true, refresh: false, full: false, seeds: "0-7", all: false, until: "route", ...args } as never, ctx);
  };
  return { project, call, seen, services };
}

describe("board_route last-mile actions", () => {
  test("is a board-toolset tool with one action input covering layout and last mile", () => {
    const def = createRegistry().get("board_route")!;
    expect(def.toolset).toBe("board");
    expect(def.name).toBe("board_route");
  });

  test("last-mile setup records and measures an imported owner board before scoring candidates", async () => {
    const { project, call } = await setup();
    await onboard(project.dir);
  await mkdir(join(project.dir,".fabdesk/board/requirements"),{recursive:true});
  await writeFile(join(project.dir,".fabdesk/board/requirements/acceptance.json"),'{"legacy":true}');
    const file = join(project.dir, ".fabdesk/board/requirements/acceptance.json");
    const owner = await readFile(file, "utf8");
    await rm(join(project.dir, ".fabdesk/board/onboard.json"),{force:true});
    await call({ action: "new" });
    const record = await readOnboardRecord(project.dir);
    expect(record).toBeNull();
    expect(await readFile(file, "utf8")).toBe(owner);
    const index = await readIndex(project.dir);
    expect(index).toHaveLength(1);
    expect(index[0]?.pcb).toBe("board.kicad_pcb");
    expect((await import("../src/board-state").then(m=>m.readAcceptanceState(project.dir))).baseline).toBe("known");
    await call({ action: "status" });
    expect(await readIndex(project.dir)).toHaveLength(1);
  });

  test("new, pairs --why, try tighten (pair copper only), status, accept at the start, undo", async () => {
    const { project, call } = await setup();
    const n = await call({ action: "new" });
    expect(n.text).toContain("open 0");
    const m = await call({ action: "pairs" });
    expect(m.text).toContain("USB_DP / USB_DN");
    expect(m.text).toContain("share 0.00");
    const t = await call({ action: "try", actions: ["tighten"] });
    expect((t.json as { accepted: string | null }).accepted).toBeNull();
    const candidate=(t.json as any).candidates[0].dir;
    expect(t.text).not.toContain(project.dir);
    expect(t.text.length).toBeLessThan(2000);
    expect((t.text.match(/board_route /g) ?? []).length).toBe(1);
    expect((t.json as any).next_calls).toEqual([
      {tool:"board_route",arguments:{action:"accept",workspace:".fabdesk/board/lastmile/main",candidate:relative(project.dir,candidate)}},
      {tool:"board_route",arguments:{action:"accept",workspace:".fabdesk/board/lastmile/main",candidate:relative(project.dir,candidate),adopt:true}},
    ]);
    await call({action:"accept",candidate,adopt:false});
    const after = await call({ action: "pairs", why: false });
    expect(after.text).toMatch(/share (0\.9\d|1\.00)/); // tightened to the class spacing (jogs at the pads stay uncoupled)
    const st = await call({ action: "status" });
    expect(st.text).toContain("step 1 of 1");
    expect((st.json as { stage: string }).stage).toBe("lastmile");
    expect((await call({ action: "undo" })).text).toContain("step 0");
    await expect(call({ action: "undo" })).rejects.toThrow(/at the start board/);
    expect((await call({ action: "accept" })).text).toContain("saved");
    // the project's own board is untouched by any of this
    expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(BOARD);
  });

  test("fit dry-runs one nudge; KRT steps fail naming KRT when it is missing; view writes an SVG; unknown action names list the vocabulary", async () => {
    const { call } = await setup();
    await call({ action: "new" });
    await expect(call({ action: "fit" })).rejects.toThrow(/one nudge:\/turn: action/);
    const f = await call({ action: "fit", actions: ["nudge:U1@25,12~3"] });
    expect(f.text).toMatch(/U1|NO FIT/);
    const t = await call({ action: "try", actions: ["rip", "pairs-all", "replace:core"] });
    expect(t.text).toContain("KiCadRoutingTools");
    expect(t.text).toContain("replace (re-routing the region)");
    expect((t.json as { accepted: string | null }).accepted).toBeNull();
    const v = await call({ action: "view", box: [0, 0, 40, 30] });
    expect(String(v.text)).toMatch(/\.(svg|png)$/);
    // no box: the whole board, not "view needs box"
    const whole = await call({ action: "view" });
    expect(String(whole.text)).toMatch(/-board-[a-z]+\.(svg|png)$/);
    await expect(call({ action: "try", actions: ["bogus"] })).rejects.toThrow(/unknown action 'bogus'/);
    const i = await call({ action: "info", items: ["J1", "^USB_DP$"] });
    expect(i.text).toContain("J1  x  at 5.00,5.00");
    expect(i.text).toContain("USB_DP  total 20.00 mm");
  });

  test("accept adopts onto the board the bench started from, not board.kicad_pcb", async () => {
    const { project, call, seen } = await setup("foo");
    await call({ action: "new" });
    const tried=await call({ action: "try", actions: ["tighten"] });
    await call({action:"accept",candidate:(tried.json as any).candidates[0].dir,adopt:false});
    const r = await call({ action: "accept", reason: "tightened" });
    expect(seen.map((s) => s.target)).toEqual([join(project.dir, "foo.kicad_pcb")]);
    expect(r.text).toContain("foo.kicad_pcb");
    // where the adopted board stands against the workspace's start, so no hand DRC/diff is needed
    expect(r.text).toMatch(/Saved board now: open \d+ drc \d+.*Candidate score before saving: open \d+/);
    expect(r.text).toContain("parts moved: none");
    expect((r.json as any).canonicalDrc.status).toBe("measured");
  });

  test("accept candidate: relative to the workspace, refused outside it (also through a symlink)", async () => {
    const { project, call } = await setup();
    const ws = join(project.dir, ".fabdesk/board/lastmile/main");
    await call({ action: "new" });
    const t = await call({ action: "try", actions: ["tighten"], noAccept: true });
    const dir = (t.json as { candidates: Array<{ dir?: string }> }).candidates[0]!.dir!;
    const rel = relative(ws, dir);
    expect(rel.startsWith("..")).toBe(false);
    const a = await call({ action: "accept", candidate: rel, adopt: false });
    expect(a.text).toContain("step 1");
    // the path a try reports (project-relative or absolute) names the same folder
    const t2 = await call({ action: "try", actions: ["tighten"], noAccept: true });
    const dir2 = (t2.json as { candidates: Array<{ dir?: string }> }).candidates[0]!.dir!;
    // (resolved and measured: not fewer open connections / DRC errors than the board just accepted, not a path refusal)
    expect((await call({ action: "accept", candidate: relative(project.dir, dir2), adopt: false })).text).toContain("not fewer open connections or DRC errors");
    expect((await call({ action: "accept", candidate: dir2, adopt: false })).text).toContain("not fewer open connections or DRC errors");
    for (const bad of ["../../../..", "/etc", "../main-other"])
      await expect(call({ action: "accept", candidate: bad, adopt: false })).rejects.toThrow(/inside the workspace/);
    const outside = await mkdtemp(join(tmpdir(), "lm-outside-"));
    await cp(dir, outside, { recursive: true });
    await symlink(outside, join(ws, "escape"));
    await expect(call({ action: "accept", candidate: "escape", adopt: false })).rejects.toThrow(/inside the workspace/);
  });

  test("workspace stays under .fabdesk/board in the project, by real path; spec stays in the project", async () => {
    const { project, call } = await setup();
    for (const workspace of ["../elsewhere", "/tmp/ws", "lastmile-ws", ".fabdesk/other"])
      await expect(call({ action: "new", workspace })).rejects.toThrow(/project directory|under .fabdesk\/board/);
    const outside = await mkdtemp(join(tmpdir(), "ws-outside-"));
    await mkdir(join(project.dir, ".fabdesk", "board"), { recursive: true });
    await symlink(outside, join(project.dir, ".fabdesk", "board", "link"));
    await expect(call({ action: "new", workspace: ".fabdesk/board/link/ws" })).rejects.toThrow(/outside the project|under .fabdesk\/board/);
    await expect(call({ action: "check", spec: "../../etc/spec.json" })).rejects.toThrow(/escapes the project/);
    expect((await call({ action: "new", workspace: ".fabdesk/board/lastmile/alt" })).text).toContain("open 0");
  });
});

test("explicit revalidation keeps geometry across requirement refresh and refuses changed native inputs", async () => {
  const { project, call } = await setup();
  await call({ action: "new" });
  await call({ action: "try", actions: ["tighten"] });
  const path = join(project.dir, ".fabdesk/board/requirements/acceptance.json");
  await mkdir(join(project.dir,".fabdesk/board/requirements"),{recursive:true});
  const acceptance = {purpose:"legacy fixture"}; acceptance.purpose = "rechecked requirements";
  await writeFile(path,JSON.stringify(acceptance));
  const validated = await call({ action: "revalidate" });
  expect(validated.text).toContain("revalidated");
  expect((validated.json as any).parity_checked).toBe(true);
  await writeFile(join(project.dir,"board.kicad_pcb"),BOARD + "\n");
  await expect(call({ action: "revalidate" })).rejects.toThrow("native design input changed");
});

for (const file of ["board.kicad_pro", "board.kicad_dru"]) test(`revalidation refuses changed live native rules: ${file}`, async () => {
 const {project,call}=await setup(); await call({action:"new"}); await call({action:"try",actions:["tighten"]});
 await writeFile(join(project.dir,file),file.endsWith(".kicad_pro") ? PRO.replace('0.1','0.9') : '(version 1) (rule "new" (constraint track_width (min 0.9)))');
 await expect(call({action:"revalidate"})).rejects.toThrow("native design input changed");
});

test("edit ledger survives new workspaces from a candidate and blocks last-mile accept", async () => {
  const {project,call,seen}=await setup();
  await call({action:'new',workspace:'.fabdesk/board/lastmile/initial'});
  const source=join(project.dir,'.fabdesk/board/edits/test');
  await mkdir(join(source,'before'),{recursive:true});
  await writeFile(join(source,'origin.json'),JSON.stringify({project:project.dir,files:{},marker:'preserve edit origin'}));
  await writeFile(join(source,'board.kicad_pcb'),BOARD);
  await writeFile(join(source,'before/board.kicad_pcb'),BOARD);
  await writeFile(join(source,'edit.json'),JSON.stringify({plan:{id:'test'},impact:{},applied:{swaps:[],adds:[],net_changes:[],symbols:0},scope:{version:1,nets:[]}}));
  for (const [ws,from] of [['first',relative(project.dir,join(source,'board.kicad_pcb'))],['second','.fabdesk/board/lastmile/first/s0/board.kicad_pcb']]) {
    await call({action:'new',workspace:`.fabdesk/board/lastmile/${ws}`,pcb:from});
    expect((await edit.readEditLedger(join(project.dir,`.fabdesk/board/lastmile/${ws}/s0`)))!.scope!.nets).toEqual([]);
    expect((await call({action:'try',workspace:`.fabdesk/board/lastmile/${ws}`,actions:['tighten']})).text).toContain('folder ');
    expect((await call({action:'accept',workspace:`.fabdesk/board/lastmile/${ws}`,adopt:false})).text).toContain('step');
    const state=JSON.parse(await readFile(join(project.dir,`.fabdesk/board/lastmile/${ws}/state.json`),'utf8'));
    expect(await readFile(join(state.history.at(-1).dir,'origin.json'),'utf8')).toContain('preserve edit origin');
  }
  expect(seen).toHaveLength(0);
  expect(await readFile(join(project.dir,'board.kicad_pcb'),'utf8')).toBe(BOARD);
});

test("an in-scope edit workspace can be accepted without a board_edit proof", async () => {
  const {project,call,seen,services}=await setup();
  await call({action:'new',workspace:'.fabdesk/board/lastmile/initial'});
  const source=join(project.dir,'.fabdesk/board/edits/scoped');
  await mkdir(join(source,'before'),{recursive:true});
  await writeFile(join(source,'board.kicad_pcb'),BOARD);
  await writeFile(join(source,'before/board.kicad_pcb'),BOARD);
  await writeFile(join(source,'edit.json'),JSON.stringify({plan:{id:'scoped',allow_pair_change:{pairs:[['USB_DP','USB_DN']],reason:'Accept the measured length difference from this local tightening'}},impact:{},applied:{swaps:[],adds:[],net_changes:[],symbols:0},scope:{version:1,nets:['USB_DP','USB_DN'],repair_widths:{USB_DP:{width:.15,minimum:.15},USB_DN:{width:.15,minimum:.15}}}}));
  await writeFile(join(source,'origin.json'),JSON.stringify({project:project.dir,files:await edit.designFileHashes(project.dir)}));
  const nativeBoards:string[]=[];
  const runDrc=services.kicad.runDrc;
  services.kicad.runDrc=async(cli,opts)=>{nativeBoards.push(opts.board);return runDrc(cli,opts);};
  const adopt=services.boardAdopt!.adopt;
  services.boardAdopt!.adopt=async i=>{const result=await adopt(i);await cp(i.candidate,i.target);return result;};
  await call({action:'new',workspace:'.fabdesk/board/lastmile/scoped',pcb:relative(project.dir,join(source,'board.kicad_pcb'))});
  const tried=await call({action:'try',workspace:'.fabdesk/board/lastmile/scoped',actions:['tighten']});
  await call({action:'accept',workspace:'.fabdesk/board/lastmile/scoped',candidate:(tried.json as any).candidates[0].dir,adopt:false});
  nativeBoards.length=0;
  expect((await call({action:'accept',workspace:'.fabdesk/board/lastmile/scoped'})).text).toContain('Saved board.kicad_pcb');
  expect(seen).toHaveLength(1);
  expect(nativeBoards).toContain(join(project.dir,'board.kicad_pcb')); // KiCad DRC of the saved board
  expect(await readFile(join(project.dir,'board.kicad_pcb'),'utf8')).not.toBe(BOARD);
});

test("endpoints are edit-only and try text caps each candidate's open lines",async()=>{
 const {project,services,call}=await setup();
 services.kicad.runDrc=async(_cli,o)=>{
 const raw={violations:[],schematic_parity:[],unconnected_items:Array.from({length:25},()=>({items:[{description:"Pad [USB_DP]",pos:{x:5,y:5}},{description:"Pad [USB_DP]",pos:{x:25,y:5}}]}))};
 await mkdir(join(o.outFile,".."),{recursive:true}); await writeFile(o.outFile,JSON.stringify(raw));
 return {violations:[],unconnected:raw.unconnected_items,schematicParity:[]} as never;
 };
 await call({action:"new"});
 const ordinary=await call({action:"status"}); expect(ordinary.text).not.toContain("Open USB_DP:"); expect(ordinary.json).not.toHaveProperty("opens");
 await writeFile(join(project.dir,".fabdesk/board/lastmile/edit.json"),"{}");
 const status=await call({action:"status"}); expect(status.text).toContain("Open USB_DP:");
 expect(status.text.match(/Open USB_DP:/g)).toHaveLength(8);
 expect((status.json as any).open_connections[0].opens).toHaveLength(8);
 expect((status.json as any).files.result).toBeDefined();
 const evidence=JSON.parse(await readFile(join(project.dir,(status.json as any).files.result),"utf8"));
 expect(evidence.open_connections[0].opens).toHaveLength(25);
 expect(evidence.figures).toBeDefined();
 expect(status.text).toContain("17 more open connections");
 expect(status.text).toContain("drc-run.json");
 const tried=await call({action:"try",actions:["tighten"],noAccept:true});
 const endpoints=(tried.json as any).open_connections;
 expect(endpoints).toBeDefined();
 expect(tried.text.match(/Open USB_DP:/g)?.length).toBeLessThanOrEqual(endpoints.length*12);
 expect(tried.text).toContain("more open connections");
});

for (const ignored of [false,true]) test(`native keep evidence uses an extra pass only for ignored dangling rules: ${ignored}`,async()=>{
 const {project,call,services}=await setup();await call({action:"new",workspace:".fabdesk/board/lastmile/plain"});
 const src=join(project.dir,".fabdesk/board/edits/evidence");await mkdir(join(src,"before"),{recursive:true});
 await writeFile(join(src,"board.kicad_pcb"),BOARD);await writeFile(join(src,"before/board.kicad_pcb"),BOARD);
 await writeFile(join(src,"before-native-drc.json"),JSON.stringify({violations:[],unconnected_items:[]}));
 await writeFile(join(src,"edit.json"),JSON.stringify({plan:{id:"evidence"},impact:{},applied:{swaps:[],adds:[],net_changes:[]},scope:{version:1,nets:[]}}));
 const pro=JSON.parse(PRO);pro.board.design_settings.rule_severities={track_dangling:ignored?"ignore":"warning"};await writeFile(join(src,"board.kicad_pro"),JSON.stringify(pro));
 const requests:Array<{severity?:string;includeDangling?:boolean}>=[];const run=services.kicad.runDrc;services.kicad.runDrc=async(c,o)=>{requests.push(o);return run(c,o);};
 await call({action:"new",workspace:".fabdesk/board/lastmile/evidence",pcb:relative(project.dir,join(src,"board.kicad_pcb"))});
 expect(requests).toHaveLength(ignored?3:2);expect(requests.every(r=>r.severity==="project")).toBe(true);
});

test("validate permits a valid start board",async()=>{
 const {project,call,seen}=await setup();
 await call({action:"new"});
 const validated=await call({action:"validate"});
 expect((validated.json as any).adoption).toBeUndefined();
 expect(seen).toHaveLength(0);
});

import {spyOn} from 'bun:test';
import * as boardHostModule from '../src/tools/board-host';
import {layout,parseBoard,nativeFixed} from '@fabdesk/board-workflow';
test('fix 3/4: resumed layout flow migrates generated locks and threads explicit inputs through auto/rank/route',async()=>{
 const {project,call}=await setup();
 const pcb=join(project.dir,'board.kicad_pcb');
 await writeFile(pcb,BOARD.replace('(2 "B.Cu" signal)','(2 "In1.Cu" signal) (4 "In2.Cu" signal) (31 "B.Cu" signal)').replaceAll('(property "Reference"','(fp_rect (start -1 -1) (end 1 1) (layer "F.CrtYd")) (property "Reference"'));
 await onboard(project.dir);
 const prep=await layout.prepareLayout(project.dir);
 await mkdir(join(project.dir,".fabdesk/board"),{recursive:true});
 await writeFile(join(project.dir,".fabdesk/board/onboard.json"),JSON.stringify({fixed:["J1","H1"]}));
 const old=await readOnboardRecord(project.dir);
 const spec={...prep.spec,fixed:layout.fixedRegex(old!.fixed)};delete spec.projectInputs;
 const ws=join(project.dir,'.fabdesk/board/layout/ws');
 await writeFile(join(spec.base,'board.kicad_pcb'),layout.lockFootprints(await readFile(join(spec.base,'board.kicad_pcb'),'utf8'),old!.fixed));
 await writeFile(join(spec.base,'board.kicad_pcb'),layout.lockFootprints(await readFile(join(spec.base,'board.kicad_pcb'),'utf8'),['U1']));
 await layout.initFlow(ws,spec,prep.specPath);
 await layout.prepareLayout(project.dir); // top-level migration must not hide stale embedded flow metadata
 const krt=join(project.dir,'krt');await mkdir(join(krt,'src/plugins'),{recursive:true});
 const tm=join(project.dir,'tracemaker');await writeFile(tm,'fake');
 const commands:string[][]=[];
 const spy=spyOn(boardHostModule,'layoutHost').mockImplementation(()=>({
  tools:{krt,tracemaker:tm,kicadCli:'fake'},diskFreeGiB:async()=>100,memAvailableGiB:async()=>100,availableGiB:async()=>100,
  courtyardDrc:async()=>[],scoreDrc:async()=>({violations:[],unconnected:0,parity:0}),
  spawn:async(cmd:any,o:any)=>{
   commands.push(cmd);const si=cmd.findIndex((s:string)=>s.endsWith('.py'));const script=String(cmd[si]);
   if(script.endsWith('make_unplaced.py')) await writeFile(cmd.at(-2),await readFile(cmd.at(-3),'utf8'));
   else if(script.endsWith('check_floorplan.py')) await writeFile(cmd.at(-1),'{}');
   else if(script.endsWith('place_simple.py')) {const text=await readFile(cmd[si+1],'utf8');await writeFile(cmd[si+2].replace('{seed}','0'),text);}
   else if(cmd[0]===tm) {const out=cmd[1]==='session'?cmd[cmd.indexOf('--out')+1]:cmd[cmd.indexOf('-o')+1];await writeFile(out,await readFile(cmd[2],'utf8'));if(o.stdout)await writeFile(o.stdout,'{}\n{}\n{}\n{}\n');}
   else if(/route(_diff)?\.py$/.test(script)) await writeFile(cmd[si+2],await readFile(cmd[si+1],'utf8'));
   await writeFile(o.log,'');return {code:0,wallS:0};
  }
 } as any));
 try {
  const inputs={layers:['F.Cu','B.Cu'],pair_specs:[{p:'USB_DP',n:'USB_DN',width:.33,gap:.11}],fixed_refs:['U1']};
  await call({action:'check',...inputs});
  const loaded=await layout.loadFlow(ws);
  expect(nativeFixed(await readFile(join(ws,'base/board.kicad_pcb'),'utf8'),loaded.spec.fixed).test('J1')).toBe(false);
  expect(loaded.inputNotices?.join(' ')).toContain('U1');
  const run=await call({action:'auto',until:'route',seeds:'0',all:true,...inputs});
  expect(run.text).not.toMatch(/drc[^\n]+ drc/);
  const place=JSON.parse(await readFile(join(ws,'place/seeds-0/place.json'),'utf8'));
  expect(place.locked_fixed).toEqual(['U1']);
  const routes=commands.filter(c=>c.some(s=>/route(_diff)?\.py$/.test(s)));
  expect(routes.length).toBeGreaterThan(0);
  for(const c of routes) {const i=c.indexOf('--layers');if(i>=0){expect(c.slice(i+1,i+3)).toEqual(['F.Cu','B.Cu']);expect(c).not.toContain('In1.Cu');}}
  const pair=routes.find(c=>c.some(s=>s.endsWith('route_diff.py')))!;
  expect(pair[pair.indexOf('--track-width')+1]).toBe('0.33');expect(pair[pair.indexOf('--diff-pair-gap')+1]).toBe('0.11');
  const scratch=await readFile(join(ws,'route/tm/base/board.kicad_dru'),'utf8');expect(scratch).toContain('(opt 0.33mm)');expect(scratch).toContain('(opt 0.11mm)');
  const requests=(await readFile(join(ws,'route/tm/tm/requests.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  expect(requests.find(r=>r.tool==='route').args.hints.layers.no_tracks).toEqual(['In1.Cu','In2.Cu']);
 } finally {spy.mockRestore();}
});

test('fix 5 tool: explicit power nets restrict escape copper',async()=>{
 const {project,call}=await setup();
 const chip=(ref:string,net:string,x:number)=>`(footprint "QFN" (layer "F.Cu") (at ${x} 5) (property "Reference" "${ref}") ${Array.from({length:8},(_,i)=>`(pad "${i+1}" smd rect (at ${i<4?-1.5:1.5} ${-.75+(i%4)*.5}) (size .6 .25) (layers "F.Cu") (net "${i<2?net:ref+i}"))`).join(' ')})`;
 await writeFile(join(project.dir,'board.kicad_pcb'),`(kicad_pcb (version 20250114) (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) ${chip('U1','A',5)} ${chip('U2','B',25)})`);
 await writeFile(join(project.dir,'board.kicad_pro'),JSON.stringify({net_settings:{classes:[{name:'Default',track_width:.8,clearance:.1}]}}));
 await call({action:'new'});
 const result=await call({action:'try',actions:['escape'],nets:['B']});
 const candidate=(result.json as any).candidates[0].dir;
 const record=JSON.parse(await readFile(join(candidate,'.lastmile/escape.json'),'utf8'));
 expect([...new Set(record.segments.map((s:any)=>s.net))]).toEqual(['B']);
});

test('accept keeps original-workspace locked copper facts beside save facts',async()=>{
 const {project,call,services}=await setup();
 const board=BOARD.replaceAll('(segment (start','(segment (locked yes) (start');
 await writeFile(join(project.dir,'board.kicad_pcb'),board);
 await call({action:'new'});
 const tried=await call({action:'try',actions:['tighten']});
 const candidate=(tried.json as any).candidates[0].dir;
 const path=join(candidate,'board.kicad_pcb');
 await writeFile(path,(await readFile(path,'utf8')).replaceAll('(locked yes)','(locked no)').replaceAll('segment locked','segment'));
 const original=services.boardAdopt!.adopt;
 services.boardAdopt!.adopt=async i=>{const r=await original(i);await cp(i.candidate,i.target);return r;};
 await expect(call({action:'accept',candidate,adopt:true})).rejects.toThrow('Ask the user');
 const saved=await call({action:'accept',candidate,adopt:true,locks_approved:'Unlock USB'});
 expect(saved.text).toContain('Locked copper lock removed: 1 track on USB_DP.');
 expect(saved.text).toContain('KiCad locks removed: 1 track on USB_DP.');
 expect((saved.json as any).locked_copper_changes).toHaveLength(2);
});
