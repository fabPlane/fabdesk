/** Explicit candidate copper writer ported from split/routing-candidates. */
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, basename, relative } from "node:path";
import { ToolError } from "./registry";
import type { ToolContext } from "./registry";
import { randomUUID } from "node:crypto";
import { z } from "zod/v4";
import { edit, layout, parseBoard, parseSexpr, kid, kids, readOperationInputs } from "@fabdesk/board-workflow";
export const Draw = z.object({
  tracks: z
    .array(
      z.object({
        net: z.string().min(1),
        layer: z.string().min(1),
        points: z.array(z.array(z.number().finite()).length(2)).min(2),
        width: z.number().positive(),
      }),
    )
    .default([]),
  vias: z
    .array(
      z.object({
        net: z.string().min(1),
        position: z.array(z.number().finite()).length(2),
        diameter: z.number().positive(),
        drill: z.number().positive(),
        layers: z.array(z.string()).length(2),
      }),
    )
    .default([]),
  clear_nets: z.array(z.string().min(1)).default([]).describe("Remove every segment, arc and via of these nets on this candidate."),
  deleteIds: z.array(z.string().min(1)).default([]),
  restore_nets: z.array(z.string().min(1)).default([]).describe("Put these nets' copper back as it is on the board before the edit (first, before the other operations)."),
  clean_dangling: z.array(z.string().min(1)).default([]).describe("Remove the copper KiCad reports dangling on these nets (last, after the other operations); an item whose removal would open a connection or add a KiCad error is kept. Every removed item is listed."),
});
export const RouterOptions = z.record(z.string(), z.union([z.string(), z.number().finite(), z.boolean(), z.array(z.union([z.string(), z.number().finite()]))]));
const Router = z.enum(["krt", "freerouting", "fab_router", "tracemaker"]);
export const Connect = z.object({
  router_options: RouterOptions.optional(),
  variants: z.array(z.object({router_options: RouterOptions, router: Router.optional(), movable_nets: z.array(z.string()).optional()})).min(1).max(6).optional(),
  keep: z.number().int().min(0).max(5).optional().describe("Zero-based variant index to adopt after comparison; omit to leave candidate copper unchanged."),
  net: z.string().min(1),
  nets: z.array(z.string().min(1)).optional().describe("Additional nets for a fill router; native copper on other nets is retained."),
  movable_nets: z.array(z.string().min(1)).optional().describe("Other nets whose tracks, arcs and vias this connect may rip and reroute; all other existing copper stays fixed. Changed nets appear in the proof."),
  router: z.enum(["krt", "freerouting", "fab_router", "tracemaker"]).optional(),
  paired: z.boolean().optional().describe("KRT: route only this net’s pair from the project inputs (default false: single-net route)."),
  layers: z.array(z.string().min(1)).min(1).optional(),
  width: z.number().positive().optional(),
});
export function manualCopper(text: string, input: z.input<typeof Draw>): string {
  return drawCopper(text,input).text;
}
export function drawCopper(text: string, input: z.input<typeof Draw>) {
  const parsed = Draw.safeParse(input);
  if (!parsed.success) throw new ToolError(`Invalid draw geometry: ${parsed.error.message}. Use finite mm coordinates, positive widths and via sizes, and two via layers.`,"invalid_args");
  const m = parsed.data,
    board = parseBoard(text);
  let out = text;
  const root = parseSexpr(text);
  const resolveNet = edit.netResolver(root);
  const declarations = kids(root, "net");
  const known = new Set([...board.pads, ...board.segments, ...board.vias].map(p => p.net));
  for (const node of [...kids(root,"arc"), ...kids(root,"zone")]) known.add(resolveNet(node));
  for (const n of declarations) known.add(String(n[n.length - 1]));
  const invalid = (message: string): never => {throw new ToolError(message,"invalid_args");};
  const layersHint = `Valid copper layers: ${board.copperLayers.join(", ")}. Use a listed layer in draw.`;
  const legacy = declarations.some(n => n.length > 2);
  const net = (n: string) => {
    if (
      !known.has(n)
    )
      invalid(`Unknown manual copper net: ${n}. Known nets: ${[...known].filter(Boolean).sort().join(", ")}. Use a listed net in draw or change pad nets with a new edit plan.`);
    if (legacy) {
      const declaration = declarations.find(d => resolveNet(["item", ["net", ...d.slice(1)]]) === n);
      if (!declaration) invalid(`Missing numeric net declaration: ${n}. Use a native saved board and retry draw.`);
      return String(declaration![1]);
    }
    return JSON.stringify(n);
  };
  const additions: string[] = [];
  const added: Array<{uuid:string;kind:"segment"|"via"}> = [];
  const uid = (kind:"segment"|"via") => {const uuid=randomUUID(); added.push({uuid,kind});return uuid;};
  for (const t of m.tracks) {
    net(t.net);
    if (!board.copperLayers.includes(t.layer)) invalid(`Unknown copper layer ${t.layer}. ${layersHint}`);
    for (let i = 1; i < t.points.length; i++) {
      const a = t.points[i - 1]!,
        b = t.points[i]!;
      if (a[0] === b[0] && a[1] === b[1]) invalid("Zero length segment. Use different consecutive track points in draw.");
      additions.push(
        `(segment (start ${a.join(" ")}) (end ${b.join(" ")}) (width ${t.width}) (layer ${JSON.stringify(t.layer)}) (net ${net(t.net)}) (uuid "${uid("segment")}"))`,
      );
    }
  }
  for (const v of m.vias) {
    if (
      v.drill >= v.diameter ||
      v.layers[0] === v.layers[1] ||
      v.layers.some((l) => !board.copperLayers.includes(l))
    )
      invalid(`Invalid via: drill must be smaller than diameter and layers must differ. ${layersHint}`);
    additions.push(
      `(via ${v.layers.includes(board.copperLayers[0]!) && v.layers.includes(board.copperLayers.at(-1)!) ? "" : v.layers.some(l => l===board.copperLayers[0] || l===board.copperLayers.at(-1)) ? "blind " : "buried "}(at ${v.position.join(" ")}) (size ${v.diameter}) (drill ${v.drill}) (layers ${v.layers.map((l) => JSON.stringify(l)).join(" ")}) (net ${net(v.net)}) (uuid "${uid("via")}"))`,
    );
  }
  for (const n of m.clear_nets) net(n);
  for (const item of copperSpans(out).filter(i => m.clear_nets.includes(i.net)).reverse())
    out = out.slice(0,item.start) + out.slice(item.end);
  // Native copper spans include arcs; repair/clear may already have removed a requested ID.
  const notFound: string[] = [];
  for (const id of m.deleteIds) {
    const matches = copperSpans(out).filter((x) => x.uuid === id);
    if (!matches.length) {
      notFound.push(id);
      continue;
    }
    if (matches.length !== 1)
      invalid(`Deletion ${id} matches ${matches.length} copper items; select exactly one segment, via or arc UUID. Use a UUID from drawn or read the candidate board, then retry deleteIds.`);
    const item = matches[0]!;
    out = out.slice(0, item.start) + out.slice(item.end);
  }
  return {text:out.slice(0, out.lastIndexOf(")")) + "\n" + additions.join("\n") + "\n)\n", added, notFound};
}
/**
 * Exact copper operations the agent asks for on its candidate, in order: restore nets from the board before the edit,
 * clear nets, delete items, draw tracks and vias, clean KiCad-dangling copper of named nets. Clear accounting is based on
 * immutable copper, never on a newly routed width. `drc` measures a board text with KiCad (needed for clean_dangling).
 */
