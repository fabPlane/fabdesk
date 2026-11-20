import {isCleanupSibling,siblingPrefix} from "../edit/siblings";
/**
 * The bench's scorer: the acceptance rules applied to the folder's project file, then A1-A9 on a native DRC (refilled
 * zones) for one board folder, plus the open connections.
 */
import { cachedScore } from "./score-cache";
import { scopeNets } from "../edit/contract";
import { findEditContext } from "../edit/context";
import { basename, dirname } from "node:path";
import {tmpdir} from "node:os";
import { nativeCleanup, type NativeDrc } from "../edit/native-cleanup";
import { keepNets, scoreKeep } from "./keep";
import { createHash } from "node:crypto";
import { cp, mkdtemp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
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
  const model = JSON.stringify(["keep-v7-cleanup-once-advice-reconnect", req]);
  return {
    cacheKey: createHash("sha256").update(model).digest("hex"),
    async score(dir, pcb, o) {
      const origin=await readFile(join(dir,"origin.json"),"utf8").then(JSON.parse,()=>null);
      const owner=origin?.project ? await (await import("../save/provenance")).readSaveRuleContext(origin.project) : null;
      return cachedScore(dir, pcb, model+JSON.stringify(owner), o.parity, async () => {
        await mkdir(join(dir, ".lastmile"), { recursive: true });
        const board = join(dir, pcb);
        // the toolkit's bench scored after apply_netclasses (score_dir, validate): DRC reads the project's classes and rules
        const scratch=await mkdtemp(join(tmpdir(),"bench-measure-"));
        await cp(dir,scratch,{recursive:true,filter:src=>![".lastmile",".git"].includes(basename(src))});
        let run:DrcRun;
        try {
        await applyProjectRules(scratch, pcb, req);
        run = await drc({board:join(scratch,pcb),parity:o.parity,outFile:join(dir,".lastmile","drc.json"),...(o.signal ? {signal:o.signal} : {})});
        } finally {await rm(scratch,{recursive:true,force:true});}
        let text = await readFile(board, "utf8");
        const context = await findEditContext(board, dirname(dir));
        const baseline = context
          ? await readFile(join(context.dir, "before-native-drc.json"), "utf8").then(
              (t) => JSON.parse(t) as NativeDrc,
              () => null,
            )
          : null;
        let cleanupCandidate:string|undefined;
        if (context && baseline && !await isCleanupSibling(dir)) {
          const native=(r:DrcRun):NativeDrc=>r.nativeEvidence ?? {violations:r.violations.map(v=>({...v,type:v.rule})),unconnected_items:r.unconnected};
          let measured=run;
          const cleaned=await nativeCleanup(context.before,text,new Set(context.ledger.scope?.nets ?? []),baseline,async candidate=>{
            if(candidate===text && !cleanupCandidate) return native(run);
            if(!cleanupCandidate) {
              cleanupCandidate=await mkdtemp(join(tmpdir(),"cleanup-measure-"));
              await cp(dir,cleanupCandidate,{recursive:true,filter:src=>basename(src)!==".lastmile"});
            }
            const target=join(cleanupCandidate,pcb);
            await writeFile(target,candidate);
            measured=await drc({board:target,parity:o.parity,outFile:join(cleanupCandidate,"cleanup.drc.json"),...(o.signal ? {signal:o.signal} : {})});
            return native(measured);
          });
          if(cleanupCandidate) {
            const measuredDir=cleanupCandidate;
            cleanupCandidate=undefined;
            try {
              if(cleaned.text !== text) {
                cleanupCandidate=await mkdtemp(siblingPrefix(dir,"cleanup"));
                await cp(measuredDir,cleanupCandidate,{recursive:true});
              }
            } finally {await rm(measuredDir,{recursive:true,force:true});}
          }
          if(cleanupCandidate) {
            await writeFile(join(cleanupCandidate,pcb),cleaned.text);
            await writeFile(join(cleanupCandidate,"cleanup.json"),JSON.stringify({source:dir,removed:cleaned.removed,evidence:cleaned.evidence}));
            await writeFile(join(cleanupCandidate,"acceptance.json"),JSON.stringify(checkAcceptance(parseBoard(cleaned.text),req,{violations:measured.violations,unconnected:measured.unconnected.length,parity:measured.parity})));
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
          ...(cleanupCandidate ? {cleanupCandidate, cleanupScore:await this.score(cleanupCandidate,pcb,o)} : {}),
          figures: {
            ...figuresOf(acc, opens, nets),
            ...(keep && context
              ? { keep, keepContext: { candidate: dir, planId: context.ledger.plan.id, scopeNets: scopeNets(context.ledger) } }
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
          for (const v of [...(keep?.violations ?? []),...(keep?.advice ?? [])])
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
