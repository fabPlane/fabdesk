import { krtKeepoutInput } from "./krt-keepouts";
import { quote } from "../sexpr";
import type { EditLedger } from "../edit/measurements";
import { scopeNets } from "../edit/measurements";
import { readRoutingKeep, adaptRoutingKeep } from "../edit/routing-keep";
import { readKeep, keepNets } from "../lastmile/keep";
import { parseBoard } from "../board";
/**
 * Routing a placed board with a staged plan: KiCadRoutingTools stages (`routeKrt`, port of `route_krt.py`) and the
 * TraceMaker session + CLI pipeline (`routePipeline`, port of `route_pipeline.py`). Each ends with `scoreRoute`.
 * The engines are programs run through `host.spawn`; this file owns the plan, the working copies and the merge.
 */
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { OperationRules, OperationInputs } from "../operation-input-types";
import { checkPlanesPlan, powerEscape, powerPlanes } from "../power/index";
import { readJsonOrNull } from "../files";
import { FlowError, requireEngine, type LayoutHost } from "./ctx";
import { krtPaths, krtRouterScript, routeSummaries, type KrtStageDiagnostics } from "./engines";
import { pathExists } from "./fsx";
import {
  applyAliases,
  avoidLayersInPlan,
  boardPlan,
  expandArgs,
  pairClasses,
  pairLayers,
  signalLayers,
  BUILTIN_PLANS,
  type ExpandedPlan,
  type KrtPlan,
  type Selectors,
} from "./plan";
import { applyNetclasses, copyDir, scoreRoute } from "./score";
import {
  checkKrtOverrides,
  hasKrtOverrides,
  hasPairStageOptions,
  krtStageCommand,
  pairOptionsInPlan,
  KRT_OVERRIDE_FILE,
  KRT_OVERRIDE_SCRIPT,
  type PairOptionsRecord,
  type PairStageOptions,
} from "./krt-override";
import { appendBeforeClose, convertTransforms } from "./text";

/** Router progress is measured stage status, never an invocation or machine record. */
export function krtStageProgress(name: string, args: string[], wallS: number, summary: Record<string, unknown>): string {
  const i=args.indexOf("--nets");
  const nets=i<0 ? [] : args.slice(i+1).filter((_,j,a)=>a.slice(0,j+1).every(v=>!v.startsWith("--")));
  const min=summary["JSON_SUMMARY_MIN"] as {pad_pairs_open?:{count?:number}} | undefined;
  return `KRT ${name}${nets.length ? `; nets ${nets.join(", ")}` : ""}${min?.pad_pairs_open?.count !== undefined ? `; open ${min.pad_pairs_open.count}` : ""}; ${wallS}s`;
}

/** A plan by reference: a JSON file, or `builtin:<role>`. */
export async function loadPlan(ref: string): Promise<KrtPlan> {
  if (ref.startsWith("builtin:")) {
    const p = BUILTIN_PLANS[ref.slice(8)];
    if (!p) throw new FlowError(`no builtin plan ${ref}`);
    return structuredClone(p) as KrtPlan;
  }
  return JSON.parse(await readFile(ref, "utf8")) as KrtPlan;
}

/** Literal names in a caller-authored stage are explicit routing choices; macros keep their scope semantics. */
function explicitStageNets(args: string[], known: Set<string>): string[] {
  const nets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token.startsWith("--nets=")) nets.push(token.slice(7));
    else if (token === "--nets")
      while (i + 1 < args.length && !args[i + 1]!.startsWith("--")) nets.push(args[++i]!);
  }
  return nets.filter(n=>known.has(n));
}

const q = (s: string) => `"${s}"`;

export interface RouteKrtOptions {
  /** Explicit nets selected by the caller, independent of edit scope. */
  selectedNets?: string[];
  /** Restrict explicit paired connect to these project pair members. */
  pairedNets?: string[];
  /** Explicit single-net routing; proof still measures the requested width against the edit. */
  connect?: { movable_nets?: string[] | undefined; net: string; width?: number | undefined; layers?: string[] | undefined };
  placed: string;
  pcbName?: string;
  out: string;
  /** A plan file, `builtin:<role>`, or the plan itself (a last-mile step carries its edited copy). */
  plan: string | KrtPlan;
  stem: string;
  req: OperationInputs;
  score: boolean;
  /** Wall-clock budget for the whole run (the toolkit killed the process at its budget). */
  budgetMs?: number;
  /** Layers kept out of reach after the plan's macros expand (`avoidLayersInPlan`: inner left out, outer costed). */
  avoidLayers?: readonly string[];
  /**
   * Options for the plan's pair stages (`route_diff`), applied after its macros expand (`pairOptionsInPlan`): KRT's
   * short-leg rule lowered through the override wrapper, intra-pair length matching. Refused when the plan has no pair stage.
   */
  pairOptions?: PairStageOptions;
}
export interface RouteKrtRecord {
  stages: KrtStageDiagnostics[];
  keep_notices?: string[];
  /** What `avoidLayers` did, per stage. */
  avoided?: Array<{ stage: string; removed: string[]; costed: string[] }>;
  /** What `pairOptions` did, per pair stage. */
  pair_options?: PairOptionsRecord[];
  wall_s?: number;
  error?: string;
}

