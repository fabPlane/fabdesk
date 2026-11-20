import { expect, test } from "bun:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { onboard, runAcceptance, drcInputFromRaw } from "../src/index";
import { runEdit } from "../src/edit/pipeline";
import { BOARD, PRO, SHEET } from "./edit-fixture";
test("the pipeline cleans nothing and copies nothing by itself: KiCad-dangling copper stays in the candidate until the agent asks", async () => {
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
            unconnected_items: [], schematic_parity: [],
          };
          await writeFile(outFile, JSON.stringify(raw));
          return drcInputFromRaw(raw);
        },
      });
    const result = await runEdit({
      projectDir: dir,
      plan: { id: "clean-cleanup-old-cleanup-older", move: [{ ref: "C3", to: [50, 30, 90] }] },
      runners: {
        drc: async(d,p)=>{const r=await accept(d,p);return JSON.parse(await readFile(join(d,r.entry.file.replace(/\.json$/, ".drc.json")),"utf8"));},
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
    expect((result as any).cleanupCandidate).toBeUndefined();
    const { readdir } = await import("node:fs/promises");
    expect((await readdir(join(dir, ".fabdesk/board/edits"))).filter((n) => !n.startsWith("."))).toEqual([result.candidate!.dir.split("/").at(-1)!]);
    // Apply alone does not clean either.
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
            unconnected_items: [], schematic_parity: [],
          };
          await writeFile(outFile, JSON.stringify(raw));
          return drcInputFromRaw(raw);
        },
      });
    const applied = await runEdit({
      projectDir: dir,
      mode: "apply",
      plan: { id: "clean-apply", move: [{ ref: "C3", to: [50, 30, 90] }] },
      runners: { drc:async()=>({violations:[],unconnected_items:[],schematic_parity:[]}), accept: afterApply },
    });
    expect(await readFile(applied.candidate!.pcb, "utf8")).toContain("native-new");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
