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
  expect(r.text).toContain("Changed: removed trace 2; added trace 5, via 1");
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
