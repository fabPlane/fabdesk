/** Edit measurements shared by proof, repair and route scoring. No contract verdict. */
import { partDefinitions, planEffects, boardDefinition } from './meaning';
import { recordRepairWidths, recordMeasuredWidths, widthViolations, type RepairWidths, type MeasuredWidths } from './repair-width';
import { EDIT_NECKDOWN_LENGTH_MM } from '../lastmile/plans';
import { identifyEditPairs, pairScope, measureEditPair, pairAssessment, pairRegressions, type EditPair, type PairNumbers } from './pairs';
import { copperChanges } from './copper-items';
import { openConnections, type NativeEvidence } from './native-cleanup';
import type { ApplyLog } from './apply';
import type { ImpactReport } from './impact';
import { splitPin, type EditPlan } from './plan';
import { kid, kids, parseSexpr } from '../sexpr';
import { referenceOf } from './meaning';
import { g } from './fmt';
import { verifyRequestedMovePoses } from './move-effects';
import { compactEditContract, type EditReplyContext } from './reply';
export interface EditScope {
  version: 1;
  nets: string[];
  pairs?: EditPair[];
  changed_nets?: string[];
  repair_widths?: RepairWidths;
  measured_widths?: MeasuredWidths;
  requested_widths?: Record<string, {width: number; source: "agent_draw"}>;
  neck_allowance_mm?: number;
  requirement_nets?: string[];
}
export interface ConnectAttempt {
 net: string; router: string; settings: Record<string,unknown>; effective_settings: Record<string,unknown>;
 suggestion?: Record<string,unknown>;
 outcome: string; reason: string; folder: string; time_ms: number;
}
export interface EditLedger {
  connect_attempts?: ConnectAttempt[];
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
export interface EditMeasurements {
  /** Legacy presentation compatibility; measurements never refuse an operation. */
  pass?: boolean;
  request_readback?: EditViolation[];
  copper?: ReturnType<typeof copperChanges>;
  native?: NativeEvidence | undefined;
  setup_changes?: { reason: string; before: string; after: string };
  width_items?: Record<string, string[]>;
  violations: EditViolation[];
  advice?: EditViolation[];
  siblings?: string[];
  /** Explicit cleanup copy: measured, never promoted automatically. */
  cleanup?: { candidate: string; opens_before: number | null; opens_after: number | null; route_ends_removed: number; pass: boolean };
  pairs?: Array<{ pair: [string,string]; before: PairNumbers; after: PairNumbers; assessment: string }>;
  pair_changes?: {
    reason: string;
    pairs: Array<{ pair: [string, string]; before: PairNumbers; after: PairNumbers; assessment: string }>;
  };
  narrowing?: { reason: string; nets: Array<{ net: string; old: number; new: number }> };
  pair_metric_basis?: string;
  pair_width_facts?: string[];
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
  scope.measured_widths = recordMeasuredWidths(before, appliedBoard, scope.nets, EDIT_NECKDOWN_LENGTH_MM, ledger);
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

export function measureEdit(before: string, now: string, ledger: EditLedger, evidence?: NativeEvidence): EditMeasurements {
 const scope = new Set(scopeNets(ledger)), changes = copperChanges(before, now);
 const advice: EditViolation[] = [];
 const narrower = widthViolations(before, now, ledger.scope?.measured_widths ?? ledger.scope?.repair_widths ?? {}, Math.min(EDIT_NECKDOWN_LENGTH_MM, ledger.scope?.neck_allowance_mm ?? 0), ledger);
 for (const w of narrower) advice.push({kind:'width',subject:w.net,detail:`${w.old} → ${w.new} mm`,summary:`${w.old} → ${w.new} mm`});
 for (const [net,c] of Object.entries(changes)) if (!scope.has(net)) advice.push({kind:'frozen_copper',subject:net,detail:`${c.removed} removed, ${c.added} added outside the edit scope`});
 const pairs = (ledger.scope?.pairs ?? []).map(pair => ({pair:[pair.p,pair.n] as [string,string],before:measureEditPair(before,pair),after:measureEditPair(now,pair),assessment:''}));
 const open = new Set(evidence ? openConnections(now, evidence.after).map(c=>c.net) : []);
 for (const row of pairs) {
  const routed = row.after.p > 0 && row.after.n > 0 && !row.pair.some(n=>open.has(n));
  row.assessment = routed
   ? `${row.pair.join(' / ')}: planar copper ${row.before.p}/${row.before.n} → ${row.after.p}/${row.after.n} mm`
   : `${row.pair.join(' / ')}: not routed`;
  if (routed && pairRegressions(row.before,row.after).length) advice.push({kind:'pair',subject:row.pair.join(' / '),detail:row.assessment});
 }
 const request_readback: EditViolation[] = [];
 const plan=ledger.plan, ap=ledger.applied, effects=planEffects(ledger);
 const add = (kind:string,subject:string,detail:string) => request_readback.push({kind,subject,detail});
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
  const byRef = new Map([...partDefinitions(now).values()].map((p) => [p.ref, p]));
  for (const ref of effects.removed)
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
  for (const [ref, side] of effects.sides)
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
 return {violations:[],advice,request_readback,
  copper:changes, native:evidence,
  ...(ledger.plan.allow_narrower ? {narrowing:{reason:ledger.plan.allow_narrower.reason,nets:narrower.filter(w=>ledger.plan.allow_narrower!.nets.includes(w.net)).map(w=>({net:w.net,old:w.old,new:w.new}))}} : {}),
  width_items:Object.fromEntries(narrower.map(w=>[w.net,w.items])),
  ...(ledger.plan.stack?.board_setup ? {setup_changes:{reason:ledger.plan.stack.board_setup.reason,before:boardDefinition(before,{...ledger,plan:{...ledger.plan,stack:{}}}),after:boardDefinition(now,{...ledger,plan:{...ledger.plan,stack:{}}})}} : {}),
  partner_changes:Object.keys(changes).filter(n=>scope.has(n)&&!ledger.scope?.changed_nets?.includes(n)),
  pairs,
  ...(ledger.plan.allow_pair_change ? {pair_changes:{reason:ledger.plan.allow_pair_change.reason,pairs:pairs.filter(p=>ledger.plan.allow_pair_change!.pairs.some(ns=>ns.includes(p.pair[0])&&ns.includes(p.pair[1])))}} : {}),
  widening:ledger.plan.also_change ? {...ledger.plan.also_change,cost:Object.fromEntries(Object.entries(changes).filter(([n])=>ledger.plan.also_change!.nets.includes(n)))} : null};
}
export function editContractMessage(result: EditMeasurements, workspace = "EDIT_WORKSPACE", context: EditReplyContext = {}): string {
  return compactEditContract(result, workspace, context);
}
export function editWideningMessage(result: EditMeasurements): string {
  return [
    result.widening ? `also_change: ${JSON.stringify(result.widening)}` : "",
    result.pair_changes ? `allow_pair_change: ${JSON.stringify(result.pair_changes)}` : "",
    result.narrowing ? `allow_narrower: ${JSON.stringify(result.narrowing)}` : "",
  ]
    .filter(Boolean)
    .join("; ");
}

/** Resolve the same actionable placeholders at every edit reporting surface. */
export function editReply(text: string, candidate: string, planId: string, workspace?: string): string {
  return text.replaceAll("EDIT_CANDIDATE", candidate).replaceAll("CANDIDATE_FOLDER", candidate)
    .replaceAll("ORIGINAL_PLAN_ID", planId).replaceAll('"plan":"ORIGINAL_PLAN.json"', '"plan":' + JSON.stringify({id:planId})).replaceAll("EDIT_WORKSPACE", workspace ?? "EDIT_WORKSPACE");
}

