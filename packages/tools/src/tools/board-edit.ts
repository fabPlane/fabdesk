/**
 * board_edit: an engineering change on a routed board, as data, with impact first and proof after.
 *
 * Impact (what the change touches; a STOP is a decision for the owner) -> apply (the unedited project is scored first,
 * the change is made on the board AND the schematic sheets in an isolated candidate, requirements copied and edited)
 * -> A1-A9 proof against the project's own baseline (strict, or "no new failure" when the project already fails) ->
 * planned-versus-collateral diff. `adopt: true` writes a passing candidate into the project through the adopt path
 * (sheets, then the board as one KiCad commit over IPC).
 *
 * Repair (re-routing what the edit opened) is the last-mile bench's `finish` step, wired through the pipeline's `repair` hook;
 * a candidate that still has opens is returned with them, and is not adopted.
 *
 * Replaces in intent: `pcb_place` for moving, swapping and re-seating parts on a routed board, `schematic_edit` and
 * `pcb_update_from_schematic` for an ECO that must reach board, schematic and requirements together, and the
 * remove/replace halves of the native part edits when the board is routed.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { z } from "zod/v4";
import { runAcceptance, edit, type SaveEvaluation } from "@fabdesk/board-workflow";
type EditMode = edit.EditMode;
type EditRunResult = edit.EditRunResult;
type EditRunners = edit.EditRunners;
const { runEdit } = edit;
import { nativeSaveKey, rememberNative } from "../save-native-cache";
import { reportSaveCheck, saveCheckLine } from "../save-check";
import { adoptionPreflight, adoptCandidate } from "../board-adopt";
import { runDurable } from "../durable";
import { jailPath } from "../fs";
import { ToolError, defineTool, type ToolContext } from "../registry";
import { editMemGiB, governor } from "../resources";
import { ChildTaskError, type EditChildInput } from "../child-tasks";
import type { KicadCli } from "../services";
import { describeEditSetup, editSetupNeeded, prepareBoardForEdit } from "./board-check";
import { ok, requireKicad, runLiveDrc } from "./common";
import { Draw, Connect, drawCandidate, connectCandidate } from "../candidate-copper";
import { saveEditResult, editPresentation, routingNoteSummaries, reconnectRouters, editWireSize } from "./edit-output";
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
  anchor: z.boolean().optional().describe("The new pose becomes a mechanical anchor (required for a fixed part)."),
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
        fixed_allowed: z.record(z.string(), z.string()).optional().describe("Permits displacement of named fixed parts, each with the reason; this does not change their mechanical anchors. For an anchored part also include move: [{ref, anchor: true, basis}] to authorise its new anchor."),
      })
      .optional()
      .describe("Parts in the way of a move are re-seated nearby (without it, parts in the way stop the edit)."),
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
      .describe("Resize an NPTH locating hole (flow/mechanical_hole.py): pad, value, courtyards, named keep-out, and the project library footprint (carried on adopt); centre, copper and everything else unchanged."),
    stack: z
      .object({
        classes: z.record(z.string(), z.record(z.string(), z.unknown())).optional().describe("Acceptance class -> keys merged into it (e.g. diff_pair_gap)."),
        split_classes: z.record(z.string(), z.object({ from: z.string(), nets: z.array(z.string()).optional(), pairs: z.array(z.array(z.string())).optional(), updates: z.record(z.string(), z.unknown()) })).optional().describe("New class: a copy of `from` holding just these nets or pairs, with updates."),
        acceptance: z.record(z.string(), z.unknown()).optional().describe("Merged into acceptance.json (e.g. a supplier_stack record)."),
        remove_acceptance_paths: z.array(z.string()).optional().describe("Dotted acceptance.json keys removed after the merge."),
        dielectrics: z.record(z.string(), z.object({ er: z.number() })).optional().describe('Stackup layer ("dielectric 1") -> epsilon_r.'),
        board_setup: z.object({sections:z.array(z.enum(["stackup","thickness","fabrication"])).min(1),reason:z.string().trim().min(1)}).optional().describe("With copper_source: declare requested setup sections imported from that board. Reports before/after; outline and graphics remain protected."),
        copper_source: z.string().optional().describe("A project .kicad_pcb (a bench result) that replaces the whole board first; a plan of its own."),
        remove_vias: z.array(z.object({ uuid: z.string(), net: z.string(), reason: z.string() })).optional().describe("Vias removed by uuid and net, each with the engineering reason."),
      })
      .optional()
      .describe("A supplier-stack / rule plan (flow/stack_plan.py) proved like any edit; adopt carries acceptance.json and the stackup."),
    accept_unconnected: z.array(z.string()).optional().describe("REF.PAD left alone on a single-pad net, reviewed (impact lists them)."),
    allow_narrower: z.object({ nets: z.array(z.string().min(1)).min(1), reason: z.string().trim().min(1) }).optional().describe("Accept narrower repair copper only on these named nets; explain why."),
    also_change: z.object({ nets: z.array(z.string()), reason: z.string().trim().min(1) }).optional().describe("Allow copper changes on exactly these additional nets, with a required reason; reported with item costs."),
    accept_before: z.record(z.string(), z.string()).optional().describe("Parity/circuit/anchor/height checks (A3_parity ...) that already fail on the source, each with the reason."),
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

/** A1/A2 proof failures defer to the save evaluator; other proof failures remain binding. */
function proofSaveBlockers(r: EditRunResult): string[] {
  if (!r.proof) return ["Missing proof"];
  return r.proof.pass ? [] : r.proof.failing.filter(k=>!/^A[12](?:_|\s|$)/.test(k));
}
function adoptabilityLine(r: EditRunResult, check?: SaveEvaluation | null): string {
  if (!check) return "Not saveable: save check unavailable.";
  if (!["saveable","saveable-unfinished"].includes(check.verdict)) {
    const rules=check.rules.filter(rule=>rule.status==="fail" || rule.status==="unknown");
    return "Not saveable: "+(rules.slice(0,3).map(rule=>rule.id+(rule.reason ? `: ${rule.reason.replaceAll("\n"," ").slice(0,140)}` : "")).join("; ") || check.verdict);
  }
  const blockers=proofSaveBlockers(r);
  if (blockers.length) return "Not saveable: "+blockers.join(", ");
  if (!r.candidate) return "Not saveable: candidate unavailable.";
  const call="board_edit "+JSON.stringify({mode:"proof",candidate:r.candidate.dir,plan:{id:r.planId},adopt:true});
  return (check.verdict==="saveable-unfinished" ? `Can be saved as unfinished (${check.unfinishedCount} to go): ` : "Can be saved: ")+call;
}

