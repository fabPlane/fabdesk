/**
 * Proof facts (board_edit stage review 2026-11-20, stages 6-7; piece 2 review): KiCad's report of a candidate as KiCad
 * wrote it, every finding, with its own description; track length per net including arcs; a connect on any named net.
 */
import { expect, test } from "bun:test";
import { kicadFacts, changeFacts, diffBoards, adaptRoutingKeep, arcLength } from "../src/edit";
import type { NativeFinding } from "../src/edit/native-cleanup";

const f = (type: string, severity: string, n: number, description?: string): NativeFinding => ({
  type, severity, ...(description ? { description } : {}),
  items: [{ description: `Track [N${n}] on F.Cu`, pos: { x: n, y: 0 } }, { description: `Pad 1 [N${n}] of U${n}`, pos: { x: n, y: 5 } }],
});

test("every error and unconnected item is listed, with KiCad's own description", () => {
  const errors = Array.from({ length: 21 }, (_, n) => f("clearance", "error", n, `Clearance violation (netclass 'Default' clearance 0.2000 mm; actual 0.${n}00 mm)`));
  const opens = [f("unconnected_items", "error", 100, "Missing connection between items"), f("unconnected_items", "error", 101, "Missing connection between items")];
  const lines = kicadFacts({ schematic_parity:[],violations: errors, unconnected_items: opens }, { violations: [], schematic_parity:[],unconnected_items: [] });
  expect(lines[0]).toBe("KiCad DRC of the candidate: 21 errors, 2 unconnected, 0 warnings; before the edit: 0 errors, 0 unconnected, 0 warnings");
  expect(lines.filter((l) => l.startsWith("clearance: Clearance violation (netclass 'Default' clearance 0.2000 mm; actual "))).toHaveLength(21);
  expect(lines.filter((l) => l.startsWith("unconnected_items: Missing connection between items: Track [N10"))).toHaveLength(2);
  expect(lines.join("\n")).not.toMatch(/more in the saved proof|also before/);
});

test("a finding KiCad also reported before the edit is marked; an unmatched one is not; uncertain warnings are listed", () => {
  const before = { violations: [f("clearance", "error", 1), f("silk_overlap", "warning", 2)], schematic_parity:[],unconnected_items: [] };
  const vague: NativeFinding = { type: "track_dangling", severity: "warning", items: [{ description: "Track [X]" }] };
  const after = { violations: [f("clearance", "error", 1), f("clearance", "error", 3), f("silk_overlap", "warning", 2), vague], schematic_parity:[],unconnected_items: [] };
  const lines = kicadFacts(after, before);
  expect(lines).toContain("present before: clearance 1, silk_overlap 1");
  expect(lines).toContain("clearance: Track [N3] on F.Cu @(3, 0) / Pad 1 [N3] of U3 @(3, 5) (new)");
  expect(lines.some((l) => l.startsWith("track_dangling: Track [X]"))).toBe(true);
  expect(lines.some((l) => l.startsWith("silk_overlap"))).toBe(false);
});

