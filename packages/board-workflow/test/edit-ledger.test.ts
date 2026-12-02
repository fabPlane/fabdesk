import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { copyBoardFolder } from "../src/lastmile/bench";

test("board copies share an explicit receipt reference with no symlinks or duplicate ledger", async () => {
  const dir = await mkdtemp(join(tmpdir(), "edit-ledger-"));
  try {
    const candidate = join(dir, "candidate"),
      first = join(dir, "workspace/s0"),
      second = join(dir, "workspace/t1/finish");
    await mkdir(candidate);
    await writeFile(join(candidate, "edit.json"), JSON.stringify({ plan: { id: "source" } }));
    await writeFile(join(candidate, "board.kicad_pcb"), "(kicad_pcb)");
    await copyBoardFolder(candidate, first);
    await copyBoardFolder(first, second);
    for (const copy of [first, second]) {
      const entries = await readdir(copy, { withFileTypes: true });
      expect(entries.some((e) => e.isSymbolicLink())).toBe(false);
      expect(entries.some((e) => e.name === "edit.json")).toBe(false);
      expect(
        JSON.parse(await readFile(join(copy, "edit-ledger.json"), "utf8")).ledger,
      ).toBeTruthy();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("every edit reader and atomic allowance writer follows rebased references after project relocation", async () => {
  const { rename } = await import("node:fs/promises");
  const { editLedgerFile, readEditLedger } = await import("../src/edit/ledger");
  const { findEditContext } = await import("../src/edit/context");
  const { readRoutingKeep, adaptRoutingKeep } = await import("../src/edit/routing-keep");
  const req = { acceptance: { net_classes: { classes: {} } } } as never;
  const { updateCandidateAllowances } = await import("../src/edit/allowances");
  const root = await mkdtemp(join(tmpdir(), "edit-ledger-move-"));
  try {
    const project = join(root, "project"),
      candidate = join(project, "candidate"),
      step = join(project, "workspace/s0"),
      next = join(project, "workspace/t1/finish");
    const receipt = {
      plan: { id: "shared" },
      impact: { board: "board.kicad_pcb" } as never,
      applied: { swaps: [], adds: [], net_changes: [] } as never,
      scope: {
        version: 1 as const,
        nets: ["P", "N"],
        repair_widths: { P: { width: 0.5, minimum: 0.2 } },
        pairs: [{ p: "P", n: "N", w: 0, gap: 0, layers: [] } as never],
      },
    };
    await mkdir(join(candidate, "before"), { recursive: true });
    await writeFile(join(candidate, "edit.json"), JSON.stringify(receipt));
    await writeFile(join(candidate, "board.kicad_pcb"), "(kicad_pcb)");
    await writeFile(join(candidate, "before/board.kicad_pcb"), "(kicad_pcb)");
    await copyBoardFolder(candidate, step);
    await copyBoardFolder(step, next);
    const moved = join(root, "moved");
    await rename(project, moved);
    const copied = join(moved, "workspace/t1/finish"),
      canonical = join(moved, "candidate/edit.json");
    expect(await editLedgerFile(copied)).toBe(canonical);
    expect(await readEditLedger(copied)).toEqual(receipt);
    expect((await findEditContext(join(copied, "board.kicad_pcb"), moved))?.ledger).toEqual(
      receipt,
    );
    expect(
      adaptRoutingKeep(await readRoutingKeep(copied, "board.kicad_pcb"), "krt", req).pairs,
    ).toEqual(receipt.scope.pairs);
    expect(
      adaptRoutingKeep(await readRoutingKeep(copied, "board.kicad_pcb"), "krt", req).perNet,
    ).toEqual([{ net: "P", widthMm: 0.5 }]);
    await updateCandidateAllowances(copied, {
      id: "shared",
      allow_narrower: { nets: ["P"], reason: "step allowance" },
    });
    expect((await readEditLedger(join(moved, "candidate")))?.plan.allow_narrower?.reason).toBe(
      "step allowance",
    );
    expect(
      adaptRoutingKeep(
        await readRoutingKeep(join(moved, "workspace/s0"), "board.kicad_pcb"),
        "krt",
        req,
      ).perNet,
    ).toEqual([{ net: "P", widthMm: 0 }]);
    await updateCandidateAllowances(join(moved, "candidate"), {
      id: "shared",
      allow_narrower: { nets: ["P"], reason: "canonical allowance" },
    });
    expect((await readEditLedger(copied))?.plan.allow_narrower?.reason).toBe("canonical allowance");
    expect(
      (await readdir(moved, { recursive: true, withFileTypes: true })).some((e) =>
        e.isSymbolicLink(),
      ),
    ).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a broken explicit reference never falls back to a copied or plain ledger", async () => {
  const { editLedgerFile, readEditLedger } = await import("../src/edit/ledger");
  const dir = await mkdtemp(join(tmpdir(), "edit-ledger-broken-"));
  try {
    expect(await editLedgerFile(dir)).toBeNull();
    await writeFile(join(dir, "edit.json"), JSON.stringify({ plan: { id: "stale" } }));
    for (const ref of [
      { ledger: "../missing/edit.json" },
      { ledger: join(dir, "edit.json") },
      { ledger: 42 },
      {},
    ]) {
      await writeFile(join(dir, "edit-ledger.json"), JSON.stringify(ref));
      await expect(readEditLedger(dir)).rejects.toThrow("invalid edit ledger reference");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("routing and native pair overlays hydrate portable legacy receipts with owner-first layers", async () => {
  const { readRoutingKeep, adaptRoutingKeep } = await import("../src/edit/routing-keep");
  const dir = await mkdtemp(join(tmpdir(), "adapter-ledger-"));
  try {
    const src = join(dir, "candidate"),
      dst = join(dir, "step");
    await mkdir(join(src, "before"), { recursive: true });
    const board =
      '(kicad_pcb (layers (0 "F.Cu" signal) (2 "B.Cu" signal)) (footprint "x" (property "Reference" "J1") (layer "B.Cu") (at 0 0) (pad "1" smd rect (at 0 0) (size .5 .5) (layers "B.Cu") (net "P"))))';
    await writeFile(join(src, "board.kicad_pcb"), board);
    await writeFile(
      join(src, "before/board.kicad_pcb"),
      '(kicad_pcb (segment (start 0 0) (end 2 0) (width .2) (layer "F.Cu") (net "P")))',
    );
    await writeFile(
      join(src, "edit.json"),
      JSON.stringify({
        plan: { id: "source" },
        scope: {
          nets: ["P", "N"],
          pairs: [{ p: "P", n: "N", class: "edit_pair_0", rule_class: "USB", w: 0.2, gap: 0.15 }],
        },
      }),
    );
    await copyBoardFolder(src, dst);
    const req = {
      acceptance: {
        stack_policy: { copper_layers: ["F.Cu", "B.Cu"] },
        net_classes: { classes: { USB: { pairs: [["P", "N"]], layers: ["F.Cu", "B.Cu"] } } },
      },
    } as never;
    const keep = await readRoutingKeep(dst, "board.kicad_pcb");
    for (const mode of ["native", "krt"]) {
      const a = adaptRoutingKeep(keep, mode, req);
      expect(a.pairs[0]?.layers).toEqual(["F.Cu"]);
      expect(a.req.acceptance.net_classes.classes.edit_pair_0?.layers).toEqual(["F.Cu", "B.Cu"]);
    }
    const strict = adaptRoutingKeep(keep, "native", req).req;
    strict.acceptance.net_classes.classes.USB!.layers = ["F.Cu"];
    expect(() => adaptRoutingKeep(keep, "native", strict)).not.toThrow();
    expect(adaptRoutingKeep(keep, "native", strict).req.acceptance.net_classes.classes.edit_pair_0?.layers).toEqual(["F.Cu"]);
    expect(() => adaptRoutingKeep(keep, "krt", strict)).toThrow("outside its layer policy");
    await writeFile(
      join(dst, "edit-ledger.json"),
      JSON.stringify({ ledger: "../missing/edit.json" }),
    );
    await expect(readRoutingKeep(dst, "board.kicad_pcb")).rejects.toThrow(
      "invalid edit ledger reference",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
