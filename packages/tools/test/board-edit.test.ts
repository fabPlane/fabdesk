import { describe, expect, test, beforeEach, afterEach, spyOn } from "bun:test";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod/v4";
import { edit } from "@fabdesk/board-workflow";
import { onboard, runAcceptance } from "../../board-workflow/test/native-fixture";
import { createRegistry, type BoardAdoptResult, type CoreServices } from "../src";
import * as lastmile from "../src/tools/board-lastmile-actions";
import { drawCopper } from "../src/candidate-copper";
import { BOARD, PRO, SHEET } from "../../board-workflow/test/edit-fixture";
import { ResourceGovernor, setGovernor } from "../src/resources";
import { contextFactory, mockServices, tempProject } from "./mock-services";

let savedKrt: string | undefined;
beforeEach(()=>{savedKrt=process.env.FABDESK_KRT_DIR;delete process.env.FABDESK_KRT_DIR;});
afterEach(()=>{if(savedKrt!==undefined)process.env.FABDESK_KRT_DIR=savedKrt;else delete process.env.FABDESK_KRT_DIR;});
const ROUTED_MARKER = '(segment (start 49.5 30) (end 53 30) (width .25) (layer "F.Cu") (net "VIN") (uuid "test-router-reconnected"))';

const empty = { removed: {}, added: {}, changed: {} };
const adoptResult = (): BoardAdoptResult => ({ delta: { removed: { KOT_PCB_FOOTPRINT: 1 }, added: {}, changed: {} }, residual: empty, targetSha256Before: "a".repeat(64), targetSha256After: "b".repeat(64), timingsMs: { commit: 5 }, kicadCli: "kicad-cli" });

async function setup(route?: (dir: string) => Promise<void>, pcb = "board.kicad_pcb") {
  const project = await tempProject("edit");
  await mkdir(join(project.dir, pcb, ".."), { recursive: true });
  await writeFile(join(project.dir, pcb), BOARD);
  await writeFile(join(project.dir, pcb.replace(".kicad_pcb", ".kicad_pro")), PRO);
  await writeFile(join(project.dir, pcb.replace(".kicad_pcb", ".kicad_sch")), SHEET);
  if (pcb !== "board.kicad_pcb") await writeFile(join(project.dir, "board.kicad_pcb"), BOARD);
  await onboard(project.dir, { name: "t" });
  const adopted: Array<{ target: string; candidate: string }> = [];
  const base = mockServices([project]);
  const drcRuns: string[] = [];
  const services: CoreServices = {
    ...base,
    ...(route ? { design: { ...base.design, route: async (dir: string) => (await route(dir), { message: "routed" }) } } : {}),
    boardAdopt: { adopt: async (i) => { adopted.push(i); await copyFile(i.candidate, i.target); return adoptResult(); } },
    kicad: {
      ...base.kicad,
      // a candidate whose C3 sits at 50,30 has lost its copper: two open connections; everything else is clean
      runDrc: async (_cli, o) => {
        drcRuns.push(o.board);
        const text = await readFile(o.board, "utf8");
        const cut = text.includes("(translate 50.0000 30.0000)") && !text.includes(ROUTED_MARKER);
        await mkdir(join(o.outFile, ".."), { recursive: true });
        await writeFile(o.outFile, JSON.stringify({ violations: [], unconnected_items: cut ? [{}, {}] : [{ excluded: true }], schematic_parity: [] }));
        return { violations: [], unconnected: [], schematicParity: [] } as never;
      },
    },
  };
  const def = createRegistry().get("board_edit")!;
  const run = async (args: object) => {
    const ctx = await contextFactory(services, project)({ def, projectRef: undefined, signal: new AbortController().signal, progress: () => {} } as never);
    return (def.handler as unknown as (a: object, c: unknown) => Promise<{ text: string; json: Record<string, unknown>; isError?: boolean }>)({ mode: "full", adopt: false, ...args }, ctx);
  };
  return { project, run, adopted, drcRuns, services };
}

