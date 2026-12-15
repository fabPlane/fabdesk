import { ensureEditTaskStart } from "../task-checkpoints";
import { addTaskStartFacts } from "../task-start-facts";
import { repairReply } from "../repair-reply";
/**
 * board_edit: an engineering change on a routed board, as data, with impact first and proof after.
 *
 * Impact (what the change touches; a STOP is a decision for the owner) -> apply (the unedited project is scored first,
 * the change is made on the board AND the schematic sheets in an isolated candidate, native design files copied)
 * -> KiCad DRC against the saved board ->
 * planned-versus-collateral diff. `adopt: true` writes a passing candidate into the project through the adopt path
 * (sheets, then the board as one KiCad commit over IPC).
 *
 * Repair (re-routing what the edit opened) is the last-mile bench's `finish` step, wired through the pipeline's `repair` hook;
 * a candidate that still has opens is returned with them, and is not adopted.
 *
 * Replaces in intent: `pcb_place` for moving, swapping and re-seating parts on a routed board, `schematic_edit` and
 * `pcb_update_from_schematic` for an ECO that must reach board and schematic together, and the
 * remove/replace halves of the native part edits when the board is routed.
 */
import { readFile, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { z } from "zod/v4";
import { edit } from "@fabdesk/board-workflow";
type EditMode = edit.EditMode;
type EditRunResult = edit.EditRunResult;
type EditRunners = edit.EditRunners;
const { runEdit } = edit;
import { adoptCandidate, type AdoptOutcome } from "../board-adopt";
import { runDurable } from "../durable";
import { jailPath } from "../fs";
import { ToolError, defineTool, type ToolContext } from "../registry";
import { editMemGiB, governor } from "../resources";
import { ChildTaskError, type EditChildInput } from "../child-tasks";
import type { KicadCli } from "../services";
import { describeEditSetup, editSetupNeeded, prepareBoardForEdit } from "./board-check";
import { ok, requireKicad, runLiveDrc } from "./common";
import { Draw, Connect, drawCandidate, connectCandidate, nativeConnectEndpoints } from "../candidate-copper";
import {kicadReportLines} from "../kicad-report";
import {krtRetry,KRT_SETTINGS,krtSettings} from "../connect-retry";
import { previousEditMeasurement } from "./edit-reply-history";
import { routerReadinessLine, saveEditResult, editPresentation, routingNoteSummaries, reconnectRouters, readConnectRuns, editWireSize } from "./edit-output";
import { repairEditCandidate } from "./board-lastmile-actions";

/**
 * Fixed-length number lists as `array` + `length(n)`, not tuples: the MCP SDK writes a tuple as array-form
 * `items: [...]`, and Codex silently drops every tool whose schema has one (board_edit and board_route were missing
 * from its tool list). The tools test checks the listed schemas.
 */
const nums = (n: number) => z.array(z.number()).length(n);

const MOVE = z.object({
  ref: z.string(),
  to: nums(3).optional().describe("[x, y, rotation degrees]: the new origin pose; side kept."),
  near: z.union([z.string(), nums(2)]).optional().describe('Instead of `to`: sit next to a part, a REF.PAD, a point, or "net:NAME" (the centroid of the other pads on that net; "net" = the part\'s own single net); the tool picks the pose.'),
  carry: z.array(z.string()).optional().describe("Parts that move rigidly with it (their internal copper too)."),
  carry_auto: z.union([z.array(z.string()), z.boolean()]).optional().describe("These parts plus the parts whose every non-ground net stays inside the block (true: this part)."),
  anchor: z.boolean().optional().describe("Record the new pose as an agent-chosen mechanical anchor; optional for every explicit move."),
  basis: z.string().optional(),
  radius: z.number().optional(),
  rotations: z.enum(["keep", "any"]).optional(),
  make_room: z.boolean().optional(),
  clearance: z.number().optional().describe("near: courtyard clearance for this part, mm (default displace.clearance, 0.2)."),
  edge: z.number().optional().describe("near: margin from the board outline for this part, mm (default 0.4)."),
  clear: z.boolean().optional().describe("near: only poses whose courtyard lands on no other net's copper (no cut of unrelated tracks; the repair routes only this part's nets). Impact names the nearest such pose when the default search takes one on copper."),
});

const PLAN = z
  .object({
    id: z.string().describe("Letters, digits, - _ . (names the candidate folder)."),
    authority: z.string().optional().describe("Whose direction this is (the owner's decision)."),
    reason: z.string().optional(),
    remove: z.array(z.string()).optional().describe("Parts to delete, with their symbols and copper."),
    move: z.array(MOVE).optional(),
    displace: z
      .object({
        radius: z.number().optional(),
        clearance: z.number().optional(),
        pad_clearance: z.number().optional(),
        edge: z.number().optional().describe("Margin from the board outline for re-seated parts, mm."),
        rotations: z.enum(["keep", "any"]).optional(),
        near: z.record(z.string(), nums(2)).optional(),
        fixed_allowed: z.record(z.string(), z.string()).optional().describe("Legacy field, accepted and ignored. Automatic displacement leaves KiCad locked footprints in place; move one explicitly to change its pose."),
      })
      .optional()
      .describe("Parts in the way of a move are re-seated nearby, except KiCad locked footprints (without it, parts in the way stay where they are and impact reports the overlap)."),
    legalise: z
      .union([
        z.array(z.string()),
        z.object({
          refs: z.array(z.string()),
          clearance: z.number().optional().describe("Courtyard clearance to other parts and drilled pads, mm (default 0.15)."),
          edge: z.number().optional().describe("Margin from the board outline, mm (default 0.5)."),
          radius: z.number().optional().describe("Search radius round the net centroid, mm (default 40)."),
        }),
      ])
      .optional()
      .describe("Test points, many in one plan: each is re-seated at the first free spot on a 0.1 mm spiral round the centroid of the other pads on its (first pad's) net, exactly as the toolkit's tp_legalise.py (courtyards on its side and every drilled pad clear by clearance, the outline's bounding box by edge; rotation and side kept; in the order given, each placed part an obstacle for the next). Each becomes a move to that pose: impact, cut fan-out, repair and proof as for any move."),
    swap: z
      .array(
        z.object({
          ref: z.string(),
          value: z.string().optional(),
          fields: z.record(z.string(), z.string()).optional(),
          footprint: z.string().optional().describe("LIB:NAME: rebuild the footprint (pose and pad-number -> net map kept)."),
          side: z.enum(["F", "B"]).optional(),
          dnp: z.boolean().optional(),
          height_mm: z.number().optional(),
          height_basis: z.string().optional(),
        }),
      )
      .optional(),
    add: z
      .array(
        z.object({
          ref: z.string(),
          like: z.string().describe("A placed part to copy: symbol sheet and instance path, field layout, default footprint and value."),
          value: z.string().optional(),
          footprint: z.string().optional(),
          pins: z.record(z.string(), z.string()).describe("Pad number -> net."),
          near: z.union([z.string(), nums(2)]).optional().describe("A part, a REF.PAD (the part also gets a direct track to that pad when it shares its net), or a point."),
          link: z.boolean().optional().describe("With near REF.PAD: false skips the direct track (default: add it when a straight or one-bend track clears)."),
          side: z.enum(["F", "B"]).optional(),
          rot: z.number().optional(),
          fields: z.record(z.string(), z.string()).optional(),
          symbol: z.string().optional().describe("LIB:NAME from the project's symbol library instead of like's symbol."),
          height_mm: z.number().optional(),
          height_basis: z.string().optional(),
          radius: z.number().optional(),
          rotations: z.enum(["keep", "any"]).optional(),
          basis: z.string().optional(),
        }),
      )
      .optional(),
    net: z.array(z.object({ pin: z.string().describe("REF.PAD"), to: z.string(), tap_width: z.number().optional(), tap_basis: z.string().optional() })).optional().describe("Move a pad to another net: the pad, the schematic label at its pin, and both nets' dangling copper."),
    copper: z
      .object({
        via_at_pad: z.array(z.object({ ref: z.string(), pad: z.union([z.string(), z.number()]), diameter: z.number(), drill: z.number() })).optional().describe("A filled/capped F.Cu-B.Cu via at the pad's centre, on the pad's net (refused when a via is already there)."),
        prune_signal_leaves: z.array(z.string()).optional().describe("Nets whose dead ends go: tracks are split at same-net junctions, unanchored pieces dropped, a one-layer via removed only when its tracks share an exact endpoint; the net's surviving tracks are rewritten as split pieces. Refused on plane (zone) nets."),
        prune_track_leaves: z.array(z.string()).optional().describe("As prune_signal_leaves for plane nets: track leaves only, every via kept."),
        remove_items: z.array(z.string()).optional().describe("Copper items (segment, via, arc) by uuid; each must match exactly one."),
        source_sha256: z.string().optional().describe("sha256 of the source board the plan was written against (refused when the board differs)."),
      })
      .optional()
      .describe("Local copper support edits, as the toolkit's flow/copper_plan.py; never routes. Runs after the plan's moves."),
    hole: z
      .object({
        ref: z.string().describe("The locating hole's reference: one unnetted NPTH pad at the origin, footprint at rotation 0."),
        size_mm: nums(2).describe("[X, Y] mm: round when equal, else an oval slot."),
        clearance_mm: z.number().optional().describe("Courtyard and keep-out margin, mm (default 0.25)."),
        keepout: z.boolean().optional().describe('false: the board has no zone named "Mechanical REF surface copper and via clearance" to resize.'),
      })
      .optional()
      .describe("Resize an NPTH locating hole (flow/mechanical_hole.py): pad, value, courtyards, named keep-out, and the project library footprint (copied on adopt); centre, copper and everything else unchanged."),
    stack: z
      .object({
        classes: z.never({error: "plan.stack.classes is retired; edit native .kicad_pro net classes or use plan.stack.dielectrics / copper_source with board_setup for stackup edits"}).optional(),
        split_classes: z.never({error: "plan.stack.split_classes is retired; edit native .kicad_pro net classes or use plan.stack.dielectrics / copper_source with board_setup for stackup edits"}).optional(),
        acceptance: z.never({error: "plan.stack.acceptance is retired; edit native .kicad_pro net classes or use plan.stack.dielectrics / copper_source with board_setup for stackup edits"}).optional(),
        remove_acceptance_paths: z.never({error: "plan.stack.remove_acceptance_paths is retired; edit native .kicad_pro net classes or use plan.stack.dielectrics / copper_source with board_setup for stackup edits"}).optional(),
        dielectrics: z.record(z.string(), z.object({ er: z.number() })).optional().describe('Stackup layer ("dielectric 1") -> epsilon_r.'),
        board_setup: z.object({sections:z.array(z.enum(["stackup","thickness","fabrication"])).min(1),reason:z.string().trim().min(1)}).optional().describe("With copper_source: declare requested setup sections imported from that board. Reports before/after; outline and graphics remain protected."),
        copper_source: z.string().optional().describe("A project .kicad_pcb (a bench result) that replaces the whole board first; a plan of its own."),
        remove_vias: z.array(z.object({ uuid: z.string(), net: z.string(), reason: z.string() })).optional().describe("Vias removed by uuid and net, each with the engineering reason."),
      })
      .optional()
      .describe("Native stackup, dielectric and copper operations; proof reports before/after and save carries the design files."),
    accept_unconnected: z.array(z.string()).optional().describe("Legacy field, accepted and ignored; impact reports every pad left alone on a single-pad net."),
    allow_narrower: z.object({ nets: z.array(z.string().min(1)).min(1), reason: z.string().trim().min(1) }).optional().describe("Record the caller's narrower-copper decision and reason for these nets; proof still reports measurements."),
    also_change: z.object({ nets: z.array(z.string()), reason: z.string().trim().min(1) }).optional().describe("Optional annotation of measured copper changes; not required to apply copper_source. Proof reports the changed nets."),
    notes: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

function checkPlan(plan: unknown): void {
  try {
    edit.parsePlan(plan);
  } catch (e) {
    throw new ToolError(e instanceof Error ? e.message : String(e), "invalid_args");
  }
}

type PlanIssue = { path: readonly PropertyKey[]; message: string };

/** `plan.stack.remove_vias[0].net: expected string, received undefined; ...`: the nested field, not "Invalid input at plan". */
export function planIssueText(issues: readonly PlanIssue[]): string {
  const at = (path: readonly PropertyKey[]) => path.map((k) => (typeof k === "number" ? `[${k}]` : `.${String(k)}`)).join("");
  const shown = issues.slice(0, 5).map((i) => `plan${at(i.path)}: ${i.message.replace(/^Invalid input: /, "")}`);
  return shown.join("; ") + (issues.length > 5 ? ` (+${issues.length - 5} more)` : "");
}

/**
 * The plan argument. A plain union reports a bad nested field as "Invalid input at plan" (the MCP SDK prints only the
 * union's own issue); this one names the object branch's fields, and readPlan checks a JSON text or file the same way.
 */
const PLAN_ARG = z.union([PLAN, z.string()], {
  error: (iss) => {
    const branch = (iss as { errors?: PlanIssue[][] }).errors?.[0];
    return typeof iss.input === "object" && iss.input !== null && branch?.length
      ? planIssueText(branch)
      : "plan must be an object, inline JSON text, or a project-relative path to a JSON file";
  },
});

async function readPlan(ctx: ToolContext, plan: unknown): Promise<unknown> {
  if (typeof plan !== "string") return plan;
  const t = plan.trim();
  let parsed: unknown;
  if (t.startsWith("{")) {
    try {
      parsed = JSON.parse(t);
    } catch (e) {
      throw new ToolError(`plan is not valid JSON: ${e instanceof Error ? e.message : String(e)}`, "invalid_args");
    }
  } else {
    const file = await jailPath(ctx.requireProject().dir, t);
    try {
      parsed = JSON.parse(await readFile(file, "utf8"));
    } catch (e) {
      throw new ToolError(`cannot read the plan ${t}: ${e instanceof Error ? e.message : String(e)}`, "not_found");
    }
  }
  const checked = PLAN.safeParse(parsed);
  if (!checked.success) throw new ToolError(planIssueText(checked.error.issues), "invalid_args");
  // checked, but the plan as written goes to the edit: the schema strips keys it does not list, and the edit library
  // reads some it may not (a JSON or file plan reached it whole before the check was added)
  return parsed;
}

/** The one call that saves this candidate into the project (history keeps the previous board). */
function saveLine(r: EditRunResult): string {
  if (!r.candidate) return "Nothing to save: no candidate.";
  return "Save: board_edit "+JSON.stringify({mode:"proof",candidate:r.candidate.dir,plan:{id:r.planId},adopt:true});
}

export function describeEdit(r: EditRunResult, adopted: string | null, setUpNow = false, plan?: unknown, nextText?: string, pairNets: string[] = []): string {
  const lines: string[] = [];
  if (r.stage === "impact") {
    const headline = r.verdict.replace(/^PASS impact$/, "Edit preview").replace(/^FAIL refs not on board:/, "Refs not on board:");
    lines.push(headline, ...r.impactLines.filter(l => l !== r.verdict && l !== headline));
    const nothing = setUpNow ? "The plan wrote nothing to the design" : "Nothing was written to the design";
    if (r.mode !== "impact" || r.stop) lines.push(r.stop ? "The operation could not run under the requested parameters." : `${nothing}.`);
    else lines.push(`${nothing} (mode impact).`);
    lines.push("Next steps", r.stop || !r.verdict.startsWith("PASS")
      ? "Resolve the reported operation issues, then rerun mode impact."
      : nextText ?? "Run board_edit mode full with the same plan.");
    return lines.join("\n");
  }
  lines.push(`Plan ${r.planId}: ${r.impact.verdict.replace(/^PASS impact$/, "Edit preview").replace(/^FAIL refs not on board:/, "Refs not on board:")}`);
  for (const l of r.impactLines.filter((x) => /^(part|net|move|locked|near|displace|copper|REVIEW|[FB]\.CrtYd|estimated footprint bounding box)/.test(x))) lines.push(l);
  if (r.candidate) lines.push(`Candidate: ${r.candidate.dir} (board ${relative(r.candidate.dir, r.candidate.pcb)}, origin.json beside it)`);
  if (r.stage === "apply" && (!r.candidate || !r.verdict.startsWith("PASS"))) {
    lines.push(r.verdict);
    if (r.candidate) lines.push(adopted ?? saveLine(r));
    return lines.join("\n");
  }
  const ap = r.applied;
  if (ap) {
    const bits = [
      ap.footprints ? `removed ${ap.footprints} footprint(s), ${ap.symbols} symbol(s)` : "",
      ap.moves ? `moved ${ap.moves.moved.length}, moved with footprint ${ap.moves.carried.length}, near ${ap.moves.near.length}, displaced ${ap.moves.displaced.length}` : "",
      ap.swaps.length ? `swapped ${ap.swaps.length} footprint(s)` : "",
      ap.adds.length ? `added ${ap.adds.map((a) => a.ref).join(", ")}` : "",
      ap.net_changes.length ? `re-netted ${ap.net_changes.map((c) => `${c.pin} ${c.from} -> ${c.to}`).join(", ")}` : "",
      ap.copper ? `copper: ${ap.copper.added_vias} via(s) added, ${ap.copper.removed.explicit} named item(s), ${ap.copper.removed.single_layer_vias} one-layer via(s) and ${ap.copper.removed.leaf_tracks} leaf piece(s) removed on ${ap.copper.nets.join(", ") || "no nets"}` : "",
      ap.hole ? `hole ${ap.hole.ref} -> ${ap.hole.size_mm.join(" x ")} mm (library ${ap.hole.library_file})` : "",
      ap.stack ? `stack: dielectrics ${Object.keys(ap.stack.dielectrics).length}, vias removed ${ap.stack.removed_vias.length}${ap.stack.copper_source ? `, board from ${ap.stack.copper_source}` : ""}` : "",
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
    const attempts=r.repair?.attempts ?? [];
    const krt=attempts.filter(a=>a.engines?.includes("krt") || /^KRT:/.test(a.message ?? ""));
    if(krt.length) lines.push(KRT_SETTINGS);
    lines.push(...repairReply(attempts));
    const failed=krt.findLast(a=>(a.open ?? 0)>0 || /failed|error/i.test(a.message ?? ""));
    const net=r.opens?.[0]?.net ?? r.repair?.routeAgain[0];
    if(failed && net && r.candidate) lines.push(`Retry board_edit: ${JSON.stringify(krtRetry({net,...(pairNets.includes(net) || r.diff?.pair_lengths?.some(p=>p.pair.includes(net)) ? {paired:true} : {})},failed.message ?? "",r.candidate.dir,r.planId))}`);
    if (r.diff) lines.push(...edit.changeFacts(r.diff));
    lines.push(`Not proven yet.\nNext steps\n${nextText ?? "Run board_edit mode proof on this candidate."}\nFull detail: ${join(r.candidate!.dir, "edit.json")}`);
    return lines.join("\n");
  }
  // The proof is measurement: the routers' own words, KiCad's report of the candidate against the board before the edit,
  // what changed, and one call per option (r.verdict carries the presented text). No verdict of the tool's own.
  const proofLines = [
    ...(r.repair?.note ? [`Repair: ${r.repair.note}`] : []),
    r.verdict,
    ...(r.proof?.record ? [`KiCad record: ${r.proof.record}`] : []),
    // the presented next steps may already carry the save call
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
        // the project's own rule severities: the report the agent reads is KiCad's report for this project
        signal: c.signal,
      });
      return JSON.parse(await readFile(outFile, "utf8"));
    },
    // nets the edit cut are reconnected by the last-mile bench (editbench order: finish, pairs, taps, a7, leg, rip + blockers)
    repair: (r) => repairEditCandidate(c, r),

  };
}

/**
 * The edit pipeline with its heavy compute (impact, apply, proof) in a child process when the host can start one
 * (`services.runChild`; see child-tasks.ts): on a large board it holds several GiB and minutes of CPU. The repair step
 * (the last-mile bench, itself running router processes) stays here, between the child's apply and proof. Without
 * `runChild` (tests, embedded hosts) the same stages run in-process. Each compute stage releases its reservation
 * before repair or adoption requests its own admission. beforeProof runs explicit copper operations on the new
 * candidate, outside the compute reservation, after repair and before proof (or the unproved apply reply).
 */
const TOOL_ERROR_CODES: ReadonlySet<string> = new Set(["invalid_args", "not_found", "precondition", "cancelled", "unavailable", "internal"]);

export async function runEditOutOfCore(
  c: ToolContext,
  o: { projectDir: string; plan: unknown; mode: EditMode; pcb?: string; candidate?: string },
  cli: KicadCli | null,
  beforeProof?: (candidate: NonNullable<EditRunResult["candidate"]>) => Promise<void>,
): Promise<EditRunResult> {
  const run = c.services.runChild;
  const compute = async (mode: "impact" | "apply" | "proof", candidate?: string, afterRepair = false): Promise<EditRunResult> => {
    const input: EditChildInput = { projectDir: o.projectDir, plan: o.plan, mode, ...(o.pcb ? { pcb: o.pcb } : {}), ...(candidate ? { candidate } : {}), ...(afterRepair ? { afterRepair: true } : {}), kicadCli: cli?.path ?? null };
    const job = await governor().admit({
      cls: "light", label: "board_edit", paths: [o.projectDir], signal: c.signal,
      memGiB: await editMemGiB([o.projectDir, ...(candidate ? [candidate] : [])]),
      onWait: (why) => c.progress(0, why),
    });
    try {
      if (!run) {
        // Repair is orchestrated below, after this computation releases its reservation.
        const { repair: _repair, ...runners } = editRunners(c, cli!);
        return await runEdit({ ...o, mode, ...(candidate ? { candidate } : {}), ...(afterRepair ? { afterRepair: true } : {}), runners });
      }
      return (await run("edit", input, { signal: c.signal, onProgress: (p, n) => c.progress(p, n) })) as EditRunResult;
    } catch (e) {
      if (e instanceof ChildTaskError && e.errorName === "EditStop") throw new ToolError(e.message, "precondition");
      // only a ToolError's own codes come back as a ToolError; a system error code (ENOENT, EACCES ...) stays internal
      if (e instanceof ChildTaskError && e.code && TOOL_ERROR_CODES.has(e.code)) throw new ToolError(e.message, e.code as ToolError["code"]);
      throw e;
    } finally {
      job.release();
    }
  };
  if (o.mode === "impact" || o.mode === "proof") return compute(o.mode, o.candidate);
  const applied = await compute("apply");
  const routeAgain = applied.repair?.routeAgain ?? [];
  if (applied.stage !== "apply" || applied.stop || !applied.candidate) return { ...applied, ...(applied.repair ? { repair: { ...applied.repair, available: true } } : {}) };
  if (o.mode === "apply") {
    await beforeProof?.(applied.candidate);
    return { ...applied, ...(applied.repair ? { repair: { ...applied.repair, available: true } } : {}) };
  }
  let repairResult: Awaited<ReturnType<typeof repairEditCandidate>> | undefined;
  if (routeAgain.length) {
    c.progress(0.55, "repair (route stage)");
    repairResult = await repairEditCandidate(c, { candidateDir: applied.candidate.dir, pcb: applied.candidate.pcb, routeAgain });
  }
  await beforeProof?.(applied.candidate);
  const proven = await compute("proof", applied.candidate.dir, routeAgain.length > 0);
  return { ...proven, phases: { ...applied.phases, ...proven.phases }, repair: { available: true, routeAgain, ...(repairResult ? { note:repairResult.note, attempts:repairResult.steps?.flatMap(s=>s.attempts ?? []) ?? [] } : {}) } };
}

export const board_edit = defineTool({
  name: "board_edit",
  toolset: "board",
  title: "Engineering change on a routed board (impact, apply, proof)",
  description:
    "Edit a routed board and its schematic in a candidate folder. KiCad locked items are the owner's: the save stops and lists changes to them; ask the user, then repeat with locks_approved quoting their approval. mode impact reports the parts, nets, copper, locked flags and courtyards affected without changing design files; apply makes the candidate and attempts reconnection of cut nets; proof measures it; full (default) runs all three. Supply a plan (remove, move, swap, add, net, copper, hole or stack); a position swap is two moves. A hand-edited board can be measured through stack.copper_source. Use draw and/or connect with full or apply to operate on the newly applied candidate, or with proof and an explicit candidate folder (plan id inferred; a supplied id must match) to operate on an existing candidate. Routing attempts are cheap; vary router settings with connect.variants and compare the measured results. Optional connect {net,router?,router_options?,variants?,keep?,nets?,paired?,width?,layers?}: KRT routes one net or pair; freerouting, fab_router and tracemaker fill selected nets. Optional draw {tracks:[{net,layer,points,width}],vias:[{net,position,diameter,drill,layers}],deleteIds,clear_nets,restore_nets,clean_dangling}: you select the geometry and nets. clean_dangling reports each removed item and each kept item with the measured reason. Replies report KiCad's DRC against the board before the edit, router outcomes in their own words, changed parts, track lengths per net and both members of changed differential-pair candidates with their length difference. You judge these facts. Next steps name untried routers per open net, batching fill routers, plus clear syntax and save. adopt:true saves the candidate with a checkpoint and history point, then reports KiCad's DRC of the saved board; replace_newer:true permits replacing changed project files, retaining previous copies. Complete evidence is in files.result; resolve files.candidate_relative under candidate.dir.",
  inputSchema: {
    locks_approved: z.string().trim().min(1).optional().describe("The user’s words approving these KiCad locked changes; ask first, or quote their original request if it names the locked change."),
    plan: PLAN_ARG.optional().describe("The plan: an object, inline JSON text, or a project-relative path to a JSON file."),
    mode: z.enum(["impact", "apply", "proof", "full"]).default("full"),
    adopt: z.boolean().default(false).describe("Save the proven candidate into the project (one KiCad commit, checkpoint and history; the reply is KiCad's DRC of the saved board)."),
    replace_newer: z.boolean().default(false).describe("With adopt: save even though project files changed since the candidate was made (the replaced version stays in history)."),
    candidate: z.string().optional().describe("mode proof: the candidate folder (default: the newest of this plan id)."),
    pcb: z.string().optional().describe("Board file, relative to the project; default board.kicad_pcb or the only .kicad_pcb."),
    draw: Draw.optional().describe("With full/apply on the new candidate, or proof and candidate: restore named nets from the board before the edit (restore_nets), clear named nets (clear_nets), delete copper UUIDs, add tracks/vias in board mm, clean KiCad-dangling copper of named nets (clean_dangling), then return the unproved candidate (apply) or edit proof and choices. Any known net; unrelated changes are measured by the edit check."),
    connect: Connect.optional().describe("With full/apply on the new candidate, or proof and candidate: connect this one net with router krt (paired true for pair stages), freerouting, fab_router or tracemaker, at optional width and layers, then return the unproved candidate (apply) or edit proof. If unavailable use draw."),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false },
  longRunning: true,
  handler: (input, ctx) =>
    runDurable(ctx, "board_edit", async (c) => {
      const project = c.requireProject();
      // KRT is the connect default when router is omitted (candidate-copper).
      void c.services.routers?.startBackground?.("krt");
      const mode = input.mode as EditMode;
      if ((mode === "full" || (input.connect && (input.connect.router ?? "krt") === "krt")) && c.services.routers?.get("krt").state === "installing")
        c.progress(0, `${await routerReadinessLine(c) || "KRT installing"}; this edit will wait at routing if the install is still running.`);
      const candidate = input.candidate ? await jailPath(project.dir, input.candidate) : undefined;
      const ledgerPlan = mode === "proof" && candidate ? (await edit.readEditLedger(candidate))?.plan : undefined;
      const plan = input.plan === undefined && ledgerPlan ? {id:ledgerPlan.id} : await readPlan(c, input.plan);
      if (ledgerPlan && edit.parsePlan(plan).id !== ledgerPlan.id) throw new ToolError(`Candidate belongs to plan ${ledgerPlan.id}; supplied plan id differs`, "invalid_args");
      if (input.draw || input.connect) {
        if (mode === "impact") throw new ToolError("Use mode full or apply to draw/connect on a new candidate, or proof with an explicit candidate folder.", "invalid_args");
        if (mode === "proof" && !candidate) throw new ToolError("draw/connect requires mode proof and an explicit edit candidate folder", "invalid_args");
      }
      // A plan that cannot run must not cost an onboarding and a DRC first.
      checkPlan(plan);
      const needsSetup = await editSetupNeeded(project.dir, mode, input.pcb, input.adopt);
      const cli = mode === "impact" && !needsSetup ? null : await requireKicad(c);
      if (mode === "full" || mode === "apply") await ensureEditTaskStart(project,c.services.runtimeId);
      const setup = needsSetup ? await prepareBoardForEdit(c, cli!, project.dir, input.pcb) : null;
      const projectFacts = await edit.readEditProjectFacts(project.dir, input.pcb);
      const factsLines = [...edit.projectFactsLines(projectFacts), await routerReadinessLine(c)].filter(Boolean);
      const setupLines = [...(setup ? describeEditSetup(setup) : [])];
      let result: EditRunResult;
      let adopted: string | null = null;
      let adoptData: AdoptOutcome["data"] | null = null;
      let adoptError: Record<string,unknown> | null = null;
      let copperNote: string | undefined;
      let drawNotFound: string[] = [];
      let drawn: Awaited<ReturnType<typeof drawCandidate>>["added"] | undefined;
      try {
        const applyCopper = async (candidate: string, target: string) => {
          try {
            const ledger = await edit.updateCandidateAllowances(candidate,plan,relative(candidate,target));
            if (ledger.plan.id !== edit.parsePlan(plan).id) throw new ToolError("Candidate belongs to plan " + ledger.plan.id + "; use that original plan", "invalid_args");
            if (input.draw) {
              const measure = cli ? async (text: string) => { await writeFile(target, text); return editRunners(c, cli).drc!(candidate, relative(candidate, target)); } : undefined;
              const drawing = await drawCandidate(candidate,target,input.draw,measure ? {drc:measure} : {});
              drawn = drawing.added;
              drawNotFound = drawing.notFound;
              for (const uuid of drawNotFound) setupLines.push(`not found: ${uuid}`);
              if (drawing.restored?.length) setupLines.push(`Restored the copper of ${drawing.restored.join(", ")} as it is on the board before the edit.`);
              for (const item of drawing.kept ?? []) setupLines.push(`Kept ${item.net} ${item.uuid}: ${item.reason}.`);
              if (drawing.cleaned) setupLines.push(drawing.cleaned.length
                ? `Removed ${drawing.cleaned.length} item(s) KiCad reported dangling: ${drawing.cleaned.map((i) => `${i.net} ${i.uuid}`).join(", ")}.`
                : "Removed no dangling copper.");
            }
            if (input.connect) {
              try { copperNote = await connectCandidate(c, candidate, target, input.connect); }
              catch (e) {
                if (c.signal?.aborted || (e instanceof ToolError && e.code === "cancelled")) throw e;
                const reason=e instanceof Error ? e.message : String(e);
                copperNote = (!input.connect.router || input.connect.router === "krt")
                  ? `${KRT_SETTINGS}\nKRT connect failed: ${reason}\nRouter: ${JSON.stringify(reason)}\nRetry board_edit: ${JSON.stringify(krtRetry(input.connect,reason,relative(project.dir,candidate),ledger.plan.id))}`
                  : `Candidate: ${relative(project.dir,candidate)}\n${input.connect.router} connect failed: ${reason}`;
              }
            }
          } catch (e) {
            const folder = relative(project.dir, candidate);
            throw new ToolError(`${e instanceof Error ? e.message : String(e)}\nCandidate: ${folder}\nContinue with board_edit mode proof and this candidate folder.`,
              e instanceof ToolError ? e.code : c.signal?.aborted ? "cancelled" : "internal",
              { ...(e instanceof ToolError ? e.data : {}), candidate: folder });
          }
        };
        if (mode === "proof" && candidate && (input.draw || input.connect)) {
          const env = await edit.loadEditEnv(project.dir, input.pcb);
          await applyCopper(candidate, join(candidate, env.pcbName));
        }
        result = await runEditOutOfCore(c, { projectDir: project.dir, plan, mode, ...(input.pcb ? { pcb: input.pcb } : {}), ...(candidate ? { candidate } : {}) }, cli,
          input.draw || input.connect ? (created) => applyCopper(created.dir, created.pcb) : undefined);
        if (result.stage === "apply" && result.candidate && (input.draw || input.connect)) {
          const ledger = await edit.readEditLedger(result.candidate.dir);
          const before = await readFile(join(result.candidate.dir, "before", relative(result.candidate.dir, result.candidate.pcb)), "utf8");
          const after = await readFile(result.candidate.pcb, "utf8");
          result.diff = edit.diffBoards(before, after);
          if (ledger) result.churn = edit.churn(result.diff, ledger);
        }
        if (copperNote && input.connect && result.stage === "proof") {
          // The proof always measures KiCad connectivity, even when KRT's final
          // summary describes only reconciliation. Use those exact endpoints.
          copperNote = input.connect.variants ? copperNote : copperNote.replace(/^Native KiCad endpoints:.*$/m,nativeConnectEndpoints(input.connect,result.opens));
        }
        if (copperNote) setupLines.unshift(...new Set(copperNote.split("\n").filter(Boolean)));
        try { await addTaskStartFacts(project,result); }
        catch (e) { setupLines.push(`Task start measurement unavailable: ${e instanceof Error ? e.message : String(e)}`); }
        if (input.adopt) {
          if (!result.candidate || result.stage !== "proof") adopted = "adopt: nothing to adopt (no candidate was proven).";
          else {
            try {
              const a = await adoptCandidate(c, { candidate: result.candidate.pcb, board: relative(project.dir, result.impact.board), reason: `board_edit ${result.planId}`, locks_approved:input.locks_approved, replaceNewer: input.replace_newer });
              const drc = a.data.canonicalDrc;
              const repeated = new Set(drc.report ? kicadReportLines("KiCad DRC of the saved board", drc.report, drc.file ? {file:drc.file} : {}) : []);
              adopted = [a.text.split("\n")[0], ...(drc.counts ? [] : [`Saved board KiCad measurement unavailable: ${drc.reason}.`]), ...a.text.split("\n").slice(1).filter(l=>!repeated.has(l) && !l.startsWith("KiCad DRC of the saved board"))].join("\n");
              adoptData = a.data;
              for(let i=0;i<setupLines.length;i++) if(setupLines[i]!.startsWith("Retry board_edit: ")) {
                const call=JSON.parse(setupLines[i]!.slice("Retry board_edit: ".length));
                delete call.candidate;
                call.mode="full";
                call.plan={id:result.planId+"-continue"};
                setupLines[i]="Retry board_edit: "+JSON.stringify(call);
              }
            } catch (e) {
              if (!(e instanceof ToolError)) throw e;
              adopted = `Not saved: ${e.message}`;
              if(e.data)adoptError={code:e.code,message:e.message,...e.data};
            }
          }
        }
      } catch (e) {
        if (!setup) throw e;
        // The setup report appears once: the next call finds the board ready.
        const code = e instanceof ToolError ? e.code : c.signal?.aborted ? "cancelled" : "internal";
        throw new ToolError([...setupLines, e instanceof Error ? e.message : String(e)].join("\n"), code, e instanceof ToolError ? e.data : undefined);
      }
      const full = {
        ...result, plan,
        ...(projectFacts ? {projectFacts} : {}),
        ...(drawn ? {drawn} : {}),
        ...(drawNotFound.length ? {drawNotFound} : {}),
        adopted: adoptData,
        ...(adoptError ? {adoptError} : {}),
        adoptNote: adopted,
        ...(copperNote ? {connectNote:copperNote} : {}),
        ...(setup ? { baseline: setup.run.entry.id } : {}),

      };
      if (result.candidate || mode === "impact") {
        const stamp = join(result.candidate?.dir ?? project.dir, ".reply-project-facts.json");
        const text = JSON.stringify(factsLines).replace(/\(\d+ s so far\)/g,"(installing)");
        if (await readFile(stamp,"utf8").catch(()=>"") !== text) setupLines.unshift(...factsLines);
        await writeFile(stamp,text);
      }
      const previousMeasurement = await previousEditMeasurement(project.dir, result);
      const saved = await saveEditResult(project.dir, full);
      let displayPlan: unknown = plan;
      let saveError = saved.error;
      if (saved.file && result.stage === "impact" && !result.stop && result.verdict.startsWith("PASS") && JSON.stringify(plan).length > 512) {
        const savedPlan = await saveEditResult(project.dir,plan,".plan");
        displayPlan = savedPlan.file ?? plan;
        saveError ??= savedPlan.error;
      }
      const replyLedger = result.candidate ? await edit.readEditLedger(result.candidate.dir) : null;
      const ledgerFile = result.candidate ? await edit.editLedgerFile(result.candidate.dir).catch(()=>null) : null;
      const decorate = (summary: object) => ({
        ...summary, ...(copperNote ? {routing_notes:routingNoteSummaries(copperNote)} : {}), ...(saveError ? {save_error:saveError} : {}), adopted:!!adoptData, ...(adoptData ? {locks:adoptData.locks,locked_copper_changes:result.diff?.locked_copper_changes ?? []} : {}), ...(adoptError ? {adoptError:{code:adoptError.code}} : {}),
        ...(drawn ? {drawn:drawn.slice(0,8),drawn_count:drawn.length} : {}),
      });
      // A completed save replies with the save: saved, KiCad's report of the saved board, what changed, how to undo.
      // The proof's locked-copper facts remain visible beside the saved-board readback.
      const describe = (proofText: string, nextText?: string) => [...(adoptData && adopted ? [adopted] : []), ...setupLines,
        describeEdit({...result,verdict:result.stage === "proof" ? proofText : result.verdict},adoptData ? "" : adopted,!!setup,displayPlan,nextText,replyLedger?.scope?.pairs?.flatMap(p=>[p.p,p.n]) ?? []).replaceAll(project.dir+"/", ""),
        saveError ?? `Complete result: ${saved.file}`].join("\n").split("\n").filter((line,index,rows)=>!line.startsWith("Fabdesk sets") || !rows.slice(0,index).some(l=>l.startsWith("Fabdesk sets"))).join("\n");
      const savedRaw=adoptData?.canonicalDrc.file ? await readFile(join(project.dir,adoptData.canonicalDrc.file),"utf8").then(s=>{const parsed=JSON.parse(s);return (parsed.raw ?? parsed) as edit.NativeDrc;}).catch(()=>undefined) : undefined;
      const measuredResult=adoptData && savedRaw && result.proof?.native_evidence && Array.isArray(savedRaw.violations) ? {...result,proof:{...result.proof,native_evidence:{...result.proof.native_evidence,after: savedBoardMeasurement(savedRaw)}}} : result;
      const presentation = editPresentation(measuredResult,project.dir,saved.file,displayPlan,{
        ...(previousMeasurement ? {previousMeasurement} : {}),
        ...(adoptData && result.proof?.native_evidence ? {parityNotRemeasured: (result.proof.native_evidence.after.schematic_parity ?? []).filter(f=>!f.excluded && f.severity!=="exclusion").length} : {}),
        adopted:!!adoptData,routers:await reconnectRouters(c),hasLedger:!!replyLedger,
        connectRuns: result.candidate ? await readConnectRuns(result.candidate.dir) : [],
        ...(replyLedger ? {scopeNets:edit.scopeNets(replyLedger),pairNets:replyLedger.scope?.pairs?.flatMap(p=>[p.p,p.n]) ?? []} : {}),
        ...((replyLedger?.scope?.measured_widths ?? replyLedger?.scope?.repair_widths) ? {repairWidths:replyLedger!.scope!.measured_widths ?? replyLedger!.scope!.repair_widths!} : {}),
      }, {measure:(text, summary) => editWireSize(describe(text), decorate({
        ...summary, files:{...(summary as {files:object}).files,...(ledgerFile ? {edit:relative(project.dir,ledgerFile)} : {})},
      }), c.board)});
      const summary = presentation.json;
      if (ledgerFile) summary.files.edit = relative(project.dir,ledgerFile);
      return ok(describe(adoptData ? presentation.proofText.replace("KiCad DRC of the candidate", "KiCad DRC of the saved board") : presentation.proofText,presentation.nextText).replaceAll(KRT_SETTINGS,await krtSettings(c.services.routers?.get("krt").path)), decorate(summary));
    }),
});

export const boardEditTools = [board_edit];

/** Preserve the checks actually present in the saved-board report. */
export function savedBoardMeasurement(raw: edit.NativeDrc): edit.NativeDrc {
  return raw;
}
