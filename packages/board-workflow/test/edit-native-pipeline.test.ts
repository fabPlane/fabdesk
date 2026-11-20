import { expect, test } from "bun:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { onboard, runAcceptance, drcInputFromRaw } from "../src/index";
import { runEdit } from "../src/edit/pipeline";
import { BOARD, PRO, SHEET } from "./edit-fixture";
test("pipeline cleans native leftovers after apply; after repair the selected candidate is kept and a measured cleanup copy is offered", async () => {
  const dir = await mkdtemp(join(tmpdir(), "native-pipeline-"));
  const fresh =
    '(segment (start 80 80) (end 180 80) (width .8) (layer "F.Cu") (net "VIN") (uuid "native-new"))';
  try {
    await writeFile(join(dir, "board.kicad_pcb"), BOARD);
    await writeFile(join(dir, "board.kicad_pro"), PRO);
    await writeFile(join(dir, "board.kicad_sch"), SHEET);
    await onboard(dir, { name: "test" });
    const accept = (d: string, pcb: string) =>
      runAcceptance(d, {
        pcb,
        drc: async ({ board, outFile }) => {
          const text = await readFile(board, "utf8");
          const raw = {
            violations: text.includes("native-new")
              ? [{ type: "track_dangling", severity: "warning", items: [{ uuid: "native-new", description:"Track [VIN]" }] }]
              : [],
            unconnected_items: [],
          };
          await writeFile(outFile, JSON.stringify(raw));
          return drcInputFromRaw(raw);
        },
      });
    const result = await runEdit({
      projectDir: dir,
      plan: { id: "clean-cleanup-old-cleanup-older", move: [{ ref: "C3", to: [50, 30, 90] }] },
      runners: {
        accept,
        repair: async ({ pcb }) => {
          await writeFile(pcb, (await readFile(pcb, "utf8")).replace(/\)\s*$/, fresh + ")"));
          return null;
        },
      },
    });
    expect(result.stage).toBe("proof");
    expect(result.proof?.pass).toBe(true);
    expect(await readFile(result.candidate!.pcb, "utf8")).toContain("native-new");
    expect(result.cleanupCandidate).toBeDefined();
    expect(await readFile(join(result.cleanupCandidate!,"board.kicad_pcb"),"utf8")).not.toContain("native-new");
    expect(result.proof?.contract.violations.filter(v=>v.kind==="leftover")).toEqual([]);
    expect(result.proof?.contract.advice?.some(v=>v.kind==="leftover")).toBe(true);
    expect(result.proof?.contract.cleanup).toMatchObject({opens_before:0,opens_after:0,route_ends_removed:0});
    expect(result.cleanupCandidate!.split("/").at(-1)!.match(/-cleanup-/g)).toHaveLength(1);
    const repeated=await runEdit({projectDir:dir,mode:"proof",candidate:result.cleanupCandidate!,plan:{id:"clean-cleanup-old-cleanup-older"},runners:{accept}});
    expect(repeated.proof?.pass).toBe(true);
    expect(repeated.cleanupCandidate).toBeUndefined();
    expect(repeated.candidate!.dir).toBe(result.cleanupCandidate!);
    // Apply-only also runs native cleanup. Re-netting changes scope; use a scorer that reports an existing scoped item dangling only after the move.
    const original = await readFile(join(dir, "board.kicad_pcb"), "utf8");
    const tagged = original.replace(/\)\s*$/, fresh + ")");
    await writeFile(join(dir, "board.kicad_pcb"), tagged);
    const afterApply = (d: string, pcb: string) =>
      runAcceptance(d, {
        pcb,
        drc: async ({ board, outFile }) => {
          const text = await readFile(board, "utf8");
          const moved = text.includes("(translate 50.0000 30.0000)");
          const raw = {
            violations:
              moved && text.includes("native-new")
                ? [{ type: "track_dangling", severity: "warning", items: [{ uuid: "native-new", description:"Track [VIN]" }] }]
                : [],
            unconnected_items: [],
          };
          await writeFile(outFile, JSON.stringify(raw));
          return drcInputFromRaw(raw);
        },
      });
    const applied = await runEdit({
      projectDir: dir,
      mode: "apply",
      plan: { id: "clean-apply", move: [{ ref: "C3", to: [50, 30, 90] }] },
      runners: { accept: afterApply },
    });
    expect(await readFile(applied.candidate!.pcb, "utf8")).not.toContain("native-new");
    const finalLedger = JSON.parse(await readFile(join(applied.candidate!.dir, "edit.json"), "utf8"));
    expect(finalLedger.scope.repair_widths.VIN.width).toBe(.8);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
