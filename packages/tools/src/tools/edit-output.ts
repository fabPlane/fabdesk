/** Compact external replies. Internal edit/bench results and saved evidence remain complete. */
import {krtRetry,KRT_SETTINGS} from "../connect-retry";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, readdir, stat, rm } from "node:fs/promises";
import { dirname, join, relative, isAbsolute } from "node:path";
import { edit, layout } from "@fabdesk/board-workflow";
import { bridgeRouterReady } from "../routers/registry";
import { TOOL_CONTRACT_VERSION } from "../registry";

/** Read capabilities without starting installs. fab_router is supplied by the PCB bridge. */
export async function reconnectRouters(ctx: import("../registry").ToolContext): Promise<NonNullable<edit.EditReplyContext["routers"]>> {
  const bridge = await Promise.resolve().then(() => ctx.services.design?.status()).catch(() => null);
  return [...(bridgeRouterReady(bridge, "fab_router") ? ["fab_router"] : []), ...(bridgeRouterReady(bridge, "freerouting") ? ["freerouting"] : []),
    ...(ctx.services.routers?.list?.().routers.filter(r => ["krt","tracemaker"].includes(r.id) && (r.ready || ctx.services.routers?.canAutoInstall?.(r.id))).map(r => r.ready ? r.id : {id:r.id,installsOnFirstUse:true}) ?? [])];
}

/** Readiness uses the same bridge capability check as connect, not a separate local jar install. */
export async function routerReadinessLine(ctx: import("../registry").ToolContext): Promise<string> {
  const bridge = await Promise.resolve().then(() => ctx.services.design?.status()).catch(() => undefined);
  return ctx.services.routers?.readinessLine?.(bridge) ?? "";
}

/** Ledger attempts include settings and failures; older artifact-only attempts remain readable. */
export async function readConnectRuns(candidate: string): Promise<Array<{net:string;router:string;settings?:Record<string,unknown>;suggestion?:Record<string,unknown>;suggestion_tried?:boolean}>> {
  const root = join(candidate,".lastmile");
  const runs: Array<{net:string;router:string;settings?:Record<string,unknown>;suggestion?:Record<string,unknown>;suggestion_tried?:boolean}> = (await edit.readEditLedger(candidate))?.connect_attempts?.map(a=>({net:a.net,router:a.router,settings:a.settings,...(a.suggestion ? {suggestion:a.suggestion,suggestion_tried:false} : {})})) ?? [];
  const key=(s:Record<string,unknown>)=>JSON.stringify(Object.entries(s).sort(([a],[b])=>a.localeCompare(b)));
  for(const row of runs) if(row.suggestion) row.suggestion_tried=runs.some(r=>r.net===row.net && r.router===row.router && r.settings && key(r.settings)===key(row.suggestion!));
  for (const name of (await readdir(root).catch(()=>[])).filter(n=>n.startsWith("connect-"))) {
    const json = async (file:string) => {try {return JSON.parse(await readFile(join(root,name,file),"utf8"));} catch {return null;}};
    const result = await json("route-result.json");
    if (result?.engine && Array.isArray(result.nets)) for (const net of result.nets) runs.push({net,router:result.engine});
    const plan = await json("plan.json");
    const record = await json("krt.json");
    if (record) for (const st of plan?.stages ?? []) {
      if (!record.stages?.some((r:{name:string})=>r.name===st.name)) continue;
      const args: string[] = st.args ?? [];
      const i = args.indexOf("--nets");
      const selectors: string[] = [];
      if (i >= 0) for (const arg of args.slice(i+1)) {if (arg.startsWith("--")) break; selectors.push(arg);}
      for (const net of selectors) {
        const original = layout.applyAliases(net,plan.unaliases ?? []);
        runs.push({net:original,router:"krt"});
      }
    }
  }
  return runs;
}

