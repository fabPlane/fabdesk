import { expect, test } from "bun:test";
import type { StudioComponent, StudioReport } from "@fabdesk/protocol";
import { netIndex, findParts, afterSave, type Drafts } from "./studio-parts";
function part(ref: string, nets: string[]): StudioComponent {
  return {
    ref,
    nets,
    key: ref + "-key",
    value: "Status",
    manufacturer: "Example",
    footprint: "LED:Demo",
    side: "top",
    pins: 2,
    mpn: "lamp",
    lcsc: "C123",
    datasheet: "",
    sources: [],
    issues: [],
    saved: false,
    adjustment: null,
    suggestion: null,
  };
}
const a = part("D1", ["GND", "LEVEL_1", "LEVEL_1"]),
  b = part("J1", ["LEVEL_1", "LEVEL_10", "GND"]),
  c = part("D2", ["LEVEL_10", "unconnected-(D2-Pad2)"]);
const parts = [a, b, c];
test("net search trims input and shows which signal matched without duplicating parts", () => {
  const matches = findParts(parts, "  LeVeL_1  ", null);
  expect(matches.map((m) => m.part.ref)).toEqual(["D1", "J1", "D2"]);
  expect(matches[0]!.matches).toEqual(["LEVEL_1"]);
  expect(findParts(parts, "C123", null)).toHaveLength(3);
  expect(findParts(parts, "missing", null)).toEqual([]);
});
test("connection buttons use exact net identity and distinct references", () => {
  const nets = netIndex(parts);
  expect([...nets.get("LEVEL_1")!]).toEqual(["D1", "J1"]);
  expect(nets.has("unconnected-(D2-Pad2)")).toBe(false);
  expect(findParts(parts, "", "LEVEL_1").map((m) => m.part.ref)).toEqual(["D1", "J1"]);
  expect(findParts(parts, "", "level_1")).toEqual([]);
});
test("saving one edit retains other drafts only for the same board and component identities", () => {
  const previous: Drafts = {
    scope: "p",
    revision: "old",
    edits: new Map(parts.map((p) => [p.ref, p])),
  };
  const next: StudioReport = {
    revision: "new",
    parts: [a, b, { ...c, key: "replacement" }],
    notices: [],
    excluded: 0,
  };
  const pending = afterSave(previous, "p", "old", [a], next)!;
  expect([...pending.edits.keys()]).toEqual(["J1"]);
  expect(pending.revision).toBe("new");
  expect(afterSave(previous, "other", "old", [a], next)).toBe(previous);
  expect(afterSave(previous, "p", "unrelated", [a], next)).toBe(previous);
  expect(afterSave(pending, "p", "new", [b], next)).toBeNull();
  expect(previous.edits.size).toBe(3);
});