describe("board_edit", () => {
  test("is a board-toolset tool with a plan, a mode and adopt", () => {
    const def = createRegistry().get("board_edit")!;
    expect(def.toolset).toBe("board");
    expect(Object.keys(def.inputSchema)).toEqual(["locks_approved", "plan", "mode", "adopt", "replace_newer", "candidate", "pcb", "draw", "connect"]);
  });

  test("a bad nested plan field is named on every entry path, not \"Invalid input at plan\"", async () => {
    const def = createRegistry().get("board_edit")!;
    const plan = { id: "via", stack: { remove_vias: [{ uuid: "80bbae6c", reason: "via in U1 pad 9" }] } };
    const parsed = z.object(def.inputSchema as z.ZodRawShape).safeParse({ plan });
    expect(parsed.success).toBe(false);
    expect(parsed.error!.issues.map((i) => i.message).join("\n")).toContain("plan.stack.remove_vias[0].net: expected string, received undefined");
    const { project, run } = await setup();
    await expect(run({ mode: "impact", plan: JSON.stringify(plan) })).rejects.toThrow("plan.stack.remove_vias[0].net: expected string");
    await writeFile(join(project.dir, "via-plan.json"), JSON.stringify(plan));
    await expect(run({ mode: "impact", plan: "via-plan.json" })).rejects.toThrow("plan.stack.remove_vias[0].net: expected string");
  });

  test("a plan reaches the edit whole: checked, but no field the edit reads is dropped", async () => {
    const project = await tempProject("plan-whole");
    // onboarded, so the plan goes straight to the edit rather than waiting for first-use setup
    await writeFile(join(project.dir, "board.kicad_pcb"), BOARD);
    await writeFile(join(project.dir, "board.kicad_pro"), PRO);
    await writeFile(join(project.dir, "board.kicad_sch"), SHEET);
    await onboard(project.dir, { name: "t" });
    const plan = { id: "keep", also_change: { nets: ["VCC"], reason: "escape routing" }, move: [{ ref: "U1", to: [10, 10, 0] }], displace: { edge: 1.5 }, net: [{ pin: "U1.1", to: "VCC", tap_width: 0.6 }] };
    const captured: unknown[] = [];
    const services = mockServices([project], { runChild: async (_task: string, input: { plan: unknown }) => { captured.push(input.plan); throw new Error("captured"); } } as never);
    const def = createRegistry().get("board_edit")!;
    const ctx = await contextFactory(services, project)({ def, projectRef: undefined, signal: new AbortController().signal, progress: () => {} } as never);
    await writeFile(join(project.dir, "plan.json"), JSON.stringify(plan));
    for (const input of [JSON.stringify(plan), "plan.json"])
      await (def.handler as unknown as (a: object, c: unknown) => Promise<unknown>)({ mode: "impact", adopt: false, plan: input }, ctx).catch(() => undefined);
    expect(captured).toEqual([plan, plan]);
    // an inline object keeps displace.edge through the tool's own input check too
    const parsed = z.object(def.inputSchema as z.ZodRawShape).parse({ plan, mode: "impact" }) as { plan: { displace: { edge: number } } };
    expect(parsed.plan.displace.edge).toBe(1.5);
  });

  test("impact needs no KiCad run and changes no design files", async () => {
    const { project, run, drcRuns } = await setup();
    const r = await run({ mode: "impact", plan: { id: "rm", remove: ["C3"] } });
    expect(r.text).toContain("Edit preview\n");
    expect(r.text).not.toContain("PASS impact");
    expect(r.text).toContain("part  C3 '100n'");
    expect(r.text.match(/Next steps/g)).toHaveLength(1);
    expect(r.json.next_calls).toEqual([{tool:"board_edit",arguments:{mode:"full",plan:{id:"rm",remove:["C3"]}}}]);
    expect(r.json["stage"]).toBe("impact");
    expect(drcRuns).toEqual([]);
    const stop = await run({ mode: "impact", plan: JSON.stringify({ id: "rm", remove: ["R2"] }) });
    expect(stop.text).toContain("Edit preview\n");
    expect(stop.text).toContain("pads left alone on single-pad nets: R1.2 (SIG2)");
    expect(stop.isError).toBeFalsy();
    await expect(run({ plan: "not-json.json" })).rejects.toThrow(/cannot read the plan/);
    expect(await readFile(join(project.dir, "board.kicad_sch"), "utf8")).toBe(SHEET);
  });

  test("full: the unedited project is scored once and cached, the candidate is proven, adopt writes sheets and the board", async () => {
    const { project, run, adopted, drcRuns } = await setup();
    const r = await run({ plan: { id: "rm", remove: ["C3"] }, adopt: true });
    expect(r.json["stage"]).toBe("proof");
    // a completed save replies with the save; the proof stays in the complete result
    expect(r.text).toContain("Saved board.kicad_pcb");
    expect(r.text).not.toContain("Proof (");
    expect(((await fullResult(r,project)).diff as { removed: string[] }).removed).toEqual(["C3"]);
    expect(drcRuns.length).toBeGreaterThan(0); // no automatic cleanup passes; the save runs one KiCad DRC of the saved board
    expect(drcRuns.at(-1)).toBe(join(project.dir, "board.kicad_pcb"));
    expect(adopted).toHaveLength(1);
    expect(adopted[0]!.target).toBe(join(project.dir, "board.kicad_pcb"));
    expect(adopted[0]!.candidate).toContain("fabplane-adopt-");
    // the sheets the candidate changed were written (the PCB goes over IPC, mocked here)
    expect(await readFile(join(project.dir, "board.kicad_sch"), "utf8")).not.toContain('"C3"');
    expect(r.text).toMatch(/Saved board.kicad_pcb/);
    // a second edit of the same source reuses the before-score: one DRC run, not two
    const project2 = await setup();
    await project2.run({ plan: { id: "one", remove: ["C3"] } });
    const n = project2.drcRuns.length;
    await project2.run({ plan: { id: "two", remove: ["C2"] } });
    expect(project2.drcRuns.length - n).toBe(2); // the saved baseline stays cached; no automatic cleanup passes
  });

  test("on a 4 GiB host edit releases its 2 GiB reservation before repair and adoption", async () => {
    const stages: string[] = [];
    class ConstrainedGovernor extends ResourceGovernor {
      override async admit(input: Parameters<ResourceGovernor["admit"]>[0]) {
        expect(this.running.size).toBe(0);
        stages.push(input.label);
        return super.admit({ ...input, memGiB: input.label === "board_edit" ? 2 : 3 });
      }
    }
    const g = new ConstrainedGovernor(async () => ({ memTotalGiB: 4, memAvailableGiB: 4, swapUsedGiB: 0, load1: 0, cpus: 4, disk: [] }));
    setGovernor(g);
    try {
      const { project, run, adopted } = await setup(async (dir) => {
        const f = join(dir, "board.kicad_pcb");
        await writeFile(f, (await readFile(f, "utf8")).replace(/\)\s*$/, `${ROUTED_MARKER}\n)`));
      });
      await run({ plan: { id: "constrained", move: [{ ref: "C3", to: [50, 30, 90] }], displace: { radius: 3 } }, adopt: true });
      expect(adopted).toHaveLength(1);
      expect(stages.filter((s) => s === "board_edit")).toHaveLength(2);
      expect(stages.at(-1)).toBe("save");
      expect(stages.some((s) => s !== "board_edit" && s !== "save")).toBe(true);
      expect(g.running.size).toBe(0);
    } finally { setGovernor(null); }
  });

  test("a candidate that opened connections is returned with them, and adopt saves it with KiCad's report", async () => {
    const { project, run, adopted } = await setup();
    const r = await run({ plan: { id: "mv", move: [{ ref: "C3", to: [50, 30, 90] }], displace: { radius: 3 } }, adopt: true });
    // the last-mile bench ran its chain on the candidate (finish, then the KRT steps, which need KRT); nothing closed, so the board stays as edited
    expect(r.text).toContain("Saved board.kicad_pcb");
    expect(r.text).toContain("KiCad DRC of the saved board: 0 errors, 2 unconnected");
    expect(r.text).not.toMatch(/FAIL|Next steps|Save check/);
    expect(((await fullResult(r,project)).repair as { note: string }).note).toContain("nets cut by the edit: GND, VIN");
    expect(adopted).toHaveLength(1);
    expect(((await fullResult(r,project)).proof as { figures: { open: number } }).figures.open).toBe(2);
  });

  test("nets the edit cut are reconnected by the last-mile finish step before the proof", async () => {
    const { project, run, adopted } = await setup(async (dir) => {
      // Mark reconnection independently of footprint placement; the fake DRC recognizes this marker.
      const f = join(dir, "board.kicad_pcb");
      await writeFile(f, (await readFile(f, "utf8")).replace(/\)\s*$/, `${ROUTED_MARKER}\n)`));
    });
    const r = await run({ plan: { id: "mv", move: [{ ref: "C3", to: [50, 30, 90] }], displace: { radius: 3 } }, adopt: true });
    expect(((await fullResult(r,project)).repair as { note: string }).note).toContain("open connections 2 → 0");
    expect(((await fullResult(r,project)).proof as { figures: { open: number } }).figures.open).toBe(0);
    expect(r.text).not.toContain("adopt refused:");
    expect(adopted).toHaveLength(1);
  });
  test("fill import ignores router footprint movement and retains the requested pose", async () => {
    const { project, run, adopted } = await setup(async (dir) => {
      const f = join(dir, "board.kicad_pcb");
      const text = (await readFile(f, "utf8")).replace("(translate 50.0000 30.0000)", "(translate 50.0000 30.0001)");
      await writeFile(f, text.replace(/\)\s*$/, `${ROUTED_MARKER}\n)`));
    });
    const r = await run({ plan: { id: "repair-pose", move: [{ ref: "C3", to: [50,30,90] }] }, adopt: true });
    expect(r.json["stage"]).toBe("proof");
    expect(adopted).toHaveLength(1);
    const saved = await readFile(join(project.dir, "board.kicad_pcb"), "utf8");
    expect(saved).toContain("(translate 50.0000 30.0000)");
    expect(saved).not.toContain("(translate 50.0000 30.0001)");
  });

});

