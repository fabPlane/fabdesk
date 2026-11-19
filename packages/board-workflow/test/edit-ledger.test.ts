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
  const { editRoutingPairs } = await import("../src/edit/pairs");
  const { repairRoutingWidths } = await import("../src/edit/repair-width");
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
        pairs: [{ p: "P", n: "N" } as never],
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
    expect(await editRoutingPairs(copied)).toEqual(receipt.scope.pairs);
    expect(await repairRoutingWidths(copied)).toEqual({ P: 0.5 });
    await updateCandidateAllowances(copied, {
      id: "shared",
      allow_narrower: { nets: ["P"], reason: "step allowance" },
    });
    expect((await readEditLedger(join(moved, "candidate")))?.plan.allow_narrower?.reason).toBe(
      "step allowance",
    );
    expect(await repairRoutingWidths(join(moved, "workspace/s0"))).toEqual({ P: 0 });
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