test("excluded findings are left out", () => {
  const lines = kicadFacts({ violations: [{ ...f("clearance", "error", 1), excluded: true }, { ...f("clearance", "exclusion", 2) }], schematic_parity:[],unconnected_items: [] }, null);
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

test("restoring copper writes it with the destination board's own net codes", async () => {
  const { revertNets, copperItems } = await import("../src/edit");
  const seg = (code: string, uuid: string) => `(segment (start 0 0) (end 1 0) (width 0.2) (layer "F.Cu") (net ${code}) (uuid "${uuid}"))`;
  const arc = (code: string, uuid: string) => `(arc (start 0 0) (mid 1 1) (end 2 0) (width 0.2) (layer "F.Cu") (net ${code}) (uuid "${uuid}"))`;
  const via = (code: string, uuid: string) => `(via (at 5 5) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net ${code}) (uuid "${uuid}"))`;
  const source = `(kicad_pcb (net 0 "") (net 1 "N") (net 2 "OTHER") ${seg("1", "s1")} ${arc("1", "a1")} ${via("1", "v1")} ${seg("2", "o1")})`;
  const candidate = `(kicad_pcb (net 0 "") (net 2 "N") (net 1 "OTHER") ${seg("1", "o1")})`;
  const restored = revertNets(source, candidate, ["N"]);
  const items = copperItems(restored);
  expect((items.get("N") ?? []).length).toBe(3);
  expect((items.get("OTHER") ?? []).length).toBe(1);
  const named = revertNets(source, `(kicad_pcb ${seg('"OTHER"', "o1")})`, ["N"]);
  expect((copperItems(named).get("N") ?? []).length).toBe(3);
  expect(named).toContain('(net "N")');
});

test("cleaning keeps a removal that introduces a different KiCad error of the same rule", async () => {
  const { nativeCleanup } = await import("../src/edit");
  const board = `(kicad_pcb (net 0 "") (net 1 "N") (segment (start 0 0) (end 1 0) (width 0.2) (layer "F.Cu") (net 1) (uuid "stub")))`;
  const err = (uuid: string) => ({ type: "clearance", severity: "error", items: [{ uuid, description: `Track ${uuid}`, pos: { x: 1, y: 1 } }] });
  const drc = async (text: string) => text.includes('"stub"')
    ? { violations: [{ type: "track_dangling", severity: "warning", items: [{ uuid: "stub", description: "Track [N]" }] }, err("old-error")], schematic_parity:[],unconnected_items: [] }
    : { violations: [err("new-error")], schematic_parity:[],unconnected_items: [] };
  const r = await nativeCleanup(board, board, new Set(["N"]), { violations: [], schematic_parity:[],unconnected_items: [] }, drc);
  expect(r.text).toContain('"stub"');
  expect(r.removed).toBe(0);
});


test("locked copper changes name the item, net, layer and original location as facts", async () => {
  const { changeFacts } = await import("../src/edit/facts");
  const before = `(kicad_pcb (net 1 "N")
    (segment locked (start 1 2) (end 3 2) (width .2) (layer "F.Cu") (net 1) (uuid "track"))
    (via (locked yes) (at 4 5) (size .6) (drill .3) (layers "F.Cu" "B.Cu") (net 1) (uuid "via"))
    (zone (locked) (net 1) (layer "F.Cu") (uuid "zone") (polygon (pts (xy 6 7) (xy 8 7) (xy 8 9))))
    (segment (locked no) (start 10 11) (end 12 11) (width .2) (layer "F.Cu") (net 1) (uuid "unlocked")))`;
  const after = `(kicad_pcb (net 9 "N")
    (segment (locked yes) (start 1 2) (end 3 2) (width .3) (layer "F.Cu") (net 9) (uuid "track"))
    (zone locked (net 9) (layer "F.Cu") (uuid "zone") (polygon (pts (xy 6 7) (xy 9 7) (xy 8 9)))))`;
  const diff = diffBoards(before, after);
  expect(diff.locked_copper_changes).toHaveLength(3);
  const text = changeFacts(diff).join("\n");
  expect(text).toContain("Locked copper changed: 1 track, 1 zone on N.");
  expect(text).toContain("Locked copper removed: 1 via on N.");
  expect(text).toContain("Locked copper changed: 1 track, 1 zone on N.");
  expect(text).not.toMatch(/refuse|must|FAIL/);
  const renumbered = before.replace('(net 1 "N")', '(net 9 "N")').replaceAll('(net 1)', '(net 9)').replace('segment locked', 'segment (locked yes)').replace('(zone (locked)', '(zone (locked yes)');
  expect(diffBoards(before, renumbered).locked_copper_changes).toEqual([]);
  const refilled = renumbered.replace('(polygon (pts (xy 6 7) (xy 8 7) (xy 8 9)))', '(polygon (pts (xy 6 7) (xy 8 7) (xy 8 9))) (filled_polygon (layer "F.Cu") (pts (xy 6 7) (xy 8 9)))');
  expect(diffBoards(before, refilled).locked_copper_changes).toEqual([]);
  const reversed = renumbered.replace('(start 1 2) (end 3 2)', '(end 1 2) (start 3 2)');
  expect(diffBoards(before, reversed).locked_copper_changes).toEqual([]);

});

test('proof names a removed KiCad lock explicitly',()=>{
 const before='(kicad_pcb (segment (locked yes) (start 1 2) (end 3 2) (layer "F.Cu") (net "N") (uuid "track")))';
 expect(changeFacts(diffBoards(before,before.replace('(locked yes)','(locked no)'))).join('\n')).toContain('Locked copper lock removed: 1 track on N.');
});

test('proof reports geometry changed together with lock removal',()=>{
 const before='(kicad_pcb (segment locked (start 0 0) (end 1 0) (net "N") (uuid "t")))';
 expect(changeFacts(diffBoards(before,before.replace('segment locked','segment').replace('(end 1 0)','(end 2 0)'))).join('\n')).toContain('Locked copper lock removed, geometry changed: 1 track on N.');
});