test('board_edit exposes structured adoption failure without claiming adoption',async()=>{
 const {project,run,services}=await setup(async dir=>{const f=join(dir,'board.kicad_pcb');await writeFile(f,(await readFile(f,'utf8')).replace(/\)\s*$/,`${ROUTED_MARKER}\n)`));});
 const adopt=services.boardAdopt!.adopt;
 void adopt;services.boardAdopt!.adopt=async input=>{await writeFile(input.target,'(kicad_pcb half written)');throw new Error('KiCad commit failed');};
 const r=await run({plan:{id:'adopt-error',move:[{ref:'C3',to:[50,30,90]}],displace:{radius:3}},adopt:true});
 expect(r.json['adopted']).toBe(false);expect((await fullResult(r,project)).adoptError).toMatchObject({code:'internal',rollback:{restored:true}});
 expect(r.text).toContain('Not saved: save failed: KiCad commit failed');expect(await readFile(join(project.dir,'board.kicad_pcb'),'utf8')).toBe(BOARD);
});

test('routing tool descriptions permit a hand-edited board through the edit check',()=>{
 const registry=createRegistry();
 for(const name of ['board_edit','pcb_edit_copper']) expect(registry.get(name)!.description).not.toMatch(/not as hand edits|supersedes hand-written copper edits|never splice copper by hand/i);
 expect(registry.get('board_edit')!.description).toContain('hand-edited board');
});

test('project file tools can draw a copper copy for full proof and adoption',async()=>{
 const {project,run,services,adopted}=await setup();
 const {seg}=await import('../../board-workflow/test/edit-fixture');
 const old=seg(19.5,10,10,10,'SIG'),live=seg(31,20,19.5,10,'SIG'),before=BOARD.replace(old,live);
 await writeFile(join(project.dir,'board.kicad_pcb'),before);
 const drawn=seg(31,20,25,15,'SIG')+seg(25,15,19.5,10,'SIG');
 const def=createRegistry().get('project_write_file')!;
 const ctx=await contextFactory(services,project)({def,projectRef:undefined,signal:new AbortController().signal,progress:()=>{}} as never);
 const write=async(content:string)=>(def.handler as (a:object,c:unknown)=>Promise<unknown>)({path:'edited.kicad_pcb',content},ctx);
 const plan={id:'hand-good',stack:{copper_source:'edited.kicad_pcb'},also_change:{nets:['SIG'],reason:'draw the signal connection by hand'}};
 await write(before.replace(live,drawn));
 const good=await run({plan,mode:'full',adopt:true});
 expect(good.text).toContain('Saved board.kicad_pcb');expect(adopted).toHaveLength(1);
 await write(before.replace(live,drawn.replaceAll('(width 0.2)','(width 0.1)')));
 const bad=await run({plan:{...plan,id:'hand-narrow'},mode:'full',adopt:true});
 expect(adopted).toHaveLength(2);
 expect(bad.text).toContain('Saved board.kicad_pcb');
 expect(await readFile(join(project.dir,'board.kicad_pcb'),'utf8')).toContain('(width 0.1)');
});

