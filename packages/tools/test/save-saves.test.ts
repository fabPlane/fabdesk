/**
 * Saving saves (board_edit stage review 2026-11-20, stages 9-12): the tool writes the candidate atomically with history and
 * reports KiCad's DRC of the saved board; it does not judge whether the board is good enough. The one stop is integrity:
 * the saved board changed since the candidate was made, with a one-call override.
 */
import { expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createRegistry, type BoardAdoptResult, type CoreServices, type DrcViolation } from "../src";
import { adoptCandidate } from "../src/board-adopt";
import { contextFactory, mockServices, tempProject } from "./mock-services";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const result = (): BoardAdoptResult => ({
  delta: { removed: { KOT_PCB_TRACE: 2 }, added: { KOT_PCB_TRACE: 5, KOT_PCB_VIA: 1 }, changed: {} },
  zoneRefill: { refilled: true }, residual: { removed: {}, added: {}, changed: {} },
  targetSha256Before: "a".repeat(64), targetSha256After: "b".repeat(64), timingsMs: {}, kicadCli: "kicad-cli",
});
const finding = (rule: string, severity: DrcViolation["severity"], items: Array<[string, number, number]>): DrcViolation => ({
  rule, severity, description: rule, items: items.map(([description, x, y]) => ({ description, pos: { x, y } })),
  coordinates: [], layers: [], nets: [], objectIds: [], affectedGeometry: [], signature: rule,
});

async function setup() {
  const project = await tempProject("save-saves");
  const base = mockServices([project]);
  const writes: string[] = [];
  const services: CoreServices = { ...base, boardAdopt: { adopt: async (i) => {
    writes.push(i.candidate);
    await writeFile(i.target, await readFile(i.candidate, "utf8"));
    return result();
  } } };
  const def = createRegistry().get("board_job")!;
  const ctx = () => contextFactory(services, project)({ def, projectRef: undefined, signal: new AbortController().signal, progress: () => {} } as never);
  return { project, services, writes, ctx };
}

const PAD = `(footprint "Pkg:X" (at 1 1) (property "Reference" "C13") (pad "2" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "GND")))`;

test("a candidate with a new via in a pad and open connections saves; the reply is the saved board's KiCad report", async () => {
  const { project, services, writes, ctx } = await setup();
  await writeFile(join(project.dir, "board.kicad_pcb"), `(kicad_pcb ${PAD})`);
  const dir = await mkdtemp(join(tmpdir(), "cand-")), candidate = join(dir, "board.kicad_pcb");
  await writeFile(candidate, `(kicad_pcb ${PAD} (via (at 1 1) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "GND") (uuid "new-via")))`);
  const opens = [
    finding("unconnected_items", "error", [["Track [GND] on B.Cu", 90.2206, 72.5956], ["Track [GND] on F.Cu", 88.575, 70.3767]]),
    finding("unconnected_items", "error", [["Pad 5 [USB_A2_DP] of U1 on F.Cu", 83.0875, 58.9], ["PTH pad 3 [USB_A2_DP] of J8", 110.9, 72.6]]),
  ];
  const warnings = [finding("silk_over_copper", "warning", [["Reference field of C13", 1, 1]]), finding("silk_overlap", "warning", [["Value field of C13", 1, 1]])];
  services.kicad.runDrc = async () => ({ violations: warnings, unconnected: opens, schematicParity: [], counts: { errors: 0, warnings: 2, unconnected: 2 } });
  const r = await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "swap" });
  expect(writes).toHaveLength(1);
  expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toContain("new-via");
  const lines = r.text.split("\n");
  expect(lines[0]).toStartWith("Saved board.kicad_pcb");
  expect(r.text).toContain("KiCad DRC of the saved board: 0 errors, 2 unconnected, 2 warnings (silk_over_copper 1, silk_overlap 1)");
  expect(r.text).toContain("unconnected_items: Track [GND] on B.Cu @(90.2206, 72.5956) / Track [GND] on F.Cu @(88.575, 70.3767)");
  expect(r.text).toContain("unconnected_items: Pad 5 [USB_A2_DP] of U1 on F.Cu @(83.0875, 58.9) / PTH pad 3 [USB_A2_DP] of J8 @(110.9, 72.6)");
  expect(r.text).toContain("Copper/items: removed trace 2; added trace 5, via 1");
  expect(r.text).toMatch(/Undo: project_checkpoint \{"action":"compare","checkpointId":"task-[^"]+"\}/);
  for (const verdict of ["unfinished", "to go", "Not saveable", "Save check", "refused", "residual", "Adopted"]) expect(r.text).not.toContain(verdict);
});