/** Count the MCP envelope too; a SHA-256 digest always has 64 hex characters. */
export function editWireSize(text: string, json: object, board?: unknown): number {
  return JSON.stringify({content:[{type:"text",text}],structuredContent:{...json,...(board ? {_board:board} : {}),_contract:{version:TOOL_CONTRACT_VERSION,sha256:"x".repeat(64)}}}).length;
}
export const EDIT_REPLY_LIMIT = 50;
export async function saveEditResult(
  project: string,
  data: unknown,
  suffix = "",
): Promise<{ file: string | null; error?: string }> {
  const folder = join(project, ".fabdesk/board/replies");
  const file = join(".fabdesk/board/replies", `${randomUUID()}${suffix}.json`);
  try {
    await mkdir(folder, { recursive: true });
    await writeFile(join(project, file), JSON.stringify(data, null, 2) + "\n");
  } catch (e) {
    return {
      file: null,
      error: `full result not saved: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  // Retention is independent of saving: a cleanup error must never hide a reply.
  try {
    const entries = await Promise.all(
      (await readdir(folder))
        .filter((n) => n.endsWith(".json") && !n.endsWith(".plan.json"))
        .map(async (name) => ({ name, mtime: (await stat(join(folder, name))).mtimeMs })),
    );
    entries.sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));
    for (const entry of entries.slice(EDIT_REPLY_LIMIT))
      await rm(join(folder, entry.name), { force: true });
  } catch {}
  return { file };
}
const local = (project: string, path: string) =>
  isAbsolute(path) ? relative(project, path) : path;

export function editPresentation(
  r: edit.EditRunResult,
  project: string,
  record: string | null,
  plan?: unknown,
  options: edit.EditReplyContext = {},
  budget: { measure: (text: string, json: object) => number; limit?: number } = {measure:editWireSize},
) {
  const dir = r.candidate ? local(project, r.candidate.dir) : undefined;
  const workspace = dir ? join(dir, ".lastmile") : undefined;
  const baseContract = r.proof?.contract ?? { pass: true, violations: [], widening: null };
  // A proof is presented as measurement: the acceptance judge's failures are not added (they stay in proof.json).
  const contract = r.stage === "proof" ? baseContract : {
    ...baseContract,
    violations: [
      ...baseContract.violations,
      ...(r.proof?.failing ?? [])
        .filter((k) => k !== "edit contract" && k !== "adoption preconditions")
        .map((subject) => ({
          kind: "acceptance",
          subject,
          detail: `${subject} failed; open ${r.proof?.figures.open ?? "?"}, DRC ${Object.values(r.proof?.figures.drc ?? {}).reduce((a, b) => a + b, 0)}`,
        })),
    ],
  };
  const replyContext: edit.EditReplyContext = {
    ...(dir ? { candidate: dir } : {}),
    ...options,
    planId: r.planId,
    opens: r.opens ?? [],
    ...((r.opens?.length ?? 0) > 0 || (r.proof?.figures.open ?? 0) > 0
      ? { repairNets: r.repair?.routeAgain ?? [] }
      : {}),
    ...(r.stage === "proof" ? { factsOnly: true } : {}),
  };
  const reply = edit.editContractReply(contract, workspace ?? "EDIT_WORKSPACE", replyContext);
  let displayedReply = reply.text;
  const evidence = r.proof?.native_evidence;
  const comparisons = evidence ? edit.editMeasurementComparisons(evidence.after, evidence.before, r.diff, options.previousMeasurement, record) : null;
  const kicad = comparisons?.uneditedLines ?? [];
  const proof = r.stage === "proof";
  const nativeCounts = (d: edit.NativeDrc) => {
    const live = (xs: edit.NativeFinding[] | undefined) => (xs ?? []).filter((x) => !x.excluded && x.severity !== "exclusion");
    const v = live(d.violations);
    return { errors: v.filter((x) => x.severity === "error").length, unconnected: live(d.unconnected_items).length, warnings: v.filter((x) => x.severity === "warning").length };
  };
  // each router result: its own words, KiCad's open count before and after, and whether the repair applied it
  const attempts = (r.repair?.attempts ?? []).map((a) => ({ action: a.action, ...(a.engines?.length ? { engines: a.engines } : {}), ...(a.message ? { message: a.message } : {}),
    ...(a.from !== undefined ? { open_before: a.from } : {}), ...(a.open !== undefined ? { open_after: a.open } : {}), ...(a.applied !== undefined ? { applied: a.applied } : {}) }));
  const json = {
    ...(r.stage === "proof" ? {since_previous: comparisons?.since_previous ?? {status:"unavailable"}, since_unedited: comparisons?.since_unedited ?? {status:"unavailable"}} : {}),
    stage: r.stage,
    verdict: r.stage === "proof" ? (kicad[0] ?? "KiCad DRC of the candidate did not run") : r.verdict.split("\n")[0]!.replace(/^PASS impact$/, "Edit preview").replace(/^FAIL refs not on board:/, "Refs not on board:"),
    ...(r.stage === "proof" ? {} : { pass: r.verdict.startsWith("PASS") }),
    stop: r.stop,
    planId: r.planId,
    ...(r.candidate ? { candidate: { dir }, workspace } : {}),
    ...(r.repair?.attempts ? {router_attempts:attempts} : {}),
    counts: proof ? (evidence ? { kicad: nativeCounts(evidence.after), kicad_before: nativeCounts(evidence.before) } : {}) : r.proof?.figures ?? {
      parts: Object.keys(r.impact.parts).length,
      nets: Object.keys(r.impact.nets).length,
    },
    findings:
      proof
        ? kicad.slice(1).map((measurement) => ({ kind: "kicad", measurement }))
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
    ...(r.diff?.pair_lengths ? {pair_lengths:r.diff.pair_lengths} : {}),
    ...(proof ? { finding_count: Math.max(kicad.length - 1, 0) } : { finding_count: reply.finding_count, accepted: reply.accepted }),
    opens: proof ? (r.opens ?? []) : options.routers ? [...new Map(reply.opens.map(o=>[JSON.stringify(o),o])).values()] : reply.opens,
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
  if (r.stage === "impact" && json.pass && !r.stop && plan)
    json.next_calls.push({ tool: "board_edit", arguments: { mode: "full", plan } });
  const attemptLines = () => attempts.length ? [
    "Router results (each router's own words; KiCad's open connections before → after; whether the repair applied it; every result stays in the candidate's .lastmile workspace):",
    ...attempts.map(a => `${a.action}${a.engines?.length ? ` (${a.engines.join(", ")})` : ""}: ${[
      a.message ?? "",
      a.open_before !== undefined && a.open_after !== undefined ? `open ${a.open_before} → ${a.open_after}` : "",
      a.applied === undefined ? "" : a.applied ? "applied" : "not applied",
    ].filter(Boolean).join("; ") || "no message"}`),
  ] : [];
  // Lead with this call's measurement changes; the unedited-board item list has a stated cap and full evidence handle.
  const factLines = () => !proof ? [] : [
    ...(comparisons?.deltaLines ?? []),
    ...(evidence ? kicad : ["KiCad DRC of the candidate did not run."]),
    ...(r.diff ? edit.changeFacts(r.diff).filter(l=>!l.startsWith("Pair ")) : []),
    ...(r.diff?.pair_lengths ?? []).map(p=>{
      const prev=options.previousMeasurement?.diff?.pair_lengths?.find(x=>x.pair.join()===p.pair.join());
      const f=(v:unknown)=>v===null||v===undefined ? "unavailable" : String(v);
      const path=p.pad_to_pad?.after;
      const pathNote=path && [path.p_mm,path.n_mm,path.difference_mm].every(n=>n===null || n===undefined) ? `; pad-to-pad: ${path.reason ?? "unavailable"}` : path ? `; pad-to-pad length difference ${f(p.pad_to_pad?.before?.difference_mm)} → ${f(prev?.pad_to_pad?.after?.difference_mm)} → ${f(path.difference_mm)} mm (P ${f(path.p_mm)}, N ${f(path.n_mm)})${path.reason ? `; ${path.reason}` : ""}` : "";
      return `Pair ${p.pair.join(" / ")} before edit → previous → now: length difference ${f(p.difference[0])} → ${f(prev?.difference[1])} → ${f(p.difference[1])} mm (${p.pair.map((n,i)=>`${n} ${f(p.before[i])} → ${f(prev?.after[i])} → ${f(p.after[i])}`).join(", ")}); KiCad total track length${pathNote}.`;
    }),
    ...(r.proof?.contract.pair_width_facts ?? []),
    ...((r.proof?.contract.advice ?? []).some(v => v.kind === "width") ? [
      "Track widths narrowed: " + (r.proof?.contract.advice ?? []).filter(v => v.kind === "width").slice(0,3).map(v => `${v.subject} ${v.summary ?? v.detail}`).join("; ") + "; full measurements in files.result.",
    ] : []),
  ];
  const autoKrt = attempts.filter(a=>a.engines?.includes("krt") || /^KRT:/.test(a.message ?? ""));
  const repairRetry = autoKrt.length && r.opens?.length && !options.connectRuns?.length ? [
    `Router: ${JSON.stringify(autoKrt.at(-1)?.message ?? r.repair?.note)}`,
    `Retry board_edit: ${JSON.stringify(krtRetry({net:r.opens[0]!.net},autoKrt.at(-1)?.message ?? "",options.adopted ? undefined : dir,r.planId+(options.adopted ? "-continue" : "")))}`,
  ] : [];
  const proofText = (display: string) => (proof ? [
    ...factLines(),
    ...(autoKrt.length ? [KRT_SETTINGS] : []),
    ...attemptLines(),
    ...repairRetry,
    ...(r.proof?.contract.setup_changes ? [`Declared setup change: ${r.proof.contract.setup_changes.reason}; before/after measurements in files.result.`] : []),
    display,
  ] : [r.verdict.split("\n")[0]!.replace(/^PASS impact$/, "Edit preview").replace(/^FAIL refs not on board:/, "Refs not on board:"), display]).filter(Boolean).join("\n");
  const nextText =
    json.next_calls.map((c) => `${c.tool} ${JSON.stringify(c.arguments)}`).join("\n") ||
    "Resolve the reported plan issues and REVIEW choices, then rerun mode impact.";
  return {
    json,
    nextText,
    proofText: proofText(displayedReply),
  };
}
export function editSummary(r: edit.EditRunResult, project: string, record: string | null) {
  return editPresentation(r, project, record).json;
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
  routers?: edit.EditReplyContext["routers"],
) {
  const saved = await saveEditResult(project, {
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
  const ledgerContext = await edit.readEditLedger(alternative?.dir ?? dir).catch(() => null);
  const reply = edit.editContractReply(keep ?? { pass: true, violations: [], widening: null }, ws, {
    ...(context?.planId ? { candidate, planId: context.planId } : {}),
    includeNextSteps: !!context?.planId,
    hasLedger: !!ledgerContext,
    ...(routers ? {routers} : {}),
    ...(ledgerContext ? {scopeNets:edit.scopeNets(ledgerContext), ...((ledgerContext.scope?.measured_widths ?? ledgerContext.scope?.repair_widths) ? {repairWidths:ledgerContext.scope!.measured_widths ?? ledgerContext.scope!.repair_widths!} : {})} : {}),
    connectRuns: await readConnectRuns(alternative?.dir ?? dir),
    adopted: data.adopted === true,
    record: join(candidate, ".lastmile/drc-run.json"),
    opens: endpoints.find((e) => e.dir === (alternative?.dir ?? dir))?.opens ?? [],
  });
  const ledger = await edit.editLedgerFile(alternative?.dir ?? dir).catch(() => null);
  const files = {
    result: saved.file,
    ...(ledger ? { edit: local(project, ledger) } : {}),
    ...(keep ? { keep: join(candidate, ".lastmile/keep.json") } : {}),
    drc: join(candidate, ".lastmile/drc-run.json"),
  };
  const verdict = text.trimStart().startsWith("{")
    ? `${action}: open ${counts.open}, A7 ${counts.a7}, A8 ${counts.a8}`
    : text.split("\n")[0];
  let remaining = 8;
  const json = {
    ...data,
    ...(Array.isArray(data.history)
      ? {
          history: data.history.map((h: { figures?: typeof figures }) => {
            const { keep, keepContext, ...measured } = h.figures ?? {};
            return { ...h, figures: measured };
          }),
        }
      : {}),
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
    next_calls: [...reply.next_calls, ...((data.next_calls as typeof reply.next_calls | undefined) ?? [])],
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
          candidates: candidates.slice(0, 8).map((c) => {
            const { keep, keepContext, ...figures } = c.figures ?? {};
            return { ...c, dir: local(project, c.dir ?? ""), figures };
          }),
          candidate_count: candidates.length,
        }
      : {}),
  };
  return {
    text: [
      stripContractBlocks(
        (action === "validate" || action === "revalidate") && text.trimStart().startsWith("{")
          ? JSON.stringify({ ...data, figures: counts }, null, 1)
          : text,
      ),
      reply.text,
      saved.error ?? `Complete result: ${saved.file}`,
    ]
      .filter(Boolean)
      .join("\n"),
    json,
  };
}
function stripContractBlocks(text: string): string {
  let skip = false;
  return text
    .split("\n")
    .filter((line) => {
      if (/^(PASS|FAIL) edit contract:/.test(line)) {
        skip = true;
        return false;
      }
      if (skip && line.startsWith("Full detail:")) {
        skip = false;
        return false;
      }
      return !skip;
    })
    .join("\n");
}

/** Actionable note text stays in the text block; structured consumers get a compact signal. */
export function routingNoteSummaries(note: string): Array<{ code: string; message: string }> {
  const rows = new Map<string, { code: string; message: string }>();
  for (const line of note.split("\n").filter(Boolean)) {
    const row = /(?:KRT|freerouting|fab_router|tracemaker) connect failed/i.test(line)
      ? { code: "connect_failed", message: "Connect failed; use draw or repair router setup." }
      : /narrow.*cannot.*express/i.test(line)
        ? {
            code: "width_budget_not_supported",
            message: "Router cannot express saved width budgets; proof measures them.",
          }
        : /rip victims/i.test(line)
          ? {
              code: "rip_scope_limited",
              message: "Rip victims stay within the selected floor group.",
            }
          : /pair stages/i.test(line)
            ? {
                code: "pair_floor_limitation",
                message: "Separate member floors unavailable; proof checks pairs.",
              }
            : /saved floors/i.test(line)
              ? {
                  code: "width_floors",
                  message: "Saved routing floors apply; see text for values and repair choices.",
                }
              : { code: "routing_note", message: "See the routing outcome in the text block." };
    rows.set(row.code, row);
  }
  return [...rows.values()];
}
