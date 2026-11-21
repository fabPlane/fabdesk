import { expect, test } from "bun:test";
import { edit } from "@fabdesk/board-workflow";
import { editPresentation } from "../src/tools/edit-output";
const finding = (type: string, severity: string, id: number) => ({
  type,
  severity,
  items: [{ uuid: `item-${id}`, description: `Track [N${id}] on F.Cu`, pos: { x: id, y: 0 } }],
});
const report = (opens = 0, dangling = false) => ({
  violations: dangling ? [finding("track_dangling", "warning", 99)] : [],
  unconnected_items: Array.from({ length: opens }, (_, i) =>
    finding("unconnected_items", "error", i),
  ),
  schematic_parity: [],
});
const diff: edit.BoardDiff = {
  removed: [],
  added: [],
  moved: [],
  pin_net_changed: [],
  copper_changed_nets: { N: [0, 10] },
  vias: [0, 1],
};
const result = (after: edit.NativeDrc) =>
  ({
    stage: "proof",
    planId: "p",
    stop: false,
    verdict: "",
    candidate: { dir: "/p/c" },
    impact: {},
    proof: {
      native_evidence: { before: report(), after },
      contract: { violations: [], widening: null },
      figures: {},
    },
    diff,
  }) as any;
test("fresh candidate identifies first measurement", () => {
  expect(editPresentation(result(report()), "/p", "reply").proofText).toContain(
    "First measurement of this candidate",
  );
});
test("unchanged second proof uses one delta line and does not repeat full list", () => {
  const r = result({
    ...report(),
    violations: Array.from({ length: 15 }, (_, i) => finding("clearance", "error", i)),
  });
  const p = editPresentation(r, "/p", "reply", undefined, {
    previousMeasurement: { report: r.proof.native_evidence.after, diff },
  } as any);
  expect(p.proofText).toContain("Candidate's KiCad measurement is unchanged since the last call.");
  expect(p.proofText).not.toContain("Track [N0]");
  expect(p.proofText).toContain("15 unchanged KiCad errors");
  expect((p.json as any).since_previous.unchanged).toBe(true);
  expect((p.json as any).since_unedited.counts.after.errors).toBe(15);
});
test("connect closes exactly one open and adds exactly one dangling item", () => {
  const p = editPresentation(result(report(1, true)), "/p", "reply", undefined, {
    previousMeasurement: { report: report(2), diff },
  } as any);
  const d = (p.json as any).since_previous;
  expect(d.comparison.unconnected.gone).toHaveLength(1);
  expect(d.comparison.warnings.added).toHaveLength(1);
  expect(p.proofText).toContain("open connections 2 → 1");
  expect(p.proofText).toContain("Gone: unconnected_items: Track [N1]");
  expect(p.proofText).toContain("New: track_dangling: Track [N99]");
  expect((p.json as any).since_unedited.counts.after.unconnected).toBe(1);
});
test("all eight inherited opens always listed", () => {
  const r = result(report(8));
  r.proof.native_evidence.before = report(8);
  const p = editPresentation(r, "/p", "reply", undefined, {
    previousMeasurement: { report: report(8), diff },
  } as any);
  for (let i = 0; i < 8; i++) expect(p.proofText).toContain(`Track [N${i}]`);
});

