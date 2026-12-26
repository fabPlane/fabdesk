import { pairWidthFacts, recordMeasuredWidths } from "./repair-width";
import { nativeProof, runMeasurement } from "../measurement";
import { preEditOpenNets } from "./open-baseline";
import { editLedgerFile, readEditLedger } from "./ledger";
import { updateCandidateAllowances } from "./allowances";
import { openConnections, boardDigest, type NativeDrc } from "./native-cleanup";
import { editReply, measureEdit, editWideningMessage, type EditLedger, type EditMeasurements } from "./measurements";
/**
 * The ECO pipeline: impact (what it touches; STOP = a decision) -> apply (score the unedited project, change board and
 * schematic, copy native design files) -> repair hook (the route stage's job; absent, the candidate keeps its
 * measured opens) -> KiCad DRC against the saved board -> planned-vs-collateral diff.
 * The candidate is a folder with `origin.json` ({ project, files: {name: sha256} }) beside its board, which
 * `adoptCandidate` reads to write it into the project.
 */
import { createHash } from "node:crypto";
import {tmpdir} from "node:os";
import { cp, mkdtemp, mkdir, realpath, lstat, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, isAbsolute, resolve, relative } from "node:path";
import { BOARD_DIR, exists, isInside, sheetRefs, readJson, writeJsonFile } from "../files";
import { applyEdit, type ApplyLog, type Scored } from "./apply";
import { churn, diffBoards, revertNets, type BoardDiff, type Churn } from "./diff";
import { loadEditEnv, type EditEnv } from "./env";
import { fillAddDefaults, impact, impactLines, type ImpactReport } from "./impact";
import { coordinatesInPlan, parsePlan, type EditPlan } from "./plan";
import { type Judgement } from "./proof";
import { carryExclusions, exclusionsText, readDrcExclusions, violationId, withDrcExclusions, type CarriedExclusion, type DrcViolation } from "./exclusions";
import { verifyRequestedMovePoses } from "./move-effects";
import { EditStop } from "./sch";
import { stackViaNets } from "./stack";

export type EditMode = "impact" | "apply" | "proof" | "full";

/** What the route stage receives when it repairs a candidate. */
export interface RepairInput {
  candidateDir: string;
  pcb: string;
  /** Nets whose copper the edit cut or deleted: the connections to route again. */
  routeAgain: string[];
  ledger: EditLedger;
}

export interface EditRunners {
  /** Native evidence only: refilled zones, dangling rules enabled, exclusions retained. */
  drc?: ((dir: string, pcb: string) => Promise<NativeDrc>) | undefined;
  /**
   * The hook where the route stage plugs in: re-route what the edit opened, in the candidate, before the proof.
   * Absent, the candidate keeps its measured opens and the proof reports them.
   */
  repair?(input: RepairInput): Promise<{ note: string; steps?: import("../lastmile/repair").RepairStep[] } | null>;
  progress?(fraction: number, note: string): void;
}

export interface EditRunInput {
  projectDir: string;
  plan: unknown;
  mode?: EditMode;
  pcb?: string;
  /** For mode "proof": the candidate folder (default: the newest candidate of this plan id). */
  candidate?: string;
  /** Internal orchestration: repair ran between apply and this proof computation. */
  afterRepair?: boolean;
  runners: EditRunners;
  now?: () => Date;
}

export interface EditRunResult {
  opens?: ReturnType<typeof openConnections>;
  mode: EditMode;
  suggested_also_change?: { nets: string[]; reason: string };
  planId: string;
  /** PASS / STOP / FAIL line of the furthest stage reached. */
  verdict: string;
  stage: "impact" | "apply" | "proof";
  /** True when a decision is needed (STOP) rather than a failure. */
  stop: boolean;
  impact: ImpactReport;
  impactLines: string[];
  candidate?: { dir: string; pcb: string; origin: string };
  applied?: ApplyLog;
  repair?: { available: boolean; note?: string; attempts?: Array<{action:string;engines?:string[];reasons:string[];message?:string;wall_s?:number;from?:number;open?:number;applied?:boolean}>; routeAgain: string[] };
  proof?: Judgement & { board_sha256?: string; native_evidence?: import("./native-cleanup").NativeEvidence; contract: EditMeasurements; id: string; record: string; comparison: ComparisonView | null; before: Record<string, boolean>; after: Record<string, boolean> };
  diff?: BoardDiff;
  churn?: Churn;
  /** DRC exclusions the edit made stale and that were re-keyed in the candidate's project file (see `exclusions.ts`). */
  exclusions?: { carried: CarriedExclusion[]; notes: string[] };
  agentCoordinates: number;
  phases: Record<string, number>;
}

