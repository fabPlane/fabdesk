import { expect, test } from "bun:test";

test("only attach new PCB findings to validated saved row indexes", async () => {
  const { pcbFindingChanges } = await import("./check-findings");
  const changes = { from: "b".repeat(64), added: [2, 0], removed: 1, retained: 1 };
  expect(pcbFindingChanges({ changes }, 3)?.indexes).toEqual(new Set([0, 2]));
  for (const added of [[1, 1], [-1, 1], [0, 3], [1], [0, 1.5]]) {
    expect(pcbFindingChanges({ changes: { ...changes, added } }, 3)).toBeNull();
  }
  expect(pcbFindingChanges({}, 0)).toBeNull();
});