test("proof accepts narrow draw in the same candidate and returns undo UUIDs",async()=>{
 const {project,run}=await setup();
 const plan={id:"allow-draw",copper:{remove_items:["sg-19.5-10-10-10-SIG"]}};
 const applied=await run({plan,mode:"apply"});
 const candidate=join(project.dir,(applied.json.candidate as any).dir);
 const result=await run({plan,mode:"proof",candidate,draw:{tracks:[{net:"SIG",layer:"F.Cu",points:[[19.5,10],[10,10]],width:0.1}]}});
 expect(((await fullResult(result,project)).proof as any).contract.advice?.some((v:any)=>v.kind==="width")).toBe(true);
 const saved=await readFile(join(candidate,"board.kicad_pcb"),"utf8");
 expect(((await fullResult(result,project)).drawn as any[])).toHaveLength(1);
 expect(saved).toContain(((await fullResult(result,project)).drawn as any[])[0].uuid);
 const accepted=await run({plan:{...plan,allow_narrower:{nets:["SIG"],reason:"reviewed short signal"}},mode:"proof",candidate});
 expect(((await fullResult(accepted,project)).proof as any).contract.advice?.some((v:any)=>v.kind==="width")).toBe(true);
 expect(await readFile(join(candidate,"board.kicad_pcb"),"utf8")).toBe(saved);
 expect(JSON.parse(await readFile(join(candidate,"edit.json"),"utf8")).allowance_history[0].reason).toBe("reviewed short signal");
 await expect(run({plan:{...plan,remove:["C3"]},mode:"proof",candidate,draw:{deleteIds:[((await fullResult(result,project)).drawn as any[])[0].uuid]}})).rejects.toThrow("re-apply");
 expect(await readFile(join(candidate,"board.kicad_pcb"),"utf8")).toBe(saved);
});

test("connect reserves router resources and releases them when KRT is missing",async()=>{
 const admissions:string[]=[];
 class RecordingGovernor extends ResourceGovernor {
 override async admit(input:Parameters<ResourceGovernor["admit"]>[0]) {
 admissions.push(input.label+":"+input.cls);
 return super.admit({...input,memGiB:1,hardGiB:1});
 }
 }
 const g=new RecordingGovernor(async()=>({memTotalGiB:128,memAvailableGiB:128,swapUsedGiB:0,load1:0,cpus:16,disk:[]}));
 setGovernor(g);
 try {
 const {project,run}=await setup();
 const plan={id:"governed",copper:{remove_items:["sg-19.5-10-10-10-SIG"]}};
 const applied=await run({plan,mode:"apply"});
 await run({plan,mode:"proof",candidate:join(project.dir,(applied.json.candidate as any).dir),connect:{net:"SIG"}});
 expect(admissions).toContain("board_edit connect:router");
 expect(g.running.size).toBe(0);
 } finally {setGovernor(null);}
});

test("also_change in proof preserves the newly authorized net's original width check",async()=>{
 const {project,run}=await setup(); const plan={id:"extra-net",copper:{remove_items:["sg-19.5-10-10-10-SIG"]}};
 const applied=await run({plan,mode:"apply"}),candidate=join(project.dir,(applied.json.candidate as any).dir);
 const result=await run({plan:{id:plan.id,also_change:{nets:["SIG2"],reason:"new escape"}},mode:"proof",candidate,draw:{deleteIds:["sg-20.5-10-19.5-14-SIG2"],tracks:[{net:"SIG2",layer:"F.Cu",points:[[20.5,10],[19.5,14]],width:0.1}]}});
 expect(((await fullResult(result,project)).proof as any).contract.advice?.some((v:any)=>v.kind==="width"&&v.subject==="SIG2")).toBe(true);
});

test("a narrow repair saves with advice and no required allowance",async()=>{
 const {project,run,adopted,services}=await setup(async dir=>{
  const file=join(dir,"board.kicad_pcb");
  const text=await readFile(file,"utf8");
  const repair='(segment (start 49.5 30) (end 53 30) (width .1) (layer "F.Cu") (net "VIN") (uuid "narrow-repair"))';
  await writeFile(file,text.replace(/\)\s*$/,`${ROUTED_MARKER}\n${repair}\n)`));
 });
 const native=services.kicad.runDrc;
 services.kicad.runDrc=async(cli,opts)=>{
  const report=await native(cli,opts);const raw=JSON.parse(await readFile(opts.outFile,"utf8"));
  if(raw.unconnected_items?.some((u:{excluded?:boolean})=>!u.excluded)) {
   raw.unconnected_items=["VIN","GND"].map(net=>({items:[{description:`Pad 1 [${net}]`,pos:{x:50,y:30}},{description:`Pad 2 [${net}]`,pos:{x:29,y:20}}]}));
   await writeFile(opts.outFile,JSON.stringify(raw));
  }
  return report;
 };
 const result=await run({plan:{id:"narrow-repair",move:[{ref:"C3",to:[50,30,90]}]},adopt:true});
 expect(result.json["stage"]).toBe("proof");expect(result.text).toContain("Saved board.kicad_pcb");
 expect(result.json.planId).toBe("narrow-repair");expect(result.text).not.toContain("CANDIDATE_FOLDER");
 expect(((await fullResult(result,project)).proof as {figures:{open:number}}).figures.open).toBe(0);expect(adopted).toHaveLength(1);
});

test("all edit modes return summaries and save complete evidence", async () => {
 const {project,run}=await setup();
 for(const mode of ["impact","apply","full","proof"]) {
  const r=await run({mode,plan:{id:"compact-boundary",remove:["C3"]}});
  expect(r.json).not.toHaveProperty("impact");
  expect(r.json).not.toHaveProperty("applied");
  expect(r.json).not.toHaveProperty("proof");
  const file=(r.json.files as {result:string}).result;
  const full=JSON.parse(await readFile(join(project.dir,file),"utf8"));
  expect(full.impact).toBeDefined();
  expect(full.stage).toBe(r.json.stage);
  expect(r.text.length+JSON.stringify(r.json).length).toBeLessThan(6000);
 }
});