export interface ComparisonView {
  label: string;
  newFailures: string[];
  changes: Array<{ code: string; name: string; before: string; now: string; change: string }>;
}

const DESIGN_FILE = /\.(kicad_pcb|kicad_sch|kicad_sym|kicad_mod|kicad_pro|kicad_dru)$|^(sym|fp)-lib-table$|^component-height-screens\.json$/;

const scratchName = (name: string) => name.startsWith(".") || name.startsWith("_autosave") || name.startsWith("~");

/**
 * Library paths a `fp-lib-table` / `sym-lib-table` names, resolved against `root` (the table's project folder): a
 * `${KIPRJMOD}` path, a relative path, or an absolute path. Paths through other variables (`${KICAD9_FOOTPRINT_DIR}`) and
 * URLs are system libraries, not project inputs; the caller keeps only paths inside the project.
 */
export function projectLibraryPaths(table: string, root: string): string[] {
  const out: string[] = [];
  for (const m of table.matchAll(/\(uri\s+(?:"((?:[^"\\]|\\.)*)"|([^\s)]+))\s*\)/g)) {
    const uri = (m[1] ?? m[2] ?? "").replace(/\\(.)/g, "$1").trim();
    if (!uri) continue;
    const rest = /^\$(?:\{KIPRJMOD\}|\(KIPRJMOD\))(.*)$/.exec(uri)?.[1];
    if (rest !== undefined) {
      if (!/\$[({]/.test(rest)) out.push(resolve(root, `.${rest.replaceAll("\\", "/")}`));
      continue;
    }
    if (/\$[({]/.test(uri) || /^[a-z][a-z0-9+.-]*:\/\//i.test(uri)) continue; // another variable, or a URL
    const drive = /^[a-z]:[\\/]/i.test(uri);
    if (drive && process.platform !== "win32") continue; // a Windows path in a table read on another OS: not here
    out.push(isAbsolute(uri) || drive ? resolve(uri) : resolve(root, uri.replaceAll("\\", "/")));
  }
  return out;
}

/**
 * Source revision and adoptable design/requirement files (project-relative paths -> sha256). Only the project's own
 * design inputs: the KiCad files in the project folder (and in the board's folder when `opts.pcb` lies below it), every
 * schematic sheet those schematics reference (followed sheet to sheet, inside the project), the files of each
 * `${KIPRJMOD}` library in the project's `fp-lib-table` / `sym-lib-table`, and the active board folder. Other KiCad files
 * deeper in the tree (an archived revision, a vendored library repository) are not inputs: they neither block adoption
 * nor slow the walk. KiCad autosave and lock files are skipped.
 */
export async function designFileHashes(dir: string, opts: { pcb?: string } = {}): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const top = resolve(dir);
  const canonical = await realpath(top);
  const safe = async (file: string) => {
    const path = await realpath(file).catch(() => null);
    return path !== null && path === resolve(canonical, relative(top, file)) && isInside(canonical, path);
  };
  const seen = new Set<string>();
  const hash = async (abs: string): Promise<boolean> => {
    if (seen.has(abs) || !isInside(top, abs) || !(await safe(abs))) return false;
    const bytes = await readFile(abs).catch(() => null);
    if (!bytes) return false;
    seen.add(abs);
    out[relative(top, abs)] = createHash("sha256").update(bytes).digest("hex");
    return true;
  };
  const roots = [top];
  if (opts.pcb) {
    const boardDir = dirname(resolve(top, opts.pcb));
    if (boardDir !== top && isInside(top, boardDir)) roots.push(boardDir);
  }
  const sheets: string[] = [];
  const libraries: string[] = [];
  for (const root of roots) {
    for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || scratchName(entry.name) || !DESIGN_FILE.test(entry.name)) continue;
      const abs = join(root, entry.name);
      if (!(await hash(abs))) continue;
      if (entry.name.endsWith(".kicad_sch")) sheets.push(abs);
      if (entry.name.endsWith("-lib-table")) libraries.push(...projectLibraryPaths(await readFile(abs, "utf8").catch(() => ""), root));
    }
  }
  // the sheets the schematics reference, however deep (inside the project)
  while (sheets.length) {
    const sheet = sheets.shift()!;
    const text = await readFile(sheet, "utf8").catch(() => null);
    if (text === null) continue;
    for (const ref of sheetRefs(text)) {
      const abs = resolve(dirname(sheet), ref.replaceAll("\\", "/"));
      if (abs.endsWith(".kicad_sch") && (await hash(abs))) sheets.push(abs);
    }
  }
  // the project's own libraries: a folder (`.pretty`, a folder of `.kicad_sym`) walked, a library file hashed
  const walk = async (abs: string): Promise<void> => {
    if (!isInside(top, abs) || !(await safe(abs))) return;
    const info = await lstat(abs).catch(() => null);
    if (info?.isFile()) {
      if (DESIGN_FILE.test(basename(abs))) await hash(abs);
      return;
    }
    if (!info?.isDirectory()) return;
    for (const entry of await readdir(abs, { withFileTypes: true }).catch(() => [])) {
      if (scratchName(entry.name) || entry.name === "node_modules") continue;
      if (entry.isDirectory() || (entry.isFile() && DESIGN_FILE.test(entry.name))) await walk(join(abs, entry.name));
    }
  };
  for (const lib of libraries) await walk(lib);
  return out;
}

const stamp = (d: Date) => d.toISOString().replace(/[:.]/g, "-");
export const editsDir = (projectDir: string) => join(projectDir, BOARD_DIR, "edits");

async function newestCandidate(projectDir: string, id: string): Promise<string | null> {
  const names = (await readdir(editsDir(projectDir)).catch(() => [] as string[])).filter((n) => n.startsWith(`${id}-`)).sort();
  return names.length ? join(editsDir(projectDir), names[names.length - 1]!) : null;
}

/** Bump when the scoring basis changes (DRC flags, check set): cached before-scores are then recomputed. */
export const SCORE_BASIS = "drc-error-parity-v1";

/**
 * Measure the unedited copy and retain its native report as the candidate's before evidence.
 */
async function beforeScore(env: EditEnv, copy: string, runners: EditRunners): Promise<{ scored: Scored; cached?: string; measurementId?: string }> {
  if (!runners.drc) return {scored:{summary:{},results:{}} as Scored};
  const m=await runMeasurement(copy,{pcb:env.pcbName,drc:({board})=>runners.drc!(copy,relative(copy,board))});
  await writeJsonFile(join(copy,"before-native-drc.json"),m.report);
  // It carries no acceptance verdicts; the native evidence above is the before measurement.
  return {scored:{summary:{},results:{}} as Scored, measurementId:m.id};
}

export async function runEdit(input0: EditRunInput): Promise<EditRunResult> {
  const input = input0;
  const mode = input.mode ?? "full";
  const plan = parsePlan(input.plan);
  const t0 = Date.now();
  const phases: Record<string, number> = {};
  const lap = (k: string, since: number) => void (phases[k] = Math.round((Date.now() - since) / 100) / 10);
  const say = (p: number, note: string) => input.runners.progress?.(p, note);
  const env = await loadEditEnv(input.projectDir, input.pcb);
  const base = { mode, planId: plan.id, agentCoordinates: coordinatesInPlan(plan), phases };
  if (mode === "proof") return proofOnly(input, plan, env, base);
  say(0.05, "impact");
  let t = Date.now();
  let rep: ImpactReport;
  try {
    fillAddDefaults(plan, env.pcbText);
    rep = impact(plan, env);
  } catch (e) {
    if (!(e instanceof EditStop)) throw e;
    rep = { id: plan.id, board: "", missing_refs: [], parts: {}, nets: {}, unconnected_pins: [], cascade_candidates: [], copper: { delete_on_nets: [], delete_mm: 0, delete_vias: 0, prune_on_nets: [] }, contracts: [], schematic: [], review: [], identity: [], verdict: e.message };
  }
  lap("impact", t);
  const stopped = !rep.verdict.startsWith("PASS");
  const common = { ...base, impact: rep, impactLines: impactLines(rep) };
  if (mode === "impact" || stopped)
    return { ...common, stage: "impact", verdict: rep.verdict, stop: stopped && /^STOP/.test(rep.verdict) };
  // apply
  const out = join(editsDir(env.projectDir), `${plan.id}-${stamp((input.now ?? (() => new Date()))())}`);
  t = Date.now();
  say(0.15, "scoring the unedited project, then applying the edit");
  let applied: Awaited<ReturnType<typeof applyEdit>>;
  const projectHashes = await designFileHashes(env.projectDir, { pcb: env.pcbName });
  projectHashes[env.pcbName] = createHash("sha256").update(env.pcbText).digest("hex");
  try {
    applied = await applyEdit(plan, env, out, { score: async (d) => (await beforeScore(env, d, input.runners)).scored, beforeScored: async (d) => beforeScore(env, d, input.runners) });
  } catch (e) {
    if (!(e instanceof EditStop)) throw e;
    return { ...common, stage: "apply", verdict: e.message, stop: /^STOP/.test(e.message), ...(e.suggested_also_change ? { suggested_also_change: e.suggested_also_change } : {}) };
  }
  lap("apply", t);
  const pcb = join(out, env.pcbName);
  // files besides the board and the sheets the candidate changed (hole's library footprint, native project rules), with
  // the project's hash of each when the candidate was computed: adopt carries them, and refuses when the project's moved on
  const extra: Record<string, string | null> = {};
  const hashOf = async (path: string) => {
    const b = await readFile(path).catch(() => null);
    return b ? createHash("sha256").update(b).digest("hex") : null;
  };
  for (const rel of applied.log.extra_files ?? []) extra[rel] = await hashOf(join(env.projectDir, rel));
  // the project's DRC exclusions as they were: adopt carries the candidate's (re-keyed by the proof) only while they still are
  const proRel = join(dirname(env.pcbName), `${env.stem}.kicad_pro`);
  const proText = await readFile(join(env.projectDir, proRel), "utf8").catch(() => null);
  const exclusions = proText !== null ? { file: proRel, sha256: createHash("sha256").update(exclusionsText(readDrcExclusions(proText))).digest("hex") } : null;
  await writeJsonFile(join(out, "origin.json"), { project: env.projectDir, files: projectHashes, ...(Object.keys(extra).length ? { extra } : {}), ...(exclusions ? { exclusions } : {}) });
  await mkdir(dirname(join(out, "before", env.pcbName)), { recursive: true });
  await writeFile(join(out, "before", env.pcbName), env.pcbText);
  const ledger = (await readEditLedger(out))!;
  const nativeBefore = await readJson<NativeDrc>(join(out,"before-native-drc.json")).catch(()=>null);
  if (ledger.scope && nativeBefore) {
    ledger.scope.requirement_nets = preEditOpenNets(env.pcbText,nativeBefore);
    // Pre-existing opens do not erase measurements of the original copper.
    await writeJsonFile(join(out,"edit.json"),ledger);
  }
  applied.pcbText=await readFile(pcb,"utf8");
  const routeAgain = routeAgainOf(applied.log, plan);
  const candidate = { dir: out, pcb, origin: join(out, "origin.json") };
  if (mode === "apply") return { ...common, stage: "apply", verdict: "PASS apply" + ((plan.also_change || plan.allow_narrower || plan.allow_pair_change) ? `; ${editWideningMessage(measureEdit(env.pcbText, applied.pcbText, ledger))}` : ""), stop: false, candidate, applied: applied.log, repair: { available: !!input.runners.repair, routeAgain }, ...(await diffOnly(env.pcbText, applied.pcbText, ledger)) };
  return finish({ ...common, candidate, applied: applied.log }, env, plan, ledger, routeAgain, input, t0);
}

/**
 * Nets the repair should look at: the ones the edit cut (a stack plan's removed vias among them: a via that carried a
 * connection leaves it open), and an added part's pin nets (a new part is a new connection: placed off a pour, or with
 * no direct track, its pads are open and only the repair routes them).
 */
export function routeAgainOf(applied: ApplyLog, plan: EditPlan): string[] {
  const added = (plan.add ?? []).flatMap((ad) => Object.values(ad.pins));
  const viaNets = plan.stack ? stackViaNets(plan.stack) : [];
  return [...new Set([...(applied.moves?.cut_nets ?? []), ...(applied.landing?.cut_nets ?? []), ...(applied.pad_cut?.cut_nets ?? []), ...viaNets, ...added])].filter(Boolean).sort();
}

async function diffOnly(before: string, after: string, ledger: EditLedger) {
  const d = diffBoards(before, after);
  return { diff: d, churn: churn(d, ledger) };
}

type Partial0 = Omit<EditRunResult, "stage" | "verdict" | "stop" | "proof" | "diff" | "churn" | "repair"> & { candidate: NonNullable<EditRunResult["candidate"]>; applied: ApplyLog };

/** Repair hook, native KiCad proof against the project before the edit, diff. */
async function finish(
  base: Partial0,
  env: EditEnv,
  plan: EditPlan,
  ledger: EditLedger,
  routeAgain: string[],
  input: EditRunInput,
  t0: number,
): Promise<EditRunResult> {
  void t0;
  const dir = base.candidate.dir;
  try { verifyRequestedMovePoses(await readFile(base.candidate.pcb, "utf8"), ledger.plan, input.afterRepair ? "repair" : "apply"); }
  catch (e) {
    if (!(e instanceof EditStop)) throw e;
    return { ...base, stage: "apply", verdict: e.message, stop: false };
  }
  const say = (p: number, note: string) => input.runners.progress?.(p, note);
  let repair: EditRunResult["repair"] = { available: false, routeAgain };
  let t = Date.now();
  if (input.runners.repair && routeAgain.length) {
    say(0.55, "repair (route stage)");
    const r = await input.runners.repair({ candidateDir: dir, pcb: base.candidate.pcb, routeAgain, ledger });
    repair = { available: true, ...(r ? { note: r.note, ...(r.steps ? {attempts:r.steps.flatMap(s=>s.attempts ?? [])} : {}) } : {}), routeAgain };
  } else if (input.runners.repair) repair = { available: true, routeAgain };
  base.phases["repair"] = Math.round((Date.now() - t) / 100) / 10;
  try { verifyRequestedMovePoses(await readFile(base.candidate.pcb, "utf8"), ledger.plan, input.afterRepair || (input.runners.repair && routeAgain.length) ? "repair" : "apply"); }
  catch (e) {
    if (!(e instanceof EditStop)) throw e;
    return { ...base, stage: "apply", verdict: e.message, stop: false, repair };
  }
  const source = await readFile(join(dir, "before", env.pcbName), "utf8");
  say(0.7, "KiCad DRC of the candidate");
  t = Date.now();
  let after = await readFile(base.candidate.pcb, "utf8");
  let d = diffBoards(source, after);
  let ch = churn(d, ledger);
  const ex = input.runners.drc ? await followNativeExclusions(dir, env, plan.id, source, after, input.runners.drc, say) : null;
  const exclusions = ex && (ex.carried.length || ex.notes.length) ? ex : undefined;
  if(ex) await writeJsonFile(join(dir,"drc-exclusions.json"),ex);
  ledger = (await readEditLedger(dir))!;
  const finalText = await readFile(base.candidate.pcb, "utf8");
  let baseline = await readJson<NativeDrc>(join(dir, "before-native-drc.json")).catch(() => null);
  if (!baseline && input.runners.drc) {
    const scratch=await mkdtemp(join(tmpdir(),"edit-baseline-proof-"));
    try {
      await cp(join(dir,"before"),scratch,{recursive:true});
      await mkdir(dirname(join(scratch,env.pcbName)),{recursive:true});
      await writeFile(join(scratch,env.pcbName),source);
      for(const ext of ["kicad_pro","kicad_dru"]) {
        const rel=env.pcbName.replace(/\.kicad_pcb$/,`.${ext}`);
        await cp(join(env.projectDir,rel),join(scratch,rel)).catch((e:NodeJS.ErrnoException)=>{if(e.code!=="ENOENT")throw e;});
      }
      baseline=await input.runners.drc(scratch,env.pcbName);
      await writeJsonFile(join(dir,"before-native-drc.json"),baseline);
    } finally {await rm(scratch,{recursive:true,force:true});}
  }
  const measurement = input.runners.drc && baseline ? await runMeasurement(dir, {
    pcb: env.pcbName, before: baseline,
    drc: ({board}) => input.runners.drc!(dir, relative(dir,board)),
  }) : null;
  const finalDrc = measurement?.report ?? null;
  base.phases["proof"] = Math.round((Date.now() - t) / 100) / 10;
  const evidence =
    baseline && finalDrc && !measurement?.changedDuringRun && boardDigest(await readFile(base.candidate.pcb,"utf8"))===boardDigest(finalText)
      ? { before: baseline, after: finalDrc, board_sha256: boardDigest(finalText) }
      : undefined;
  const contract = measureEdit(source, finalText, ledger, evidence);
  contract.pair_width_facts = pairWidthFacts(ledger.scope?.measured_widths ?? recordMeasuredWidths(source, source, [...new Set((env.pairs ?? []).flatMap(p=>[p.p,p.n]))]), env.req);
  const workspace = relative(env.projectDir, join(dir, ".lastmile"));
  for (const finding of contract.violations) finding.detail = editReply(finding.detail, relative(env.projectDir, dir), ledger.plan.id, workspace);
  const j = nativeProof(evidence?.before??null, evidence?.after??null);
  const opens = finalDrc ? openConnections(finalText, finalDrc) : [];
  await writeJsonFile(join(dir, "diff.json"), { ...d, churn: ch });
  const proof = { ...j, contract, opens, ...(exclusions ? {exclusions} : {}), detail_files: { edit: "edit.json", diff: "diff.json" }, board_sha256: boardDigest(finalText), ...(evidence ? {native_evidence:evidence} : {}), id: measurement?.id ?? "missing-kicad-evidence", record: measurement ? join(dir,measurement.file) : "", comparison: null, before: {}, after: {} };
  await writeJsonFile(join(dir, "proof.json"), proof);
  return { ...base, opens, stage: "proof", verdict: j.verdict, stop: false, repair, proof, diff: d, churn: ch, ...(exclusions ? { exclusions } : {}) };
}

/**
 * Re-key the project's DRC exclusions that the edit made stale (`carryExclusions`: parts moved together, or an identical
 * part in an excluded one's place), in the candidate's project file, and score again. A re-keyed exclusion KiCad does
 * not then match is put back as it was (and the board scored once more), so the proof never counts on a guess.
 * Null when there is nothing to look at (no exclusions, no source DRC report, nothing new).
 */
async function followNativeExclusions(
 dir:string, env:EditEnv, editId:string, source:string, after:string,
 drc:NonNullable<EditRunners["drc"]>, say:(p:number,n:string)=>void,
):Promise<{carried:CarriedExclusion[];notes:string[]}|null> {
 const pro=join(dir,dirname(env.pcbName),`${env.stem}.kicad_pro`), proText=await readFile(pro,"utf8").catch(()=>null);
 const exclusions=proText!==null?readDrcExclusions(proText):null;
 if(proText===null||!exclusions?.length) return null;
 const baseline=await readJson<NativeDrc>(join(dir,"before-native-drc.json")).catch(()=>null);
 if(!baseline) return null;
 const report=await drc(dir,env.pcbName);
 const c=carryExclusions({exclusions,source,after,sourceViolations:(baseline.violations??[]) as DrcViolation[],afterViolations:(report.violations??[]) as DrcViolation[],editId});
 if(!c.carried.length) return {carried:[],notes:c.notes};
 say(0.9,`DRC exclusions: ${c.carried.length} re-keyed after the edit, measuring again`);
 await writeFile(pro,withDrcExclusions(proText,c.entries));
 const next=await drc(dir,env.pcbName), left=new Set(((next.violations??[]) as DrcViolation[]).filter(v=>!v.excluded).map(violationId));
 const missed=c.carried.filter(k=>left.has(k.violation)), notes=[...c.notes];
 if(missed.length) {
  const back=c.entries.map(e=>{const m=missed.find(k=>k.to===e.key);return m?exclusions.find(o=>o.key===m.from)??e:e;});
  await writeFile(pro,missed.length===c.carried.length?proText:withDrcExclusions(proText,back));
  for(const k of missed) notes.push(`not carried: ${k.line}: KiCad did not match the re-keyed exclusion, so this stays a new violation`);
 }
 return {carried:c.carried.filter(k=>!missed.includes(k)),notes};
}

async function proofOnly(input: EditRunInput, plan: EditPlan, env: EditEnv, base: { mode: EditMode; planId: string; agentCoordinates: number; phases: Record<string, number> }): Promise<EditRunResult> {
  const dir = input.candidate ?? (await newestCandidate(env.projectDir, plan.id));
  if (!dir || !(await editLedgerFile(dir))) throw new EditStop(`FAIL proof: no candidate for plan ${plan.id} (run mode apply first, or name the candidate folder)`);
  const ledger = await updateCandidateAllowances(dir, plan, env.pcbName);
  const routeAgain = routeAgainOf(ledger.applied, ledger.plan);
  const candidate = { dir, pcb: join(dir, env.pcbName), origin: join(dir, "origin.json") };
  const res = await finish({ ...base, impact: ledger.impact, impactLines: impactLines(ledger.impact), candidate, applied: ledger.applied }, env, plan, ledger, routeAgain, input, Date.now());
  return res;
}

export { revertNets };