export async function drawCandidate(dir: string, pcb: string, input: z.input<typeof Draw>, o: { drc?: (text: string) => Promise<edit.NativeDrc> } = {}) {
  const original0 = await readFile(pcb,"utf8");
  const restore = input.restore_nets ?? [];
  const sourceText = restore.length || (input.clean_dangling ?? []).length ? await readFile(join(dir,"before",relative(dir,pcb)),"utf8") : "";
  const beforeDraw = restore.length ? edit.revertNets(sourceText, original0, restore) : original0;
  const clear = input.clear_nets ?? [];
  const ledger = await edit.readEditLedger(dir);
  const drawing = drawCopper(beforeDraw,input) as ReturnType<typeof drawCopper> & { restored?: string[]; cleaned?: Array<{ uuid: string; net: string }>; kept?: Array<{uuid:string;net:string;reason:string}> };
  if (restore.length) drawing.restored = restore;
  const clean = input.clean_dangling ?? [];
  if (clean.length) {
    if (!o.drc) throw new ToolError("clean_dangling needs KiCad to measure the candidate; it is unavailable here", "unavailable");
    const empty: edit.NativeDrc = { violations: [], unconnected_items: [] };
    const result = await edit.nativeCleanup(sourceText, drawing.text, new Set(clean), empty, o.drc).catch(async (e) => { await writeFile(pcb, original0); throw e; });
    const kept = new Set(copperSpans(result.text).map((i) => i.uuid));
    drawing.cleaned = copperSpans(drawing.text).filter((i) => clean.includes(i.net) && i.uuid && !kept.has(i.uuid)).map((i) => ({ uuid: i.uuid, net: i.net }));
    drawing.kept = result.kept;
    drawing.text = result.text;
  }
  // removal accounting against the immutable board before the edit, for every net whose original copper this call
  // removed or put back (clear, restore, clean)
  const accounted = [...new Set([...clear, ...restore, ...(drawing.cleaned ?? []).map((i) => i.net)])];
  if (ledger?.scope && (input.tracks?.length || accounted.length)) {
    // Mixed draw widths use the same length-weighted choice as existing copper.
    const drawNets = [...new Set((input.tracks ?? []).map(t => t.net))];
    const drawOnly = drawCopper(original0, {...input, clear_nets:drawNets, deleteIds:[]}).text;
    const requested = edit.recordRepairWidths(drawOnly, drawOnly, drawNets);
    ledger.scope.requested_widths = {...ledger.scope.requested_widths, ...Object.fromEntries(Object.entries(requested).map(([net,w])=>[net,{width:w.width,source:"agent_draw" as const}]))};
    const original = await readFile(join(dir,"before",relative(dir,pcb)),"utf8");
    const measured = edit.recordRepairWidths(original,drawing.text,accounted,ledger.scope.neck_allowance_mm ?? 0,ledger);
    for (const widths of [ledger.scope.measured_widths, ledger.scope.repair_widths]) for (const n of accounted) {
      const saved = widths?.[n];
      if (saved) {
        const {removed_narrow, ...base} = saved;
        widths![n] = {...base,...(measured[n]?.removed_narrow ? {removed_narrow:measured[n]!.removed_narrow} : {})};
      }
    }
    if (clear.length) (ledger.copper_clear_history ??= []).push({nets:clear,removed:copperSpans(beforeDraw).filter(i=>clear.includes(i.net)).length});
    const file = await edit.editLedgerFile(dir);
    await writeFile(file!,JSON.stringify(ledger,null,2)+"\n");
  }
  await writeFile(pcb,drawing.text);
  return drawing;
}
function copperSpans(text: string) {
  const resolve = edit.netResolver(parseSexpr(text));
  return layout.copperItems(text).map(({ span: [start, end] }) => {
    const node = parseSexpr(text.slice(start, end));
    return {
      start,
      end,
      net: resolve(node),
      uuid: String(kid(node, "uuid")?.[1] ?? kid(node, "tstamp")?.[1] ?? ""),
    };
  });
}

