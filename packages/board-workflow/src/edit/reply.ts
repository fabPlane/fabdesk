import type { openConnections } from "./native-cleanup";
import type { EditContractResult } from "./contract";

export interface EditReplyContext {
  candidate?: string;
  planId?: string;
  record?: string;
  opens?: ReturnType<typeof openConnections>;
  repairNets?: string[];
  includeNextSteps?: boolean;
  adopted?: boolean;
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
  const lines = result.violations.length
    ? [`${result.pass ? "Acceptance findings" : "FAIL edit contract"}: ${result.violations.length} finding(s).`]
    : [];
  for (const v of findings) lines.push(`${v.kind} ${v.subject}: ${v.measurement}`);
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
  for (const v of groupFindings(accepted)) lines.push(`${v.kind} ${v.subject}: ${v.measurement}`);
  const opens = context.opens ?? [];
  for (const o of opens.filter((o) => o.net !== "?" && o.endpoints.length >= 2).slice(0, 8))
    lines.push(
      `Open ${o.net}: ${o.endpoints.map((e) => `(${e.x ?? "?"},${e.y ?? "?"} ${e.layers.join("/") || e.layer || "layer unknown"})`).join(" → ")}`,
    );
  if (opens.length > 8) lines.push(`+${opens.length - 8} more open connections (see saved proof).`);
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
    const net = nets.find((n) => n && n !== "?");
    if (net)
      steps.add(
        `Connect (repeat per net): ${call("board_edit", { mode: "proof", candidate, plan, connect: { net } })}`,
      );
    if (opens.length)
      steps.add("Open connections cannot be accepted for adoption; connect them and prove again.");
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
  if (Object.keys(allowances).length)
    steps.add(`Accept measured changes (keeps the current drawing): ${proof(allowances)}`);
  const restores: Record<string, string> = {
    zone: "Restore the named zone definitions, then re-apply.",
    board: "Restore the named board objects or setup rules, then re-apply.",
    part: "Restore the named footprints or revise their move/swap/remove plan, then re-apply.",
    requested_effect: "Correct the named plan effects and re-apply.",
    ledger: "Re-apply the edit to record a valid preservation ledger.",
    scope: "Re-apply the edit to record scope before repair.",
    pair_baseline: "Restore original pair copper, repair baseline opens, then re-apply.",
    leftover:
      "Connect or remove unused copper with draw.deleteIds; dangling copper cannot be kept.",
    frozen_copper: "Restore frozen copper or add the named nets to plan.also_change with a reason.",
  };
  for (const v of result.violations)
    if (restores[v.kind] && !(v.kind === "frozen_copper" && result.suggested_also_change))
      steps.add(restores[v.kind]!);
  if (repair) {
    const ids = result.violations.flatMap((v) => (v.next?.deleteId ? [v.next.deleteId] : []));
    if (ids.length)
      steps.add(
        `Remove unused copper: ${call("board_edit", { mode: "proof", candidate, plan, draw: { deleteIds: [...new Set(ids)] } })}`,
      );
    steps.add(
      "Hand route: draw tracks/vias on the same proof call; schema and plan.stack.copper_source guidance are saved.",
    );
  }
  if (context.candidate && !context.adopted)
    steps.add(
      `Adopt after passing: ${call("board_edit", { mode: "proof", candidate, plan, adopt: true })}`,
    );
  if (steps.size && context.includeNextSteps !== false) lines.push("Next steps", ...steps);
  if (context.record) lines.push(`Full detail: ${context.record}`);
  return {
    text: lines.join("\n"),
    findings,
    finding_count: fullFindings.length,
    accepted: groupFindings(accepted),
    next_calls: context.includeNextSteps === false ? [] : [...calls.values()],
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