test("a saved-board DRC that cannot run does not undo the save; the reply says KiCad could not check it", async () => {
  const { project, services, ctx } = await setup();
  await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb saved)");
  const candidate = join(await mkdtemp(join(tmpdir(), "cand-")), "board.kicad_pcb");
  await writeFile(candidate, "(kicad_pcb candidate)");
  services.kicad.runDrc = async () => { throw new Error("kicad-cli unavailable"); };
  const r = await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "test" });
  expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe("(kicad_pcb candidate)");
  expect(r.text).toContain("KiCad DRC of the saved board did not run: kicad-cli unavailable");
});

test("newer work on the saved board stops the save, names it, and saves with replace_newer", async () => {
  const { project, writes, ctx } = await setup();
  await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb original)");
  const dir = await mkdtemp(join(tmpdir(), "cand-")), candidate = join(dir, "board.kicad_pcb");
  await writeFile(candidate, "(kicad_pcb candidate)");
  await writeFile(join(dir, "origin.json"), JSON.stringify({ project: project.dir, files: { "board.kicad_pcb": sha("(kicad_pcb original)") } }));
  await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb user edit in KiCad)");
  const stop = await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "test" }).then(() => null, (e) => e as Error);
  expect(stop?.message).toContain("board.kicad_pcb changed in the project since this candidate was made");
  expect(stop?.message).toContain("replace_newer: true");
  expect(writes).toHaveLength(0);
  const r = await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "test", replaceNewer: true });
  expect(writes).toHaveLength(1);
  expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe("(kicad_pcb candidate)");
  expect(r.text).toContain("Replaced newer work: board.kicad_pcb");
});

test("a candidate sheet changed while the save waits stops the save; nothing from either version is written", async () => {
  const { project, services, writes, ctx } = await setup();
  await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb original)");
  await writeFile(join(project.dir, "board.kicad_sch"), "sheet v0");
  const dir = await mkdtemp(join(tmpdir(), "cand-")), candidate = join(dir, "board.kicad_pcb");
  await writeFile(candidate, "(kicad_pcb candidate)");
  await writeFile(join(dir, "board.kicad_sch"), "sheet v1");
  const { designFileHashes } = await import("../src/board-adopt");
  await writeFile(join(dir, "origin.json"), JSON.stringify({ project: project.dir, files: await designFileHashes(project.dir) }));
  services.design.withSavedFilesRecovery = async (_p, run) => { await writeFile(join(dir, "board.kicad_sch"), "sheet v2"); return run(); };
  await expect(adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "race" })).rejects.toThrow("the candidate changed while waiting to save");
  expect(writes).toHaveLength(0);
  expect(await readFile(join(project.dir, "board.kicad_sch"), "utf8")).toBe("sheet v0");
});

test("a board saved in KiCad while the sheets are written stops before the board is replaced; the sheets are put back", async () => {
  const { project, services, writes, ctx } = await setup();
  await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb original)");
  await writeFile(join(project.dir, "board.kicad_sch"), "sheet v0");
  const dir = await mkdtemp(join(tmpdir(), "cand-")), candidate = join(dir, "board.kicad_pcb");
  await writeFile(candidate, "(kicad_pcb candidate)");
  await writeFile(join(dir, "board.kicad_sch"), "sheet v1");
  const fsMod = await import("../src/fs");
  const { designFileHashes } = await import("../src/board-adopt");
  await writeFile(join(dir, "origin.json"), JSON.stringify({ project: project.dir, files: await designFileHashes(project.dir) }));
  const { spyOn } = await import("bun:test");
  const real = fsMod.writeAtomic;
  const spy = spyOn(fsMod, "writeAtomic").mockImplementation(async (path, bytes) => {
    await real(path, bytes);
    if (String(path).endsWith("board.kicad_sch")) await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb user edit)");
  });
  try {
    await expect(adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "race" })).rejects.toThrow("board.kicad_pcb changed in the project");
  } finally { spy.mockRestore(); }
  expect(writes).toHaveLength(0);
  expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe("(kicad_pcb user edit)");
  expect(await readFile(join(project.dir, "board.kicad_sch"), "utf8")).toBe("sheet v0");
  void services;
});

