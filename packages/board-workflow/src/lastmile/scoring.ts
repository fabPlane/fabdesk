import {projectPairFigures} from "./pair-facts";
import type {OperationOverrides} from "../project-inputs";
import { operationScore } from "../operation-score";
import { readOperationInputs } from "../project-inputs";
/**
 * The bench scorer measures native KiCad DRC with refilled zones and per-net copper.
 */
import { cachedScore } from "./score-cache";
import { findEditContext } from "../edit/context";
import { basename, dirname } from "node:path";
import { tmpdir } from "node:os";
import { type NativeDrc } from "../edit/native-cleanup";
import { createHash } from "node:crypto";
import { cp, mkdtemp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type DrcInput } from "../accept";
import type { OperationInputs } from "../operation-input-types";
import { applyProjectRules } from "../rules";
import type { Scored, Scorer } from "./bench";
import { type OpenItem } from "./gate";

export interface DrcRun {
  /** Optional native connectivity evidence, separate from the project-severity A1–A9 result. */
  nativeEvidence?: import("../edit/native-cleanup").NativeDrc;
  violations: Array<
    DrcInput["violations"][number] & {
      items?: Array<{ description: string; uuid?: string; pos?: { x: number; y: number } }>;
    }
  >;
  unconnected: Array<{
    items: Array<{ description: string; uuid?: string; pos?: { x: number; y: number } }>;
  }>;
  parity: number;
}

export type DrcFn = (o: {
  board: string;
  parity: boolean;
  outFile: string;
  signal?: AbortSignal;
}) => Promise<DrcRun>;

/** Net and ends of each unconnected item: the net is the first `[NAME]` of the first item's description. */
export function opensOf(unconnected: DrcRun["unconnected"]): OpenItem[] {
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const out: OpenItem[] = [];
  for (const u of unconnected) {
    const [a, b] = u.items;
    if (!a || !b) continue;
    const net = /\[([^\]]*)\]/.exec(a.description)?.[1] ?? "?";
    out.push({
      net,
      a: [r2(a.pos?.x ?? 0), r2(a.pos?.y ?? 0)],
      b: [r2(b.pos?.x ?? 0), r2(b.pos?.y ?? 0)],
    });
  }
  return out;
}

export function createScorer(req: OperationInputs, drc: DrcFn, overrides: OperationOverrides = {}): Scorer {
  // Refresh saved scores once so existing edit workspaces gain compact-reply metadata.
  const model = JSON.stringify(["native-operation-total-track-v3", overrides]);
  return {
    cacheKey: createHash("sha256").update(model).digest("hex"),
    async score(dir, pcb, o) {
      return cachedScore(dir, pcb, model, o.parity, async () => {
        await mkdir(join(dir, ".lastmile"), { recursive: true });
        const board = join(dir, pcb);
        // the toolkit's bench scored after apply_netclasses (score_dir, validate): DRC reads the project's classes and rules
        const scratch = await mkdtemp(join(tmpdir(), "bench-measure-"));
        await cp(dir, scratch, {
          recursive: true,
          filter: (src) => ![".lastmile", ".git"].includes(basename(src)),
        });
        let run: DrcRun;
        try {
          await applyProjectRules(scratch, pcb, req);
          run = await drc({
            board: join(scratch, pcb),
            parity: o.parity,
            outFile: join(dir, ".lastmile", "drc.json"),
            ...(o.signal ? { signal: o.signal } : {}),
          });
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
        let text = await readFile(board, "utf8");
        const context = await findEditContext(board, dirname(dir));
        const baseline = context
          ? await readFile(join(context.dir, "before-native-drc.json"), "utf8").then(
              (t) => JSON.parse(t) as NativeDrc,
              () => null,
            )
          : null;
        const inputs = await readOperationInputs(dir, pcb, overrides);
        const acc = operationScore(
          text,
          inputs,
          {
            violations: run.violations,
            unconnected: run.unconnected.length,
            parity: run.parity,
          },
          opensOf(run.unconnected).map((o) => o.net),
        );
        const signatures = new Set(
          (baseline?.violations ?? []).map((v) => JSON.stringify([v.type, v.description, v.items])),
        );
        const findings = run.violations.map((v) => ({
          ...v,
          present_before: baseline
            ? signatures.has(JSON.stringify([v.rule, v.description, v.items]))
            : null,
        }));
        const priorOpens = new Set(
          (baseline?.unconnected_items ?? []).map((u) => JSON.stringify(u.items)),
        );
        const unconnected_findings = run.unconnected.map((u) => ({
          ...u,
          present_before: baseline ? priorOpens.has(JSON.stringify(u.items)) : null,
        }));
        Object.assign(acc, { findings, unconnected_findings });
        const opens = opensOf(run.unconnected);
        // kept beside the DRC report: later steps of a chain (repair rips, @pairs-todo) read what this board fails
        await writeFile(
          join(dir, ".lastmile", "acceptance.json"),
          JSON.stringify(acc, null, 1) + "\n",
        );
        await writeFile(join(dir, ".lastmile", "drc-run.json"), JSON.stringify(run) + "\n");
        const a8 = acc.results.A8_pairs;
        const pairs = await projectPairFigures(dir, pcb, text, overrides, req);
        const sc: Scored = {
          figures: {
            open: run.unconnected.length,
            drc: acc.results.A2_drc.errors,
            a7: 0,
            a7_mm: 0,
            a8: 0,
            pairs_todo: 0,
            pairs,
          },
          opens,
          summary: {},
          pairsOverSkewLimit: Object.values(pairs).filter(p => p.limit_mm !== null && p.difference_mm !== null && p.difference_mm > p.limit_mm).length,
          parityChecked: o.parity,
          parityCount: run.parity,
          a8: {
            toReroute: [...((a8["pairs_to_reroute"] ?? []) as Array<[string, string]>)],
            failing: Object.keys((a8["detail"] ?? {}) as object),
          },
        };
        return sc;
      });
    },
  };
}