export function describeEdit(r: EditRunResult, adopted: string | null, setUpNow = false, plan?: unknown, nextText?: string, saveCheck?: SaveEvaluation | null): string {
  const lines: string[] = [];
  if (r.stage === "impact") {
    lines.push(r.verdict, ...r.impactLines.filter(l => l !== r.verdict));
    const nothing = setUpNow ? "The plan wrote nothing to the design" : "Nothing was written to the design";
    if (r.mode !== "impact" || r.stop) lines.push(r.stop ? "STOP: a decision is needed before design changes (see REVIEW lines)." : `${nothing}.`);
    else lines.push(`${nothing} (mode impact).`);
    lines.push("Next steps", r.stop || !r.verdict.startsWith("PASS")
      ? "Resolve the reported plan issues and REVIEW choices, then rerun mode impact."
      : nextText ?? "Run board_edit mode full with the same plan.");
    return lines.join("\n");
  }
  lines.push(`Plan ${r.planId}: ${r.impact.verdict}`);
  for (const l of r.impactLines.filter((x) => /^(part|net|move|carry|near|displace|copper|REVIEW|landing|court)/.test(x))) lines.push(l);
  if (r.candidate) lines.push(`Candidate: ${r.candidate.dir} (board ${relative(r.candidate.dir, r.candidate.pcb)}, origin.json beside it)`);
  if (r.stage === "apply" && (!r.candidate || !r.verdict.startsWith("PASS"))) {
    lines.push(r.verdict);
    if (r.candidate) lines.push(adopted ?? "Not adoptable: the candidate has no passing proof.");
    return lines.join("\n");
  }
  const ap = r.applied;
  if (ap) {
    const bits = [
      ap.footprints ? `removed ${ap.footprints} footprint(s), ${ap.symbols} symbol(s)` : "",
      ap.moves ? `moved ${ap.moves.moved.length}, carried ${ap.moves.carried.length}, near ${ap.moves.near.length}, displaced ${ap.moves.displaced.length}` : "",
      ap.swaps.length ? `swapped ${ap.swaps.length} footprint(s)` : "",
      ap.adds.length ? `added ${ap.adds.map((a) => a.ref).join(", ")}` : "",
      ap.net_changes.length ? `re-netted ${ap.net_changes.map((c) => `${c.pin} ${c.from} -> ${c.to}`).join(", ")}` : "",
      ap.copper ? `copper: ${ap.copper.added_vias} via(s) added, ${ap.copper.removed.explicit} named item(s), ${ap.copper.removed.single_layer_vias} one-layer via(s) and ${ap.copper.removed.leaf_tracks} leaf piece(s) removed on ${ap.copper.nets.join(", ") || "no nets"}` : "",
      ap.hole ? `hole ${ap.hole.ref} -> ${ap.hole.size_mm.join(" x ")} mm (library ${ap.hole.library_file})` : "",
      ap.stack ? `stack: classes ${[...ap.stack.classes_updated, ...ap.stack.classes_split].join(", ") || "none"}, dielectrics ${Object.keys(ap.stack.dielectrics).length}, vias removed ${ap.stack.removed_vias.length}${ap.stack.copper_source ? `, board from ${ap.stack.copper_source}` : ""}` : "",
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
    if (r.churn) lines.push(`Change: ${r.diff!.removed.length} removed, ${r.diff!.added.length} added, ${r.diff!.moved.length} moved, ${Object.keys(r.diff!.copper_changed_nets).length} nets' copper changed; collateral ${r.churn.collateral_nets} nets / ${r.churn.collateral_mm} mm, unplanned parts moved ${r.churn.unplanned_moved.length}.`);
    lines.push(`Not proven yet.\nNext steps\n${nextText ?? "Run board_edit mode proof on this candidate."}\nFull detail: ${join(r.candidate!.dir, "edit.json")}`);
    return lines.join("\n");
  }
  const p = r.proof!;
  const ch = r.churn!;
  const pass = Object.values(p.after).filter(Boolean).length;
  // Proof already contains one compact finding list and one shared Next steps block.
  const proofLines = [
    `Proof (${p.mode === "strict" ? "strict" : "no new failure"}): ${p.pass ? "PASS" : "FAIL"}; A1-A9 ${pass}/9; opens ${p.figures.open ?? "?"}; DRC errors ${Object.values(p.figures.drc).reduce((a, b) => a + b, 0)}.`,
    ...(r.repair?.note ? [`Repair (route stage): ${r.repair.note}.`] : []),
    r.verdict,
    `Planned vs collateral: ${r.diff!.removed.length} removed, ${r.diff!.added.length} added, ${ch.planned_parts_moved.length} planned parts moved; collateral copper ${ch.collateral_nets} nets / ${ch.collateral_mm} mm.`,
    adopted ?? adoptabilityLine(r,saveCheck),
  ];
  return proofLines.join("\n");
}

/** The runners the edit pipeline needs: A1-A9 on a live DRC, and the last-mile `finish` step to repair cut nets. */
export function editRunners(c: ToolContext, cli: KicadCli): EditRunners {
  return {
    progress: (p, note) => c.progress(p, note),
    drc: async (dir, pcb) => {
      const outFile = join(dir, "edit-native-drc.json");
      const saveInputKey = await nativeSaveKey(cli,join(dir,pcb),{parity:false,refill:true,allSeverities:true,includeDangling:true,saveBoard:false});
      await runLiveDrc(c, cli, {
        board: join(dir, pcb),
        outFile,
        parity: false,
        refill: true,
        allSeverities: true,
        signal: c.signal,
      });
      return {...JSON.parse(await readFile(outFile, "utf8")),saveInputKey};
    },
    // nets the edit cut are reconnected by the last-mile bench (editbench order: finish, pairs, taps, a7, leg, rip + blockers)
    repair: (r) => repairEditCandidate(c, r),
    accept: (dir, pcb) =>
      runAcceptance(dir, {
        pcb,
        parity: true,
        drc: async ({ board, parity, outFile }) => {
          const r = await runLiveDrc(c, cli, { board, outFile, parity, refill: true, signal: c.signal });
          return { violations: r.violations, unconnected: r.unconnected.length, parity: r.schematicParity.length };
        },
      }),
  };
}

/**
 * The edit pipeline with its heavy compute (impact, apply, proof) in a child process when the host can start one
 * (`services.runChild`; see child-tasks.ts): on a large board it holds several GiB and minutes of CPU. The repair step
 * (the last-mile bench, itself running router processes) stays here, between the child's apply and proof. Without
 * `runChild` (tests, embedded hosts) the same stages run in-process. Each compute stage releases its reservation
 * before repair or adoption requests its own admission.
 */
const TOOL_ERROR_CODES: ReadonlySet<string> = new Set(["invalid_args", "not_found", "precondition", "cancelled", "unavailable", "internal"]);

export async function runEditOutOfCore(
  c: ToolContext,
  o: { projectDir: string; plan: unknown; mode: EditMode; pcb?: string; candidate?: string },
  cli: KicadCli | null,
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
  if (o.mode === "apply" || applied.stage !== "apply" || applied.stop || !applied.candidate) return { ...applied, ...(applied.repair ? { repair: { ...applied.repair, available: true } } : {}) };
  let repairResult: Awaited<ReturnType<typeof repairEditCandidate>> | undefined;
  if (routeAgain.length) {
    c.progress(0.55, "repair (route stage)");
    repairResult = await repairEditCandidate(c, { candidateDir: applied.candidate.dir, pcb: applied.candidate.pcb, routeAgain });
  }
  const proven = await compute("proof", applied.candidate.dir, routeAgain.length > 0);
  return { ...proven, phases: { ...applied.phases, ...proven.phases }, repair: { available: true, routeAgain, ...(repairResult ? { note:repairResult.note, attempts:repairResult.steps?.flatMap(s=>s.attempts ?? []) ?? [] } : {}) } };
}

export const board_edit = defineTool({
  name: "board_edit",
  toolset: "board",
  title: "Engineering change on a routed board (impact, apply, proof)",
  description:
    "Replies summarize evidence; read files.result for the complete result, and resolve files.candidate_relative under candidate.dir. An ECO on a routed board: a plan or a hand-edited board (stack.copper_source) is proven by the same edit check. On an existing candidate use mode proof, candidate folder, original plan and draw {tracks:[{net,layer,points:[[x,y],...],width}],vias:[{net,position,diameter,drill,layers}],deleteIds:[uuid],clear_nets:[names]}, or connect {net,router?,nets?,paired?,width?,layers?} (router krt for pair/single-net routing; freerouting, fab_router or tracemaker for selected-net fill); both return the edit proof and choices. A board with no requirements yet is onboarded first, as board_check would, with the unedited board measured as the baseline; Impact and STOP may save baseline and diagnostic records but change no design files. Plan keys: allow_narrower {nets:[names], reason:nonempty} accepts narrower repair copper only on named nets and reports old/new widths; also_change {nets:[names], reason:nonempty} authorizes additional copper nets and reports item costs; remove [refs]; move [{ref, to:[x,y,rot] | near:REF|REF.PAD|[x,y], carry, carry_auto, anchor, basis}] with displace {radius, ...} (parts in the way are re-seated nearby, fixed parts stop it); near: net:NAME seats a part at the free spot nearest the centroid of that net's other pads; legalise [refs] or {refs, clearance, edge, radius} does that for many test points at once (each at its own net's centroid, rotation kept); swap [{ref, value, fields, footprint:LIB:NAME, side, dnp}] (a position swap of two parts is two moves); add [{ref, like, pins:{pad:net}, near, value, footprint}] (copies the template symbol and footprint, one label per pin); net [{pin:REF.PAD, to:NET}] (pad, schematic label and dangling copper); copper {via_at_pad [{ref, pad, diameter, drill}], prune_signal_leaves, prune_track_leaves, remove_items [uuid], source_sha256} (the toolkit's copper_plan: a filled/capped via at a pad, dead-end pruning, named copper removal; never routes); hole {ref, size_mm:[x,y], clearance_mm} (mechanical_hole: resize an NPTH locating hole with its courtyards, keep-out and library footprint); stack {classes, split_classes, acceptance, remove_acceptance_paths, dielectrics, remove_vias, copper_source} (stack_plan: supplier stack-up and class plan). mode impact: what it touches (parts, nets, copper, requirement entries, contracts, schematic symbols) and a verdict; STOP means a decision (pins left alone, fixed part in the way, anchor) and writes no design files. mode apply: scores the unedited project, makes the change on board AND schematic sheets in a candidate folder (.fabdesk/board/edits/<id>-<time>) with edited requirements and an origin.json, and lists the nets to route again. mode proof: add allow_narrower, allow_pair_change or also_change with reason to the recorded candidate plan (audited; other plan changes require re-apply), then A1-A9 on the candidate against the project before the edit (strict if it passed, no new failure if it already failed) and the planned-versus-collateral diff. full (default) = impact, apply, proof. adopt: true writes a PASSING candidate into the project (sheets, the board as one KiCad commit, the DRC exclusions the proof re-keyed). In full/apply, nets the edit cut are reconnected in the candidate by board_route's last-mile steps in order (finish; pairs if a pair got worse; then while opens remain taps, a7, leg, rip+blockers:1.0; every scored try retained; the best improvement proposed by rank) before the proof; the candidate's last-mile workspace stays at <candidate>/.lastmile for board_route info/view/why/try (pass it as workspace). Proof cleanup and churn produce measured sibling candidates with continuation calls; the selected copper stays intact. Repair widths follow the net's length-weighted main non-neck width; new nets use project rules. Narrow copper has the removed length budget at no less than its old width, plus the product neck allowance per pre-existing terminal, never below the net's original minimum. The edit contract checks native validity, board definitions, planned effects and confirmed owner limits. Inferred scope, width history and pair costs are advice; allowances optionally record decisions. The save check governs adoption, including unfinished progress. A completed measurement is a result, not a tool failure.",
  inputSchema: {
    plan: PLAN_ARG.describe("The plan: an object, inline JSON text, or a project-relative path to a JSON file."),
    mode: z.enum(["impact", "apply", "proof", "full"]).default("full"),
    adopt: z.boolean().default(false).describe("After a passing proof, write the candidate into the project."),
    candidate: z.string().optional().describe("mode proof: the candidate folder (default: the newest of this plan id)."),
    pcb: z.string().optional().describe("Board file, relative to the project; default board.kicad_pcb or the only .kicad_pcb."),
    draw: Draw.optional().describe("With mode proof and candidate: clear named nets with clear_nets, add tracks/vias and delete copper UUIDs in board mm, then return the edit proof and choices. Any known net; unrelated changes are measured by the edit check."),
    connect: Connect.optional().describe("With mode proof and candidate: Connect this one net with router krt (paired true for pair stages), freerouting, fab_router or tracemaker, at optional width and layers, then returns the edit proof. If unavailable use draw."),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false },
  longRunning: true,
  handler: (input, ctx) =>
    runDurable(ctx, "board_edit", async (c) => {
      const project = c.requireProject();
      const mode = input.mode as EditMode;
      const plan = await readPlan(c, input.plan);
      const candidate = input.candidate ? await jailPath(project.dir, input.candidate) : undefined;
      if ((input.draw || input.connect) && (mode !== "proof" || !candidate)) throw new ToolError("draw/connect requires mode proof and an explicit edit candidate folder", "invalid_args");
      if (input.draw && input.connect) throw new ToolError("Use draw or connect in a proof call", "invalid_args");
      // A plan that cannot run must not cost an onboarding and a DRC first.
      checkPlan(plan);
      const needsSetup = await editSetupNeeded(project.dir, mode, input.pcb, input.adopt);
      const cli = mode === "impact" && !needsSetup ? null : await requireKicad(c);
      const setup = needsSetup ? await prepareBoardForEdit(c, cli!, project.dir, input.pcb) : null;
      const setupLines = setup ? describeEditSetup(setup) : [];
      let result: EditRunResult;
      let saveCheck: Awaited<ReturnType<typeof reportSaveCheck>> | null = null;
      let adopted: string | null = null;
      let adoptData: unknown = null;
      let adoptError: Record<string,unknown> | null = null;
      let copperNote: string | undefined;
      let drawn: Awaited<ReturnType<typeof drawCandidate>>["added"] | undefined;
      try {
        if (candidate && (input.draw || input.connect)) {
          const files = await import("@fabdesk/board-workflow").then(m => m.locateProject(project.dir, input.pcb));
          const target = join(candidate, files.pcb.split(/[\\/]/).pop()!);
          const req = await import("@fabdesk/board-workflow").then(m=>m.readRequirements(project.dir));
          const ledger = await edit.updateCandidateAllowances(candidate,plan,(req?.acceptance as unknown as {edit_policy?: {forbid_choices?:string[]}})?.edit_policy);
          if (ledger.plan.id !== edit.parsePlan(plan).id) throw new ToolError("Candidate belongs to plan " + ledger.plan.id + "; use that original plan", "invalid_args");
          if (input.draw) {
            const drawing = await drawCandidate(candidate,target,input.draw);
            drawn = drawing.added;
          }
          if (input.connect) {
            try { copperNote = await connectCandidate(c, candidate, target, input.connect); }
            catch (e) { copperNote = `${!input.connect.router || input.connect.router === "krt" ? "KRT" : input.connect.router} connect failed: ${e instanceof Error ? e.message : String(e)}. Alternative: board_edit mode proof, candidate same folder, draw {tracks:[{net,layer,points:[[x,y],[x,y]],width}]}.`; }
          }
        }
        result = await runEditOutOfCore(c, { projectDir: project.dir, plan, mode, ...(input.pcb ? { pcb: input.pcb } : {}), ...(candidate ? { candidate } : {}) }, cli);
        if (copperNote) setupLines.push(...new Set(copperNote.split("\n").filter(Boolean)));
        if(result.stage === "proof" && result.candidate && cli) {
          const native=result.proof?.native_evidence?.after as (edit.NativeDrc & {saveInputKey?:string}) | undefined;
          const key=await nativeSaveKey(cli,result.candidate.pcb,{parity:false,refill:true,allSeverities:true,includeDangling:true,saveBoard:false});
          if(native?.saveInputKey===key) rememberNative(c.services.kicad,key,native);
        }
        saveCheck = result.stage === "proof" && result.candidate ? await reportSaveCheck(c,result.candidate.pcb,relative(project.dir,result.impact.board)) : null;
        if(saveCheck && result.candidate) await writeFile(join(result.candidate.dir,"save-check.json"),JSON.stringify(saveCheck,null,2)+"\n").catch(()=>{});
        if (result.stage === "proof" && result.candidate && result.proof?.pass) {
          const adoption = await adoptionPreflight(c,{candidate:result.candidate.pcb,board:relative(project.dir,result.impact.board),reason:`board_edit ${result.planId}`},saveCheck ?? undefined);
          if (!adoption.pass && adoption.available) {
            result.proof.pass=false;
            result.proof.failing.push("adoption preconditions");


            result.proof.verdict=result.verdict="FAIL adoption preconditions: " + adoption.findings.join(" ");
          }
          Object.assign(result.proof,{adoption});
          await writeFile(join(result.candidate.dir,"proof.json"),JSON.stringify(result.proof,null,2)+"\n");
        }
        if (input.adopt) {
          if (!result.candidate || result.stage !== "proof") adopted = "adopt: nothing to adopt (no candidate was proven).";
          else if (proofSaveBlockers(result).length) adopted = adoptabilityLine(result,saveCheck);
          else {
            try {
              const a = await adoptCandidate(c, { candidate: result.candidate.pcb, board: relative(project.dir, result.impact.board), reason: `board_edit ${result.planId}` });
              adopted = a.text;
              adoptData = a.data;
            } catch (e) {
              if (!(e instanceof ToolError)) throw e;
              adopted = `adopt refused: ${e.message}`;
              if(e.data)adoptError={code:e.code,message:e.message,...e.data};
            }
          }
        }
      } catch (e) {
        if (!setup) throw e;
        // The setup report appears once: the next call finds the board ready.
        const code = e instanceof ToolError ? e.code : c.signal?.aborted ? "cancelled" : "internal";
        throw new ToolError([...setupLines, e instanceof Error ? e.message : String(e)].join("\n"), code);
      }
      const full = {
        ...(saveCheck ? {saveCheck} : {}),
        ...result, plan,
        ...(drawn ? {drawn} : {}),
        adopted: adoptData,
        ...(adoptError ? {adoptError} : {}),
        adoptNote: adopted,
        ...(copperNote ? {connectNote:copperNote} : {}),
        ...(setup ? { baseline: setup.run.entry.id } : {}),
        ...(setup?.onboarded ? { onboarding: { counts: setup.onboarded.counts, review: setup.onboarded.review } } : {}),
      };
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
        ...summary, ...(saveCheck ? {saveCheck:{verdict:saveCheck.verdict,unfinishedCount:saveCheck.unfinishedCount,byCount:saveCheck.rules.some(r=>r.id==="open-connections" && r.reason?.startsWith("by count:")),inputHash:saveCheck.inputHash}} : {}), ...(copperNote ? {routing_notes:routingNoteSummaries(copperNote)} : {}), ...(saveError ? {save_error:saveError} : {}), adopted:!!adoptData, ...(adoptError ? {adoptError:{code:adoptError.code}} : {}),
        ...(drawn ? {drawn:drawn.slice(0,8),drawn_count:drawn.length} : {}),
      });
      const describe = (proofText: string, nextText?: string) => [...setupLines,
        describeEdit({...result,verdict:result.stage === "proof" ? proofText : result.verdict},adopted,!!setup,displayPlan,nextText,saveCheck).replaceAll(project.dir+"/", ""),
        ...(saveCheck ? [saveCheckLine(saveCheck)] : []),
        saveError ?? `Complete result: ${saved.file}`].join("\n");
      const presentation = editPresentation(result,project.dir,saved.file,displayPlan,{
        adopted:!!adoptData,routers:await reconnectRouters(c),hasLedger:!!replyLedger,
        ...(replyLedger ? {scopeNets:edit.scopeNets(replyLedger)} : {}),
        ...(replyLedger?.scope?.repair_widths ? {repairWidths:replyLedger.scope.repair_widths} : {}),
      }, {measure:(text, summary) => editWireSize(describe(text), decorate({
        ...summary, files:{...(summary as {files:object}).files,...(ledgerFile ? {edit:relative(project.dir,ledgerFile)} : {})},
      }), c.board)});
      const summary = presentation.json;
      if (ledgerFile) summary.files.edit = relative(project.dir,ledgerFile);
      return ok(describe(presentation.proofText,presentation.nextText), decorate(summary));
    }),
});

export const boardEditTools = [board_edit];