test("the saved-board report lists every finding with KiCad's own description", async () => {
  const { project, services, ctx } = await setup();
  await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb saved)");
  const candidate = join(await mkdtemp(join(tmpdir(), "cand-")), "board.kicad_pcb");
  await writeFile(candidate, "(kicad_pcb candidate)");
  const opens = Array.from({ length: 25 }, (_, n) => ({ ...finding("unconnected_items", "error", [[`Pad ${n} [N${n}] of U1`, n, 0], [`Pad ${n} [N${n}] of U2`, n, 5]]), description: "Missing connection between items" }));
  const clearance = { ...finding("clearance", "error", [["Track [A] on F.Cu", 1, 2], ["Track [B] on F.Cu", 1, 2.15]]), description: "Clearance violation (netclass 'Default' clearance 0.2000 mm; actual 0.1000 mm)" };
  services.kicad.runDrc = async () => ({ violations: [clearance], unconnected: opens, schematicParity: [], counts: { errors: 1, warnings: 0, unconnected: 25 } });
  const r = await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "many" });
  expect(r.text.match(/^unconnected_items: Missing connection between items: Pad \d+/gm)).toHaveLength(25);
  expect(r.text).toContain("clearance: Clearance violation (netclass 'Default' clearance 0.2000 mm; actual 0.1000 mm): Track [A] on F.Cu @(1, 2) / Track [B] on F.Cu @(1, 2.15)");
  expect(r.text).not.toContain("more");
});

test("the undo text is two valid project_checkpoint calls", async () => {
  const { project, ctx } = await setup();
  await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb saved)");
  const candidate = join(await mkdtemp(join(tmpdir(), "cand-")), "board.kicad_pcb");
  await writeFile(candidate, "(kicad_pcb candidate)");
  const r = await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "undo" });
  const calls = [...r.text.matchAll(/project_checkpoint (\{[^}]*\})/g)].map((m) => JSON.parse(m[1]!));
  expect(calls[0]).toEqual({ action: "compare", checkpointId: r.data.checkpointId });
  expect(calls[1]).toMatchObject({ action: "restore", checkpointId: r.data.checkpointId, reason: "undo this save" });
  expect(calls[1].expectedRevision).toContain("currentRevision");
});

test("every tool that saves takes the newer-work override, under its own spelling", () => {
  const registry = createRegistry();
  expect(Object.keys(registry.get("board_edit")!.inputSchema)).toContain("replace_newer");
  for (const name of ["board_route", "board_silk", "board_release"]) expect(Object.keys(registry.get(name)!.inputSchema)).toContain("replaceNewer");
});

test('save reports persisted lock removals and locked geometry immediately after DRC',async()=>{
 const {project,ctx}=await setup();
 const before=`(kicad_pcb (segment (locked yes) (start 1 2) (end 3 2) (net "USB_DP") (uuid "track"))
 (via (locked yes) (at 3 2) (net "USB_DN") (uuid "via"))
 (footprint "X" (locked yes) (at 0 0) (uuid "fp") (property "Reference" "J1")))`;
 await writeFile(join(project.dir,'board.kicad_pcb'),before);
 const candidate=join(await mkdtemp(join(tmpdir(),'lock-save-')),'board.kicad_pcb');
 await writeFile(candidate,before.replaceAll('(locked yes)','(locked no)').replace('(via (locked no) (at 3 2)','(via (locked yes) (at 4 2)'));
 const r=await adoptCandidate(await ctx(),{candidate,board:'board.kicad_pcb',reason:'lock facts',locks_approved:'Unlock J1 and USB; move via'});
 const lines=r.text.split('\n'),drc=lines.findIndex(l=>l.startsWith('KiCad DRC of the saved board:'));
 expect(lines[drc+1]).toBe('KiCad locks removed: 1 track, 1 footprint on USB_DP; footprints J1.');
 expect(r.text).toContain('KiCad locked items changed while staying locked: 1 via on USB_DN.');
 expect(r.data.locks?.removed.map(i=>i.uuid)).toEqual(['track','fp']);
});

