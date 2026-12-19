import { test, expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { findEditContext } from "../src/edit/context";
const led = { plan: { id: "p" }, impact: {}, applied: { net_changes: [] } };
test("lookup stops at project, validates ledgers, and preserves subfolder baseline", async () => {
  const d = await mkdtemp(join(tmpdir(), "edit-context-"));
  try {
    const project = join(d, "project"),
      stage = join(project, ".fabdesk/stage"),
      pcb = join(stage, "hw/board.kicad_pcb");
    await mkdir(join(stage, "hw"), { recursive: true });
    await mkdir(join(stage, "before/hw"), { recursive: true });
    await writeFile(join(d, "edit.json"), "{broken");
    expect(await findEditContext(pcb, project)).toBeNull();
    await writeFile(join(project, "edit.json"), JSON.stringify(led));
    expect(await findEditContext(pcb, project)).toBeNull();
    await writeFile(join(stage, "edit.json"), "{broken");
    await expect(findEditContext(pcb, project)).rejects.toThrow("invalid edit ledger");
    await writeFile(join(stage, "edit.json"), JSON.stringify(led));
    await expect(findEditContext(pcb, project)).rejects.toThrow("missing before board");
    await writeFile(join(stage, "before/hw/board.kicad_pcb"), "baseline");
    expect(await findEditContext(pcb, project)).toEqual({
      dir: stage,
      ledger: expect.objectContaining(led),
      before: "baseline",
    });
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});
test("workspace creation carries the nested baseline under a renamed board", async () => {
  const { Bench } = await import("../src/lastmile/bench");
  const d = await mkdtemp(join(tmpdir(), "edit-context-bench-"));
  try {
    const stage = join(d, ".fabdesk/edit"),
      pcb = join(stage, "hw/board.kicad_pcb");
    await mkdir(join(stage, "before/hw"), { recursive: true });
    await mkdir(join(stage, "hw"), { recursive: true });
    await writeFile(join(d, "board.kicad_pcb"), "(kicad_pcb)");
    await writeFile(pcb, "(kicad_pcb)");
    await writeFile(join(stage, "before/hw/board.kicad_pcb"), "(kicad_pcb (generator baseline))");
    await writeFile(join(stage, "edit.json"), JSON.stringify(led));
    const ws = join(d, ".fabdesk/workspace");
    await Bench.create(
      ws,
      d,
      "renamed.kicad_pcb",
      {
        scorer: {
          score: async () => ({
            figures: { open: 0, drc: 0, a7: 0, a8: 0, pairsTodo: 0 },
            opens: [],
          }),
        },
        engine: {},
      } as any,
      {},
      pcb,
    );
    expect((await findEditContext(join(ws, "s0/renamed.kicad_pcb"), d))?.before).toBe("(kicad_pcb (generator baseline))");
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});