async function fullResult(r: {json:Record<string,unknown>}, project: {dir:string}): Promise<any> {
 return JSON.parse(await readFile(join(project.dir,(r.json.files as {result:string}).result),"utf8"));
}

test('failed proof does not embed its contract again as an adoption finding',async()=>{
 const {project,run,services}=await setup(async dir=>{const f=join(dir,'board.kicad_pcb');await writeFile(f,(await readFile(f,'utf8')).replace(/\)\s*$/, '(gr_line (start 1 1) (end 2 2) (layer "Edge.Cuts")))'));});
 let cliLookups=0;const resolveCli=services.kicad.resolveCli;services.kicad.resolveCli=async()=>{cliLookups++;return resolveCli();};
 const r=await run({plan:{id:'failed-once',move:[{ref:'C3',to:[50,30,90]}]},adopt:false});
 const saved:any=await fullResult(r,project);
 expect(saved.proof.pass).toBe(false);
 expect(cliLookups).toBe(2);
 expect(saved.proof.contract.violations.filter((v:any)=>v.kind==='adoption')).toEqual([]);
});

test("a proof with an open connection offers the one save call; the save lists KiCad's unconnected item",async()=>{
 const {project,run,services,adopted}=await setup();
 services.kicad.runDrc=async(_,o)=>{
  const text=await readFile(o.board,'utf8');
  const unconnected_items=text.includes('(translate 50.0000 30.0000)') ? [{type:'unconnected_items',severity:'error',items:[{uuid:'open-vin',net:'VIN',description:'Pad [VIN]',pos:{x:50,y:30}}]}] : [];
  await writeFile(o.outFile,JSON.stringify({violations:[],unconnected_items,schematic_parity:[],filledBoard:text}));
  return {violations:[],unconnected:[],schematicParity:[],counts:{errors:0,warnings:0,unconnected:unconnected_items.length}};
 };
 const plan={id:'progress-only-opens',move:[{ref:'C3',to:[50,30,0]}]};
 const proof=await run({plan,adopt:false});
 expect(proof.text).toContain('Save: board_edit');
 expect(proof.text).toContain('"adopt":true');
 expect(proof.text).not.toContain('Not adoptable');
 const result=await run({plan,mode:"proof",candidate:join(project.dir,(proof.json.candidate as any).dir),adopt:true});
 expect(result.text).toContain('KiCad DRC of the saved board: 0 errors, 1 unconnected');
 expect(result.text).toContain('unconnected_items: Pad [VIN] @(50, 30)');
 expect(adopted).toHaveLength(1);
});

test("full adoption saves the selected router output with its dangling stub; nothing is cleaned or copied automatically",async()=>{
 const stub='(segment (start 80 80) (end 90 80) (width .2) (layer "F.Cu") (net "VIN") (uuid "cleanup-stub"))';
 const {project,run,adopted,services}=await setup(async dir=>{
  const file=join(dir,"board.kicad_pcb");
  await writeFile(file,(await readFile(file,"utf8")).replace(/\)\s*$/,ROUTED_MARKER+"\n"+stub+"\n)"));
 });
 const native=services.kicad.runDrc;
 services.kicad.runDrc=async(cli,o)=>{
  const report=await native(cli,o),text=await readFile(o.board,"utf8");
  const raw=JSON.parse(await readFile(o.outFile,"utf8"));
  if(text.includes('"cleanup-stub"')) raw.violations=[{type:"track_dangling",severity:"warning",items:[{uuid:"cleanup-stub",description:"Track [VIN]"}]}];
  await writeFile(o.outFile,JSON.stringify(raw));
  return report;
 };
 const result=await run({plan:{id:"clean-full",move:[{ref:"C3",to:[50,30,90]}]},adopt:true});
 expect(adopted).toHaveLength(1);
 // The candidate the agent inspected is what is saved; nothing is transformed at save.
 expect(await readFile(join(project.dir,"board.kicad_pcb"),"utf8")).toContain('"cleanup-stub"');
 const full=await fullResult(result,project);
 expect((full.proof as any).pass).toBe(true);
 expect((full.proof as any).native_evidence.after.violations.some((v:any)=>v.type==="track_dangling")).toBe(true);
 expect(result.text).not.toContain("cannot be kept");
 expect((full.proof as any).contract.cleanup).toBeUndefined();
});

test("a proof reply offers the save call once",async()=>{
 const {run}=await setup();
 const r=await run({plan:{id:"save-once",remove:["C3"]},adopt:false});
 expect(r.text.match(/^Save: board_edit /gm)).toHaveLength(1);
});

test("one proof draws then connects the updated candidate and measures both changes", async () => {
  const drawnTrack = '(start 10 10) (end 12 10) (width 0.23)';
  const routedTrack = '(segment (start 12 10) (end 19.5 10) (width 0.23) (layer "F.Cu") (net "SIG") (uuid "combined-connect"))';
  const routerInputs: string[] = [];
  const { project, run, services } = await setup(async (dir) => {
    const pcb = join(dir, "board.kicad_pcb");
    const text = await readFile(pcb, "utf8");
    routerInputs.push(text);
    await writeFile(pcb, text.replace(/\)\s*$/, routedTrack + "\n)"));
  });
  const plan = { id: "combined", copper: { remove_items: ["sg-19.5-10-10-10-SIG"] } };
  const applied = await run({ plan, mode: "apply" });
  const candidate = join(project.dir, (applied.json.candidate as { dir: string }).dir);
  const proofBoards: string[] = [];
  const runDrc = services.kicad.runDrc;
  services.kicad.runDrc = async (cli, options) => {
    proofBoards.push(await readFile(options.board, "utf8"));
    return runDrc(cli, options);
  };
  const result = await run({
    plan, mode: "proof", candidate,
    draw: { tracks: [{ net: "SIG", layer: "F.Cu", points: [[10, 10], [12, 10]], width: 0.23 }] },
    connect: { net: "SIG", router: "fab_router" },
  });
  expect(routerInputs).toHaveLength(1);
  expect(routerInputs[0]).toContain(drawnTrack);
  expect(result.json.stage).toBe("proof");
  expect(result.text).not.toContain("connect failed");
  const evidence = await fullResult(result, project);
  const drawn = evidence.drawn as Array<{ uuid: string }>;
  expect(drawn).toHaveLength(1);
  const saved = await readFile(join(candidate, "board.kicad_pcb"), "utf8");
  expect(saved).toContain(drawn[0]!.uuid);
  expect(saved).toContain("combined-connect");
  expect(proofBoards.some(text => text.includes(drawn[0]!.uuid) && text.includes("combined-connect"))).toBe(true);
  expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(BOARD);
});

