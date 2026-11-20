import {readSaveRuleContext} from "../save/provenance";
import type {Requirements} from "../requirements";
/** Edit preservation uses the proof's judge, including native dangling evidence when recorded. */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { findEditContext } from "../edit/context";
import { checkEditContract, type EditContractResult } from "../edit/contract";
import { boardDigest, type NativeDrc } from "../edit/native-cleanup";
import type { DrcRun } from "./scoring";

export async function scoreKeep(
  dir: string,
  pcb: string,
  text: string,
  run: DrcRun,
  requirements?:Requirements,
): Promise<EditContractResult | undefined> {
  const context = await findEditContext(join(dir, pcb), dirname(dir));
  if (!context) return undefined;
  const baseline = await readFile(join(context.dir, "before-native-drc.json"), "utf8").then(
    (t) => JSON.parse(t) as NativeDrc,
    (e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return undefined;
      throw e;
    },
  );
  const origin=await readFile(join(context.dir,"origin.json"),"utf8").then(JSON.parse,()=>null);
  const owner=origin?.project ? await readSaveRuleContext(origin.project) : undefined;
  return checkEditContract(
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
    requirements,
    owner,
  );
}

export async function readKeep(dir: string): Promise<EditContractResult | undefined> {
  return readFile(join(dir, ".lastmile", "keep.json"), "utf8").then(
    (t) => JSON.parse(t) as EditContractResult,
    (e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return undefined;
      throw e;
    },
  );
}
export const keepNets = (keep: EditContractResult | undefined, kinds: string[]) =>
  new Set(
    [...(keep?.violations ?? []),...(keep?.advice ?? [])]
      .filter((v) => kinds.includes(v.kind))
      .flatMap((v) => v.subject.split(" / ")),
  );