/** One native project pair supplies both the route stage and the copper merge set. */
export function pairedConnectPlan(req: import("@fabdesk/board-workflow").OperationInputs, c: z.infer<typeof Connect>) {
  const entries = Object.values(req.acceptance.net_classes.classes);
  const matches = entries.flatMap(rule => (rule.pairs ?? []).filter(pair => pair.includes(c.net)).map(pair => ({rule, pair})));
  const match = matches[0];
  if (!match) throw new Error(`No routable project pair for ${c.net}; set pair width/gap in project inputs.`);
  if (matches.some(m => m.pair.join("\0") !== match.pair.join("\0"))) throw new Error(`Ambiguous project pair for ${c.net}`);
  const {rule, pair} = match;
  const width = c.width ?? rule.diff_pair_width, gap = rule.diff_pair_gap;
  if (!width || gap === undefined) throw new Error(`Missing project pair width/gap for ${c.net}`);
  const plan: layout.KrtPlan = {merge:"replace", common:["--escalation","off","--no-fix-drc-settings"], stages:[{
    name:"connect-pair", tool:"route_diff", args:["--nets",...pair,"--layers",...(c.layers ?? rule.layers ?? layout.signalLayers(req.acceptance)),"--track-width",String(width),"--diff-pair-gap",String(gap)]
  }]};
  return {plan, nets:[...pair]};
}

