// Review probe (not product code): cancel during the post-write save measurement inside adoptCandidate.
// Base 336ae024d swallows a cancel after the board is written (canonical DRC becomes "unavailable") and records
// the history point; this checks what the round-2 change does.
import { expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRegistry, type CoreServices } from "../src";
import { adoptCandidate } from "../src/board-adopt";
import { contextFactory, mockServices, tempProject } from "./mock-services";
test("cancel after the board is written", async () => {
  const project = await tempProject("adopt-cancel");
  await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb (version 20260101))");
  const candidate = join(await mkdtemp(join(tmpdir(), "cand-")), "board.kicad_pcb");
  await writeFile(candidate, "(kicad_pcb (version 20260101) (gr_text \"x\"))");
  const controller = new AbortController();
  let written = false, drc: string[] = [];
  const base = mockServices([project]);
  const services: CoreServices = { ...base,
    boardAdopt: { adopt: async (i: any) => { await writeFile(i.target, await readFile(i.candidate, "utf8")); written = true;
      return { delta: { removed: {}, added: {}, changed: {} }, zoneRefill: { refilled: true }, residual: { removed: {}, added: {}, changed: {} }, targetSha256Before: "a".repeat(64), targetSha256After: "b".repeat(64), timingsMs: {}, kicadCli: "kicad-cli" } as any; } },
    kicad: { ...base.kicad, runDrc: async (_c: any, o: any) => {
      drc.push((written ? "after-write " : "before-write ") + o.board);
      if (written) { controller.abort(new DOMException("user pressed stop", "AbortError")); throw controller.signal.reason; }
      await writeFile(o.outFile, JSON.stringify({ violations: [], unconnected_items: [] }));
      return { violations: [], unconnected: [], schematicParity: [], counts: { errors: 0, warnings: 0, unconnected: 0 } };
    } } as any };
  const def = createRegistry().get("board_job")!;
  const ctx = await contextFactory(services, project)({ def, projectRef: undefined, signal: controller.signal, progress: () => {} } as never);
  let outcome: string;
  try { const r = await adoptCandidate(ctx, { candidate, board: "board.kicad_pcb", reason: "cancel probe" }); outcome = "returned: " + r.text.split("\n")[0]; }
  catch (e) { outcome = "threw: " + (e instanceof Error ? e.message : String(e)); }
  const board = await readFile(join(project.dir, "board.kicad_pcb"), "utf8");
  const points = await readdir(join(project.dir, ".fabdesk/board-history")).catch(() => []);
  const pts = await Promise.all(points.map(async (p:string)=>JSON.parse(await readFile(join(project.dir,".fabdesk/board-history",p),"utf8")).title)).catch(()=>[]);
  console.log(JSON.stringify({ pts, outcome, boardReplaced: board.includes("gr_text"), historyPoints: points.length, drc }));
  expect(outcome).toStartWith("returned: Adopted (saved board not verified)");
  expect(pts).toContain("Adopted: cancel probe");
  expect(board.includes("gr_text")).toBe(true);
});
