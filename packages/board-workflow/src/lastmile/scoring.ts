/**
 * The bench's scorer: the acceptance rules applied to the folder's project file, then A1-A9 on a native DRC (refilled
 * zones) for one board folder, plus the open connections.
 */
import { cachedScore } from "./score-cache";
import { findEditContext } from "../edit/context";
import { dirname } from "node:path";
import { nativeCleanup, type NativeDrc } from "../edit/native-cleanup";
import { keepNets, scoreKeep } from "./keep";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkAcceptance, type DrcInput } from "../accept";
import { parseBoard } from "../board";
import type { Requirements } from "../requirements";
import { applyProjectRules } from "../rules";
import type { Scored, Scorer } from "./bench";
import { boardNets, figuresOf, type OpenItem } from "./gate";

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

export function createScorer(req: Requirements, drc: DrcFn): Scorer {
  const nets = boardNets(req);
  // Refresh saved scores once so existing edit workspaces gain compact-reply metadata.
  const model = JSON.stringify(["keep-v4", req]);
  return {
    cacheKey: createHash("sha256").update(model).digest("hex"),
    async score(dir, pcb, o) {
      return cachedScore(dir, pcb, model, o.parity, async () => {
        await mkdir(join(dir, ".lastmile"), { recursive: true });
        const board = join(dir, pcb);
        // the toolkit's bench scored after apply_netclasses (score_dir, validate): DRC reads the project's classes and rules
        await applyProjectRules(dir, pcb, req);
        let run = await drc({
          board,
          parity: o.parity,
          outFile: join(dir, ".lastmile", "drc.json"),
          ...(o.signal ? { signal: o.signal } : {}),
        });
        let text = await readFile(board, "utf8");
        const context = await findEditContext(board, dirname(dir));
        const baseline = context
          ? await readFile(join(context.dir, "before-native-drc.json"), "utf8").then(
              (t) => JSON.parse(t) as NativeDrc,
              () => null,
            )
          : null;
        if (context && baseline) {
          const initial = text;
          const native = (r: DrcRun): NativeDrc =>
            r.nativeEvidence ?? {
              violations: r.violations.map((v) => ({ ...v, type: v.rule })),
              unconnected_items: r.unconnected,
            };
          let lastText = text,
            lastRun = run;
          try {
            const cleaned = await nativeCleanup(
              context.before,
              text,
              new Set(context.ledger.scope?.nets ?? []),
              baseline,
              async (candidate) => {
                if (candidate !== lastText) {
                  await writeFile(board, candidate);
                  lastRun = await drc({
                    board,
                    parity: o.parity,
                    outFile: join(dir, ".lastmile", "cleanup.drc.json"),
                    ...(o.signal ? { signal: o.signal } : {}),
                  });
                  lastText = candidate;
                }
                return native(lastRun);
              },
            );
            text = cleaned.text;
            await writeFile(board, text);
            run =
              text === lastText
                ? lastRun
                : await drc({
                    board,
                    parity: o.parity,
                    outFile: join(dir, ".lastmile", "drc.json"),
                    ...(o.signal ? { signal: o.signal } : {}),
                  });
          } catch (e) {
            await writeFile(board, initial);
            throw e;
          }
        }
        const keep = await scoreKeep(dir, pcb, text, run, req);
        if (keep)
          await writeFile(
            join(dir, ".lastmile", "keep.json"),
            JSON.stringify(keep, null, 1) + "\n",
          );
        const acc = checkAcceptance(
          parseBoard(text),
          req,
          { violations: run.violations, unconnected: run.unconnected.length, parity: run.parity },
          { parityChecked: o.parity, boardPath: board },
        );
        const opens = opensOf(run.unconnected);
        // kept beside the DRC report: later steps of a chain (repair rips, @pairs-todo) read what this board fails
        await writeFile(
          join(dir, ".lastmile", "acceptance.json"),
          JSON.stringify(acc, null, 1) + "\n",
        );
        await writeFile(join(dir, ".lastmile", "drc-run.json"), JSON.stringify(run) + "\n");
        const a8 = acc.results.A8_pairs;
        const sc: Scored = {
          figures: {
            ...figuresOf(acc, opens, nets),
            ...(keep && context
              ? { keep, keepContext: { candidate: dir, planId: context.ledger.plan.id } }
              : {}),
          },
          opens,
          summary: Object.fromEntries(Object.entries(acc.summary)),
          pairsOverSkewLimit:
            typeof a8["pairs_over_skew_limit"] === "number" ? a8["pairs_over_skew_limit"] : null,
          parityChecked: o.parity,
          a8: {
            toReroute: [...((a8["pairs_to_reroute"] ?? []) as Array<[string, string]>)],
            failing: Object.keys((a8["detail"] ?? {}) as object),
          },
        };
        const preserved = keepNets(keep, ["pair", "pair_baseline"]);
        if (preserved.size) {
          sc.a8.failing = [...new Set([...sc.a8.failing, ...preserved])];
          for (const v of keep?.violations ?? [])
            if (["pair", "pair_baseline"].includes(v.kind)) {
              const ns = v.subject.split(" / ");
              if (
                ns.length === 2 &&
                !sc.a8.toReroute.some((p) => p.includes(ns[0]!) && p.includes(ns[1]!))
              )
                sc.a8.toReroute.push([ns[0]!, ns[1]!]);
            }
        }
        return sc;
      });
    },
  };
}