test("proof draw and connect still require an explicit candidate", async () => {
  const { run } = await setup();
  const plan = { id: "requires-candidate" };
  for (const operation of [{ draw: { tracks: [] } }, { connect: { net: "SIG" } }, { draw: { tracks: [] }, connect: { net: "SIG" } }]) {
    await expect(run({ plan, mode: "proof", ...operation })).rejects.toThrow("draw/connect requires mode proof and an explicit edit candidate folder");
    await expect(run({ plan, mode: "impact", ...operation })).rejects.toThrow("Use mode full or apply to draw/connect on a new candidate, or proof with an explicit candidate folder.");
  }
});

test("draw clean_dangling removes the copper KiCad reports dangling on the named net and lists each item",async()=>{
 const {project,run,services}=await setup();
 const applied=await run({plan:{id:"clean-op",remove:["C3"]},mode:"apply"});
 const candidate=join(project.dir,(applied.json.candidate as {dir:string}).dir);
 const stub='(segment (start 80 80) (end 90 80) (width 0.2) (layer "F.Cu") (net "VIN") (uuid "stub-1"))';
 const pcb=join(candidate,"board.kicad_pcb");
 await writeFile(pcb,(await readFile(pcb,"utf8")).replace(/\)\s*$/,stub+"\n)"));
 const native=services.kicad.runDrc;
 services.kicad.runDrc=async(cli,o)=>{
  const report=await native(cli,o);const text=await readFile(o.board,"utf8");
  const raw=JSON.parse(await readFile(o.outFile,"utf8"));
  if(text.includes('"stub-1"')) raw.violations=[{type:"track_dangling",severity:"warning",items:[{uuid:"stub-1",description:"Track [VIN] on F.Cu"}]}];
  await writeFile(o.outFile,JSON.stringify(raw));
  return report;
 };
 const r=await run({plan:{id:"clean-op"},mode:"proof",candidate,draw:{clean_dangling:["VIN"]}});
 expect(await readFile(pcb,"utf8")).not.toContain('"stub-1"');
 expect(r.text).toContain("Removed 1 item(s) KiCad reported dangling: VIN stub-1.");
});

test("draw restore_nets puts a net's copper back as on the board before the edit",async()=>{
 const {project,run}=await setup();
 const applied=await run({plan:{id:"restore-op",remove:["C3"]},mode:"apply"});
 const candidate=join(project.dir,(applied.json.candidate as {dir:string}).dir);
 const pcb=join(candidate,"board.kicad_pcb");
 const before=await readFile(join(candidate,"before","board.kicad_pcb"),"utf8");
 const sig=(t:string)=>edit.copperItems(t).get("SIG");
 await run({plan:{id:"restore-op"},mode:"proof",candidate,draw:{clear_nets:["SIG"]}});
 expect(sig(await readFile(pcb,"utf8"))??[]).toHaveLength(0);
 const r=await run({plan:{id:"restore-op"},mode:"proof",candidate,draw:{restore_nets:["SIG"]}});
 expect(sig(await readFile(pcb,"utf8"))).toEqual(sig(before));
 expect(r.text).toContain("Restored the copper of SIG as it is on the board before the edit.");
});

for (const mode of ["full", "apply"] as const) {
  test(`${mode} draws on the newly applied candidate before returning`, async () => {
    const { project, run, drcRuns } = await setup();
    const result = await run({ mode, plan: { id: "inline-draw", copper: { remove_items: ["sg-19.5-10-10-10-SIG"] } },
      draw: { tracks: [{ net: "SIG", layer: "F.Cu", points: [[19.5,10],[10,10]], width: 0.23 }] } });
    expect(result.json.stage).toBe(mode === "full" ? "proof" : "apply");
    const evidence = await fullResult(result, project);
    const candidate = join(project.dir, (result.json.candidate as {dir:string}).dir);
    expect(result.text).toContain((result.json.candidate as {dir:string}).dir);
    expect(evidence.drawn).toHaveLength(1);
    expect(await readFile(join(candidate,"board.kicad_pcb"),"utf8")).toContain(evidence.drawn[0].uuid);
    expect(await readFile(join(project.dir,"board.kicad_pcb"),"utf8")).toBe(BOARD);
    if (mode === "full") {
      expect(evidence.proof).toBeDefined();
      expect(result.json).toHaveProperty("since_previous");
      expect(result.json).toHaveProperty("since_unedited");
      expect(drcRuns).toContain(join(candidate,"board.kicad_pcb"));
    } else {
      expect(evidence.proof).toBeUndefined();
      await expect(readFile(join(candidate,"proof.json"),"utf8")).rejects.toThrow();
      expect(result.text).toContain("Not proven yet");
    }
  });
}