/** PR 4's KRT connect path, without its router catalog or temporary ledger mutation. */
export async function connectCandidate(ctx: ToolContext, dir: string, pcb: string, input: z.infer<typeof Connect>, bench?: Awaited<ReturnType<typeof import("./tools/board-lastmile-actions").openBench>>) {
  const c = Connect.parse(input);
  if (c.keep !== undefined && c.variants && c.keep >= c.variants.length) throw new Error("keep requires a valid zero-based variants index");
  const { runConnectExperiments } = await import("./connect-experiments");
  return runConnectExperiments(ctx,dir,pcb,c,bench,connectOne);
}
async function connectOne(ctx: ToolContext, dir: string, pcb: string, c: z.infer<typeof Connect>, bench?: Awaited<ReturnType<typeof import("./tools/board-lastmile-actions").openBench>>) {
  const text = await readFile(pcb, "utf8"), board = parseBoard(text);
  if (![...board.pads, ...board.segments, ...board.vias].some(p => p.net === c.net)) throw new Error("Unknown connect net " + c.net);
  if (c.layers?.some(l => !board.copperLayers.includes(l))) throw new Error("Unknown connect copper layer");
  if ((!c.router || c.router === "krt") && c.nets?.length) throw new Error("KRT connect takes one net per call; omit nets or choose a fill router");
  if (c.router && c.router!=="krt" && (c.layers || c.paired)) throw new Error("Fill routers use their supported layers and do not take pair-coupled routing; choose router krt or draw to request explicit layers/pair routing");
  if (c.paired && c.movable_nets?.length) throw new Error("movable_nets currently requires single-net KRT routing; omit paired");
  const ledger = await edit.readEditLedger(dir);
  const known = new Set([...board.pads,...board.segments,...board.vias].map(p=>p.net));
  for(const n of [...(c.nets ?? []), ...(c.movable_nets ?? [])]) if(!known.has(n)) throw new Error(`Unknown connect net ${n}`);
  const req = await readOperationInputs(dir);

  const opened = bench ?? await (await import("./tools/board-lastmile-actions")).openBench(ctx, join(dir, ".lastmile"), req);
  const { host, deps } = opened;
  const out = join(dir, ".lastmile", "connect-" + randomUUID());
  await mkdir(join(dir,".lastmile"),{recursive:true});
  // Native KiCad evidence, never the router's reconciliation-subset summary, gates
  // collateral copper. Measure disposable files: the candidate is written only at commit.
  const measure = async (file: string, name: string) => {
    const report = join(out,name + ".json");
    try {
      await host.scoreDrc(file,report,false);
      const native = JSON.parse(await readFile(report,"utf8"));
      if (!Array.isArray(native.unconnected_items)) throw new Error("KiCad report has no unconnected_items array");
      return {opens:edit.openConnections(await readFile(file,"utf8"),native),error:undefined};
    } catch (error) {
      return {opens:undefined,error:error instanceof Error ? error.message : String(error)};
    }
  };
  const commit = async (proposed: string) => {
    // Routers work in a copy. The native candidate is still the baseline here;
    // the router has now created the attempt folder, which retains both reports.
    const before = c.movable_nets?.length ? await measure(pcb,"connect-before-drc") : undefined;
    const trial = join(out,basename(pcb));
    await writeFile(trial,proposed);
    for (const ext of ["kicad_pro","kicad_dru"]) {
      await copyFile(pcb.replace(/\.kicad_pcb$/,"."+ext),trial.replace(/\.kicad_pcb$/,"."+ext)).catch((e: NodeJS.ErrnoException)=>{if(e.code !== "ENOENT") throw e;});
    }
    const after = await measure(trial,"connect-native-drc");
    // This is an editable candidate: retain the route and let the agent judge the measured changes.
    await writeFile(pcb,proposed);
    const measurementError = before?.error ?? after.error;
    return {opens:after.opens,rejected:false,
      line:[movedCopperLine(text,proposed,c.movable_nets ?? [],before?.opens,after.opens),
        ...(measurementError ? [`KiCad connectivity could not be measured (${measurementError}); router result in ${relative(dir,out)}`] : [])].filter(Boolean).join("\n")};
  };
  if (c.router && c.router !== "krt") {
    if (Object.keys(c.router_options ?? {}).length) throw new Error(`${c.router}: no options (bridge API does not expose CLI options)`);
    const engine = deps(c.router).engine;
    const result = await engine.run({type:"fill",router:c.router,nets:[c.net,...(c.nets ?? []),...(c.movable_nets ?? [])],movableNets:c.movable_nets,...(c.width!==undefined ? {connect:{net:c.net,width:c.width,movable_nets:c.movable_nets}} : {})},{cur:dir,out,start:dir,pcb:relative(dir,pcb),signal:ctx.signal ?? new AbortController().signal});
    if ("error" in result) throw new Error(result.error);
    const proposed = await readFile(join(result.dir,relative(dir,pcb)),"utf8");
    await writeFile(join(out,"route-result.json"),JSON.stringify({...result.info,nets:[c.net,...(c.nets ?? []),...(c.movable_nets ?? [])],movableNets:c.movable_nets},null,2)+"\n");
    const transaction = await commit(proposed);
    const said = typeof (result.info as {message?:unknown}|undefined)?.message === "string" ? (result.info as {message:string}).message.trim() : "";
    const widthNote = measuredWidthDeltaLine(text, proposed, c.net, c.width ?? ledger?.scope?.measured_widths?.[c.net]?.minimum);
    return boundConnectReply([transaction.line,`${c.router}: ${said || "finished without a message"}`,widthNote,nativeConnectEndpoints(c,transaction.opens),fillConnectFacts(result.info ?? {}),`Its result: ${relative(dir,join(out,"route-result.json"))}.`].filter(Boolean).join("\n"));
  }
  const paired = c.paired ? pairedConnectPlan(req,c) : undefined;
  const plan: layout.KrtPlan = paired?.plan ?? {
    merge: "replace", common: ["--escalation", "off", "--no-fix-drc-settings"],
    stages: [{name:"connect-net",tool:"route",args:["--nets",c.net,"--layers",...(c.layers ?? layout.signalLayers(req.acceptance)),...(c.width ? ["--track-width",String(c.width)] : []),"--neckdown-length","0.9","--neckdown-taper-length","0"]}]
  };
  const { applyConnectOptions } = await import("./connect-options");
  const admission = await host.admit?.("router","board_edit connect",[dir],{engine:"krt"});
  try {
  await applyConnectOptions(host,plan,c.router_options ?? {},join(dir,".lastmile",".options-"+basename(out)));
  const r = await layout.routeKrt(host, { placed:dir, out, pcbName:relative(dir,pcb), stem:basename(pcb,".kicad_pcb"), req, plan, score:false, budgetMs:180000, ...(paired ? {pairedNets:paired.nets} : {connect:c}) });
  const tail = await krtLogTail(out);
  await writeFile(join(out,"route-result.json"),JSON.stringify({...r,log_tail:tail},null,2)+"\n");
  const routed = await readFile(join(out,"routed-native-names.kicad_pcb"),"utf8").catch(error=>{throw new Error(boundConnectReply(`KRT ${c.net}: connect failed; nothing else changed.\n${krtConnectFacts(c,r.stages,undefined,undefined,relative(dir,join(out,"route-result.json")),r.error ?? String(error))}\n${r.error ?? String(error)}; artifacts: ${out}`));});
  // Native merge retains footprints, zones and all non-copper content.
  const mergedText = layout.replaceCopper(text,routed,new Set(paired?.nets ?? [c.net,...(c.movable_nets ?? [])])).text;
  const transaction = await commit(mergedText);
  const opens = transaction.opens;
  const facts = krtConnectFacts(paired ? {...c,nets:paired.nets} : c, r.stages, opens, {candidate:relative(ctx.requireProject().dir,dir), plan:{id:ledger?.plan?.id ?? "original-plan-id"}},relative(dir,join(out,"route-result.json")),r.error);

  return boundConnectReply([transaction.line, krtConnectOutcome(c.net,tail,r.error,r.stages), measuredWidthDeltaLine(text, mergedText, c.net, c.width ?? ledger?.scope?.measured_widths?.[c.net]?.minimum), facts, ...(r.keep_notices ?? [])].filter(Boolean).join("\n"));
  } finally { admission?.release(); }
}

