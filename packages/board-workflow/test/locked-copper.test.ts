import { expect, test } from "bun:test";
import { boardLockFacts, lockedCopperChanges } from "../src/edit/locked-copper";

const track = '(segment (start 1 1) (end 3 1) (width 0.25) (layer "F.Cu") (net 1) (tstamp "trace"))';
const board = `(kicad_pcb (net 1 "GND") ${track}
  (group "inner" (id "child") (members "trace"))
  (group "outer" (id "parent") locked (members "child")))`;

test("legacy group IDs protect tracks against edits, deletion and loss of an ancestor lock", () => {
  const changed = board.replace("0.25", "0.55");
  const fact = expect.objectContaining({ kind: "track", uuid: "trace", net: "GND" });
  expect(boardLockFacts(board, changed).changed).toEqual([fact]);
  expect(lockedCopperChanges(board, changed)).toMatchObject([{ uuid: "trace", change: "changed" }]);
  expect(boardLockFacts(board, board.replace(track, "")).deleted).toContainEqual(fact);
  expect(boardLockFacts(board, board.replace(" locked ", " ")).removed).toContainEqual(fact);
  expect(boardLockFacts(board, board.replace('(members "trace")', "(members)")).removed).toContainEqual(fact);
});

test("group names and explicit negative lock flags do not protect unrelated tracks", () => {
  const unlocked = board.replace('"outer"', '"locked"').replace(" locked ", " (locked no) ");
  expect(boardLockFacts(unlocked, unlocked.replace("0.25", "0.55")).changed).toEqual([]);
  expect(lockedCopperChanges(unlocked, unlocked.replace(track, ""))).toEqual([]);
});

test("cyclic memberships terminate and a locked group still protects its descendants", () => {
  const cyclic = board.replace('(members "trace")', '(members "trace" "parent")');
  expect(boardLockFacts(cyclic, cyclic.replace("0.25", "0.55")).changed.map(item => item.uuid)).toEqual(["trace"]);
});

test("an ancestor lock cannot hide the removal of a track's own lock", () => {
  const both = board.replace("(segment ", "(segment (locked yes) ");
  expect(boardLockFacts(both, board).removed.map(item => item.uuid)).toEqual(["trace"]);
  expect(lockedCopperChanges(both, board)).toMatchObject([{ uuid: "trace", change: "lock removed" }]);
  expect(lockedCopperChanges(board, both)).toEqual([]);
});
