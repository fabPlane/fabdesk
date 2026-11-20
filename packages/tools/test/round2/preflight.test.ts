import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRegistry, ToolError, type BoardAdoptResult, type CoreServices } from "../../src";
import { edit } from "@fabdesk/board-workflow";
import { adoptCandidate, designFileHashes } from "../../src/board-adopt";
import { contextFactory, mockServices, tempProject } from "../mock-services";

const empty = { removed: {}, added: {}, changed: {} };
const result = (over: Partial<BoardAdoptResult> = {}): BoardAdoptResult => ({
  delta: { removed: { KOT_PCB_TRACE: 10 }, added: { KOT_PCB_TRACE: 14 }, changed: { KOT_PCB_FOOTPRINT: 1 } },
  zoneRefill: { refilled: true }, residual: empty, targetSha256Before: "a".repeat(64), targetSha256After: "b".repeat(64), timingsMs: { commit: 89 }, kicadCli: "kicad-cli", ...over,
});

async function setup(adopt?: (i: { target: string; candidate: string }) => Promise<BoardAdoptResult>, recovery?: <T>(dir: string, replace: () => Promise<T>) => Promise<T>) {
  const project = await tempProject("adopt");
  const seen: Array<{ target: string; candidate: string }> = [];
  const base = mockServices([project]);
  const services: CoreServices = {
    ...base,
    ...(recovery ? { design: { ...base.design, withSavedFilesRecovery: recovery } } : {}),
    boardAdopt: { adopt: async (i) => (seen.push(i), adopt ? adopt(i) : result()) },
  };
  const def = createRegistry().get("board_job")!;
  const ctx = () => contextFactory(services, project)({ def, projectRef: undefined, signal: new AbortController().signal, progress: () => {} } as never);
  return { project, seen, ctx, services };
}
const sha = async (s: string) => (await import("node:crypto")).createHash("sha256").update(s).digest("hex");
import { readdir, stat } from "node:fs/promises";
async function snap(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (d: string) => { for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) { const p = join(d, e.name); if (e.isDirectory()) await walk(p); else out[p] = await readFile(p, "utf8").catch(() => "?"); } };
  await walk(dir); return out;
}
const diff = (a: Record<string, string>, b: Record<string, string>) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => a[k] !== b[k]);
test("P3 preflight of an edit candidate whose contract fails: writes?", async () => {
  const { adoptionPreflight } = await import("../../src/board-adopt");
  const { project, ctx, seen } = await setup();
  const before = '(kicad_pcb (segment (start 0 0) (end 5 0) (width .2) (layer "F.Cu") (net "A")) (segment (start 0 3) (end 5 3) (width .2) (layer "F.Cu") (net "FROZEN")))';
  await writeFile(join(project.dir, "board.kicad_pcb"), before);
  const dir = join(project.dir, ".fabdesk/board/edits/cand1"); await mkdir(join(dir, "before"), { recursive: true });
  const candidate = join(dir, "board.kicad_pcb");
  await writeFile(candidate, before.replace("(end 5 3)", "(end 7 3)"));
  await writeFile(join(dir, "before/board.kicad_pcb"), before);
  await writeFile(join(dir, "edit.json"), JSON.stringify({ plan: { id: "e" }, scope: { version: 1, nets: ["A"],repair_widths:{A:{width:.2,minimum:.2}} }, applied: { swaps: [], adds: [], net_changes: [] }, impact: {} }));
  await writeFile(join(dir, "proof.json"), JSON.stringify({ pass: true, verdict: "PASS" }));
  await writeFile(join(dir,"origin.json"),JSON.stringify({project:project.dir,files:await designFileHashes(project.dir)}));
  const s0 = await snap(project.dir);
  const r = await adoptionPreflight(await ctx(), { candidate, board: "board.kicad_pcb", reason: "proof" });
  const s1 = await snap(project.dir);
  console.log("P3 pass", r.pass, "available", r.available, (r.findings[0] ?? "").slice(0, 160));
  console.log("P3 changed files:", diff(s0, s1).map(p => p.replace(project.dir, "<proj>")), "adopter calls", seen.length);
  expect(diff(s0,s1)).toEqual([]);
  for (const p of diff(s0, s1)) console.log(p.replace(project.dir, "<proj>"), (s1[p] ?? "").slice(0, 200));
});
test("P3b preflight passing edit candidate: writes?", async () => {
  const { adoptionPreflight } = await import("../../src/board-adopt");
  const { project, ctx, seen } = await setup();
  const before = '(kicad_pcb (segment (start 0 0) (end 5 0) (width .2) (layer "F.Cu") (net "A")))';
  await writeFile(join(project.dir, "board.kicad_pcb"), before);
  const dir = join(project.dir, ".fabdesk/board/edits/cand2"); await mkdir(join(dir, "before"), { recursive: true });
  const candidate = join(dir, "board.kicad_pcb");
  await writeFile(candidate, before.replace("(end 5 0)", "(end 6 0)"));
  await writeFile(join(dir, "before/board.kicad_pcb"), before);
  await writeFile(join(dir, "edit.json"), JSON.stringify({ plan: { id: "e" }, scope: { version: 1, nets: ["A"],repair_widths:{A:{width:.2,minimum:.2}} }, applied: { swaps: [], adds: [], net_changes: [] }, impact: {} }));
  await writeFile(join(dir,"origin.json"),JSON.stringify({project:project.dir,files:await designFileHashes(project.dir)}));
  const s0 = await snap(project.dir);
  const r = await adoptionPreflight(await ctx(), { candidate, board: "board.kicad_pcb", reason: "proof" });
  const s1 = await snap(project.dir);
  expect(r.pass).toBe(true);expect(diff(s0,s1)).toEqual([]);
  console.log("P3b pass", r.pass, r.findings, "changed:", diff(s0, s1).map(p => p.replace(project.dir, "<proj>")), "adopter calls", seen.length);
});
test("P3c manufacturing finding identical in contract and adoption", async () => {
  const { project, ctx } = await setup();
  const board = '(kicad_pcb (footprint "X" (at 0 0) (property "Reference" "U1") (pad "1" smd rect (at 0 0) (size 2 2) (layers "F.Cu") (net "GND"))))';
  const cand = board.slice(0, -1) + '(via (at 0 0) (size .6) (drill .3) (layers "F.Cu" "B.Cu") (net "GND") (uuid "new")))';
  await writeFile(join(project.dir, "board.kicad_pcb"), board);
  const dir = await mkdtemp(join(tmpdir(), "p3c-")), candidate = join(dir, "board.kicad_pcb"); await writeFile(candidate, cand);
  const contractDetail = edit.manufacturingChanges(board, cand, undefined).map(f => f.detail).join(" ");
  let adoptMsg = ""; try { await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "x" }); } catch (e) { adoptMsg = String((e as Error).message); }
  expect(adoptMsg.split("Fix:")[0]).toBe(`Adoption refused: ${contractDetail.split("Fix:")[0]}`);
});