/** Run a KRT plan on `placed`; `<out>/score` holds the scored board when `score` is set and every stage wrote a board. */
export async function routeKrt(host: LayoutHost, o: RouteKrtOptions): Promise<RouteKrtRecord> {
  const krtRoot = await requireEngine(host, "krt");
  const keep = await readRoutingKeep(o.placed, o.pcbName ?? o.stem) ?? (o.connect ? {
    ledger: { scope: { nets: [o.connect.net] }, plan: {} } as EditLedger, rules: {},
  } : null);
  const adapted = adaptRoutingKeep(keep, "krt", o.req, undefined, o.connect, [...(o.selectedNets ?? []), ...(o.pairedNets ?? [])]);
  const editPairs = adapted.pairs.filter(p => !o.pairedNets || (o.pairedNets.includes(p.p) && o.pairedNets.includes(p.n)));
  const routablePairs = editPairs.filter((p) => p.w > 0 && p.gap >= 0);
  const req = adapted.req;
  const acc = req.acceptance;
  const sourcePlan=typeof o.plan === "string" ? await loadPlan(o.plan) : structuredClone(o.plan);
  // A declared class can contain several pairs with different measured dimensions.
  // Preserve explicit class selectors when those pairs receive individual routing classes.
  for(const st of sourcePlan.stages) st.args=(st.args??[]).flatMap(a=>{
    const m=/^@(pairs|cut-pairs|pairs-todo)=(.+)$/.exec(a);
    if(!m)return [a];
    const split=routablePairs.filter(p=>p.rule_class===m[2] && p.class!==p.rule_class);
    return split.length ? [...(acc.net_classes.classes[m[2]!]?.pairs?.length ? [a] : []),...split.map(p=>`@${m[1]}=${p.class}`)] : [a];
  });
  let plan=boardPlan(sourcePlan,acc);
  if (routablePairs.length && !o.connect) {
    // Declared stages retain their rules and selectors; only add stages for pairs they do not cover.
    const covered = (p: (typeof routablePairs)[number]) =>
      plan.stages.some(
        (st) =>
          st.tool === "route_diff" &&
          (st.args ?? []).some(
            (a) =>
              a === p.p ||
              a === `@pairs=${p.class}` ||
              a === `@cut-pairs=${p.class}` ||
              a === `@pairs-todo=${p.class}`,
          ),
      );
    plan.stages.unshift(
      ...routablePairs
        .filter((p) => !covered(p))
        .map((p) => ({
          name: p.class,
          tool: "route_diff",
          args: [
            "--nets",
            applyAliases(p.p, plan.aliases),
            applyAliases(p.n, plan.aliases),
            "--layers",
            ...pairLayers(acc, [acc.net_classes.classes[p.class] ?? {}]),
            "--track-width",
            String(p.w),
            "--diff-pair-gap",
            String(p.gap),
            "--grid-step",
            "0.05",
            "--diff-pair-intra-match",
          ],
        })),
    );
  }
  let avoided: RouteKrtRecord["avoided"];
  if (o.avoidLayers?.length) ({ plan, record: avoided } = avoidLayersInPlan(plan, o.avoidLayers));
  let pairRec: RouteKrtRecord["pair_options"];
  if (hasPairStageOptions(o.pairOptions)) {
    try {
      ({ plan, record: pairRec } = pairOptionsInPlan(plan, o.pairOptions));
    } catch (e) {
      throw new FlowError(e instanceof Error ? e.message : String(e));
    }
  }
  // Expand macros before the adapter partitions selected nets by global floor.
  // Selectors dependent on the input score are resolved below before running stages.
  // every stage's overrides checked before anything runs (a plan file may carry its own)
  plan.stages.forEach((st) => {
    try {
      return checkKrtOverrides(st["krt_overrides"], `stage ${st.name}`);
    } catch (e) {
      throw new FlowError(e instanceof Error ? e.message : String(e));
    }
  });
  if (await pathExists(o.out)) throw new FlowError(`${o.out} exists`);
  await mkdir(o.out, { recursive: true });
  await writeFile(join(o.out, "plan.json"), JSON.stringify(plan, null, 1) + "\n");
  const k = krtPaths(plan.krt?.root ?? krtRoot);
  const sourceStem = o.pcbName?.replace(/\.kicad_pcb$/, "") ?? o.stem;
  const native = join(o.placed, o.pcbName ?? `${o.stem}.kicad_pcb`);

  // KRT input: (at ...) poses, aliased net names, project files beside every stage board.
  let text = applyAliases(krtKeepoutInput(convertTransforms(await readFile(native, "utf8")).text), plan.aliases);
  let fenceRules = "";
  for (const [i, fe] of (plan.fences ?? []).entries()) {
    const name = fe.name ?? `fence${i}`;
    const [x0, y0, x1, y1] = fe.box;
    const nets = [...new Set([...text.matchAll(/\(net "([^"]+)"\)/g)].map((m) => m[1]!))]
      .filter((n) => new RegExp(fe.nets).test(n))
      .sort();
    if (!nets.length)
      throw new FlowError(`fence ${name}: no net matches ${JSON.stringify(fe.nets)}`);
    const layers = (fe.layers ?? signalLayers(acc)).map(q).join(" ");
    text = appendBeforeClose(
      text,
      `\n  (zone (net "") (layers ${layers}) (uuid "${randomUUID()}") (name "${name}") (hatch edge 0.5) (connect_pads (clearance 0)) (min_thickness 0.15)` +
        ` (keepout (tracks allowed) (vias allowed) (pads allowed) (copperpour allowed) (footprints allowed))` +
        ` (polygon (pts (xy ${x0} ${y0}) (xy ${x1} ${y0}) (xy ${x1} ${y1}) (xy ${x0} ${y1}))))\n`,
    );
    fenceRules += `(rule "fence ${name}"\n  (constraint disallow track via)\n  (condition "A.intersectsArea('${name}') && (${nets.map((n) => `A.NetName == '${n}'`).join(" || ")})"))\n`;
  }
  const krtIn = join(o.out, "s0.kicad_pcb");
  await writeFile(krtIn, text);
  const project = async (stem: string) => {
    for (const ext of ["kicad_pro", "kicad_dru"])
      if (await pathExists(join(o.placed, `${sourceStem}.${ext}`)))
        await copyFile(join(o.placed, `${sourceStem}.${ext}`), join(o.out, `${stem}.${ext}`));
    if (fenceRules) {
      const dru = join(o.out, `${stem}.kicad_dru`);
      await writeFile(
        dru,
        ((await pathExists(dru)) ? await readFile(dru, "utf8") : "(version 1)\n") + fenceRules,
      );
    }
  };
  await project("s0");

  const sel: Selectors = { pairsToReroute: [], cutNets: [], openBefore: [] };
  type PlacedAcc = { results?: { A8_pairs?: { pairs_to_reroute?: string[][] } } };
  // a layout seed keeps its acceptance beside the board; a last-mile board keeps it under .lastmile/ (the bench's scorer)
  const accOfPlaced =
    (await readJsonOrNull<PlacedAcc>(join(o.placed, "acceptance.json"))) ??
    (await readJsonOrNull<PlacedAcc>(join(o.placed, ".lastmile", "acceptance.json")));
  sel.pairsToReroute = [...(accOfPlaced?.results?.A8_pairs?.pairs_to_reroute ?? [])];
  const keepPairs = acc.schema === "KiCad project inputs" ? new Set<string>() : keepNets(await readKeep(o.placed), ["pair"]);
  for (const c of Object.values(acc.net_classes.classes))
    for (const p of c.pairs ?? []) if (p.some(n => keepPairs.has(n))) sel.pairsToReroute.push(p);

  const rip = await readJsonOrNull<{ nets?: string[]; open_before?: string[] }>(
    join(o.placed, "rip.json"),
  );
  const nudge = await readJsonOrNull<{ cut_nets?: string[] }>(join(o.placed, "nudge.json"));
  sel.cutNets = [...(rip?.nets ?? []), ...(nudge?.cut_nets ?? [])];
  // after a rip, the nets open before it; otherwise the nets open on this board (the last-mile bench's score of it)
  const scored = rip
    ? null
    : await readJsonOrNull<{ opens?: Array<{ net?: string }> }>(
        join(o.placed, "lastmile.score.json"),
      );
  sel.openBefore =
    rip?.open_before ??
    [...new Set((scored?.opens ?? []).map((x) => x.net).filter((n): n is string => !!n))].sort();

  if (keep) {
    const named = (net: string) => {
      const text = applyAliases(`(kicad_pcb (net ${JSON.stringify(net)}))`, plan.aliases);
      return JSON.parse(/\(net ("(?:[^"\\]|\\.)*")\)/.exec(text)?.[1] ?? JSON.stringify(net)) as string;
    };
    const aliased = structuredClone(keep);
    if (aliased.currentBoard) aliased.currentBoard = applyAliases(aliased.currentBoard, plan.aliases);
    if (aliased.baselineWidths) aliased.baselineWidths = Object.fromEntries(Object.entries(aliased.baselineWidths).map(([n,w])=>[named(n),w]));
    if (aliased.ledger.scope) {
      aliased.ledger.scope.nets = scopeNets(keep.ledger).map(named);
      if (aliased.ledger.scope.pairs) aliased.ledger.scope.pairs = aliased.ledger.scope.pairs.map(p => ({...p, p:named(p.p), n:named(p.n)}));
      if (aliased.ledger.scope.requested_widths) aliased.ledger.scope.requested_widths = Object.fromEntries(Object.entries(aliased.ledger.scope.requested_widths).map(([n,w]) => [named(n),w]));
      if (aliased.ledger.scope.measured_widths) aliased.ledger.scope.measured_widths = Object.fromEntries(Object.entries(aliased.ledger.scope.measured_widths).map(([n,w]) => [named(n),w]));
      aliased.ledger.scope.repair_widths = Object.fromEntries(Object.entries(aliased.ledger.scope.repair_widths ?? {}).map(([n, w]) => [named(n), w]));
    }
    if (aliased.ledger.plan?.also_change) aliased.ledger.plan.also_change.nets = aliased.ledger.plan.also_change.nets.map(named);
    if (aliased.padLayers) aliased.padLayers = Object.fromEntries(Object.entries(aliased.padLayers).map(([n,l]) => [named(n),l]));
    if (aliased.padLayerSets) aliased.padLayerSets = Object.fromEntries(Object.entries(aliased.padLayerSets).map(([n,l]) => [named(n),l]));
    aliased.rules = Object.fromEntries(Object.entries(keep.rules).map(([n,w]) => [named(n),w]));
    if (aliased.ledger.plan?.allow_narrower) aliased.ledger.plan.allow_narrower.nets = aliased.ledger.plan.allow_narrower.nets.map(named);
    const board = parseBoard(text);
    const known = new Set([...board.pads,...board.segments,...board.vias].map(p=>p.net));
    plan.stages = plan.stages.flatMap(st => {
      const args = expandArgs(st.args ?? [], plan, acc, sel);
      if (args === null) return [{ ...st, args: ["--nets"] }];
      const pairLegs = (st.args ?? []).some(a => /^@(pairs|pairs-todo|cut-pairs)=/.test(a));
      return adaptRoutingKeep(aliased, "krt", o.req, { ...st, keep_pair_legs: pairLegs, args: [...args, ...(plan.common ?? [])] }, o.connect ? {...o.connect, net: named(o.connect.net), ...(o.connect.movable_nets ? {movable_nets:o.connect.movable_nets.map(named)} : {})} : undefined, [...(o.selectedNets ?? []), ...(o.pairedNets ?? []), ...explicitStageNets((st.args ?? []).map(named),known)].map(named)).stages;
    });
    plan.common = [];
  }
  const stageOverrides = plan.stages.map(st => checkKrtOverrides(st["krt_overrides"], `stage ${st.name}`));
  await writeFile(join(o.out, "plan.json"), JSON.stringify(plan, null, 1) + "\n");
  const wrapper = join(o.out, KRT_OVERRIDE_FILE);
  if (stageOverrides.some(hasKrtOverrides)) await writeFile(wrapper, KRT_OVERRIDE_SCRIPT);
  const record: RouteKrtRecord = {
    stages: [],
    ...(keep ? { keep_notices: adapted.notices } : {}),
    ...(avoided ? { avoided } : {}),
    ...(pairRec ? { pair_options: pairRec } : {}),
  };
  let cur = krtIn;
  const t0 = Date.now();
  for (const [i, st] of plan.stages.entries()) {
    if (host.signal?.aborted) {
      record.error = `aborted before stage ${st.name}`;
      break;
    }
    if (st["keep_skipped"]) {
      record.stages.push({name: st.name, tool: st.tool, skipped: st["keep_skipped"]});
      continue;
    }
    const nxt = join(o.out, `s${i + 1}.kicad_pcb`);
    let args = expandArgs(st.args ?? [], plan, acc, sel);
    if(args) {const ni=args.indexOf("--nets");if(ni>=0 && (!args[ni+1] || args[ni+1]!.startsWith("--")))args=null;}
    if (args && !o.connect && st.tool === "route" && routablePairs.length && !st["keep_pair_legs"] && !(st.args??[]).some(a=>/^@(pairs|pairs-todo|cut-pairs)=/.test(a))) {
      const pairNames = routablePairs
        .flatMap((p) => [p.p, p.n])
        .map((n) => applyAliases(n, plan.aliases));
      const index = args.indexOf("--nets");
      let end = index + 1;
      if (index >= 0) while (end < args.length && !args[end]!.startsWith("--")) end++;
      // Preserve expanded macros, wildcard selectors and exclusions; append literal exclusions.
      const excluded = pairNames.map((n) => "!" + n);
      if (index < 0) args.push("--nets", "*", ...excluded);
      else {
        const selected = args.slice(index + 1, end).filter((n) => !pairNames.includes(n));
        args = selected.length
          ? [...args.slice(0, index + 1), ...selected, ...excluded, ...args.slice(end)]
          : null;
      }
    }
    if (args === null) {
      record.stages.push({ name: st.name, tool: st.tool, skipped: "nothing selected" });
      continue;
    }
    await project(`s${i + 1}`);
    const log = join(o.out, `s${i + 1}-${st.name}.log`);
    const remaining = o.budgetMs ? o.budgetMs - (Date.now() - t0) : undefined;
    if (remaining !== undefined && remaining <= 0) {
      record.error = `budget exhausted before stage ${st.name}`;
      break;
    }
    const ov = stageOverrides[i]!;
    const stageArgs = [...args, ...(plan.common ?? [])];
    // Agent settings override generated keep defaults (including width/rip budgets).
    const explicit = plan["connect_options"] as string[] | undefined;
    if (explicit) {
      for (const flag of plan.connect_option_names ?? explicit.filter(a => a.startsWith("--"))) {
        for (let j = 0; j < stageArgs.length; j++) if (stageArgs[j] === flag || stageArgs[j]!.startsWith(flag + "=")) {
          let end = j + 1;
          while (end < stageArgs.length && !stageArgs[end]!.startsWith("--")) end++;
          stageArgs.splice(j,end-j); j--;
        }
      }
      stageArgs.push(...explicit);
    }
    // Default: vias stay out of solder pads, because an open via in a pad wicks the solder away from the joint.
    // Vias in pads are allowed by the project's manufacturing decision or by an explicit router option (-1).
    const padFlag = "--same-net-pad-clearance";
    let viaInPadPolicy: { allowed: boolean; clearanceMm: number; basis: string } | undefined;
    if (["route", "route_diff", "route_planes"].includes(st.tool)) {
      const at = stageArgs.findIndex((arg) => arg === padFlag || arg.startsWith(padFlag + "="));
      const given = at < 0 ? undefined : Number(stageArgs[at] === padFlag ? stageArgs[at + 1] : stageArgs[at]!.slice(padFlag.length + 1));
      const permission = acc.manufacturing_rules?.via_in_pad;
      if (given !== undefined && Number.isFinite(given)) {
        viaInPadPolicy = { allowed: given < 0, clearanceMm: given, basis: "explicit router option" };
      } else {
        const allowed = permission?.allow === true && typeof permission.basis === "string" && permission.basis.trim().length > 0;
        const minClearance = Number(acc.manufacturing_rules?.adopted?.min_clearance);
        const clearanceMm = allowed ? -1 : Math.max(0.15, Number.isFinite(minClearance) ? minClearance : 0);
        if (at >= 0) stageArgs.splice(at, stageArgs[at] === padFlag ? 2 : 1);
        stageArgs.push(padFlag, String(clearanceMm));
        viaInPadPolicy = { allowed, clearanceMm, basis: allowed ? permission!.basis : "default: avoid solder pads" };
      }
    }
    const r = await host.spawn(
      krtStageCommand(
        k.python,
        krtRouterScript(k, st.tool),
        [cur, nxt, ...stageArgs],
        hasKrtOverrides(ov) ? { wrapper, overrides: ov } : undefined,
      ),
      {
        cwd: k.plugins,
        env: { ...plan.env, ...st.env },
        log,
        ...(remaining !== undefined ? { timeoutMs: remaining } : {}),
        ...(host.signal ? { signal: host.signal } : {}),
        ...(host.onPid ? { onPid: host.onPid } : {}),
      },
    );
    const logText = await readFile(log, "utf8").catch(() => "");
    const rec = {
      name: st.name,
      tool: st.tool,
      args: stageArgs,
      ...(viaInPadPolicy ? { viaInPadPolicy } : {}),
      env: { ...plan.env, ...st.env },
      exit: r.code,
      wall_s: r.wallS,
      ...(hasKrtOverrides(ov) ? { krt_overrides: ov } : {}),
      ...routeSummaries(logText),
    };
    record.stages.push(rec);
    host.log?.(krtStageProgress(rec.name, args, rec.wall_s, rec));
    const overrideError = /^KRT_OVERRIDE_ERROR: (.*)$/m.exec(logText);
    if (overrideError) {
      record.error = `stage ${st.name}: ${overrideError[1]}`;
      break;
    }
    if (!(await pathExists(nxt))) {
      record.error = `stage ${st.name} wrote no board`;
      break;
    }
    cur = nxt;
  }
  record.wall_s = Math.round((Date.now() - t0) / 100) / 10;
  const routed = join(o.out, "routed-native-names.kicad_pcb");
  await writeFile(routed, applyAliases(await readFile(cur, "utf8"), plan.unaliases));
  await writeFile(join(o.out, "krt.json"), JSON.stringify(record, null, 1) + "\n");
  if (o.score && !record.error) {
    // Retain the source path for legacy score records; the full routed result is imported.
    const raw = join(o.out, "krt-in-native-names.kicad_pcb");
    await writeFile(raw, convertTransforms(await readFile(native, "utf8")).text);
    try {
      await scoreRoute({ drc: host.scoreDrc }, o.req, o.stem, o.placed, join(o.out, "score"), {
        kind: "tm",
        source: raw,
        routed,
        replace: plan.merge === "replace",
      });
    } finally {
      await rm(raw, { force: true });
    }
  }
  return record;
}

// ---------------------------------------------------------------- TraceMaker

interface TmPlan {
  /** A power-planes plan file (power/planes.ts), relative to `planRoot`: split plane zones written before routing. */
  planes?: string;
  /** Fine-pitch power escapes (power/escape.ts) before routing; an object sets the stub reach and clearance, mm. */
  escape?: boolean | { max_stub?: number; clearance?: number; nets?: string[] };
  session?: Array<{
    name: string;
    nets: string | string[];
    work?: number;
    variants?: number;
    hints?: Record<string, any>;
    options?: Record<string, unknown>;
    seed?: number;
    first?: boolean;
  }>;
  cli?: { work?: number; no_neck?: string | string[] | null; extra?: string[] };
}

function tmNets(spec: string | string[], acc: OperationRules): string[] {
  const classes = acc.net_classes.classes;
  if (spec === "@pairs")
    return Object.values(pairClasses(acc)).flatMap((c) => (c.pairs ?? []).flat());
  if (spec === "@outer_only_power")
    return Object.entries(classes)
      .filter(
        ([k, c]) =>
          k.startsWith("PWR_") && "inner_track_width" in c && c.inner_track_width === null,
      )
      .flatMap(([, c]) => c.nets ?? []);
  return spec as string[];
}

export interface RoutePipelineOptions {
  inputOverrides?: import("../project-inputs").OperationOverrides;
  powerNets?: string[];
  placed: string;
  out: string;
  plan: string;
  stem: string;
  req: OperationInputs;
  budgetMs?: number;
  /** Where a relative `planes` file resolves (the layout folder, like the spec's plan paths); default the plan's folder. */
  planRoot?: string;
}

/**
 * The toolkit's pre-routing steps on the base copy (route_pipeline.py): split power planes from the plan's `planes` file,
 * then fine-pitch power escapes when the plan asks. Returns what each did, for the pipeline record.
 */
export async function prepareRouteBase(
  base: string,
  stem: string,
  acc: OperationRules,
  plan: Pick<TmPlan, "planes" | "escape">,
  planRoot: string,
  powerNets?: string[],
): Promise<Record<string, unknown>> {
  const log: Record<string, unknown> = {};
  const board = join(base, `${stem}.kicad_pcb`);
  if (plan.planes) {
    const file = resolve(planRoot, plan.planes);
    const p = checkPlanesPlan(
      JSON.parse(
        await readFile(file, "utf8").catch(() => {
          throw new FlowError(`plan.planes: cannot read ${file}`);
        }),
      ),
    );
    const r = powerPlanes(await readFile(board, "utf8"), p);
    await writeFile(board, r.text);
    log["planes"] = r.record;
  }
  if (plan.escape) {
    const e = typeof plan.escape === "object" ? plan.escape : {};
    const r = powerEscape(await readFile(board, "utf8"), acc, {
      ...(powerNets !== undefined ? {nets:powerNets} : e.nets !== undefined ? {nets:e.nets} : {}),
      ...(e.max_stub !== undefined ? { maxStub: e.max_stub } : {}),
      ...(e.clearance !== undefined ? { clearance: e.clearance } : {}),
    });
    await writeFile(board, r.text);
    log["escape"] = r.stats;
  }
  return log;
}

/** TraceMaker: session stages for the plan's nets, then the CLI for everything left; scored into `<out>/score`. */
export async function routePipeline(
  host: LayoutHost,
  o: RoutePipelineOptions,
): Promise<Record<string, unknown>> {
  const tmBin = await requireEngine(host, "tracemaker");
  const acc = o.req.acceptance;
  const plan = (await loadPlan(o.plan)) as unknown as TmPlan;
  if (await pathExists(o.out)) throw new FlowError(`${o.out} exists`);
  const noTrack = [...(acc.stack_policy.no_track_layers ?? []),...(acc.schema === "KiCad project inputs" ? parseBoard(await readFile(join(o.placed,`${o.stem}.kicad_pcb`),"utf8")).copperLayers.filter(l=>!acc.stack_policy.copper_layers.includes(l)) : [])];
  const log: {
    placed: string;
    plan: string;
    stages: Array<Record<string, unknown>>;
    [k: string]: unknown;
  } = { placed: o.placed, plan: o.plan, stages: [] };
  const base = join(o.out, "base");
  await copyDir(o.placed, base, (n) => n !== "tm" && !n.endsWith(".json"));
  if (await pathExists(join(o.placed, "manufacturing-via-process.json")))
    await copyFile(
      join(o.placed, "manufacturing-via-process.json"),
      join(base, "manufacturing-via-process.json"),
    );
  Object.assign(
    log,
    await prepareRouteBase(
      base,
      o.stem,
      acc,
      plan,
      o.planRoot ?? (o.plan.startsWith("builtin:") ? base : dirname(o.plan)),
      o.powerNets,
    ),
  );
  // Explicit routing dimensions live only in the disposable engine copy. Native project files stay untouched.
  const overrides=o.inputOverrides;
  const routingRules: string[]=[];
  const condition=(nets:string[])=>nets.map(n=>{
    if(n.endsWith("\\")) throw new FlowError("Cannot express an explicit routing rule for a net ending in a backslash");
    // KiCad's right operand is a wildcard; put the literal on the left for exact identity.
    return `'${n.replace(/'/g,"\\'")}' == A.NetName`;
  }).join(' || ');
  for(const pair of overrides?.pairs ?? []) {
    const constraints=[...(pair.width !== undefined ? [`(constraint track_width (opt ${pair.width}mm))`] : []),...(pair.gap !== undefined ? [`(constraint diff_pair_gap (opt ${pair.gap}mm))`] : [])];
    if(constraints.length) routingRules.push(`(rule "explicit routing pair" (condition ${quote(condition([pair.p,pair.n]))}) ${constraints.join(' ')})`);
  }
  if(overrides?.width !== undefined && overrides.nets?.length) routingRules.push(`(rule "explicit routing width" (condition ${quote(condition(overrides.nets))}) (constraint track_width (opt ${overrides.width}mm)))`);
  if(routingRules.length) {const file=join(base,`${o.stem}.kicad_dru`);await writeFile(file,(await readFile(file,"utf8").catch(()=>'(version 1)\n'))+'\n'+routingRules.join('\n')+'\n');}
  await applyNetclasses(join(base, `${o.stem}.kicad_pro`), acc);
  const tm = join(o.out, "tm");
  await mkdir(tm, { recursive: true });
  const board = join(tm, `${o.stem}.kicad_pcb`);
  await writeFile(
    board,
    convertTransforms(await readFile(join(base, `${o.stem}.kicad_pcb`), "utf8")).text,
  );
  const proj = async (dir: string) => {
    for (const ext of ["kicad_pro", "kicad_dru"])
      if (await pathExists(join(base, `${o.stem}.${ext}`)))
        await copyFile(join(base, `${o.stem}.${ext}`), join(dir, `${o.stem}.${ext}`));
  };
  await proj(tm);
  const t0 = Date.now();
  const spawnOpts = {
    ...(host.signal ? { signal: host.signal } : {}),
    ...(host.onPid ? { onPid: host.onPid } : {}),
  };
  let current = board;
  if (plan.session?.length) {
    host.signal?.throwIfAborted();
    const reqs: unknown[] = [{ tool: "board_info", args: {} }];
    for (const st of plan.session) {
      const args: Record<string, any> = {
        nets: tmNets(st.nets, acc),
        work: st.work ?? 30000000,
        variants: st.variants ?? 8,
        verify: "report",
        hints: { version: 1, ...st.hints },
        options: st.options ?? { soft_zones: true },
      };
      const lay = (args["hints"].layers ??= {});
      lay.no_tracks = [...new Set([...(lay.no_tracks ?? []), ...noTrack])].sort();
      if (st.seed !== undefined) args["seed"] = st.seed;
      if (st.first) args["hints"].first_nets = args["nets"];
      reqs.push({ tool: "route", args });
    }
    reqs.push(
      { tool: "check", args: { full: true, refill: true } },
      { tool: "save", args: { refill: false } },
    );
    await writeFile(
      join(tm, "requests.jsonl"),
      reqs.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    const s1 = join(tm, "session");
    await mkdir(s1, { recursive: true });
    await proj(s1); // TraceMaker finds rules by basename, so the output keeps the stem beside its project files
    const remaining = o.budgetMs ? o.budgetMs - (Date.now() - t0) : undefined;
    await host.spawn(
      [
        tmBin,
        "session",
        current,
        "--out",
        join(s1, `${o.stem}.kicad_pcb`),
        "--jsonl",
        "--threads",
        "8",
        "--log",
        join(tm, "session-log.jsonl"),
      ],
      {
        log: join(tm, "session.err"),
        stdin: join(tm, "requests.jsonl"),
        stdout: join(tm, "responses.jsonl"),
        ...(remaining ? { timeoutMs: remaining } : {}),
        ...spawnOpts,
      },
    );
    const resp = ((await readFile(join(tm, "responses.jsonl"), "utf8").catch(() => "")) as string)
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    for (const [i, st] of plan.session.entries()) {
      const r = resp[i + 1];
      if (r)
        log.stages.push({
          stage: st.name,
          routed: r["routed"],
          open_after: r["open_after"],
          added_errors: r["added_errors"],
          error: r["error"],
        });
    }
    log["session_s"] = Math.round((Date.now() - t0) / 100) / 10;
    current = join(s1, `${o.stem}.kicad_pcb`);
  }
  if (plan.cli) {
    host.signal?.throwIfAborted();
    const r = join(tm, "cli");
    await mkdir(r, { recursive: true });
    await proj(r);
    const cmd = [
      tmBin,
      "route",
      current,
      "-o",
      join(r, `${o.stem}.kicad_pcb`),
      "--soft-zones",
      ...(noTrack.length ? ["--no-tracks-on", noTrack.join(",")] : []),
      "--work",
      String(plan.cli.work ?? 50000000),
      "--threads",
      "8",
      ...(plan.cli.extra ?? []),
    ];
    const nn = plan.cli.no_neck ? tmNets(plan.cli.no_neck, acc) : [];
    if (nn.length) cmd.push("--no-neck-nets", nn.join(","));
    const t1 = Date.now();
    const remaining = o.budgetMs ? o.budgetMs - (Date.now() - t0) : undefined;
    const res = await host.spawn(cmd, {
      log: join(tm, "cli.log"),
      ...(remaining ? { timeoutMs: Math.max(1000, remaining) } : {}),
      ...spawnOpts,
    });
    const line =
      (await readFile(join(tm, "cli.log"), "utf8").catch(() => ""))
        .split("\n")
        .find((l) => l.startsWith("routed ")) ?? "";
    log.stages.push({ stage: "cli", summary: line, exit: res.code });
    log["cli_s"] = Math.round((Date.now() - t1) / 100) / 10;
    current = join(r, `${o.stem}.kicad_pcb`);
  }
  if (!(await pathExists(current))) throw new FlowError("TraceMaker wrote no board");
  const score = await scoreRoute(
    { drc: host.scoreDrc },
    o.req,
    o.stem,
    base,
    join(o.out, "score"),
    { kind: "tm", source: board, routed: current, replace: false },
  );
  log["score"] = score;
  await writeFile(join(o.out, "pipeline.json"), JSON.stringify(log, null, 1) + "\n");
  return log;
}
