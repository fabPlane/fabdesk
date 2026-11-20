/** Legacy keep records remain readable; new results are edit measurements. */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { findEditContext } from "../edit/context";
import { measureEdit, type EditMeasurements } from "../edit/measurements";
import { boardDigest, type NativeDrc } from "../edit/native-cleanup";
import type { DrcRun } from "./scoring";

export async function scoreKeep(
  dir: string,
  pcb: string,
  text: string,
  run: DrcRun,
): Promise<EditMeasurements | undefined> {
  const context = await findEditContext(join(dir, pcb), dirname(dir));
  if (!context) return undefined;
  const baseline = await readFile(join(context.dir, "before-native-drc.json"), "utf8").then(
    (t) => JSON.parse(t) as NativeDrc,
    (e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return undefined;
      throw e;
    },
  );
  return measureEdit(
    context.before,
    text,
    context.ledger,
    baseline
      ? {
          before: baseline,
          after: run.nativeEvidence ?? { violations: run.violations.map(v => ({ ...v, type: v.rule })), unconnected_items: run.unconnected },
          board_sha256: boardDigest(text),
        }
      : undefined,
  );
}

export async function readKeep(dir: string): Promise<EditMeasurements | undefined> {
  return readFile(join(dir, ".lastmile", "keep.json"), "utf8").then(
    (t) => JSON.parse(t) as EditMeasurements,
    (e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return undefined;
      throw e;
    },
  );
}
export const keepNets = (keep: EditMeasurements | undefined, kinds: string[]) =>
  new Set(
    [...(keep?.violations ?? []),...(keep?.advice ?? [])]
      .filter((v) => kinds.includes(v.kind))
      .flatMap((v) => v.subject.split(" / ")),
  );
