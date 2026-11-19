/** Compact external replies. Internal edit/bench results and saved evidence remain complete. */
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, isAbsolute } from "node:path";
import { edit } from "@fabdesk/board-workflow";

export async function saveEditResult(project: string, data: unknown): Promise<string> {
  const file = join(".fabdesk", "board", "replies", `${randomUUID()}.json`);
  await mkdir(dirname(join(project, file)), { recursive: true });
  await writeFile(join(project, file), JSON.stringify(data) + "\n");
  return file;
}
const local = (project: string, path: string) =>
  isAbsolute(path) ? relative(project, path) : path;

export function editSummary(r: edit.EditRunResult, project: string, record: string) {
  const dir = r.candidate ? local(project, r.candidate.dir) : undefined;
  const workspace = dir ? join(dir, ".lastmile") : undefined;
  const contract = r.proof?.contract ?? { pass: true, violations: [], widening: null };
  const reply = edit.editContractReply(contract, workspace ?? "EDIT_WORKSPACE", {
    ...(dir ? { candidate: dir } : {}),
    planId: r.planId,
    opens: r.opens ?? [],
  });
  return {
    stage: r.stage,
    verdict: r.verdict.split("\n")[0],
    pass: r.proof?.pass ?? r.verdict.startsWith("PASS"),
    stop: r.stop,
    planId: r.planId,
    ...(r.candidate ? { candidate: { dir }, workspace } : {}),
    counts: r.proof?.figures ?? {
      parts: Object.keys(r.impact.parts).length,
      nets: Object.keys(r.impact.nets).length,
    },
    findings:
      r.stage === "proof"
        ? reply.findings
        : [
            ...Object.entries(r.impact.nets).map(([subject, n]) => ({
              kind: "net",
              subject,
              measurement: `${n.status}; pads ${n.pads_before} → ${n.pads_after}; copper ${n.copper_mm} mm, ${n.vias} vias`,
            })),
            ...r.impact.review.map((subject) => ({
              kind: "review",
              subject,
              measurement: subject,
            })),
          ],
    next_calls: (r.stage === "proof"
      ? reply.next_calls
      : r.stage === "apply" && dir
        ? [
            {
              tool: "board_edit",
              arguments: { mode: "proof", candidate: dir, plan: { id: r.planId } },
            },
          ]
        : []) as Array<{ tool: string; arguments: unknown }>,
    opens: reply.opens,
    open_count: reply.open_count,
    files: {
      result: record,
      ...(dir
        ? {
            edit: join(dir, "edit.json"),
            ...(r.proof ? { candidate_relative: ["proof.json", "diff.json"] } : {}),
          }
        : {}),
    },
  };
}

export async function lastmileOutput(
  project: string,
  action: string,
  workspace: string,
  dir: string,
  figures: import("@fabdesk/board-workflow").lastmile.Figures,
  text: string,
  data: Record<string, unknown> = {},
  endpoints: Array<{ dir: string; opens: NonNullable<edit.EditRunResult["opens"]> }> = [],
) {
  const record = await saveEditResult(project, {
    text,
    figures,
    ...data,
    open_connections: endpoints,
  });
  type Candidate = { name: string; dir?: string; rejected: string[]; figures?: typeof figures };
  const candidates = Array.isArray(data.candidates) ? (data.candidates as Candidate[]) : [];
  const currentKeep = figures.keep;
  const alternative = !currentKeep?.violations.length
    ? candidates.find((c) => c.figures?.keep?.violations.length && c.dir)
    : undefined;
  const { keep, keepContext: context, ...counts } = alternative?.figures ?? figures;
  const candidate = local(project, alternative?.dir ?? dir),
    ws = local(project, workspace);
  const reply = edit.editContractReply(keep ?? { pass: true, violations: [], widening: null }, ws, {
    ...(context?.planId ? { candidate, planId: context.planId } : {}),
    includeNextSteps: !!context?.planId,
    record: join(candidate, ".lastmile/drc-run.json"),
    opens: endpoints.find((e) => e.dir === (alternative?.dir ?? dir))?.opens ?? [],
  });
  const ledger = await edit.editLedgerFile(alternative?.dir ?? dir);
  const files = {
    result: record,
    ...(ledger ? { edit: local(project, ledger) } : {}),
    ...(keep ? { keep: join(candidate, ".lastmile/keep.json") } : {}),
    drc: join(candidate, ".lastmile/drc-run.json"),
  };
  const verdict = text.trimStart().startsWith("{")
    ? `${action}: open ${counts.open}, A7 ${counts.a7}, A8 ${counts.a8}`
    : text.split("\n")[0];
  let remaining = 8;
  const json = {
    stage: action,
    verdict,
    pass:
      typeof data.all_pass === "boolean"
        ? data.all_pass
        : counts.open === 0 &&
          !Object.values(counts.drc).some(Boolean) &&
          counts.a7 === 0 &&
          counts.a8 === 0 &&
          (keep?.pass ?? true),
    workspace: ws,
    candidate,
    counts,
    figures: counts,
    findings: reply.findings,
    next_calls: reply.next_calls,
    open_connection_candidates: endpoints.length,
    open_connections: endpoints.slice(0, 8).map((e) => {
      const opens = e.opens.slice(0, remaining);
      remaining -= opens.length;
      return { dir: local(project, e.dir), opens, open_count: e.opens.length };
    }),
    files,
    ...Object.fromEntries(
      ["accepted", "step", "svg", "png"]
        .filter((k) => data[k] !== undefined)
        .map((k) => [k, data[k]]),
    ),
    ...(candidates.length
      ? {
          candidates: candidates
            .slice(0, 8)
            .map((c) => ({ name: c.name, dir: local(project, c.dir ?? ""), rejected: c.rejected })),
          candidate_count: candidates.length,
        }
      : {}),
  };
  return {
    text: [
      verdict,
      ...(data.accepted ? [`ACCEPT ${data.accepted}`] : []),
      reply.text,
      `Complete result: ${record}`,
    ].join("\n"),
    json,
  };
}
