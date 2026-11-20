/**
 * Proof facts (board_edit stage review 2026-11-20, stages 6-7; piece 2 review): KiCad's report of a candidate as KiCad
 * wrote it, every finding, with its own description; track length per net including arcs; a connect on any named net.
 */
import { expect, test } from "bun:test";
import { kicadFacts, diffBoards, adaptRoutingKeep, arcLength } from "../src/edit";
import type { NativeFinding } from "../src/edit/native-cleanup";

const f = (type: string, severity: string, n: number, description?: string): NativeFinding => ({
  type, severity, ...(description ? { description } : {}),
  items: [{ description: `Track [N${n}] on F.Cu`, pos: { x: n, y: 0 } }, { description: `Pad 1 [N${n}] of U${n}`, pos: { x: n, y: 5 } }],
});

test("every error and unconnected item is listed, with KiCad's own description", () => {
  const errors = Array.from({ length: 21 }, (_, n) => f("clearance", "error", n, `Clearance violation (netclass 'Default' clearance 0.2000 mm; actual 0.${n}00 mm)`));
  const opens = [f("unconnected_items", "error", 100, "Missing connection between items"), f("unconnected_items", "error", 101, "Missing connection between items")];
  const lines = kicadFacts({ violations: errors, unconnected_items: opens }, { violations: [], unconnected_items: [] });
  expect(lines[0]).toBe("KiCad DRC of the candidate: 21 errors, 2 unconnected, 0 warnings; before the edit: 0 errors, 0 unconnected, 0 warnings");
  expect(lines.filter((l) => l.startsWith("clearance: Clearance violation (netclass 'Default' clearance 0.2000 mm; actual "))).toHaveLength(21);
  expect(lines.filter((l) => l.startsWith("unconnected_items: Missing connection between items: Track [N10"))).toHaveLength(2);
  expect(lines.join("\n")).not.toMatch(/more in the saved proof|also before/);
});

test("a finding KiCad also reported before the edit is marked; an unmatched one is not; uncertain warnings are listed", () => {
  const before = { violations: [f("clearance", "error", 1), f("silk_overlap", "warning", 2)], unconnected_items: [] };
  const vague: NativeFinding = { type: "track_dangling", severity: "warning", items: [{ description: "Track [X]" }] };
  const after = { violations: [f("clearance", "error", 1), f("clearance", "error", 3), f("silk_overlap", "warning", 2), vague], unconnected_items: [] };
  const lines = kicadFacts(after, before);
  expect(lines).toContain("clearance: Track [N1] on F.Cu @(1, 0) / Pad 1 [N1] of U1 @(1, 5) (also before the edit)");
  expect(lines).toContain("clearance: Track [N3] on F.Cu @(3, 0) / Pad 1 [N3] of U3 @(3, 5)");
  expect(lines.some((l) => l.startsWith("track_dangling: Track [X]"))).toBe(true);
  expect(lines.some((l) => l.startsWith("silk_overlap"))).toBe(false);
});

test("excluded findings are left out", () => {
  const lines = kicadFacts({ violations: [{ ...f("clearance", "error", 1), excluded: true }, { ...f("clearance", "exclusion", 2) }], unconnected_items: [] }, null);
  expect(lines).toEqual(["KiCad DRC of the candidate: 0 errors, 0 unconnected, 0 warnings"]);
});

test("track length per net counts copper arcs", () => {
  expect(arcLength([0, 0], [1, 1], [2, 0])).toBeCloseTo(Math.PI, 6);
  const board = (extra: string) => `(kicad_pcb (net 0 "") (net 1 "N") ${extra})`;
  const arc = '(arc (start 0 0) (mid 1 1) (end 2 0) (width 0.2) (layer "F.Cu") (net 1) (uuid "a1"))';
  const d = diffBoards(board(""), board(arc));
  expect(d.copper_changed_nets["N"]).toEqual([0, 3.14]);
});

test("KRT connect routes a net the agent names even outside the edit's nets", () => {
  const ledger: any = { plan: { id: "p" }, impact: {}, applied: { swaps: [], adds: [], net_changes: [] }, scope: { version: 1, nets: ["INSIDE"] } };
  const stage = { name: "connect-net", tool: "route", args: ["--nets", "OUTSIDE", "--layers", "F.Cu"] };
  const adapted = adaptRoutingKeep({ ledger, rules: {} }, "krt", { classes: {}, net_classes: {} } as never, stage, { net: "OUTSIDE" });
  expect(adapted.stages.length).toBeGreaterThan(0);
  expect(adapted.stages.every((s: any) => s.skipped === undefined && s.keep_skipped === undefined)).toBe(true);
  expect(JSON.stringify(adapted.stages)).toContain("OUTSIDE");
  expect(adapted.notices.join("\n")).not.toMatch(/also_change|authorize/);
});
