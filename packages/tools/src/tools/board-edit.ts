/**
 * Shared ECO execution runners (`editRunners`, `runEditOutOfCore`) used by v2 `board_eco`,
 * plus factual reply formatting (`describeEdit`) retained for existing edit-reply tests.
 */
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { edit } from "@fabdesk/board-workflow";
import { repairReply } from "../repair-reply";
import { ToolError, type ToolContext } from "../registry";
import { editMemGiB, governor } from "../resources";
import { ChildTaskError, type EditChildInput } from "../child-tasks";
import type { KicadCli } from "../services";
import { runLiveDrc } from "./common";
import { krtRetry, KRT_SETTINGS } from "../connect-retry";
import { repairEditCandidate } from "./board-lastmile-actions";

type EditMode = edit.EditMode;
type EditRunResult = edit.EditRunResult;
type EditRunners = edit.EditRunners;
const { runEdit } = edit;

/** The one call that saves this candidate into the project (history keeps the previous board). */
function saveLine(r: EditRunResult): string {
  if (!r.candidate) return "Nothing to save: no candidate.";
  return "Save: board_edit " + JSON.stringify({ mode: "proof", candidate: r.candidate.dir, plan: { id: r.planId }, adopt: true });
}

export function describeEdit(
  r: EditRunResult,
  adopted: string | null,
  setUpNow = false,
  _plan?: unknown,
  nextText?: string,
  pairNets: string[] = [],
): string {
  const lines: string[] = [];
  if (r.stage === "impact") {
    const headline = r.verdict
      .replace(/^PASS impact$/, "Edit preview")
      .replace(/^FAIL refs not on board:/, "Refs not on board:");
    lines.push(headline, ...r.impactLines.filter((l) => l !== r.verdict && l !== headline));
    const nothing = setUpNow ? "The plan wrote nothing to the design" : "Nothing was written to the design";
    if (r.mode !== "impact" || r.stop)
      lines.push(r.stop ? "The operation could not run under the requested parameters." : `${nothing}.`);
    else lines.push(`${nothing} (mode impact).`);
    lines.push(
      "Next steps",
      r.stop || !r.verdict.startsWith("PASS")
        ? "Resolve the reported operation issues, then rerun mode impact."
        : nextText ?? "Run board_eco with apply=true.",
    );
    return lines.join("\n");
  }
  lines.push(
    `Plan ${r.planId}: ${r.impact.verdict.replace(/^PASS impact$/, "Edit preview").replace(/^FAIL refs not on board:/, "Refs not on board:")}`,
  );
  for (const l of r.impactLines.filter((x) =>
    /^(part|net|move|locked|near|displace|copper|REVIEW|[FB]\.CrtYd|estimated footprint bounding box)/.test(x),
  ))
    lines.push(l);
  if (r.candidate)
    lines.push(`Candidate: ${r.candidate.dir} (board ${relative(r.candidate.dir, r.candidate.pcb)}, origin.json beside it)`);
  if (r.stage === "apply" && (!r.candidate || !r.verdict.startsWith("PASS"))) {
    lines.push(r.verdict);
    if (r.candidate) lines.push(adopted ?? saveLine(r));
    return lines.join("\n");
  }
  const ap = r.applied;
  if (ap) {
    const bits = [
      ap.footprints ? `removed ${ap.footprints} footprint(s), ${ap.symbols} symbol(s)` : "",
      ap.moves
        ? `moved ${ap.moves.moved.length}, moved with footprint ${ap.moves.carried.length}, near ${ap.moves.near.length}, displaced ${ap.moves.displaced.length}`
        : "",
      ap.swaps.length ? `swapped ${ap.swaps.length} footprint(s)` : "",
      ap.adds.length ? `added ${ap.adds.map((a) => a.ref).join(", ")}` : "",
      ap.net_changes.length
        ? `re-netted ${ap.net_changes.map((c) => `${c.pin} ${c.from} -> ${c.to}`).join(", ")}`
        : "",
      ap.copper
        ? `copper: ${ap.copper.added_vias} via(s) added, ${ap.copper.removed.explicit} named item(s), ${ap.copper.removed.single_layer_vias} one-layer via(s) and ${ap.copper.removed.leaf_tracks} leaf piece(s) removed on ${ap.copper.nets.join(", ") || "no nets"}`
        : "",
      ap.hole ? `hole ${ap.hole.ref} -> ${ap.hole.size_mm.join(" x ")} mm (library ${ap.hole.library_file})` : "",
      ap.stack
        ? `stack: dielectrics ${Object.keys(ap.stack.dielectrics).length}, vias removed ${ap.stack.removed_vias.length}${ap.stack.copper_source ? `, board from ${ap.stack.copper_source}` : ""}`
        : "",
    ].filter(Boolean);
    lines.push(`Applied: ${bits.join("; ") || "field/value changes only"}.`);
    for (const ad of ap.adds) {
      const l = ad.link;
      if (!l) continue;
      lines.push(
        "skipped" in l
          ? `Direct track ${l.from} -> ${l.to}: none (${l.skipped}); the repair routes it if it is open.`
          : `Direct track ${l.from} -> ${l.to}: ${l.mm} mm on ${l.layer} at ${l.width} mm${l.placed ? `, after moving ${ad.ref} to [${l.placed.join(", ")}] so it fits: the nearest pose (rings 1.2-3 mm round the pad, 4 rotations) that places and links${l.nearer_blocked_by?.length ? `; nearer poses are blocked by ${l.nearer_blocked_by.join(", ")}` : ""}` : ""}.`,
      );
    }
  }
  if (r.repair) {
    const nets = r.repair.routeAgain.length;
    lines.push(
      r.repair.available
        ? `Repair (route stage): ${r.repair.note ?? "nothing to do"}.`
        : nets
          ? `Repair: no route stage ran. ${nets} net(s) lost copper and must be routed again in the candidate: ${r.repair.routeAgain.join(", ")}.`
          : "Repair: nothing opened.",
    );
  }
  if (r.stage === "apply") {
    const attempts = r.repair?.attempts ?? [];
    const krt = attempts.filter((a) => a.engines?.includes("krt") || /^KRT:/.test(a.message ?? ""));
    if (krt.length) lines.push(KRT_SETTINGS);
    lines.push(...repairReply(attempts));
    const failed = krt.findLast((a) => (a.open ?? 0) > 0 || /failed|error/i.test(a.message ?? ""));
    const net = r.opens?.[0]?.net ?? r.repair?.routeAgain[0];
    if (failed && net && r.candidate)
      lines.push(
        `Retry board_edit: ${JSON.stringify(krtRetry({ net, ...(pairNets.includes(net) || r.diff?.pair_lengths?.some((p) => p.pair.includes(net)) ? { paired: true } : {}) }, failed.message ?? "", r.candidate.dir, r.planId))}`,
      );
    if (r.diff) lines.push(...edit.changeFacts(r.diff));
    lines.push(
      `Not proven yet.\nNext steps\n${nextText ?? "Verify this candidate with board_check."}\nFull detail: ${join(r.candidate!.dir, "edit.json")}`,
    );
    return lines.join("\n");
  }
  const proofLines = [
    ...(r.repair?.note ? [`Repair: ${r.repair.note}`] : []),
    r.verdict,
    ...(r.proof?.record ? [`KiCad record: ${r.proof.record}`] : []),
    adopted ?? (/^Save: board_edit /m.test(r.verdict) ? null : saveLine(r)),
  ].filter((l): l is string => l !== null);
  return proofLines.join("\n");
}