/** Report measured copper widths for `net` after a connect step, flagging any narrowing below `expectedMinMm`. */
export function measuredWidthDeltaLine(
  beforePcb: string,
  afterPcb: string,
  net: string,
  expectedMinMm?: number,
): string {
  const widthsOf = (pcb: string) =>
    parseBoard(layout.nameCopperNets(pcb).text)
      .segments.filter((s) => s.net === net && Number.isFinite(s.w))
      .map((s) => s.w);
  const before = widthsOf(beforePcb);
  const after = widthsOf(afterPcb);
  if (!after.length) return "";
  const afterMin = Math.min(...after);
  const afterMax = Math.max(...after);
  const floor = expectedMinMm ?? (before.length ? Math.min(...before) : undefined);
  const span = afterMin === afterMax ? `${afterMin} mm` : `${afterMin}–${afterMax} mm`;
  if (floor !== undefined && afterMin + 1e-4 < floor) {
    return `Measured ${net} copper width: ${span} (${after.length} segments) — WARNING: narrower than expected ${floor} mm.`;
  }
  return `Measured ${net} copper width: ${span} (${after.length} segments).`;
}

export function krtConnectOutcome(net: string, tail: string[], error?: string, stages: Array<Record<string, unknown>> = []): string {
  const skipped = stages.filter(s=>s["skipped"]).map(s=>`${s["name"]} (${s["tool"]}) skipped: ${s["skipped"]}`);
  // Keep skips visible even when another stage has a summary or a log.
  if (skipped.length) return `KRT ${net}: ${skipped.join("; ")}${stages.some(s=>!s["skipped"]) ? "; " + krtConnectOutcome(net,tail,error,stages.filter(s=>!s["skipped"])) : error ? `; ${error}` : ""}.`;
  const pairs = new Map<string,string>();
  const details = new Map<string, {members: string; delta: string}>();
  type PairDetail = {pair: string; p_net?: string; n_net?: string; delta_mm?: number | null; delta_before_mm?: number | null};
  for (const stage of stages) {
    const summary = stage["JSON_SUMMARY"] as Record<string,unknown> | undefined;
    if (!summary) continue;
    const matching = (summary["intra_pair_matching"] as PairDetail[] | undefined) ?? [];
    const reports = (summary["pair_reports"] as PairDetail[] | undefined) ?? [];
    for (const row of [...reports, ...matching]) {
      const previous = details.get(row.pair);
      const members = row.p_net && row.n_net ? `${row.p_net} / ${row.n_net}` : previous?.members ?? row.pair;
      const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
      const delta = finite(row.delta_mm)
        ? `intra-pair delta ${finite(row.delta_before_mm) ? `${row.delta_before_mm} → ` : ""}${row.delta_mm} mm`
        : finite(row.delta_before_mm) ? `intra-pair delta before ${row.delta_before_mm} mm` : previous?.delta ?? "";
      details.set(row.pair, {members, delta});
    }
    for (const [key,label] of [["routed_diff_pairs","routed coupled"],["single_ended_diff_pairs","routed single-ended"],["failed_diff_pairs","failed"],["member_incomplete_pairs","failed (member incomplete)"]] as const)
      for (const pair of (summary[key] as string[] | undefined) ?? []) pairs.set(pair,label);
  }
  if (pairs.size) return `KRT ${net}: ${[...pairs].map(([pair,label]) => {
    const detail = details.get(pair);
    return `${detail?.members ?? pair}: ${label}${detail?.delta ? ` (${detail.delta})` : ""}`;
  }).join("; ")}.`;

  const outcome = tail.map(l=>l.trim()).filter(l=>/^(?:Single-ended:|Differential.*routed|Pairs.*routed)/i.test(l));
  const summary = stages.map(s=>s["JSON_SUMMARY"] as Record<string,unknown> | undefined).filter(s=>s !== undefined).at(-1);
  if (!outcome.length && summary) return `KRT ${net}: router summary: ${summary["successful"] ?? "unrecorded"} successful; ${summary["failed"] ?? "unrecorded"} failed. Full outcome in route-result.json.`;
  if (!outcome.length && tail.length) return `KRT ${net}: ${tail.map(l=>l.trim()).join(" | ")}`;
  if (!outcome.length && !stages.length) return `KRT ${net}: no stages recorded${error ? ` (${error})` : ""}.`;
  return outcome.length ? `KRT ${net}: ${outcome.join("; ")}` : `KRT ${net}: routing outcome unavailable${error ? ` (${error})` : ""}.`;
}