test("full draws then connects on the applied candidate and saves both", async () => {
  const routerInputs: string[] = [];
  const { project, run, adopted } = await setup(async dir => {
    const pcb = join(dir,"board.kicad_pcb"), text = await readFile(pcb,"utf8");
    routerInputs.push(text);
    await writeFile(pcb,text.replace(/\)\s*$/, '(segment (start 12 10) (end 19.5 10) (width 0.23) (layer "F.Cu") (net "SIG") (uuid "inline-routed"))\n)'));
  });
  const result = await run({ mode:"full", adopt:true,
    plan:{id:"inline-save",copper:{remove_items:["sg-19.5-10-10-10-SIG"]}},
    draw:{tracks:[{net:"SIG",layer:"F.Cu",points:[[10,10],[12,10]],width:0.23}]},
    connect:{net:"SIG",router:"fab_router"} });
  expect(routerInputs).toHaveLength(1);
  expect(routerInputs[0]).toContain('(start 10 10) (end 12 10) (width 0.23)');
  expect(routerInputs[0]).not.toContain('"sg-19.5-10-10-10-SIG"');
  expect(result.json.stage).toBe("proof");
  expect(result.json.adopted).toBe(true);
  expect(adopted).toHaveLength(1);
  const evidence = await fullResult(result,project);
  const saved = await readFile(join(project.dir,"board.kicad_pcb"),"utf8");
  expect(saved).toContain(evidence.drawn[0].uuid);
  expect(saved).toContain('"inline-routed"');
  expect(result.text).toContain("Saved board.kicad_pcb");
});

test("full connect alone routes and proves a new candidate", async () => {
  const { project, run } = await setup(async dir => {
    const pcb=join(dir,"board.kicad_pcb"),text=await readFile(pcb,"utf8");
    expect(text).not.toContain('"sg-19.5-10-10-10-SIG"');
    await writeFile(pcb,text.replace(/\)\s*$/, '(segment (start 10 10) (end 19.5 10) (width 0.23) (layer "F.Cu") (net "SIG") (uuid "connect-only"))\n)'));
  });
  const result=await run({plan:{id:"inline-connect",copper:{remove_items:["sg-19.5-10-10-10-SIG"]}},connect:{net:"SIG",router:"fab_router"}});
  expect(result.json.stage).toBe("proof");
  expect(result.text).not.toContain("connect failed");
  const candidate=join(project.dir,(result.json.candidate as {dir:string}).dir);
  expect(await readFile(join(candidate,"board.kicad_pcb"),"utf8")).toContain('"connect-only"');
  expect((await fullResult(result,project)).proof).toBeDefined();
});

test("full draw alone saves the drawn candidate", async () => {
  const {project,run,adopted}=await setup();
  const result=await run({adopt:true,plan:{id:"draw-save",remove:["C3"]},
    draw:{tracks:[{net:"SIG",layer:"F.Cu",points:[[10,10],[12,10]],width:0.23}]}});
  expect(adopted).toHaveLength(1);
  expect(result.json.stage).toBe("proof");
  expect(result.json.adopted).toBe(true);
  const evidence=await fullResult(result,project);
  expect(await readFile(join(project.dir,"board.kicad_pcb"),"utf8")).toContain(evidence.drawn[0].uuid);
});


test("full draw survives a better-ranking rip replacement and missing deletions continue", async () => {
  const {project,run,services}=await setup();
  const proofBoards:string[]=[];
  const nativeDrc=services.kicad.runDrc;
  services.kicad.runDrc=async(cli,options)=>{
    proofBoards.push(await readFile(options.board,"utf8"));
    return nativeDrc(cli,options);
  };
  const repair=spyOn(lastmile,"repairEditCandidate").mockImplementation(async (_ctx, input) => {
    // Model repair.ts's copy of the selected rip board: all VIN copper was ripped and replaced.
    const before=await readFile(input.pcb,"utf8");
    const bench=join(input.candidateDir,"better-rip.kicad_pcb");
    await writeFile(bench,drawCopper(before,{clear_nets:["VIN"],deleteIds:["sg-19.5-10-10-10-SIG"]}).text.replace(/\)\s*$/,ROUTED_MARKER+"\n)"));
    await copyFile(bench,input.pcb);
    return {note:"rip selected: open connections 2 → 0"};
  });
  try {
    const result=await run({plan:{id:"rip-before-draw",move:[{ref:"C3",to:[50,30,90]}]},
      draw:{deleteIds:["sg-19.5-10-10-10-SIG"],tracks:[{net:"VIN",layer:"F.Cu",points:[[50,30],[51,30]],width:0.23}]}});
    expect(repair).toHaveBeenCalledTimes(1);
    expect(result.json.stage).toBe("proof");
    const evidence=await fullResult(result,project);
    expect(evidence.drawn).toHaveLength(1);
    const saved=await readFile(evidence.candidate.pcb,"utf8");
    expect(saved).toContain(evidence.drawn[0].uuid);
    expect(proofBoards.some(text=>text.includes(evidence.drawn[0].uuid) && text.includes("test-router-reconnected"))).toBe(true);
    expect(result.text).toContain("not found: sg-19.5-10-10-10-SIG");
    expect(saved).toContain("test-router-reconnected");
    expect(evidence.proof).toBeDefined();
  } finally { repair.mockRestore(); }
});

for (const mode of ["full","apply","proof"]) {
  test(`${mode} draw errors identify the recoverable candidate`, async () => {
    const {project,run}=await setup();
    const plan={id:"recover-draw",remove:["C3"]};
    const candidate=mode === "proof" ? (await run({plan,mode:"apply"})).json.candidate as {dir:string} : undefined;
    let error:any;
    try { await run({mode,plan,...(candidate ? {candidate:candidate.dir} : {}),draw:{tracks:[{net:"unknown",layer:"F.Cu",points:[[1,1],[2,1]],width:0.2}]}}); }
    catch(e) {error=e;}
    expect(error?.code).toBe("invalid_args");
    expect(error?.message).toContain("Candidate:");
    expect(error?.message).toContain('mode proof');
    expect(error?.data.candidate).toContain("recover-draw-");
    expect(await readFile(join(project.dir,error.data.candidate,"origin.json"),"utf8")).toBeTruthy();
  });
}