/** The runners the edit pipeline needs: native KiCad DRC, and the last-mile `finish` step to repair cut nets. */
export function editRunners(c: ToolContext, cli: KicadCli): EditRunners {
  return {
    progress: (p, note) => c.progress(p, note),
    drc: async (dir, pcb) => {
      const outFile = join(dir, "edit-native-drc.json");
      await runLiveDrc(c, cli, {
        board: join(dir, pcb),
        outFile,
        parity: true,
        refill: true,
        signal: c.signal,
      });
      return JSON.parse(await readFile(outFile, "utf8"));
    },
    repair: (r) => repairEditCandidate(c, r),
  };
}

const TOOL_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_args",
  "not_found",
  "precondition",
  "cancelled",
  "unavailable",
  "internal",
]);

/**
 * Runs heavy ECO compute (`impact`, `apply`, `proof`) in a child process when the host provides
 * `services.runChild`, keeping repair orchestration between `apply` and `proof`.
 */
export async function runEditOutOfCore(
  c: ToolContext,
  o: { projectDir: string; plan: unknown; mode: EditMode; pcb?: string; candidate?: string; skipRepair?: boolean },
  cli: KicadCli | null,
  beforeProof?: (candidate: NonNullable<EditRunResult["candidate"]>) => Promise<void>,
): Promise<EditRunResult> {
  const run = c.services.runChild;
  const compute = async (
    mode: "impact" | "apply" | "proof",
    candidate?: string,
    afterRepair = false,
  ): Promise<EditRunResult> => {
    const input: EditChildInput = {
      projectDir: o.projectDir,
      plan: o.plan,
      mode,
      ...(o.pcb ? { pcb: o.pcb } : {}),
      ...(candidate ? { candidate } : {}),
      ...(afterRepair ? { afterRepair: true } : {}),
      kicadCli: cli?.path ?? null,
    };
    const job = await governor().admit({
      cls: "light",
      label: "board_eco",
      paths: [o.projectDir],
      signal: c.signal,
      memGiB: await editMemGiB([o.projectDir, ...(candidate ? [candidate] : [])]),
      onWait: (why) => c.progress(0, why),
    });
    try {
      if (!run) {
        const { repair: _repair, ...runners } = editRunners(c, cli!);
        return await runEdit({
          ...o,
          mode,
          ...(candidate ? { candidate } : {}),
          ...(afterRepair ? { afterRepair: true } : {}),
          runners,
        });
      }
      return (await run("edit", input, {
        signal: c.signal,
        onProgress: (p, n) => c.progress(p, n),
      })) as EditRunResult;
    } catch (e) {
      if (e instanceof ChildTaskError && e.errorName === "EditStop")
        throw new ToolError(e.message, "precondition");
      if (e instanceof ChildTaskError && e.code && TOOL_ERROR_CODES.has(e.code))
        throw new ToolError(e.message, e.code as ToolError["code"]);
      throw e;
    } finally {
      job.release();
    }
  };
  if (o.mode === "impact" || o.mode === "proof") return compute(o.mode, o.candidate);
  const applied = await compute("apply");
  const routeAgain = applied.repair?.routeAgain ?? [];
  if (applied.stage !== "apply" || applied.stop || !applied.candidate)
    return { ...applied, ...(applied.repair ? { repair: { ...applied.repair, available: true } } : {}) };
  if (o.mode === "apply") {
    await beforeProof?.(applied.candidate);
    return { ...applied, ...(applied.repair ? { repair: { ...applied.repair, available: true } } : {}) };
  }
  let repairResult: Awaited<ReturnType<typeof repairEditCandidate>> | undefined;
  if (!o.skipRepair && routeAgain.length) {
    c.progress(0.55, "repair (route stage)");
    repairResult = await repairEditCandidate(c, {
      candidateDir: applied.candidate.dir,
      pcb: applied.candidate.pcb,
      routeAgain,
    });
  }
  await beforeProof?.(applied.candidate);
  const proven = await compute("proof", applied.candidate.dir, !o.skipRepair && routeAgain.length > 0);
  return {
    ...proven,
    phases: { ...applied.phases, ...proven.phases },
    repair: {
      available: !o.skipRepair,
      routeAgain,
      ...(repairResult
        ? {
            note: repairResult.note,
            attempts: repairResult.steps?.flatMap((s) => s.attempts ?? []) ?? [],
          }
        : {}),
    },
  };
}
