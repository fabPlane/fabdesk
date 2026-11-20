import type { openConnections } from "./native-cleanup";
import type { EditContractResult } from "./contract";

export interface EditReplyContext {
  candidate?: string;
  planId?: string;
  record?: string;
  opens?: ReturnType<typeof openConnections>;
  repairNets?: string[];
  routers?: Array<string | { id: string; installsOnFirstUse: boolean }>;
  scopeNets?: string[];
  /** False only when the caller actually checked and could not read a ledger. */
  hasLedger?: boolean;
  repairWidths?: import("./repair-width").RepairWidths;
  /** Presentation budget: reduce reconnect choices before measured evidence. */
  reconnectLimit?: number;
  openLimit?: number;
  /** Presentation budget for general advice items; over-limit items (up to two) are always kept. */
  adviceLimit?: number;
  /** Under a tight budget, dangling items without route-end evidence collapse to one line per net. */
  danglingCompact?: boolean;
  netLimit?: number;
  includeNextSteps?: boolean;
  adopted?: boolean;
  /**
   * board_edit proof: the caller shows KiCad's report and the measured changes itself, so this reply carries only the
   * options (one call each): no findings, verdict, advice or allowance offers.
   */
  factsOnly?: boolean;
}

/** Presentation only: never remove evidence or alter the preservation decision. */
export function editContractReply(
  result: EditContractResult,
  workspace: string,
  context: EditReplyContext = {},
) {
  const calls = new Map<string, { tool: string; arguments: unknown }>();
  const fullFindings = result.violations.map((v) => ({
    kind: v.kind,
    subject: v.subject,
    measurement:
      v.summary ?? v.detail.split(/\. (?:Fix:|Accept:|Tune:|Restore |Re-apply |Correct )/)[0]!,
  }));
  const findings = groupFindings(fullFindings);
  const lines: string[] = context.factsOnly ? [] : result.violations.length
    ? [`${result.pass ? "Acceptance findings" : "FAIL edit contract"}: ${result.violations.length} finding(s).`]
    : [];
  const opens = context.opens ?? [];
  const routers = context.routers?.map(r => typeof r === "string" ? r : r.id);
  const routerLabel = (id: string) => context.routers?.some(r => typeof r !== "string" && r.id === id && r.installsOnFirstUse)
    ? `${id} (installs on first use)` : id === "freerouting" ? `${id} (PCB bridge jar)` : id === "fab_router" ? `${id} (PCB bridge)` : id;
  const accepted = [
    ...(result.narrowing?.nets.map((n) => ({
      kind: "accepted_width",
      subject: n.net,
      measurement: `${n.old} → ${n.new} mm`,
    })) ?? []),
    ...Object.entries(result.widening?.cost ?? {}).map(([subject, c]) => ({
      kind: "accepted_copper",
      subject,
      measurement: JSON.stringify(c),
    })),
    ...(result.pair_changes?.pairs.map((p) => ({
      kind: "accepted_pair",
      subject: p.pair.join(" / "),
      measurement: p.assessment,
    })) ?? []),
  ];
  if (!context.factsOnly) {
  for (const v of findings) lines.push(`${v.kind} ${v.subject}: ${v.measurement}`);
  for (const v of groupFindings(accepted)) lines.push(`${v.kind} ${v.subject}: ${v.measurement}`);
  const dangling = (result.advice ?? []).filter(v => v.kind === "leftover");
  // Over-limit measurements first: they must survive shortening (e.g. pair skew far beyond its limit).
  const general = (result.advice ?? []).filter(v => v.kind !== "leftover")
    .sort((a, b) => Number(/over limit/.test(b.summary ?? b.detail)) - Number(/over limit/.test(a.summary ?? a.detail)));
  // Established facts about dangling copper: never a veto, never labelled unused without evidence. Routed ends are always
  // listed; items without such evidence collapse to one line per net when the reply is shortened.
  const routedEnds = dangling.filter(v => v.next?.routeEnd), unexplained = dangling.filter(v => !v.next?.routeEnd);
  for (const v of routedEnds.slice(0, 8)) lines.push(`Dangling ${v.subject}: ${v.summary ?? v.detail}`);
  if (context.danglingCompact) {
    const byNet = new Map<string, number>();
    for (const v of unexplained) byNet.set(v.subject, (byNet.get(v.subject) ?? 0) + 1);
    for (const [net, n] of byNet) lines.push(`Dangling ${net}: ${n} item(s) with a free end; no measured open endpoint on them; purpose not established. Retained (KiCad warning); identities in the saved proof.`);
  } else {
    for (const v of unexplained.slice(0, 8)) lines.push(`Dangling ${v.subject}: ${v.summary ?? v.detail}`);
    if (unexplained.length > 8) lines.push(`+${unexplained.length - 8} more dangling items in the saved proof.`);
  }
  const overLimit = general.filter(v => /over limit/.test(v.summary ?? v.detail));
  const adviceLimit = Math.max(context.adviceLimit ?? 3, Math.min(overLimit.length, 2));
  const adviceText = (v: (typeof general)[number]) => `${v.subject}: ${v.summary ?? v.detail.split(/\. (?:Fix:|Accept:|Tune:)/)[0]} (source: ${v.kind === "pair" ? "pre-edit pair history / Fabdesk guidance" : "recorded copper / inferred edit scope"})`;
  if (general.length && !adviceLimit) lines.push(`Advice: ${general.length} measurement(s) in the saved proof.`);
  else if (general.length) lines.push("Advice: " + general.slice(0, adviceLimit).map(adviceText).join("; ") + (general.length > adviceLimit ? `; +${general.length - adviceLimit} in evidence` : ""));
  const shownOpens = opens.filter((o) => o.net !== "?").slice(0, context.openLimit ?? 8);
  for (const o of shownOpens)
    lines.push(
      `Open ${o.net}: ${o.endpoints.length ? o.endpoints.map((e) => `(${e.x ?? "?"},${e.y ?? "?"} ${e.layers.join("/") || e.layer || "layer unknown"})`).join(" → ") : "endpoints unavailable (see saved proof)"}`,
    );
  if (opens.length > shownOpens.length) lines.push(`+${opens.length - shownOpens.length} more open connections (see saved proof).`);
  }
  const hasCandidate = context.candidate !== undefined && !!context.planId;
  // Omitted scope means the caller did not supply it, not that the ledger is absent.
  const unreadableScope = context.hasLedger === false || result.violations.some(v => v.kind === "ledger" || v.kind === "scope");
  const showCalls = context.includeNextSteps !== false && hasCandidate;
  const showScopedCalls = showCalls && context.scopeNets !== undefined && !unreadableScope;
  if (!hasCandidate || unreadableScope)
    lines.push("No edit ledger: re-apply the edit with board_edit mode apply and the original plan to record scope, then prove the new candidate.");
  const steps = new Set<string>();
  const width = result.violations.filter((v) => v.next?.narrower).map((v) => v.subject);
  const pairs = result.violations.flatMap((v) => (v.next?.pair ? [v.next.pair] : []));
  const tune = [...new Set(result.violations.flatMap((v) => (v.next?.tune ? [v.next.tune] : [])))];
  const call = (tool: string, args: unknown) => {
    const key = `${tool} ${JSON.stringify(args)}`;
    calls.set(key, { tool, arguments: args });
    return key;
  };
  const candidate = context.candidate ?? "CANDIDATE_FOLDER";
  const plan = { id: context.planId ?? "ORIGINAL_PLAN_ID" };
  for(const sibling of result.siblings ?? []) {
    const c = result.cleanup && result.cleanup.candidate === sibling ? result.cleanup : null;
    steps.add(c
      ? `Cleanup copy (measured: opens ${c.opens_before ?? "?"} → ${c.opens_after ?? "?"}${c.route_ends_removed ? `; removes ${c.route_ends_removed} routed end(s) at open endpoints` : ""}${(c.opens_after ?? 0) > (c.opens_before ?? 0) ? "; loses connections" : ""}; original kept): ${call("board_edit",{mode:"proof",candidate:sibling,plan})}`
      : `Other candidate (not measured in this reply; proof shows its save check): ${call("board_edit",{mode:"proof",candidate:sibling,plan})}`);
  }
  const proof = (fields: object) =>
    call("board_edit", { mode: "proof", candidate, plan: { ...plan, ...fields } });
  const repair =
    opens.length > 0 ||
    (context.repairNets?.length ?? 0) > 0 ||
    result.violations.some((v) => ["width", "leftover"].includes(v.kind));
  if (repair) {
    const nets = [
      ...new Set([
        ...opens.map((o) => o.net),
        ...(context.repairNets ?? []),
        ...result.violations
          .filter((v) => ["width", "leftover"].includes(v.kind))
          .map((v) => v.subject),
      ]),
    ];
    steps.add(call("board_route", { action: "try", workspace, actions: ["finish"] }));
    const editable = (n: string) => !!n && n !== "?" && !!context.scopeNets?.includes(n);
    const skipped = [...new Set(opens.map(o => o.net))].filter(n => n && n !== "?" && !editable(n));
    if (showScopedCalls && skipped.length) lines.push(`Open ${skipped.join(", ")} is outside this edit; left as is. Include it with ${proof({also_change:{nets:skipped,reason:"repair these pre-existing opens"}})}`);
    const net = nets.find(editable);
    if (showScopedCalls && net && (!routers || routers.includes("krt")))
      steps.add(
        `Connect ${routerLabel("krt")} (repeat per net): ${call("board_edit", { mode: "proof", candidate, plan, connect: { net } })}`,
      );
    const named = [...new Set([...(opens.map(o=>o.net)), ...(context.repairNets ?? [])])].filter(editable).slice(0,context.netLimit ?? 8);
    if (showScopedCalls && named.length && routers) {
      const clear = named.filter(n => context.scopeNets?.includes(n));
      if (clear.length) steps.add(`Clear: ${call("board_edit",{mode:"proof",candidate,plan,draw:{clear_nets:clear}})}`);
      const fillRouters = routers.filter(r => r !== "krt");
      for (const [index, router] of fillRouters.entries()) {
        const routeCall = call("board_edit", {mode:"proof",candidate,plan,connect:{net:named[0],...(named.length>1 ? {nets:named.slice(1)} : {}),router}});
        if (index < (context.reconnectLimit ?? Infinity)) steps.add(`${routerLabel(router)}: ${routeCall}`);
      }
      const remainingRouters = fillRouters.slice(context.reconnectLimit ?? fillRouters.length);
      if (remainingRouters.length) steps.add(`Same connect call with router: ${remainingRouters.map(routerLabel).join(", ")}.`);
      if (routers.includes("krt")) {
        const pairCall = call("board_edit",{mode:"proof",candidate,plan,connect:{net:named[0],paired:true}});
        steps.add(context.reconnectLimit === undefined
          ? `KRT pair ${routerLabel("krt")}: ${pairCall}`
          : `KRT pair: same ${routerLabel("krt")} connect call with paired:true.`);
      }
      const end = opens.find(o=>o.net===named[0] && o.endpoints.length>=2);
      const [a,b] = end?.endpoints ?? [];
      const layers = (e: NonNullable<typeof a>) => e.layers.length ? e.layers : e.layer ? [e.layer] : [];
      const layer = a && b ? layers(a).find(l => layers(b).includes(l)) : undefined;
      if (layer && a?.x !== undefined && a?.y !== undefined && b?.x !== undefined && b?.y !== undefined)
        steps.add(`Draw (choose layer/width): ${call("board_edit",{mode:"proof",candidate,plan,draw:{tracks:[{net:named[0],layer,points:[[a.x,a.y],[b.x,b.y]],width:context.repairWidths?.[named[0]!]?.width ?? 0.2}]}})}`);
    }
    steps.add(call("board_route",{action:"view",workspace}));
    steps.add(proof({}));
  }
  if (tune.length) steps.add(call("board_route", { action: "try", workspace, actions: tune }));
  const allowances = {
    ...(width.length
      ? {
          allow_narrower: {
            nets: [...new Set(width)],
            reason: "accept the measured narrower repair",
          },
        }
      : {}),
    ...(pairs.length
      ? { allow_pair_change: { pairs, reason: "accept measured pair tradeoff" } }
      : {}),
    ...(result.suggested_also_change ? { also_change: result.suggested_also_change } : {}),
  };
  if (Object.keys(allowances).length && !context.factsOnly)
    steps.add(`Accept measured changes (keeps the current drawing): ${proof(allowances)}`);
  const restores: Record<string, string> = {
    zone: "Restore the named zone definitions, then re-apply.",
    board: "Restore the named board objects or setup rules, then re-apply.",
    part: "Restore the named footprints or revise their move/swap/remove plan, then re-apply.",
    requested_effect: "Correct the named plan effects and re-apply.",
    ledger: "Re-apply the edit to record a valid preservation ledger.",
    scope: "Re-apply the edit to record scope before repair.",
    pair_baseline: "Restore original pair copper, repair baseline opens, then re-apply.",
    frozen_copper: "Restore frozen copper or add the named nets to plan.also_change with a reason.",
  };
  if (!context.factsOnly) for (const v of result.violations)
    if (restores[v.kind] && !(v.kind === "frozen_copper" && result.suggested_also_change))
      steps.add(restores[v.kind]!);
  if (repair && showScopedCalls) {
    // No tip-by-tip delete offer: removing one dangling end exposes the next and can retreat routing. Whole-branch removal is
    // the measured cleanup copy above, which keeps the original.
    steps.add(
      "Hand route: draw tracks/vias on the same proof call; schema and plan.stack.copper_source guidance are saved.",
    );
  }
  if (context.candidate && !context.adopted)
    steps.add(`Save: ${call("board_edit", { mode: "proof", candidate, plan, adopt: true })}`);
  if (steps.size && showCalls) lines.push("Next steps", ...steps);
  if (context.record) lines.push(`Full detail: ${context.record}`);
  return {
    text: lines.join("\n"),
    findings,
    finding_count: fullFindings.length,
    accepted: groupFindings(accepted),
    next_calls: showCalls ? [...calls.values()] : [],
    opens: opens.slice(0, 8),
    open_count: opens.length,
  };
}

export function compactEditContract(
  result: EditContractResult,
  workspace: string,
  context: EditReplyContext = {},
): string {
  return editContractReply(result, workspace, context).text;
}

/** Group only presentation rows; allowance calls still name every affected subject. */
export function groupFindings<T extends { kind: string; subject: string; measurement: string }>(
  rows: T[],
): Array<{ kind: string; subject: string; measurement: string; count?: number }> {
  if (rows.length <= 12) return rows;
  const groups = new Map<string, T[]>();
  for (const row of rows) groups.set(row.kind, [...(groups.get(row.kind) ?? []), row]);
  const change = (r: T) => {
    const m = /(-?[\d.]+) → (-?[\d.]+)/.exec(r.measurement);
    return m ? Math.abs(Number(m[2]) - Number(m[1])) : 0;
  };
  return [...groups].map(([kind, items]) => ({
    kind,
    count: items.length,
    subject:
      items
        .slice(0, 3)
        .map((r) => r.subject)
        .join(", ") + ` (+${Math.max(0, items.length - 3)} more)`,
    measurement: `${items.length} findings; worst measured change: ${[...items].sort((a, b) => change(b) - change(a))[0]!.measurement}`,
  }));
}
