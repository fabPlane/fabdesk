import {measureOwnerRules} from "../save/measure-owner";
import type {OwnerRule} from "../save/provenance";
import {enforceEditPolicy} from "./allowances";
import {connectedPathPreservation} from "./connection-preservation";
import { manufacturingChanges } from "./manufacturing";
import { checkAcceptance } from "../accept";
import { nameCopperNets } from "../layout/text";
import { parseBoard } from "../board";
import { preEditOpenNets } from "./open-baseline";
import {pairTuningSelection} from "../lastmile/tune-eligibility";
import type {Requirements} from "../requirements";
import { compactEditContract, type EditReplyContext } from "./reply";
import { editRoutingFixes } from "./routing-help";
import { changeFp } from "./hole";
import { footprintSpans } from "./text";
import { g } from "./fmt";
import { EDIT_NECKDOWN_LENGTH_MM } from "../lastmile/plans";
import {
  pairRoutingOverlay,
  identifyEditPairs,
  pairScope,
  measureEditPair,
  pairRegressions,
  pairAssessment,
  type EditPair,
  type PairNumbers,
} from "./pairs";
/** The same pure final gate is used by edit proof and every candidate adoption. */
import {
  partDefinitions,
  samePartDefinitions,
  referenceOf,
  ambiguousEffectReferences,
  samePadDefinitions,
  sameBoardDefinition,
  zoneDefinitions,
  sameZoneDefinitions,
  boardDefinition,
  planEffects,
} from "./meaning";
import { recordRepairWidths, widthViolations, type RepairWidths } from "./repair-width";
import { newDangling, boardDigest, type NativeEvidence } from "./native-cleanup";
import { copperItems } from "./copper-items";
import { kid, kids, parseSexpr } from "../sexpr";
import { copperChanges } from "./copper-items";
import type { ApplyLog } from "./apply";
import type { ImpactReport } from "./impact";
import { parsePlan, splitPin, type EditPlan } from "./plan";
import { verifyRequestedMovePoses } from "./move-effects";
export interface EditScope {
  version: 1;
  nets: string[];
  pairs?: EditPair[];
  changed_nets?: string[];
  repair_widths?: RepairWidths;
  neck_allowance_mm?: number;
  requirement_nets?: string[];
}
export interface EditLedger {
  plan: EditPlan;
  copper_clear_history?: Array<{ nets: string[]; removed: number }>;
  allowance_history?: import("./allowances").AllowanceAddition[];
  impact: ImpactReport;
  applied: ApplyLog;
  scope?: EditScope;
}
export interface EditViolation {
  kind: string;
  subject: string;
  detail: string;
  /** Presentation only; complete guidance remains in detail. */
  summary?: string;
  next?: { narrower?: boolean; pair?: [string, string]; tune?: string; deleteId?: string; routeEnd?: string };
}
export interface EditContractResult {
  pass: boolean;
  setup_changes?: { reason: string; before: string; after: string };
  width_items?: Record<string, string[]>;
  violations: EditViolation[];
  advice?: EditViolation[];
  siblings?: string[];
  /** Explicit cleanup copy: measured, never promoted automatically. */
  cleanup?: { candidate: string; opens_before: number | null; opens_after: number | null; route_ends_removed: number; pass: boolean };
  pair_changes?: {
    reason: string;
    pairs: Array<{ pair: [string, string]; before: PairNumbers; after: PairNumbers; assessment: string }>;
  };
  narrowing?: { reason: string; nets: Array<{ net: string; old: number; new: number }> };
  pair_metric_basis?: string;
  partner_changes?: string[];
  routing_notes?: string[];
  requirement_nets?: string[];
  suggested_also_change?: { nets: string[]; reason: string };
  widening: { nets: string[]; reason: string; cost: ReturnType<typeof copperChanges> } | null;
}
/** Legacy ledgers cannot honestly reconstruct measured post-apply scope after repair. Refuse rather than infer from repaired copper. */
export function scopeNets(ledger: EditLedger): string[] {
  return [
    ...new Set([...(ledger.scope?.nets ?? []), ...(ledger.plan?.also_change?.nets ?? [])]),
  ].sort();
}
export function recordEditScope(
  before: string,
  appliedBoard: string,
  ledger: EditLedger,
  pairs: EditPair[] = identifyEditPairs(before),
): EditScope {
  const ap = ledger.applied,
    p = ledger.plan;
  const measured = p.stack?.copper_source ? [] : Object.keys(copperChanges(before, appliedBoard));
  const effects = planEffects(ledger);
  const affected = new Set([
    ...effects.moved,
    ...effects.rebuilt,
    ...effects.removed,
    ...effects.added,
  ]);
  const padNets = [before, appliedBoard].flatMap((t) =>
    [...parts(t).values()]
      .filter((p) => affected.has(p.ref))
      .flatMap((p) => Object.values(p.pins).flat()),
  );
  const scope: EditScope = {
    version: 1,
    nets: [
      ...new Set([
        ...measured,
        ...padNets,
        ...(p.add ?? []).flatMap((a) => Object.values(a.pins)),
        ...ap.net_changes.flatMap((n) => [n.from, n.to]),
        ...(ap.copper?.nets ?? []),
        ...(ap.moves?.cut_nets ?? []),
        ...(ap.landing?.cut_nets ?? []),
        ...(ap.pad_cut?.cut_nets ?? []),
        ...(p.stack?.remove_vias ?? []).map((v) => v.net),
        ...(p.also_change?.nets ?? []),
      ]),
    ].sort(),
  };
  scope.changed_nets = [...scope.nets];
  scope.pairs = pairs;
  scope.nets = pairScope(scope.nets, pairs);
  scope.repair_widths = recordRepairWidths(
    before,
    appliedBoard,
    scope.nets,
    EDIT_NECKDOWN_LENGTH_MM,
    ledger,
  );
  for (const pair of pairs)
    if (pair.w > 0)
      for (const net of [pair.p, pair.n]) {
        const history = scope.repair_widths[net];
        scope.repair_widths[net] = {
          ...history,
          width: Math.max(pair.w, history?.width ?? 0),
          minimum: history?.minimum ?? pair.w,
        };
      }
  return scope;
}
const parts = partDefinitions;
function checkParsedEditContract(
  before: string,
  now: string,
  ledger: EditLedger,
  evidence?: NativeEvidence,
  requirements?: Requirements,
  owner?: {rules:OwnerRule[];sources:Record<string,unknown>},
): EditContractResult {
  const advice: EditViolation[] = [];
  const advise = (kind:string, subject:string, detail:string, presentation: Pick<EditViolation,"summary"|"next"> = {}) => advice.push({kind,subject,detail,...presentation});
  const violations: EditViolation[] = [],
    add = (kind: string, subject: string, detail: string, presentation: Pick<EditViolation, "summary" | "next"> = {}) =>
      violations.push({ kind, subject, ...presentation, detail:
          detail +
          ({
            zone: " Restore this zone definition, then re-apply.",
            board: " Restore this board object or setup rule, then re-apply.",
            part: " Restore this footprint or revise its move/swap/remove plan, then re-apply.",
            ledger: " Re-apply the edit to record a valid preservation ledger.",
            requested_effect: " Correct the named plan effect and re-apply.",
          }[kind] ?? ""),
      });
  try {enforceEditPolicy(ledger.plan,(requirements?.acceptance as unknown as {edit_policy?:{forbid_choices?:string[]}})?.edit_policy);} catch(e) {add("owner_policy",ledger.plan.id,String(e));}
  const plan = ledger.plan,
    ap = ledger.applied;
  try {
    parsePlan(plan);
  } catch (e) {
    add("ledger", plan.id, String(e));
  }
  if (!ledger.scope || ledger.scope.version !== 1)
    add(
      "scope",
      plan.id,
      "No measured apply scope; re-apply this edit to record scope before repair.",
    );
  const scope = new Set(scopeNets(ledger));
  const openNets = new Set(evidence ? preEditOpenNets(before, evidence.before) : []);
  const routingNotes: string[] = openNets.size ? [`${[...openNets].filter(n=>scope.has(n)).length} nets have pre-edit opens; open connections use requirements, connected paths retain preservation. Full net list: requirement_nets.`] : [];
  for (const finding of manufacturingChanges(before, now, requirements?.acceptance,{candidate:"CANDIDATE_FOLDER"})) add("manufacturing", finding.subject, finding.detail);
  const changes = copperChanges(before, now);
  const partial = new Set([...openNets].filter(n=>scope.has(n)));
  for(const pair of ledger.scope?.pairs??[]) if(openNets.has(pair.p)||openNets.has(pair.n)) {if(scope.has(pair.p))partial.add(pair.p);if(scope.has(pair.n))partial.add(pair.n);}
  if(partial.size && Object.keys(changes).some(n=>partial.has(n))) { for (const v of connectedPathPreservation(before,now,partial,plan,ledger.scope?.pairs??[])) (["width","pair"].includes(v.kind) ? advice : violations).push(v); }
  if (plan.stack?.copper_source) {
    if (!ap.stack?.source_nets)
      add("ledger", plan.id, "No recorded imported copper delta; re-apply this edit.");
    else
      for (const net of ap.stack.source_nets)
        if (!changes[net])
          add(
            "requested_effect",
            net,
            "Requested copper_source change was reverted to the baseline.",
          );
  }
  for (const [net, c] of Object.entries(changes))
    if (!scope.has(net)) advise("frozen_copper", net, `other nets changed: ${c.removed} removed, ${c.added} added (source: inferred edit scope)`);
  const effects = planEffects(ledger);
  for (const ref of ambiguousEffectReferences(before, ledger))
    add("ledger", ref, "Ambiguous reference: this plan cannot select a unique footprint.");
  const zones = (text: string) => zoneDefinitions(text, ledger);
  if (!sameZoneDefinitions(zones(before), zones(now)))
    add("zone", objectNames(before, now, "zone"), "Zone net, layers, outline or settings changed.");
  if (!sameBoardDefinition(boardDefinition(before, ledger), boardDefinition(now, ledger)))
    add("board",
      objectNames(before, now),
      'Board graphics, outline, thickness or stackup changed. For requested setup imports re-apply with stack.copper_source and stack.board_setup {sections:["stackup"],reason:"engineering reason"}; select stackup, thickness and/or fabrication as needed. Graphics and outline must be restored.',
    );
  let comparisonBefore = before;
  if (plan.hole) {
    const span = footprintSpans(before).get(plan.hole.ref);
    if (span)
      comparisonBefore =
        before.slice(0, span.start) +
        changeFp(
          before.slice(span.start, span.end),
          plan.hole.ref,
          plan.hole.size_mm,
          plan.hole.clearance_mm ?? 0.25,
        ) +
        before.slice(span.end);
  }
  const a = parts(comparisonBefore),
    b = parts(now);
  // Native loading assigns new ids to missing or invalid UUIDs. Match the remaining
  // identical anonymous objects as a multiset; a changed object still fails below.
  const unmatched = [...b.keys()].filter((id) => !a.has(id));
  for (const [id, x] of a)
    if (!b.has(id)) {
      const index = unmatched.findIndex((key) => samePartDefinitions(b.get(key), x));
      if (index >= 0) {
        const key = unmatched.splice(index, 1)[0]!;
        const y = b.get(key)!;
        b.delete(key);
        b.set(id, y);
      }
    }
  const moved = effects.moved;
  const removed = effects.removed,
    added = effects.added,
    sides = effects.sides;
  for (const [id, x] of a) {
    const ref = x.ref;
    const y = b.get(id);

    if (!y) {
      if (!removed.has(ref)) add("part", ref, "Unplanned removal.");
      continue;
    }
    if (!moved.has(ref) && JSON.stringify(x.pose) !== JSON.stringify(y.pose))
      add("part", ref, "Unplanned pose change.");
    if (!sides.has(ref) && x.side !== y.side) add("part", ref, "Unplanned side change.");
    if (
      x.locked !== y.locked ||
      (!(plan.swap ?? []).some((s) => s.ref === ref && s.dnp !== undefined) && x.dnp !== y.dnp) ||
      (!effects.libraries.has(ref) && (x.fabrication !== y.fabrication || !sameBoardDefinition(x.copper, y.copper))) ||
      (!effects.libraries.has(ref) && x.library !== y.library) ||
      (!effects.rebuilt.has(ref) && !samePadDefinitions(x.pads, y.pads))
    )
      add("part", ref, "Unplanned footprint identity, lock or pad geometry change.");
    if (!effects.value.has(ref) && x.value !== y.value) add("part", ref, "Unplanned value change.");
    for (const pin of new Set([...Object.keys(x.pins), ...Object.keys(y.pins)])) {
      const allowed = effects.netPins.has(`${ref}.${pin}`);
      const previous = new Set((x.pins[pin] ?? []).filter(Boolean));
      if (
        !allowed &&
        (effects.rebuilt.has(ref)
          ? previous.size
            ? !y.pins[pin]?.length ||
              y.pins[pin]?.some((n) => !previous.has(n)) ||
              [...previous].some((n) => !y.pins[pin]?.includes(n))
            : y.pins[pin]?.some(Boolean)
          : JSON.stringify(x.pins[pin]) !== JSON.stringify(y.pins[pin]))
      )
        add("part", `${ref}.${pin}`, "Unplanned pad net change.");
    }
  }
  for (const [id, part] of b)
    if (!a.has(id) && !added.has(part.ref)) add("part", part.ref, "Unplanned addition.");
  const byRef = new Map([...b.values()].map((p) => [p.ref, p]));
  for (const ref of removed)
    if (byRef.has(ref)) add("requested_effect", ref, "Requested removal missing.");
  for (const p of plan.add ?? []) {
    const part = byRef.get(p.ref);
    if (!part) add("requested_effect", p.ref, "Requested addition missing.");
    else {
      for (const [pin, net] of Object.entries(p.pins))
        if (!part.pins[pin]?.length || part.pins[pin]?.some((n) => n !== net))
          add("requested_effect", `${p.ref}.${pin}`, "Requested added pin net missing.");
    }
  }
  const rootNow = parseSexpr(now);
  for (const swap of plan.swap ?? []) {
    const part = byRef.get(swap.ref);
    const wantedValue = swap.fields?.["Value"] ?? swap.value;
    if (
      !part ||
      (swap.footprint && part.library !== swap.footprint) ||
      (wantedValue !== undefined && part.value !== wantedValue)
    )
      add("requested_effect", swap.ref, "Requested footprint or value swap missing.");
    const fp = [...kids(rootNow, "footprint"), ...kids(rootNow, "module")].find(
      (f) => referenceOf(f) === swap.ref,
    );
    for (const [key, value] of Object.entries(swap.fields ?? {})) {
      const actual =
        key === "Value"
          ? part?.value
          : key === "Reference"
            ? part?.ref
            : kids(fp ?? [], "property").find((p) => p[1] === key)?.[2];
      if (actual !== value)
        add("requested_effect", `${swap.ref}.${key}`, "Requested property change missing.");
    }
    if (swap.dnp !== undefined && (!fp || (kid(fp, "attr")?.includes("dnp") ?? false) !== swap.dnp))
      add("requested_effect", swap.ref, "Requested DNP state missing.");
  }
  for (const [ref, side] of sides)
    if (byRef.get(ref)?.side !== side) add("requested_effect", ref, "Requested side missing.");
  for (const p of plan.net ?? []) {
    const [ref, pin] = splitPin(p.pin);
    if (!byRef.get(ref)?.pins[pin]?.length || byRef.get(ref)?.pins[pin]?.some((n) => n !== p.to))
      add("requested_effect", p.pin, `Requested net ${p.to} missing.`);
  }
  for (const [name, spec] of Object.entries(plan.stack?.dielectrics ?? {})) {
    const layer = kids(kid(kid(rootNow, "setup") ?? [], "stackup") ?? [], "layer").find(
      (l) => l[1] === name,
    );
    if (Number(kid(layer ?? [], "epsilon_r")?.[1]) !== spec.er)
      add("requested_effect", name, "Requested dielectric epsilon_r missing.");
  }
  if (plan.hole) {
    const h = plan.hole;
    const fp = kids(rootNow, "footprint").find((f) =>
      kids(f, "property").some((p) => p[1] === "Reference" && p[2] === h.ref),
    );
    const pad = kids(fp ?? [], "pad").find((p) => p[2] === "np_thru_hole");
    const size = kid(pad ?? [], "size");
    if (!size || Number(size[1]) !== h.size_mm[0] || Number(size[2]) !== h.size_mm[1])
      add("requested_effect", h.ref, "Requested hole dimensions missing.");
    if (effects.zoneName) {
      const zone = kids(rootNow, "zone").find((z) => kid(z, "name")?.[1] === effects.zoneName);
      const points = kids(kid(kid(zone ?? [], "polygon") ?? [], "pts") ?? [], "xy").map((p) => [
        Number(p[1]),
        Number(p[2]),
      ]);
      const pose = byRef.get(h.ref)?.pose,
        gap = h.clearance_mm ?? 0.25;
      const x = pose?.[0] ?? NaN,
        y = pose?.[1] ?? NaN,
        hx = h.size_mm[0] / 2 + gap,
        hy = h.size_mm[1] / 2 + gap;
      const expected = [
        [x - hx, y - hy],
        [x + hx, y - hy],
        [x + hx, y + hy],
        [x - hx, y + hy],
      ].map((p) => p.map((v) => Number(g(v))));
      if (JSON.stringify(points) !== JSON.stringify(expected))
        add("requested_effect", h.ref, "Requested hole keepout outline missing.");
    }
  }
  try {
    verifyRequestedMovePoses(now, plan);
  } catch (e) {
    add("requested_effect", "move", e instanceof Error ? e.message : String(e));
  }
  if (scope.size && !ledger.scope?.repair_widths) {
    const history = recordRepairWidths(before, before, [...scope]);
    for (const net of Object.keys(history))
      if (changes[net]?.added)
        advise("width", net, "No recorded apply width; re-apply this edit before repairing copper.");
  }
  const narrower = !scope.size ? [] : widthViolations(
    before,
    now,
    Object.fromEntries(Object.entries(ledger.scope?.repair_widths ?? {}).filter(([net]) => !openNets.has(net))),
        Math.min(EDIT_NECKDOWN_LENGTH_MM, ledger.scope?.neck_allowance_mm ?? 0),
    ledger,
  );
  for (const w of narrower)
    if (!plan.allow_narrower?.nets.includes(w.net))
      advise(
        "width",
        w.net,
        `${w.old} → ${w.new} mm; repair copper is narrower than the recorded width. ${editRoutingFixes([w.net])} Accept narrowing: ${allowanceProofCall(plan, "allow_narrower", {nets:[w.net],reason:"accept the measured narrower repair"})}.`,
        { summary: `${w.old} → ${w.new} mm; below recorded width`, next: { narrower: true } },
      );
  if (evidence) {
    // Dangling copper is a native warning, not a save rule: report what is established about each item (bound to this
    // candidate's bytes) and let the save check decide saving. An end on a measured open endpoint means the item carries
    // routed copper toward that open; deleting it would retreat the routed end.
    try {
      const boardId = boardDigest(now).slice(0, 12);
      const unconnected = (evidence.after.unconnected_items ?? []).filter(u => !(u as {excluded?: boolean}).excluded);
      for (const item of newDangling(before, now, scope, evidence)) {
        const uuid = item.identity.slice(item.net.length + 1);
        const facts = danglingFacts(now, before, item, uuid, unconnected);
        const what = `${facts.original ? "original" : "new"} ${facts.kind ?? "item"} ${uuid}${facts.layer ? ` on ${facts.layer}` : ""}`;
        const detail = facts.atOpen
          ? `${what} ends at the measured open endpoint (${facts.atOpen.x},${facts.atOpen.y}); deleting it would retreat the routed end (expected). Retained; continue routing from that end. [board ${boardId}]`
          : `${what} has a free end; no measured open endpoint on it; purpose not established. Retained (KiCad warning). [board ${boardId}]`;
        advise("leftover", item.net, detail, { summary: detail, next: facts.atOpen ? { routeEnd: uuid } : { deleteId: uuid } });
      }
    } catch (e) {
      advise("leftover", "evidence", `dangling-copper evidence unavailable: ${String(e)}`);
    }
  }
  const realNets = new Set([...copperItems(before).keys(), ...copperItems(now).keys(), ...Array.from(parts(before).values()).flatMap(p=>Object.values(p.pins).flat()), ...Array.from(parts(now).values()).flatMap(p=>Object.values(p.pins).flat())]);
  for (const net of plan.allow_narrower?.nets ?? [])
    if (!scope.has(net) || !realNets.has(net))
      add("width", net, "allow_narrower must name an existing scope net");
  const pairChanges: NonNullable<EditContractResult["pair_changes"]>["pairs"] =
    [];
  // Always measure the immutable pre-edit board, never cut remnants or a later route.
  // Frozen copper is checked item by item above. Pair discovery is only needed
  // for scoped copper; avoid reparsing a large unchanged board once per name pair.
  const protectedPairs = ledger.scope?.pairs ?? (scope.size ? identifyEditPairs(before) : []);
  for (const [p, n] of plan.allow_pair_change?.pairs ?? [])
    if (
      !protectedPairs.some(
        (pair) =>
          [pair.p, pair.n].includes(p) &&
          [pair.p, pair.n].includes(n) &&
          p !== n &&
          (scope.has(p) || scope.has(n)),
      )
    )
      add("pair", `${p} / ${n}`, "Exception must name an identified pair");
  const routingPairs = (ledger.scope?.pairs ?? []).filter(p=>scope.has(p.p)||scope.has(p.n));
  const tuningOverlay = pairRoutingOverlay(requirements ?? recordedPairRequirements(routingPairs),routingPairs);
  for (const pair of protectedPairs) {
    if (openNets.has(pair.p) || openNets.has(pair.n)) {
      for(const net of [pair.p,pair.n].filter(n=>!openNets.has(n))) {
        const member={...pair,p:net,n:""};
        if(pairRegressions(measureEditPair(before,member),measureEditPair(now,member)).length && !plan.allow_pair_change?.pairs.some(ns=>ns.includes(pair.p)&&ns.includes(pair.n))) advise("pair",`${pair.p} / ${pair.n}`,`Connected member ${net} regressed while its partner had an open. Fix: restore that member or use board_edit mode proof with allow_pair_change {pairs:[[${JSON.stringify(pair.p)},${JSON.stringify(pair.n)}]],reason:"measured member tradeoff"}.`);
      }
      continue;
    }
    if (!evidence && !ap.before?.A1_connectivity) {
      if(changes[pair.p] || changes[pair.n]) advise("pair_baseline",`${pair.p} / ${pair.n}`,"Native pre-edit connectivity evidence is missing. Run board_edit mode proof on this candidate with native DRC available (Settings → KiCad CLI), or re-apply the plan to measure the immutable baseline before repair.");
      continue;
    }
    const old = measureEditPair(before, pair),
      next = measureEditPair(now, pair);
    const worse = pairRegressions(old, next);
    if (!worse.length) continue;
    const allowed = plan.allow_pair_change?.pairs.some(
      ([p, n]) => (p === pair.p && n === pair.n) || (p === pair.n && n === pair.p),
    );
    const assessment = pairAssessment(pair, old, next).replaceAll("owner requirements","unconfirmed requirements");
    const rx = `^${pair.p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
    if (allowed) pairChanges.push({ pair: [pair.p, pair.n], before: old, after: next, assessment });
    else {
      const selected = pairTuningSelection(tuningOverlay,rx).some(s=>s.pair.p===pair.p && s.pair.n===pair.n);
      const noTune = selected ? null : "no usable pair dimensions in this selection";
      const accept = `Accept: ${allowanceProofCall(plan, "allow_pair_change", { pairs: [[pair.p, pair.n]], reason: "accept measured pair tradeoff" })}`;
      const choice = noTune ? `${accept}. No tune: ${noTune}`
        : `Tune: board_route ${JSON.stringify({ action: "try", workspace: "EDIT_WORKSPACE", actions: [`tighten:${rx}`] })}; or ${accept}`;
      advise("pair", `${pair.p} / ${pair.n}`, `${assessment}. ${choice}.`, { summary: assessment + (noTune ? `; no tune: ${noTune}` : ""), next: { pair: [pair.p, pair.n], ...(!noTune ? { tune: `tighten:${rx}` } : {}) } });
    }
  }
  if (requirements && openNets.size) {
    const measured = checkAcceptance(parseBoard(nameCopperNets(now).text), requirements, {violations: [], unconnected: 0, parity: 0});
    const widths = measured.results.A7_widths.undersize_length_mm as Record<string, number>;
    const pairs = measured.results.A8_pairs.detail as Record<string, unknown>;
    const coupling = measured.results.A8_pairs.coupling as Record<string, {length_difference_mm:number;skew_limit_mm:number;owner_skew_limit:boolean}>;
    const requirementNets = new Set(openNets);
    for (const c of Object.values(requirements.acceptance.net_classes.classes))
      for (const [p,n] of c.pairs ?? []) if (openNets.has(p) || openNets.has(n)) {requirementNets.add(p);requirementNets.add(n);}
    for (const net of requirementNets) if (scope.has(net) && (widths[net] || pairs[net]))
      advise("requirements", net, `Newly routed net fails A7 widths or A8 pair requirements. ${editRoutingFixes([net])}`);
    for (const [pair, metrics] of Object.entries(coupling))
      if (pair.split(" / ").some(n => openNets.has(n) && scope.has(n)) && metrics.owner_skew_limit && metrics.length_difference_mm > metrics.skew_limit_mm)
        advise("requirements", pair, `Newly routed pair skew ${metrics.length_difference_mm} mm exceeds A8 limit ${metrics.skew_limit_mm} mm. ${editRoutingFixes(pair.split(" / "))}`);
  }
  if(owner) {
    const measurements=measureOwnerRules(before,now,owner.rules,owner.sources);
    for(const rule of owner.rules.filter(r=>r.provenance==="owner-confirmed" && r.kind!=="recorded-decision")) {
      const m=measurements[rule.id];
      if(!m || m.pass!==true) add("owner_rule",rule.source,`${rule.id}: ${m ? JSON.stringify(m.after) : "measurement unavailable"}; confirmed owner limit ${JSON.stringify(rule.value)} (source: ${rule.source})`);
    }
  }
  const named = plan.also_change;
  return {
    pass: !violations.length,
    ...(plan.stack?.board_setup ? {setup_changes:{reason:plan.stack.board_setup.reason,
      before: boardDefinition(before, {...ledger, plan:{...plan, stack:{}}}),
      after: boardDefinition(now, {...ledger, plan:{...plan, stack:{}}})}} : {}),
    requirement_nets:[...openNets].filter(n=>scope.has(n)),
    width_items: Object.fromEntries(narrower.filter(w => !plan.allow_narrower?.nets.includes(w.net)).map(w => [w.net,w.items])),
    violations,
    advice,
    ...(protectedPairs.length ? {pair_metric_basis:"Edit skew sums planar segments + arcs, including stubs, excluding via barrels; A8 sums straight segments only (shown separately when different), and its pass excludes skew. Series parts / four-pad legs still use net copper sums, not a component-spanning path. Via balance counts imbalance only."} : {}),
    partner_changes: Object.keys(changes).filter(
      (n) => scope.has(n) && !(ledger.scope?.changed_nets ?? []).includes(n),
    ),
    routing_notes: [...routingNotes, ...protectedPairs
      .filter((p) => p.w <= 0 || p.gap <= 0)
      .map((p) => `${p.p} / ${p.n}: protected without dimensions; routed single-ended`)],
    ...(pairChanges.length
      ? { pair_changes: { reason: plan.allow_pair_change!.reason, pairs: pairChanges } }
      : {}),
    ...(violations.length && violations.every((v) => v.kind === "frozen_copper")
      ? {
          suggested_also_change: {
            nets: [
              ...new Set([...(plan.also_change?.nets ?? []), ...violations.map((v) => v.subject)]),
            ].sort(),
            reason: "explain why these nets must change",
          },
        }
      : {}),
    ...(plan.allow_narrower
      ? {
          narrowing: {
            reason: plan.allow_narrower.reason,
            nets: narrower.filter((w) => plan.allow_narrower!.nets.includes(w.net)).map(({net,old,new:width})=>({net,old,new:width})),
          },
        }
      : {}),
    widening: named
      ? {
          nets: named.nets,
          reason: named.reason,
          cost: Object.fromEntries(Object.entries(changes).filter(([n]) => named.nets.includes(n))),
        }
      : null,
  };
}
/** Name changed source objects without making UUIDs part of the meaning comparison. */
function objectNames(before: string, now: string, kind?: string) {
  const a = parseSexpr(before),
    b = parseSexpr(now);
  const nodes = (root: ReturnType<typeof parseSexpr>) => [
    ...root.filter((v): v is typeof root => Array.isArray(v) && (kind ? v[0] === kind :
      String(v[0]).startsWith("gr_") || ["setup", "general", "dimension", "target"].includes(String(v[0])))),
    ...(kind === "zone" ? [...kids(root, "footprint"), ...kids(root, "module")].flatMap(fp =>
      kids(fp, "zone").map(z => [...z, ["owner", referenceOf(fp)]])) : []),
  ];
  const previous = new Set(nodes(a).map((v) => JSON.stringify(v)));
  const next = new Set(nodes(b).map((v) => JSON.stringify(v)));
  return (
    [
      ...nodes(a).filter((v) => !next.has(JSON.stringify(v))),
      ...nodes(b).filter((v) => !previous.has(JSON.stringify(v))),
    ]
      .slice(0, 4)
      .map(
        (v) =>
          `${kid(v, "owner")?.[1] ?? ""} ${v[0]} ${kid(v, "name")?.[1] ?? kid(v, "uuid")?.[1] ?? kid(v, "tstamp")?.[1] ?? kid(v, "layer")?.[1] ?? "board"}`,
      )
      .join(", ") ||
    kind ||
    "board setup"
  );
}
/** Parse failures are refusals, never raw parser exceptions at an adoption door. */
export function checkEditContract(
  before: string,
  now: string,
  ledger: EditLedger,
  evidence?: NativeEvidence,
  requirements?: Requirements,
  owner?: {rules:OwnerRule[];sources:Record<string,unknown>},
): EditContractResult {
  try {
    return checkParsedEditContract(before, now, ledger, evidence,requirements,owner);
  } catch (e) {
    return {
      pass: false,
      violations: [
        {
          kind: "board",
          subject: "parse",
          detail: `Cannot verify board meaning: ${e instanceof Error ? e.message : String(e)}`,
        },
      ],
      widening: null,
    };
  }
}
export function editContractMessage(result: EditContractResult, workspace = "EDIT_WORKSPACE", context: EditReplyContext = {}): string {
  return compactEditContract(result, workspace, context);
}
export function editWideningMessage(result: EditContractResult): string {
  return [
    result.widening ? `also_change: ${JSON.stringify(result.widening)}` : "",
    result.pair_changes ? `allow_pair_change: ${JSON.stringify(result.pair_changes)}` : "",
    result.narrowing ? `allow_narrower: ${JSON.stringify(result.narrowing)}` : "",
  ]
    .filter(Boolean)
    .join("; ");
}

function allowanceProofCall(plan: EditPlan, field: string, value: unknown): string {
  return `board_edit ${JSON.stringify({mode:"proof",candidate:"CANDIDATE_FOLDER",plan:{id:plan.id,[field]:value}})}`;
}

/** Resolve the same actionable placeholders at every edit reporting surface. */
export function editReply(text: string, candidate: string, planId: string, workspace?: string): string {
  return text.replaceAll("EDIT_CANDIDATE", candidate).replaceAll("CANDIDATE_FOLDER", candidate)
    .replaceAll("ORIGINAL_PLAN_ID", planId).replaceAll('"plan":"ORIGINAL_PLAN.json"', '"plan":' + JSON.stringify({id:planId})).replaceAll("EDIT_WORKSPACE", workspace ?? "EDIT_WORKSPACE");
}

/** Pure callers without project files use the owner targets captured in the receipt. */
function recordedPairRequirements(pairs:readonly EditPair[]):Requirements {
 const classes = Object.fromEntries(pairs.map(p=>[p.rule_class ?? p.class,{
  ...(p.limits?.skew_max_mm !== undefined ? {intra_pair_skew_max_mm:p.limits.skew_max_mm} : {}),
  ...(p.limits?.coupled_share_min !== undefined ? {min_coupled_share:p.limits.coupled_share_min} : {}),
  ...(p.limits?.coupling_applies_from_mm !== undefined ? {coupling_applies_from_mm:p.limits.coupling_applies_from_mm} : {}),
 }]));
 return {acceptance:{net_classes:{classes},stack_policy:{copper_layers:[...new Set(pairs.flatMap(p=>p.layers ?? ["F.Cu","B.Cu"]))],plane_layers:[]}}} as unknown as Requirements;
}

/** Established facts about one dangling item: geometry, whether it existed before the edit, and whether its free end is
 *  the anchor KiCad names for a measured open connection. The anchor must reference this item itself and the matching end
 *  must touch no other copper of the net on the item's layers (a junction end is not free). Position alone is not enough. */
function danglingFacts(now: string, before: string, item: {net: string; span?: {start: number; end: number}}, uuid: string,
  unconnected: Array<{items?: Array<{uuid?: string; pos?: {x: number; y: number}}>}>) {
  const raw = item.span ? now.slice(item.span.start, item.span.end) : "";
  const kind = /^\(\s*(segment|arc|via)/.exec(raw)?.[1];
  const pt = (text: string, tag: string) => { const m = new RegExp(`\\(${tag}\\s+(-?[\\d.]+)\\s+(-?[\\d.]+)`).exec(text); return m ? {x: Number(m[1]), y: Number(m[2])} : null; };
  const layersOf = (text: string) => { const l = /\(layers?\s+([^)]*)\)/.exec(text)?.[1] ?? ""; return [...l.matchAll(/"?([^"\s]+)"?/g)].map(m => m[1]!); };
  const ends = (kind === "via" ? [pt(raw, "at")] : [pt(raw, "start"), pt(raw, "end")]).filter((p): p is {x: number; y: number} => !!p);
  const layers = layersOf(raw);
  const near = (a: {x: number; y: number}, b: {x: number; y: number}, tol = 0.01) => Math.hypot(a.x - b.x, a.y - b.y) <= tol;
  const toSegment = (p: {x: number; y: number}, a: {x: number; y: number}, b: {x: number; y: number}) => {
    const dx = b.x - a.x, dy = b.y - a.y, len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len)) : 0;
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
  };
  // Other copper of the same net (tracks and vias); an end touching any of it on a shared layer is not free.
  const others = [...now.matchAll(/\((segment|arc|via)\s[^]*?\(uuid\s+"?([^"\s)]+)"?\)\s*\)/g)]
    .filter(m => m[2] !== uuid && new RegExp(`\\(net\\s+"?${item.net.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"?\\)`).test(m[0]))
    .map(m => ({ kind: m[1]!, text: m[0], layers: layersOf(m[0]) }));
  const shares = (o: {layers: string[]}) => o.layers.some(l => l === "*.Cu" || layers.includes(l)) || layers.includes("*.Cu");
  const touches = (p: {x: number; y: number}) => others.some(o => {
    if (!shares(o) && o.kind !== "via") return false;
    if (o.kind === "via") { const at = pt(o.text, "at"), size = Number(/\(size\s+([\d.]+)/.exec(o.text)?.[1] ?? 0); return !!at && near(p, at, Math.max(0.01, size / 2)); }
    const a = pt(o.text, "start"), b = pt(o.text, "end"), w = Number(/\(width\s+([\d.]+)/.exec(o.text)?.[1] ?? 0);
    return !!a && !!b && toSegment(p, a, b) <= Math.max(0.01, w / 2);
  });
  const free = ends.filter(p => !touches(p));
  let atOpen: {x: number; y: number} | undefined;
  for (const u of unconnected) for (const it of u.items ?? [])
    if (!atOpen && it.uuid === uuid && it.pos) { const end = free.find(p => near(p, it.pos!)); if (end) atOpen = end; }
  return { kind, layer: layers.join("/") || undefined, atOpen, original: new RegExp(`\\((?:uuid|tstamp)\\s+"?${uuid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"?\\)`).test(before) };
}