const lockReadbackSeed=process.env.SAVE_LOCK_READBACK_SEED;
(lockReadbackSeed ? test : test.skip)('copied FFC seed save reads removed USB lock counts from disk',async()=>{
 const {cp}=await import('node:fs/promises');
 const {edit,parseSexpr,kid,topLevelSpans}=await import('@fabdesk/board-workflow');
 const {project,ctx}=await setup();
 await cp(lockReadbackSeed!,project.dir,{recursive:true});
 const before=await readFile(join(project.dir,'board.kicad_pcb'),'utf8');
 let changed=before;
 for(const span of ['segment','via'].flatMap(k=>topLevelSpans(before,k)).sort((a,b)=>b.start-a.start)) {
  const block=before.slice(span.start,span.end),node=parseSexpr(block);
  if(!String(kid(node,'net')?.[1]).startsWith('USB_A'))continue;
  changed=changed.slice(0,span.start)+block.replace('(locked yes)','(locked no)')+changed.slice(span.end);
 }
 const candidate=join(await mkdtemp(join(tmpdir(),'ffc-lock-readback-')),'board.kicad_pcb');
 await writeFile(candidate,changed);
 const r=await adoptCandidate(await ctx(),{candidate,board:'board.kicad_pcb',reason:'USB lock readback',locks_approved:'Unlock USB'});
 expect(r.data.locks).toEqual(edit.boardLockFacts(before,changed));
 expect(r.text).toContain('KiCad locks removed: 51 tracks, 10 vias on USB_A2_DN, USB_A2_DP, USB_A_DN, USB_A_DP.');
 console.log(r.text.split('\n').filter(l=>l.startsWith('KiCad locks removed:')).join('\n'));
});

test('owner locks stop before project writes; approval repeats and is recorded; added locks need no approval',async()=>{
 const {project,ctx}=await setup();
 const {edit}=await import('@fabdesk/board-workflow');
 const board=join(project.dir,'board.kicad_pcb');
 const before='(kicad_pcb (segment locked (start 0 0) (end 1 0) (net "N") (uuid "t")))';
 await writeFile(board,before);
 const candidate=join(await mkdtemp(join(tmpdir(),'owner-lock-')),'board.kicad_pcb');
 await writeFile(candidate,before.replace('segment locked','segment'));
 const hashes=await edit.designFileHashes(project.dir);
 await expect(adoptCandidate(await ctx(),{candidate,board:'board.kicad_pcb',reason:'flip'})).rejects.toThrow('repeat this call with `locks_approved`');
 expect(await edit.designFileHashes(project.dir)).toEqual(hashes);
 expect(await readFile(board,'utf8')).toBe(before);
 const saved=await adoptCandidate(await ctx(),{candidate,board:'board.kicad_pcb',reason:'flip',locks_approved:'Please unlock N'});
 expect(saved.text).toContain('Owner approval: "Please unlock N"');
 expect(saved.data.ownerApproval.words).toBe('Please unlock N');
 const receipt=JSON.parse(await readFile(join(project.dir,saved.data.approvalReceipt),'utf8'));
 expect(receipt.ownerApproval.words).toBe('Please unlock N');
 expect(receipt.ownerApproval.locks.removed[0].uuid).toBe('t');
 expect(saved.data.ownerApproval.locks.removed[0]?.uuid).toBe('t');
 await writeFile(candidate,before);
 await adoptCandidate(await ctx(),{candidate,board:'board.kicad_pcb',reason:'add lock'});
 await writeFile(candidate,'(kicad_pcb)');
 await expect(adoptCandidate(await ctx(),{candidate,board:'board.kicad_pcb',reason:'delete'})).rejects.toThrow('KiCad locked items deleted');
});