/** KRT's own words: the last lines of each log it wrote for this connect (what it routed, what failed and why), whole lines. */
async function krtLogTail(out: string, lines = 8): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const logs = (await readdir(out).catch(() => [] as string[])).filter((n) => n.endsWith(".log")).sort();
  const tail: string[] = [];
  for (const name of logs) {
    const all = (await readFile(join(out, name), "utf8").catch(() => "")).split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
    const kept = [...new Set([...all.filter(l=>/^(?:Single-ended:|Differential.*routed|Pairs.*routed)/i.test(l.trim())), ...all.slice(-lines)])];
    if (kept.length) tail.push(`KRT ${name} (last ${kept.length} lines):`, ...kept.map((l) => `  ${l}`));
  }
  return tail;
}

function krtSummaryFailed(s: Record<string,unknown> | undefined): boolean {
  return !!s && (Number(s["failed"]) > 0 || ["failed_diff_pairs","member_incomplete_pairs","pad_pairs_open"].some(key=>Array.isArray(s[key]) && s[key].length > 0));
}

// The complete connect note is at most 3200 UTF-16 code units; facts at most
// 2400. Full logs and summaries remain in route-result.json and sibling logs.
export function boundConnectReply(text: string, limit = 3200): string {
  const suffix = "\nFurther details omitted; see full router result and sibling logs.";
  if (text.length <= limit) return text;
  const kept: string[] = [];
  let used = 0;
  for (const line of text.split("\n")) {
    if (used + line.length + 1 > limit-suffix.length) break;
    kept.push(line);
    used += line.length + 1;
  }
  // Omit whole lines so an offered retry never becomes a partial JSON call.
  return kept.join("\n") + suffix;
}
function pairedConnectNets(c: z.infer<typeof Connect>, req: Parameters<typeof pairedConnectPlan>[0]) {
  return c.paired ? pairedConnectPlan(req,c).nets : [c.net,...(c.nets ?? [])];
}
function movedCopperLine(before: string, after: string, movable: string[], beforeOpens?: ReturnType<typeof edit.openConnections>, afterOpens?: ReturnType<typeof edit.openConnections>): string {
  const diff = edit.diffBoards(before,after);
  const changes = edit.copperChanges(before,after);
  const moved = movable.filter(n=>changes[n]).map(n=>{
    const [a,b] = diff.copper_changed_nets[n] ?? [0,0];
    const d = b-a;
    const opens = (items: typeof beforeOpens) => items ? items.filter(o=>o.net===n).length : "not measured";
    return `${n} ${d>=0 ? "+" : ""}${d.toFixed(2)} mm (open ${opens(beforeOpens)} → ${opens(afterOpens)})`;
  });
  return moved.length ? `moved: ${moved.join(", ")}.` : "";
}
export function nativeConnectEndpoints(c: z.infer<typeof Connect>, opens?: ReturnType<typeof edit.openConnections>): string {
  const requested = new Set([c.net,...(c.nets ?? [])]);
  const endpoint = (p: {x:number|null;y:number|null;layers:string[]} | undefined) => p && p.x !== null && p.y !== null ? `${Number(p.x.toFixed(2))}, ${Number(p.y.toFixed(2))} on ${p.layers.join("/") || "unrecorded layer"}` : "not recorded";
  return "Native KiCad endpoints: " + (opens === undefined ? "unavailable." : opens.filter(o=>requested.has(o.net)).map(o=>`${o.net}: From ${endpoint(o.endpoints[0])} to ${endpoint(o.endpoints[1])}`).join("; ") || "no requested-net opens.");
}

