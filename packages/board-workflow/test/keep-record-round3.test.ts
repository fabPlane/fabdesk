import { test, expect } from "bun:test";
import { adaptRoutingKeep, type RoutingKeep } from "../src/edit/routing-keep";
import { pairRoutingOverlay } from "../src/edit/pairs";
const req = {
  acceptance: {
    stack_policy: { copper_layers: ["F.Cu", "In2.Cu", "B.Cu"] },
    net_classes: {
      classes: {
        USB: {
          pairs: [["USB_DP", "USB_DN"]],
          layers: ["F.Cu", "In2.Cu"],
          diff_pair_width: 0.2,
          diff_pair_gap: 0.15,
        },
      },
    },
  },
} as never;
const keep = () =>
  ({
    ledger: {
      plan: { id: "p", also_change: { nets: ["ADDED_M"], reason: "repair" } },
      impact: {},
      applied: {},
      scope: {
        version: 1,
        nets: ["D0", "VBUS"],
        repair_widths: {
          VBUS: { width: 0.5, minimum: 0.3 },
          ADDED_M: { width: 0.25, minimum: 0.25 },
        },
      },
    },
    rules: {},
  }) as unknown as RoutingKeep;
const finish = { name: "finish", tool: "route", args: ["--nets", "*", "--rip-existing-nets", "*"] };
test("proof-time also_change uses the edit-check scope for finish and connect", () => {
  const r = adaptRoutingKeep(keep(), "krt", req, finish);
  expect(r.stages.some((s) => s.args?.includes("ADDED_M"))).toBe(true);
  const c = adaptRoutingKeep(
    keep(),
    "krt",
    req,
    { name: "connect", tool: "route", args: ["--nets", "ADDED_M"] },
    { net: "ADDED_M" },
  );
  expect(c.stages).toHaveLength(1);
  expect(c.notices.join()).not.toContain("is frozen");
});
test("highest floor first; later partitions cannot rip other floor groups", () => {
  const r = adaptRoutingKeep(keep(), "krt", req, finish);
  expect(r.stages.map((s) => s.name)).toEqual([
    "finish-keep-0.3",
    "finish-keep-0.25",
    "finish-keep-0",
  ]);
  for (const s of r.stages) {
    expect(s.env?.KICAD_RIP_PREEXISTING).toBe("0");
    const a = s.args!,
      i = a.indexOf("--rip-existing-nets");
    if (i >= 0) expect(a[i + 1]).not.toBe("*");
  }
});
test("owner pair layer policy takes precedence over measured copper", () => {
  const pairs = [
    {
      p: "USB_DP",
      n: "USB_DN",
      class: "edit_pair_0",
      rule_class: "USB",
      w: 0.2,
      gap: 0.15,
      layers: ["F.Cu"],
    },
  ] as unknown as import("../src/edit/pairs").EditPair[];
  expect(pairRoutingOverlay(req, pairs).acceptance.net_classes.classes.edit_pair_0?.layers).toEqual(
    ["F.Cu", "In2.Cu"],
  );
});
test("empty selection remains recorded, and plane stages retain positional pairing", () => {
  const r = adaptRoutingKeep(keep(), "krt", req, {
    name: "none",
    tool: "route",
    args: ["--nets", "ABSENT"],
  });
  expect(r.stages).toHaveLength(1);
  expect(r.stages[0]?.["keep_skipped"]).toBe("nothing selected");
  for (const args of [
    ["--plane-layers", "In2.Cu"],
    ["--nets", "FROZEN", "VBUS", "--plane-layers", "In2.Cu", "F.Cu"],
  ]) {
    const s = { name: "planes", tool: "route_planes", args };
    expect(adaptRoutingKeep(keep(), "krt", req, s).stages).toEqual([s]);
  }
});
test("inferred pair layers include flipped pads; owner restriction conflicts explain the remedy", () => {
  const k = keep();
  k.ledger.scope!.nets = ["USB_DP", "USB_DN"];
  k.ledger.scope!.pairs = [
    { p: "USB_DP", n: "USB_DN", class: "edit_pair_0", w: 0.2, gap: 0.15, layers: ["F.Cu"] },
  ] as unknown as import("../src/edit/pairs").EditPair[];
  k.padLayers = { USB_DP: ["B.Cu"], USB_DN: ["B.Cu"] };
  k.padLayerSets = { USB_DP: [["B.Cu"]], USB_DN: [["B.Cu"]] };
  expect(
    adaptRoutingKeep(k, "krt", req).req.acceptance.net_classes.classes.edit_pair_0?.layers,
  ).toEqual(["F.Cu", "B.Cu"]);
  expect(() =>
    adaptRoutingKeep(k, "krt", req, {
      name: "bad",
      tool: "route_diff",
      args: ["--nets", "USB_DP", "USB_DN", "--layers", "F.Cu"],
    }),
  ).toThrow("outside --layers");
  k.ledger.scope!.pairs![0]!.rule_class = "USB";
  expect(() => adaptRoutingKeep(k, "krt", req)).toThrow(
    "change the footprint side or owner class layers",
  );
  // A through-hole pad needs one reachable layer, not every layer of its span.
  k.padLayerSets = { USB_DP: [["F.Cu", "B.Cu"]], USB_DN: [["F.Cu", "B.Cu"]] };
  expect(() => adaptRoutingKeep(k, "krt", req)).not.toThrow();
});
test("nested board paths hydrate history and expose current pad layers through the public adapter", async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { readRoutingKeep } = await import("../src/edit/routing-keep");
  const dir = await mkdtemp(join(tmpdir(), "keep-nested-"));
  try {
    const k = keep();
    k.ledger.scope!.nets = ["USB_DP", "USB_DN"];
    k.ledger.scope!.pairs = [
      { p: "USB_DP", n: "USB_DN", class: "edit_pair_0", w: 0.2, gap: 0.15 },
    ] as unknown as import("../src/edit/pairs").EditPair[];
    await mkdir(join(dir, "before", "hardware"), { recursive: true });
    await mkdir(join(dir, "hardware"));
    await writeFile(join(dir, "edit.json"), JSON.stringify(k.ledger));
    await writeFile(
      join(dir, "before", "hardware", "board.kicad_pcb"),
      '(kicad_pcb (segment (start 0 0) (end 5 0) (width .2) (layer "F.Cu") (net "USB_DP")))',
    );
    await writeFile(
      join(dir, "hardware", "board.kicad_pcb"),
      '(kicad_pcb (footprint "test" (layer "B.Cu") (property "Reference" "J1") (at 0 0) (pad "1" smd rect (at 0 0) (size .5 .5) (layers "B.Cu") (net "USB_DP"))))',
    );
    const loaded = await readRoutingKeep(dir, "hardware/board.kicad_pcb");
    expect(loaded?.ledger.scope?.pairs?.[0]?.layers).toEqual(["F.Cu"]);
    expect(
      adaptRoutingKeep(loaded, "krt", req).req.acceptance.net_classes.classes.edit_pair_0?.layers,
    ).toEqual(["F.Cu", "B.Cu"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
