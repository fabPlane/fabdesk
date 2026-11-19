import { EDIT_NECKDOWN_LENGTH_MM } from "../lastmile/plans";
import {
  identifyEditPairs,
  pairScope,
  measureEditPair,
  pairRegressions,
  type EditPair,
  type PairNumbers,
} from "./pairs";
/** The same pure final gate is used by edit proof and every candidate adoption. */
import { recordRepairWidths, widthViolations, type RepairWidths } from "./repair-width";
import { newDangling, type NativeEvidence } from "./native-cleanup";
import { copperItems } from "./copper-items";
import { kid, kids, parseSexpr } from "../sexpr";
import { canonical, copperChanges, netResolver } from "./copper-items";
import type { ApplyLog } from "./apply";
import type { ImpactReport } from "./impact";
import { parsePlan, splitPin, type EditPlan } from "./plan";
import { moveEntries, verifyRequestedMovePoses } from "./move-effects";
export interface EditScope {
  version: 1;
  nets: string[];
  pairs?: EditPair[];
  changed_nets?: string[];
  repair_widths?: RepairWidths;
  neck_allowance_mm?: number;
}
export interface EditLedger {
  plan: EditPlan;
  impact: ImpactReport;
  applied: ApplyLog;
  scope?: EditScope;
}
export interface EditViolation {
  kind: string;
  subject: string;
  detail: string;
}
export interface EditContractResult {
  pass: boolean;
  violations: EditViolation[];
  pair_changes?: {
    reason: string;
    pairs: Array<{ pair: [string, string]; before: PairNumbers; after: PairNumbers }>;
  };
  narrowing?: { reason: string; nets: Array<{ net: string; old: number; new: number }> };
  pair_metric_basis?: string;
  partner_changes?: string[];
  routing_notes?: string[];
  widening: { nets: string[]; reason: string; cost: ReturnType<typeof copperChanges> } | null;
}
/** Legacy ledgers cannot honestly reconstruct measured post-apply scope after repair. Refuse rather than infer from repaired copper. */
export function scopeNets(ledger: EditLedger): string[] {
  return [
    ...new Set([...(ledger.scope?.nets ?? []), ...(ledger.plan.also_change?.nets ?? [])]),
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
  const scope: EditScope = {
    version: 1,
    nets: [
      ...new Set([
        ...measured,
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
          width: Math.max(pair.w, history?.minimum ?? 0),
          minimum: history?.minimum ?? pair.w,
        };
      }
  return scope;
}
function parts(text: string) {
  const root = parseSexpr(text),
    net = netResolver(root);
  return new Map(
    kids(root, "footprint")
      .concat(kids(root, "module"))
      .flatMap((fp) => {
        const ref =
          kids(fp, "property").find((p) => p[1] === "Reference")?.[2] ??
          kids(fp, "fp_text").find((p) => p[1] === "reference")?.[2];
        if (typeof ref !== "string") return [];
        const tr = kid(fp, "transform"),
          at = kid(fp, "at");
        const xy = tr ? kid(tr, "translate") : at;
        const angle = tr ? kid(tr, "rotate")?.[1] : at?.[3];
        const pose = [
          Number(xy?.[1] ?? 0),
          Number(xy?.[2] ?? 0),
          ((Number(angle ?? 0) % 360) + 360) % 360,
        ];
        const pins: Record<string, string[]> = {};
        for (const pad of kids(fp, "pad")) (pins[String(pad[1])] ??= []).push(net(pad));
        for (const nets of Object.values(pins)) nets.sort();
        return [[ref, { pose, side: String(kid(fp, "layer")?.[1] ?? "F.Cu"), pins }]] as const;
      }),
  );
}
export function checkEditContract(
  before: string,
  now: string,
  ledger: EditLedger,
  evidence?: NativeEvidence,
): EditContractResult {
  const violations: EditViolation[] = [],
    add = (kind: string, subject: string, detail: string) =>
      violations.push({ kind, subject, detail });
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
  const changes = copperChanges(before, now);
  for (const [net, c] of Object.entries(changes))
    if (!scope.has(net)) add("frozen_copper", net, `${c.removed} removed, ${c.added} added`);
  const zones = (text: string) => {
    const root = parseSexpr(text),
      net = netResolver(root);
    const omit = new Set([
      "uuid",
      "tstamp",
      "net",
      "net_name",
      "filled_polygon",
      "fill_segments",
      "filled_areas_thickness",
    ]);
    const entries = kids(root, "zone").map((z) => ({ owner: "board", z }));
    for (const fp of [...kids(root, "footprint"), ...kids(root, "module")]) {
      const ref =
        kids(fp, "property").find((p) => p[1] === "Reference")?.[2] ??
        kids(fp, "fp_text").find((p) => p[1] === "reference")?.[2];
      if (typeof ref !== "string") continue;
      if (
        plan.remove?.includes(ref) ||
        plan.add?.some((p) => p.ref === ref) ||
        plan.swap?.some((p) => p.ref === ref && p.footprint) ||
        plan.hole?.ref === ref
      )
        continue;
      entries.push(...kids(fp, "zone").map((z) => ({ owner: ref, z })));
    }
    return entries
      .map(({ owner, z }) => {
        const normalized = z.map((v) =>
          Array.isArray(v) && v[0] === "fill"
            ? v.filter((c) => !(Array.isArray(c) && c[0] === "island_removal_mode" && c[1] === "0"))
            : v,
        );
        return `${owner}:${net(z)}:${canonical(normalized, omit)}`;
      })
      .sort();
  };
  // No plan key in this round edits zone definitions. Named copper widening never authorizes a zone edit.
  if (JSON.stringify(zones(before)) !== JSON.stringify(zones(now)))
    add("zone", "definitions", "Zone net, layers, outline or settings changed.");
  const a = parts(before),
    b = parts(now);
  const moved = new Set([
    ...(plan.move ?? []).map((m) => m.ref),
    ...[ap.moves, ap.landing].flatMap((l) => (l ? moveEntries(l).map((m) => m.ref) : [])),
  ]);
  const removed = new Set(plan.remove ?? []),
    added = new Set((plan.add ?? []).map((p) => p.ref));
  const sides = new Map(
    [...(plan.move ?? []), ...(plan.swap ?? []), ...(plan.add ?? [])]
      .filter((p) => p.side)
      .map((p) => [p.ref, `${p.side![0]}.Cu`]),
  );
  for (const [ref, x] of a) {
    const y = b.get(ref);
    if (!y) {
      if (!removed.has(ref)) add("part", ref, "Unplanned removal.");
      continue;
    }
    if (!moved.has(ref) && JSON.stringify(x.pose) !== JSON.stringify(y.pose))
      add("part", ref, "Unplanned pose change.");
    if (!sides.has(ref) && x.side !== y.side) add("part", ref, "Unplanned side change.");
    for (const pin of new Set([...Object.keys(x.pins), ...Object.keys(y.pins)])) {
      const allowed = plan.net?.some((n) => n.pin === `${ref}.${pin}`);
      if (!allowed && JSON.stringify(x.pins[pin]) !== JSON.stringify(y.pins[pin]))
        add("part", `${ref}.${pin}`, "Unplanned pad net change.");
    }
  }
  for (const ref of b.keys())
    if (!a.has(ref) && !added.has(ref)) add("part", ref, "Unplanned addition.");
  for (const ref of removed)
    if (b.has(ref)) add("requested_effect", ref, "Requested removal missing.");
  for (const p of plan.add ?? []) {
    const part = b.get(p.ref);
    if (!part) add("requested_effect", p.ref, "Requested addition missing.");
    else {
      for (const [pin, net] of Object.entries(p.pins))
        if (!part.pins[pin]?.length || part.pins[pin]?.some((n) => n !== net))
          add("requested_effect", `${p.ref}.${pin}`, "Requested added pin net missing.");
    }
  }
  for (const [ref, side] of sides)
    if (b.get(ref)?.side !== side) add("requested_effect", ref, "Requested side missing.");
  for (const p of plan.net ?? []) {
    const [ref, pin] = splitPin(p.pin);
    if (!b.get(ref)?.pins[pin]?.length || b.get(ref)?.pins[pin]?.some((n) => n !== p.to))
      add("requested_effect", p.pin, `Requested net ${p.to} missing.`);
  }
  try {
    verifyRequestedMovePoses(now, plan, ap);
  } catch (e) {
    add("requested_effect", "move", e instanceof Error ? e.message : String(e));
  }
  if (!ledger.scope?.repair_widths) {
    const history = recordRepairWidths(before, before, [...scope]);
    for (const net of Object.keys(history))
      if (changes[net]?.added)
        add("width", net, "No recorded apply width; re-apply this edit before repairing copper.");
  }
  const narrower = widthViolations(
    before,
    now,
    ledger.scope?.repair_widths ?? {},
    ledger.scope?.neck_allowance_mm ?? 0,
    ledger,
  );
  for (const w of narrower)
    if (!plan.allow_narrower?.nets.includes(w.net))
      add(
        "width",
        w.net,
        `${w.old} → ${w.new} mm; repair copper is narrower than the recorded width. Re-apply with allow_narrower: { nets, reason } to accept named nets.`,
      );
  if (evidence) {
    try {
      for (const item of newDangling(before, now, scope, evidence))
        add("leftover", item.net, "New KiCad dangling track or via: " + item.identity);
    } catch (e) {
      add("leftover", "evidence", String(e));
    }
  }
  const realNets = new Set([...copperItems(before).keys(), ...copperItems(now).keys(), ...Array.from(parts(before).values()).flatMap(p=>Object.values(p.pins).flat()), ...Array.from(parts(now).values()).flatMap(p=>Object.values(p.pins).flat())]);
  for (const net of plan.allow_narrower?.nets ?? [])
    if (!scope.has(net) || !realNets.has(net))
      add("width", net, "allow_narrower must name an existing scope net");
  const pairChanges: Array<{ pair: [string, string]; before: PairNumbers; after: PairNumbers }> =
    [];
  // Always measure the immutable pre-edit board, never cut remnants or a later route.
  const protectedPairs = ledger.scope?.pairs ?? identifyEditPairs(before);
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
  for (const pair of protectedPairs) {
    if (
      !(evidence
        ? !(evidence.before.unconnected_items ?? [])
            .filter((v) => !v.excluded)
            .some((v) =>
              (v.items ?? []).some((i) =>
                [pair.p, pair.n].some((n) => i.description?.includes(`[${n}]`)),
              ),
            )
        : ap.before?.A1_connectivity)
    ) {
      if (changes[pair.p] || changes[pair.n])
        add(
          "pair_baseline",
          `${pair.p} / ${pair.n}`,
          "Pre-edit pair connectivity is not verified. Keep the original copper or verify the pre-edit native connectivity before repairing this pair.",
        );
      continue;
    }
    const old = measureEditPair(before, pair),
      next = measureEditPair(now, pair);
    const worse = pairRegressions(old, next);
    if (!worse.length) continue;
    const allowed = plan.allow_pair_change?.pairs.some(
      ([p, n]) => (p === pair.p && n === pair.n) || (p === pair.n && n === pair.p),
    );
    if (allowed) pairChanges.push({ pair: [pair.p, pair.n], before: old, after: next });
    else
      add(
        "pair",
        `${pair.p} / ${pair.n}`,
        `${worse.join(", ")}; before ${JSON.stringify(old)}; after ${JSON.stringify(next)}. Re-apply with allow_pair_change: ${JSON.stringify({ pairs: [[pair.p, pair.n]], reason: "explain why this pair may change" })}, or keep the original routing and revise the move.`,
      );
  }
  const named = plan.also_change;
  return {
    pass: !violations.length,
    violations,
    ...(protectedPairs.length ? {pair_metric_basis:"Skew is total planar routed length difference (including stubs, excluding via barrels); via balance counts imbalance only, so equal extra vias do not change it."} : {}),
    partner_changes: Object.keys(changes).filter(
      (n) => scope.has(n) && !(ledger.scope?.changed_nets ?? []).includes(n),
    ),
    routing_notes: protectedPairs
      .filter((p) => p.w <= 0 || p.gap <= 0)
      .map((p) => `${p.p} / ${p.n}: protected without dimensions; routed single-ended`),
    ...(pairChanges.length
      ? { pair_changes: { reason: plan.allow_pair_change!.reason, pairs: pairChanges } }
      : {}),
    ...(plan.allow_narrower
      ? {
          narrowing: {
            reason: plan.allow_narrower.reason,
            nets: narrower.filter((w) => plan.allow_narrower!.nets.includes(w.net)),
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
export function editContractMessage(result: EditContractResult): string {
  const copper = result.violations.filter((v) => v.kind === "frozen_copper");
  return `FAIL edit contract: ${result.violations
    .slice(0, 12)
    .map((v) => `${v.subject || "(no net)"}: ${v.detail}`)
    .join(
      "; ",
    )}${result.violations.length > 12 ? `; ${result.violations.length - 12} more` : ""}. Nothing was written to the project.${copper.length ? ` To allow those copper changes, re-apply with also_change: ${JSON.stringify({ nets: copper.map((v) => v.subject), reason: "explain why these nets must change" })}` : ""}`;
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
