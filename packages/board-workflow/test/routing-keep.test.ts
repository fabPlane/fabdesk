import { test, expect } from "bun:test";
import { adaptRoutingKeep, type RoutingKeep } from "../src/edit/routing-keep";
const req = { acceptance: { net_classes: { classes: {} } } } as never;
const keep = {
  ledger: {
    impact: {} as never,
    applied: {} as never,
    plan: { id: "k" },
    scope: {
      version: 1,
      nets: ["A", "B", "C[*]"],
      neck_allowance_mm: 0.7,
      repair_widths: {
        A: { width: 0.5, minimum: 0.3, removed_narrow: [{ width: 0.3, length: 1 }] },
        B: { width: 0.8, minimum: 0.4 },
        "C[*]": { width: 0.6, minimum: 0.3 },
      },
    },
  },
  rules: {},
} as RoutingKeep;
test("floor groups preserve trunks, exact selectors, exclusions and the neck constant", () => {
  const r = adaptRoutingKeep(keep, "krt", req, {
    name: "finish",
    tool: "route",
    args: ["--nets", "*", "!B", "--track-width=.9"],
  });
  expect(r.stages).toHaveLength(1);
  const st = r.stages[0]!,
    a = st.args!;
  expect(a[a.indexOf("--track-width") + 1]).toBe("0.3");
  expect(a).toContain("C[[][*]]");
  expect(a).not.toContain("B");
  expect(a[a.indexOf("--neckdown-length") + 1]).toBe("0.7");
  expect(st["krt_overrides"]).toEqual({ single_ended_routing: { PAD_ENTRY_NECK_MM: 0.7 } });
  expect(a.slice(a.indexOf("--power-nets-widths") + 1, a.indexOf("--nets"))).toContain("0.9");
});
test("different floors get disjoint stages and frozen nets are excluded", () => {
  const r = adaptRoutingKeep(keep, "krt", req, {
    name: "finish",
    tool: "route",
    args: ["--nets", "*", "FROZEN"],
  });
  expect(r.stages).toHaveLength(2);
  expect(r.stages.flatMap((s) => s.args ?? [])).not.toContain("FROZEN");
  expect(r.stages.map((s) => s.args![s.args!.indexOf("--track-width") + 1])).toEqual([
    "0.3",
    "0.4",
  ]);
});
test("fill routers receive trunk rules and name unsupported constraints", () => {
  for (const router of ["fab_router", "freerouting", "tracemaker"]) {
    const r = adaptRoutingKeep(keep, router, req);
    expect(r.perNet).toContainEqual({ net: "A", widthMm: 0.5 });
    expect(r.notices.join("\n")).toContain("removed narrow-length budgets");
    expect(r.notices.join("\n")).toContain("frozen-net selectors");
  }
});
test("non-edit plans pass through unchanged", () => {
  const st = { name: "whole-board", tool: "route", args: ["--track-width", ".2"] };
  expect(adaptRoutingKeep(null, "krt", req, st).stages).toEqual([st]);
});

test("equals selectors retain their scope", () => {
  const r = adaptRoutingKeep(keep, "krt", req, { name: "one", tool: "route", args: ["--nets=B"] });
  expect(r.stages).toHaveLength(1);
  expect(r.stages[0]!.args).not.toContain("A");
  expect(r.stages[0]!.args).toContain("B");
});

test("connect treats its net as an exact name, including wildcard characters", () => {
  const r = adaptRoutingKeep(
    keep,
    "krt",
    req,
    { name: "connect", tool: "route", args: ["--nets", "C[*]"] },
    { net: "C[*]" },
  );
  expect(r.stages).toHaveLength(1);
  expect(r.stages[0]!.args).toContain("C[[][*]]");
});
