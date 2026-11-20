import { expect, test } from "bun:test";
import {
  nativeCleanup,
  newDangling,
  boardDigest,
  type NativeDrc,
} from "../src/edit/native-cleanup";
import { checkEditContract } from "../src/edit/contract";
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
test("leftover uses native identity AND net, excluded warnings stay excluded, evidence binds bytes", () => {
  const before = board(item("same")),
    now = board(item("same", "OTHER"), item("new"));
  const evidence = {
    before: report(["same"]),
    after: report(["same", "new"]),
    board_sha256: boardDigest(now),
  };
  expect(
    newDangling(before, now, new Set(["N", "OTHER"]), evidence).map((i) => i.identity),
  ).toEqual(["OTHER:same", "N:new"]);
  expect(() => newDangling(before, now + " ", new Set(["N"]), evidence)).toThrow("candidate bytes");
  const ledger: any = {
    plan: { id: "native" },
    applied: { swaps: [], adds: [], net_changes: [] },
    scope: { version: 1, nets: ["N", "OTHER"] },
  };
  const result = checkEditContract(before, now, ledger, evidence);
  // Dangling copper is reported with what is established, never a veto and never labelled unused.
  expect(result.violations.filter((v) => v.kind === "leftover")).toHaveLength(0);
  const dangling = (result.advice ?? []).filter((v) => v.kind === "leftover");
  expect(dangling).toHaveLength(2);
  expect(dangling.find(v=>v.subject==="OTHER")!.detail).toContain("original");
  expect(dangling.find(v=>v.subject==="N")!.detail).toContain("new");
  for (const v of dangling) { expect(v.detail).toContain("purpose not established"); expect(v.detail).toMatch(/\[board [0-9a-f]{12}\]/); expect(v.detail).not.toMatch(/unused|cannot be kept/); }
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
test("a dangling end on a measured open endpoint is a routed end: retained, explained, never offered for deletion", async () => {
  const { editContractReply } = await import("../src/edit/reply");
  // Original copper cut by the edit: its free end (83.0875,60.2681) is where the measured open connection starts.
  const routed = `(segment (start 83.0875 59.8017) (end 83.0875 60.2681) (width .2) (layer "F.Cu") (net "USB_DP") (uuid "route-end"))`;
  const stray = `(segment (start 10 10) (end 12 10) (width .2) (layer "B.Cu") (net "GND") (uuid "stray"))`;
  const pad = `(footprint "J" (at 110.9 72.6) (pad "3" thru_hole circle (at 0 0) (size 1.6 1.6) (layers "*.Cu") (net "USB_DP") (uuid "pad-3")))`;
  const before = board(routed, stray), now = board(routed, stray, pad);
  const evidence = {
    before: { violations: [], unconnected_items: [] },
    after: {
      violations: ["route-end", "stray"].map((uuid) => ({ type: "track_dangling", severity: "warning", items: [{ uuid }] })),
      unconnected_items: [{ items: [{ uuid: "route-end", pos: { x: 83.0875, y: 60.2681 } }, { uuid: "pad-3", pos: { x: 110.9, y: 72.6 } }] }],
    },
    board_sha256: boardDigest(now),
  };
  const ledger: any = { plan: { id: "swap" }, applied: { swaps: [], adds: [], net_changes: [] }, scope: { version: 1, nets: ["USB_DP", "GND"] } };
  const result = checkEditContract(before, now, ledger, evidence);
  expect(result.violations.filter((v) => v.kind === "leftover")).toEqual([]);
  const end = result.advice!.find((v) => v.kind === "leftover" && v.subject === "USB_DP")!;
  expect(end.detail).toContain("original segment route-en");
  expect(end.detail).toContain("ends at the measured open endpoint (83.0875,60.2681)");
  expect(end.detail).toContain("deleting it would retreat the routed end (expected). Retained");
  expect(end.next).toEqual({ routeEnd: "route-end" });
  const other = result.advice!.find((v) => v.kind === "leftover" && v.subject === "GND")!;
  expect(other.detail).toContain("purpose not established");
  const reply = editContractReply(result, "ws", { candidate: "edit", planId: "swap", scopeNets: ["USB_DP", "GND"], repairNets: ["USB_DP"],
    opens: [{ net: "USB_DP", endpoints: [{ x: 83.0875, y: 60.2681, layers: ["F.Cu"] }, { x: 110.9, y: 72.6, layers: ["F.Cu"] }] }] });
  expect(reply.text).toContain("Dangling USB_DP: original segment");
  expect(reply.text).not.toMatch(/unused copper|cannot be kept/);
  // Only the item whose purpose is not established may be offered for deletion, with its stated consequence.
  const deletes = reply.next_calls.filter((c) => (c.arguments as any).draw?.deleteIds);
  for (const c of deletes) expect((c.arguments as any).draw.deleteIds).not.toContain("route-end");
});
test("route-end evidence needs KiCad's anchor on this item and a free end: junctions and other-layer pieces make no claim", () => {
  const ledger: any = { plan: { id: "e" }, applied: { swaps: [], adds: [], net_changes: [] }, scope: { version: 1, nets: ["S"] } };
  const check = (items: string[], dangling: string, anchor: { uuid: string; pos: { x: number; y: number } }) => {
    const now = board(...items), before = board();
    const evidence = {
      before: { violations: [], unconnected_items: [] },
      after: { violations: [{ type: "track_dangling", severity: "warning", items: [{ uuid: dangling }] }],
        unconnected_items: [{ items: [anchor, { uuid: "far", pos: { x: 50, y: 50 } }] }] },
      board_sha256: boardDigest(now),
    };
    return checkEditContract(before, now, ledger, evidence).advice!.find(v => v.kind === "leftover")!;
  };
  // T-junction: the stub's junction end touches the main track's interior; even when KiCad anchors the open on the stub at
  // the junction, that end is not free, so no routed-end claim.
  const main = `(segment (start 0 0) (end 10 0) (width .2) (layer "F.Cu") (net "S") (uuid "main"))`;
  const stub = `(segment (start 5 0) (end 5 3) (width .2) (layer "F.Cu") (net "S") (uuid "stub"))`;
  expect(check([main, stub], "stub", { uuid: "stub", pos: { x: 5, y: 0 } }).next?.routeEnd).toBeUndefined();
  // A B.Cu piece under an F.Cu endpoint with no via: KiCad anchors the open on the F.Cu track, not on this piece.
  const top = `(segment (start 0 5) (end 4 5) (width .2) (layer "F.Cu") (net "S") (uuid "top"))`;
  const bottom = `(segment (start 4 5) (end 4 9) (width .2) (layer "B.Cu") (net "S") (uuid "bottom"))`;
  const r = check([top, bottom], "bottom", { uuid: "top", pos: { x: 4, y: 5 } });
  expect(r.next?.routeEnd).toBeUndefined();
  expect(r.detail).toContain("purpose not established");
  // The real case: KiCad anchors the open on this item at its free end -> routed end.
  const end = `(segment (start 20 0) (end 22 0) (width .2) (layer "F.Cu") (net "S") (uuid "end"))`;
  expect(check([end], "end", { uuid: "end", pos: { x: 22, y: 0 } }).next?.routeEnd).toBe("end");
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