/** Router observations, copied without interpreting their causal claims. */
export function krtConnectFacts(c: z.infer<typeof Connect>, stages: Array<Record<string, unknown>>, opens?: ReturnType<typeof edit.openConnections>, retry?: {candidate:string;plan:{id:string}}, resultFile = "route-result.json", routerError?: string): string {
  const finalSummaries = stages.map(s=>s["JSON_SUMMARY"]).filter(Boolean) as Array<Record<string, unknown>>;
  const summaries = stages.flatMap(s=>s["JSON_SUMMARIES"] ?? (s["JSON_SUMMARY"] ? [s["JSON_SUMMARY"]] : [])) as Array<Record<string, unknown>>;
  const blockers = [...new Set(summaries.flatMap(s=> (s["blockers"] as Array<{blocked_by?: Array<{net:string;preexisting?:boolean}>}> ?? []).flatMap(b=>b.blocked_by ?? []).filter(b=>b.preexisting).map(b=>b.net)))];
  const observations = layout.krtDiagnosticLines(stages.flatMap(s=>s["router_observations"] as string[] ?? []));
  const failed = finalSummaries.some(krtSummaryFailed) || !!opens?.some(o=>o.net===c.net);
  const priority = [
    nativeConnectEndpoints(c,opens),
    `Movable nets: ${c.movable_nets?.join(", ") || "none"}; ${c.paired && !summaries.some(s=>Object.keys(s["env_knobs"] as object ?? {}).length) ? "other-net movability unavailable" : "other nets fixed in this call"}.`,
    ...(blockers.length ? [`Router-observed pre-existing blockers (not a proven minimal set): ${blockers.join(", ")}.`] : []),
    `Full router result: ${resultFile}`,
  ].join("\n");
  // Diagnostics consume only the space left after evidence and retry syntax.
  const boundedPriority = boundConnectReply(priority,2400);
  const remaining = 2400-boundedPriority.length-1;
  const diagnostics = observations.length && remaining >= 80 ? boundConnectReply(observations.join("\n"),remaining) : "";
  return [boundedPriority,diagnostics].filter(Boolean).join("\n");
}

export function fillConnectFacts(info: Record<string, unknown>): string {
  const r = info["report"] as {wallMs?:number;timedOut?:boolean;unrouted?:unknown[];diagnostics?:{passes:number;solverOpens:{after:number};stoppedBy:string};log?:string[]} | undefined;
  const report = r && typeof r === "object" ? r : undefined;
  const nativeRemaining = info["engine"] === "tracemaker" ? undefined : report?.unrouted?.length;
  const timedOut = info["engine"] === "tracemaker" ? undefined : report?.timedOut;
  return [
    "Routed the board in a copy and copied back the selected nets; other nets retain their native copper.",
    ...(report?.diagnostics ? [`Passes used: ${report.diagnostics.passes}; solver remaining: ${report.diagnostics.solverOpens.after}; stopped by: ${report.diagnostics.stoppedBy}.`] : []),
    ...(report?.wallMs !== undefined ? [`Time used: ${report.wallMs} ms.`] : []),
    ...(timedOut !== undefined ? [`Timed out: ${timedOut}.`] : []),
    ...(nativeRemaining !== undefined ? [`Native remaining: ${nativeRemaining}.`] : []),
    ...(info["artifacts"] ? [`Artifacts: ${info["artifacts"]}.`] : []),
  ].join("\n");
}