test("connect errors identify the candidate while proof continues", async () => {
  const {run}=await setup(async()=>{throw new Error("router unavailable");});
  const result=await run({plan:{id:"connect-error",remove:["C3"]},connect:{net:"SIG",router:"fab_router"}});
  expect(result.json.stage).toBe("proof");
  expect(result.text).toContain("connect failed");
  expect(result.text).toContain(`Candidate: ${(result.json.candidate as {dir:string}).dir}`);
});

test('full adopt keeps proof locked copper facts and saved lock counts',async()=>{
 const {project,run}=await setup();
 const item='(segment (locked yes) (start 1 2) (end 3 2) (width .2) (layer "F.Cu") (net "SIG") (uuid "locked-track"))';
 const board=BOARD.replace(/\)\s*$/,item+')');
 await writeFile(join(project.dir,'board.kicad_pcb'),board);
 await writeFile(join(project.dir,'unlocked.kicad_pcb'),board.replace('(locked yes)','(locked no)'));
 const refused=await run({mode:'full',adopt:true,plan:{id:'lock-refusal',stack:{copper_source:'unlocked.kicad_pcb'}}});
 expect(refused.text).toContain('Ask the user');
 expect(await readFile(join(project.dir,'board.kicad_pcb'),'utf8')).toBe(board);
 const r=await run({mode:'full',adopt:true,locks_approved:'Unlock SIG',plan:{id:'lock-removal',stack:{copper_source:'unlocked.kicad_pcb'}}});
 expect(r.text).toContain('Saved board.kicad_pcb');
 expect(r.text).toContain('Locked copper lock removed: 1 track on SIG.');
 expect(r.text).toContain('KiCad locks removed: 1 track on SIG.');
});

test('candidate proof infers plan id; a supplied different id fails before copper changes',async()=>{
 const {run}=await setup();
 const first=await run({mode:'apply',plan:{id:'infer',remove:['C3']}});
 const candidate=(first.json.candidate as {dir:string}).dir;
 const proof=await run({mode:'proof',candidate});
 expect(proof.json.planId).toBe('infer');
 expect(proof.text).not.toContain('KiCad project facts');
 await expect(run({mode:'proof',candidate,plan:{id:'wrong'}})).rejects.toThrow('supplied plan id differs');
});
test('full adopt retains router outcomes and ready routing calls on the saved board',async()=>{
 const {run,services}=await setup();
 services.design.status=async()=>({ok:true,routers:{fab_router:{ok:true}}}) as never;
 const drc=services.kicad.runDrc;
 services.kicad.runDrc=async(cli,o)=>{const r=await drc(cli,o); const raw=JSON.parse(await readFile(o.outFile!, 'utf8'));if(raw.unconnected_items?.length) {raw.unconnected_items=[{type:'unconnected_items',severity:'error',items:[{description:'Pad [VIN]',pos:{x:50,y:30}}]}];await writeFile(o.outFile!,JSON.stringify(raw));}return r;};
 const r=await run({plan:{id:'saved-retry',move:[{ref:'C3',to:[50,30,90]}]},adopt:true});
 expect(r.text).toContain('Router results');
 const calls=r.json.next_calls as Array<{arguments:any}>;
 expect(calls.some(c=>c.arguments.mode==='full' && c.arguments.connect && !c.arguments.candidate)).toBe(true);
 expect(r.text).toContain('KiCad DRC of the saved board');
 expect(r.text).toStartWith('Saved ');
 expect(r.text).toContain('KiCad DRC of the saved board');
 expect(r.text).toContain('Pad [VIN]');
});


test("save after parity proof reruns parity without false gone items", async()=>{
 const {run,services}=await setup();
 const drc=services.kicad.runDrc;
 services.kicad.runDrc=async(cli,o)=>{
   const r=await drc(cli,o);
   const raw=JSON.parse(await readFile(o.outFile,'utf8'));
   raw.schematic_parity=o.schematicParity ? [{type:'footprint_symbol_mismatch',severity:'error',description:'symbol differs'}] : [];
   await writeFile(o.outFile,JSON.stringify(raw));
   return r;
 };
 const result=await run({plan:{id:'parity-save'},adopt:true});
 expect(result.text).toStartWith('Saved ');
 expect(result.text).not.toContain('Gone: footprint_symbol_mismatch');
 expect(result.text).not.toContain("Schematic parity not rerun after saving");
 expect(result.text).toContain('footprint_symbol_mismatch');
 expect(result.text).not.toContain('Saved board KiCad counts');
});


test("proof draws and cleans the selected subdirectory board, leaving a root decoy alone", async () => {
 const pcb="boards/board.kicad_pcb";
 const {project,run,drcRuns}=await setup(undefined,pcb);
 const plan={id:"nested-draw"};
 const applied=await run({plan,mode:"apply",pcb});
 const candidate=join(project.dir,(applied.json.candidate as any).dir);
 await writeFile(join(candidate,"board.kicad_pcb"),BOARD);
 const r=await run({plan:{...plan,also_change:{nets:["SIG2"],reason:"new escape routing"}},mode:"proof",candidate,pcb,draw:{tracks:[{net:"SIG",layer:"F.Cu",points:[[19.5,10],[10,10]],width:0.25}],clean_dangling:["SIG"]}});
 const drawn=(await fullResult(r,project)).drawn as any[];
 expect(drawn).toHaveLength(1);
 expect(await readFile(join(candidate,pcb),"utf8")).toContain(drawn[0].uuid);
 expect(await readFile(join(candidate,"board.kicad_pcb"),"utf8")).toBe(BOARD);
 expect(drcRuns.filter(p=>p.startsWith(candidate)).every(p=>p.endsWith(pcb))).toBe(true);
});