test("history uses latest complete candidate record, skipping incomplete and changed runs; copper must match its id", async () => {
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { previousEditMeasurement } = await import("../src/tools/edit-reply-history");
  const root = await mkdtemp(join(tmpdir(), "reply-delta-"));
  const dir = join(root, "c");
  await mkdir(join(dir, ".fabdesk/board/kicad"), { recursive: true });
  await mkdir(join(root, ".fabdesk/board/replies"), { recursive: true });
  const m = (id: string, extra = {}) => ({
    kind: "kicad",
    id,
    pcb: "board.kicad_pcb",
    file: id + ".json",
    report: report(),
    ...extra,
  });
  await writeFile(
    join(dir, ".fabdesk/board/kicad/index.json"),
    JSON.stringify([
      m("other", {
        pcb: "other.kicad_pcb",
        beforeContext: "Before is this measurement (no earlier record of this board).",
      }),
      m("good"),
      m("bad", { report: {} }),
      m("changed", { changedDuringRun: true }),
      m("current"),
      m("later"),
    ]),
  );
  const r = result(report());
  r.candidate.dir = dir;
  r.proof.id = "current";
  r.proof.record = "current.json";
  await writeFile(
    join(root, ".fabdesk/board/replies/old.json"),
    JSON.stringify({ ...r, proof: { id: "good" }, diff }),
  );
  expect(await previousEditMeasurement(root, r)).toMatchObject({
    record: join(dir, "good.json"),
    diff,
  });
  r.proof.id = "other";
  expect(await previousEditMeasurement(root, r)).toBeUndefined();
});
test("length delta includes reverted nets, unchanged partner and vias", () => {
  const a = {
    ...diff,
    copper_changed_nets: { USB_DP: [3, 8], N: [0, 10] },
    pair_lengths: [
      {
        pair: ["USB_DP", "USB_DN"] as [string, string],
        before: [3, 4] as [number, number],
        after: [8, 4] as [number, number],
        difference: [1, 4] as [number, number],
      },
    ],
  };
  const b = {
    ...diff,
    copper_changed_nets: { USB_DP: [3, 10] },
    vias: [0, 2] as [number, number],
    pair_lengths: [
      {
        ...a.pair_lengths[0]!,
        after: [10, 4] as [number, number],
        difference: [1, 6] as [number, number],
      },
    ],
  };
  expect(edit.copperSince(a, b)).toMatchObject({
    vias: [1, 2],
    copper_changed_nets: { USB_DP: [8, 10], N: [10, 0] },
    pair_lengths: [{ before: [8, 4], after: [10, 4], difference: [4, 6] }],
  });
});

test("apply baseline is not a previous edited-candidate measurement", async () => {
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { previousEditMeasurement } = await import("../src/tools/edit-reply-history");
  const project = await mkdtemp(join(tmpdir(), "reply-first-"));
  const dir = join(project, "c");
  await mkdir(join(dir, ".fabdesk/board/kicad"), { recursive: true });
  const m = (id: string, context: string) => ({
    id,
    kind: "kicad",
    pcb: "board.kicad_pcb",
    report: report(),
    beforeContext: context,
    file: id + ".json",
  });
  await writeFile(
    join(dir, ".fabdesk/board/kicad/index.json"),
    JSON.stringify([
      m("baseline", "Different human-readable description"),
      m("current", "Before is given by the caller."),
    ]),
  );
  const r = result(report());
  r.candidate.dir = dir;
  r.proof.id = "current";
  r.proof.record = "current.json";
  r.applied = { before_measurement_id: "baseline" };
  expect(await previousEditMeasurement(project, r)).toBeUndefined();
});

