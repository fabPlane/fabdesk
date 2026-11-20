import { expect, test } from "bun:test";
import {
  nativeCleanup,
  newDangling,
  boardDigest,
  type NativeDrc,
} from "../src/edit/native-cleanup";

const item = (id: string, net = "N") =>
  `(segment (start 0 0) (end 1 0) (width .2) (layer "F.Cu") (net "${net}") (uuid "${id}"))`;
const board = (...items: string[]) => `(kicad_pcb ${items.join(" ")})`;
const report = (ids: string[], error?: string, opens = 0): NativeDrc => ({
  violations: [
    ...ids.map((uuid) => ({ type: "track_dangling", severity: "warning", items: [{ uuid }] })),
    ...(error ? [{ type: error, severity: "error" }] : []),
  ],
  unconnected_items: Array.from({ length: opens }, () => ({})),
});
test("native cleanup preserves inherited identities and confines removal to scope, recursively", async () => {
  const before = board(item("old")),
    now = board(item("old"), item("new"), item("chain"), item("other", "OTHER"));
  const run = async (text: string) =>
    report([
      "old",
      "other",
      text.includes('"new"') ? "new" : text.includes('"chain"') ? "chain" : "absent",
    ]);
  const r = await nativeCleanup(before, now, new Set(["N"]), report(["old"]), run);
  expect(r.removed).toBe(2);
  expect(r.text).toContain('"old"');
  expect(r.text).toContain('"other"');
  expect(r.text).not.toContain('"chain"');
  expect(newDangling(before, r.text, new Set(["N"]), r.evidence)).toEqual([]);
});
for (const what of ["opens", "error class"])
  test(`cleanup rolls back a removal increasing ${what}`, async () => {
    const text = board(item("new"));
    const r = await nativeCleanup(board(), text, new Set(["N"]), {}, async (t) =>
      t === text
        ? report(["new"])
        : report([], what === "error class" ? "clearance" : undefined, what === "opens" ? 1 : 0),
    );
    expect(r.text).toBe(text);
    expect(r.removed).toBe(0);
    expect(r.passes[0]?.kept).toBe(false);
  });
test("bounded cleanup keeps evidence for the accepted board at cap", async () => {
  const text = board(...Array.from({ length: 12 }, (_, i) => item(String(i))));
  const r = await nativeCleanup(board(), text, new Set(["N"]), {}, async (t) =>
    report([/\(uuid "([^"]+)"/.exec(t)?.[1] ?? "missing"]),
  );
  expect(r.removed).toBe(8);
  expect(r.passes).toHaveLength(8);
  expect(newDangling(board(), r.text, new Set(["N"]), r.evidence)).toHaveLength(1);
});
test("unresolvable native identities are never removed geometrically", async () => {
  const now = board(item("legacy"));
  const after = {
    violations: [
      { type: "track_dangling", items: [{ uuid: "converted-legacy", description: "Track [N]" }] },
    ],
  };
  const r = await nativeCleanup(board(), now, new Set(["N"]), {}, async () => after);
  expect(r.removed).toBe(0);
  expect(newDangling(board(), r.text, new Set(["N"]), r.evidence)).toHaveLength(1);
});
test("excluded dangling findings never authorize removal or fail leftover", async () => {
  const text = board(item("new")),
    report = { violations: [{ type: "track_dangling", excluded: true, items: [{ uuid: "new" }] }] };
  const r = await nativeCleanup(board(), text, new Set(["N"]), {}, async () => report);
  expect(r.removed).toBe(0);
  expect(newDangling(board(), text, new Set(["N"]), r.evidence)).toEqual([]);
});
for (const sameNet of [false, true])
  test(`rejections survive discovery passes; final retry only on a changed net (${sameNet})`, async () => {
    const text = board(item("reject", "A"), item("safe", "B"), item("chain", sameNet ? "A" : "B"));
    let rejectedCalls = 0;
    const run = async (t: string): Promise<NativeDrc> => {
      if (!t.includes('"reject"')) rejectedCalls++;
      return {
        violations: [
          ...(t.includes('"reject"')
            ? [{ type: "track_dangling", items: [{ uuid: "reject" }] }]
            : []),
          ...(t.includes('"safe"')
            ? [{ type: "track_dangling", items: [{ uuid: "safe" }] }]
            : t.includes('"chain"')
              ? [{ type: "track_dangling", items: [{ uuid: "chain" }] }]
              : []),
        ],
        unconnected_items: !t.includes('"reject"') ? [{ items: [{ uuid: "new-open" }] }] : [],
      };
    };
    const r = await nativeCleanup(board(), text, new Set(["A", "B"]), {}, run);
    expect(r.removed).toBe(2);
    // The rejected mixed batch plus its individual probe, and at most one final retry.
    expect(rejectedCalls).toBe(sameNet ? 3 : 2);
  });
test("the final changed-net retry may remove a candidate that has become safe", async () => {
  const text = board(item("delayed"), item("safe"), item("chain"));
  const r = await nativeCleanup(board(), text, new Set(["N"]), {}, async (t) => ({
    violations: [
      ...(t.includes('"delayed"')
        ? [{ type: "track_dangling", items: [{ uuid: "delayed" }] }]
        : []),
      ...(t.includes('"safe"')
        ? [{ type: "track_dangling", items: [{ uuid: "safe" }] }]
        : t.includes('"chain"')
          ? [{ type: "track_dangling", items: [{ uuid: "chain" }] }]
          : []),
    ],
    unconnected_items:
      !t.includes('"delayed"') && t.includes('"chain"') ? [{ items: [{ uuid: "new-open" }] }] : [],
  }));
  expect(r.removed).toBe(3);
  expect(r.passes.at(-1)).toMatchObject({ removed: 1, kept: true });
});
test("shortened reply keeps over-limit advice and collapses unexplained dangling items per net", async () => {
  const { editContractReply } = await import("../src/edit/reply");
  const leftover = (id: string, net: string) => ({ kind: "leftover", subject: net, detail: `original segment ${id} has a free end; no measured open endpoint on it; purpose not established. Retained (KiCad warning).`, next: { deleteId: id } });
  const result: any = { pass: true, violations: [], widening: null, advice: [
    leftover("a", "GND"), leftover("b", "GND"), leftover("c", "GND"), leftover("d", "USB_DN"),
    { kind: "pair", subject: "USB_DP / USB_DN", detail: "skew 4.53 → 77.52 mm (max 1.27 mm; advisory, over limit)", summary: "skew 4.53 → 77.52 mm (max 1.27 mm; advisory, over limit)" },
    { kind: "pair", subject: "SP_DP / SP_DN", detail: "via imbalance 0 → 2; measured only", summary: "via imbalance 0 → 2; measured only" },
  ] };
  const text = editContractReply(result, "ws", { candidate: "edit", planId: "p", danglingCompact: true, adviceLimit: 0 }).text;
  expect(text).toContain("77.52 mm");
  expect(text).toContain("Dangling GND: 3 item(s) with a free end");
  expect(text.match(/^Dangling GND/gm)).toHaveLength(1);
});