test("first measurement lists all 22 opens and errors, with the first eight warnings", () => {
  const r = result({
    ...report(22),
    violations: [
      ...Array.from({ length: 22 }, (_, i) => finding("clearance", "error", 100 + i)),
      ...Array.from({ length: 12 }, (_, i) => finding("track_dangling", "warning", 200 + i)),
    ],
  });
  const p = editPresentation(r, "/p", "reply");
  expect(p.proofText.split("\n").filter((l) => l.startsWith("unconnected_items:"))).toHaveLength(
    22,
  );
  expect(p.proofText.split("\n").filter((l) => l.startsWith("clearance:"))).toHaveLength(22);
  expect(p.proofText.split("\n").filter((l) => l.startsWith("track_dangling:"))).toHaveLength(8);
  expect(p.proofText).toContain("4 more warnings");
});
test("22 unchanged opens become a count and handle; closing one shows only that gone item", () => {
  for (const opens of [22, 21]) {
    const p = editPresentation(result(report(opens)), "/p", "full-reply.json", undefined, {
      previousMeasurement: { report: report(22), diff },
    });
    expect(p.proofText.split("\n").filter((l) => l.startsWith("unconnected_items:"))).toHaveLength(
      0,
    );
    expect(p.proofText).toContain(`${opens} unchanged open connections`);
    expect(p.proofText).toContain("full-reply.json");
    if (opens === 22) {
      expect(p.proofText).toContain(
        "Candidate's KiCad measurement is unchanged since the last call.",
      );
      expect(p.proofText).not.toContain("Track [N");
    } else {
      expect(p.proofText.split("\n").filter((l) => l.startsWith("Gone:"))).toEqual([
        "Gone: unconnected_items: Track [N21] on F.Cu @(21, 0)",
      ]);
      expect(p.proofText.match(/Track \[N/g)).toHaveLength(1);
    }
  }
});
test("delta pair and per-net lengths explicitly say since the last call", () => {
  const previous = {
    ...diff,
    copper_changed_nets: { USB_DP: [3, 8] },
    pair_lengths: [
      {
        pair: ["USB_DP", "USB_DN"] as [string, string],
        before: [3, 4] as [number, number],
        after: [8, 4] as [number, number],
        difference: [1, 4] as [number, number],
      },
    ],
  };
  const current = {
    ...previous,
    copper_changed_nets: { USB_DP: [3, 10] },
    pair_lengths: [
      {
        ...previous.pair_lengths[0]!,
        after: [10, 4] as [number, number],
        difference: [1, 6] as [number, number],
      },
    ],
  };
  const r = result(report());
  r.diff = current;
  const p = editPresentation(r, "/p", "reply", undefined, {
    previousMeasurement: { report: report(), diff: previous },
  });
  expect(p.proofText).toContain(
    "Pair since the last call: USB_DP / USB_DN track length difference 4 → 6",
  );
  expect(p.proofText).toContain(
    "Copper since the last call (track length per net): USB_DP 8 → 10 mm",
  );
});

test("full edit persists the baseline record id and proof history excludes that id", async () => {
  const { mkdtemp, writeFile, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { BOARD, PRO, SHEET } = await import("../../board-workflow/test/edit-fixture");
  const { previousEditMeasurement } = await import("../src/tools/edit-reply-history");
  const project = await mkdtemp(join(tmpdir(), "baseline-id-"));
  try {
    await writeFile(join(project, "board.kicad_pcb"), BOARD);
    await writeFile(join(project, "board.kicad_pro"), PRO);
    await writeFile(join(project, "board.kicad_sch"), SHEET);
    const args = {
      projectDir: project,
      plan: { id: "baseline-id", remove: ["C3"] },
      runners: { drc: async () => report() },
    };
    const full = await edit.runEdit({ ...args, mode: "full" });
    expect(full.stage).toBe("proof");
    const candidate = full.candidate!.dir;
    const index = JSON.parse(
      await readFile(join(candidate, ".fabdesk/board/kicad/index.json"), "utf8"),
    );
    const ledger = await edit.readEditLedger(candidate);
    expect(ledger?.applied.before_measurement_id).toBe(index[0].id);
    expect(full.applied?.before_measurement_id).toBe(index[0].id);
    // Wording changes do not affect record exclusion.
    index[0].beforeContext = "Reworded baseline description";
    await writeFile(join(candidate, ".fabdesk/board/kicad/index.json"), JSON.stringify(index));
    expect(await previousEditMeasurement(project, full)).toBeUndefined();
    const legacy = structuredClone(full);
    delete legacy.applied!.before_measurement_id;
    expect(await previousEditMeasurement(project, legacy)).toBeUndefined();
    const proof = await edit.runEdit({ ...args, mode: "proof", candidate });
    expect(proof.applied?.before_measurement_id).toBe(index[0].id);
    expect(await previousEditMeasurement(project, proof)).toMatchObject({
      record: full.proof!.record,
    });
    // A legacy receipt uses the first record's source hash only to obtain its id.
    // A later measurement of the same bytes must still count as candidate history.
    index.push({ ...index[0], id: "reverted", file: "reverted.json" }, { ...index[1], id: "next" });
    await writeFile(join(candidate, ".fabdesk/board/kicad/index.json"), JSON.stringify(index));
    const legacyNext = structuredClone(legacy);
    legacyNext.proof!.id = "next";
    expect(await previousEditMeasurement(project, legacyNext)).toMatchObject({
      record: join(candidate, "reverted.json"),
    });
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});
