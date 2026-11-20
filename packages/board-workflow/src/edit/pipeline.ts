import {isCleanupSibling,siblingPrefix} from "./siblings";
import {readSaveRuleContext} from "../save/provenance";
import { preEditOpenNets } from "./open-baseline";
import {readRequirements} from "../onboard";
import { editLedgerFile, readEditLedger } from "./ledger";
import { updateCandidateAllowances } from "./allowances";
import { openConnections, nativeCleanup, boardDigest, type NativeDrc } from "./native-cleanup";
import { recordEditScope, editReply, checkEditContract, editWideningMessage, type EditLedger, type EditContractResult } from "./contract";
/**
 * The ECO pipeline: impact (what it touches; STOP = a decision) -> apply (score the unedited project, change board and
 * schematic, copy and edit the requirements) -> repair hook (the route stage's job; absent, the candidate keeps its
 * measured opens) -> A1-A9 proof against the project's baseline -> planned-vs-collateral diff.
 * The candidate is a folder with `origin.json` ({ project, files: {name: sha256} }) beside its board, which
 * `adoptCandidate` reads to write it into the project.
 */
import { createHash } from "node:crypto";
import {tmpdir} from "node:os";
import { cp, mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import type { AcceptRun } from "../history";
import { figures } from "../accept";
import { acceptDir, type AcceptIndexEntry } from "../history";
import { BOARD_DIR, designHash, exists, readJson, writeJsonFile } from "../files";
import type { Comparison } from "../history";
import { applyEdit, type ApplyLog, type Scored } from "./apply";
import { churn, diffBoards, revertNets, type BoardDiff, type Churn } from "./diff";
import { loadEditEnv, type EditEnv } from "./env";
import { fillAddDefaults, impact, impactLines, type ImpactReport } from "./impact";
import { coordinatesInPlan, parsePlan, type EditPlan } from "./plan";
import { judge, type Judgement } from "./proof";
import { carryExclusions, exclusionsText, readDrcExclusions, violationId, withDrcExclusions, type CarriedExclusion, type DrcViolation } from "./exclusions";
import { verifyRequestedMovePoses } from "./move-effects";
import { EditStop } from "./sch";
import { stackViaNets } from "./stack";
import { applyProjectRules } from "../rules";
import { REQUIREMENT_FILES } from "../requirements";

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
  /** A1-A9 on a project folder, recorded in that folder's history (`runAcceptance` with a DRC provider). */
  accept(dir: string, pcb: string): Promise<AcceptRun>;
  /** Native evidence only: refilled zones, dangling rules enabled, exclusions retained. */
  drc?(dir: string, pcb: string): Promise<NativeDrc>;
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
  repair?: { available: boolean; note?: string; attempts?: Array<{action:string;engines?:string[];reasons:string[];message?:string;from?:number;open?:number;applied?:boolean}>; routeAgain: string[] };
  proof?: Judgement & { native_evidence?: import("./native-cleanup").NativeEvidence; contract: EditContractResult; id: string; record: string; comparison: ComparisonView | null; before: Record<string, boolean>; after: Record<string, boolean> };
  diff?: BoardDiff;
  churn?: Churn;
  /** The churn guard: collateral nets given their source copper back; kept when the board scored no worse. */
  guard?: { nets: string[]; kept: boolean; why?: string; candidate?: string };
  cleanupCandidate?: string;
  originalCandidate?: string;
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

const DESIGN_FILE = /\.(kicad_pcb|kicad_sch|kicad_sym|kicad_mod|kicad_pro|kicad_dru)$|^(sym|fp)-lib-table$/;

/** Source revision and adoptable design/requirement files (project-relative paths). */
export async function designFileHashes(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const native = async (rel = ""): Promise<void> => {
    for (const entry of await readdir(join(dir,rel), { withFileTypes: true }).catch(() => [])) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const name = join(rel,entry.name);
      if (entry.isDirectory()) await native(name);
      else if (entry.isFile() && DESIGN_FILE.test(entry.name)) out[name] = createHash("sha256").update(await readFile(join(dir,name))).digest("hex");
    }
  };
  await native();
  const requirements = async (rel: string): Promise<void> => {
    for (const entry of await readdir(join(dir, rel), { withFileTypes: true }).catch(() => [])) {
      const name = join(rel, entry.name);
      if (entry.isDirectory()) await requirements(name);
      else if (entry.isFile()) out[name] = createHash("sha256").update(await readFile(join(dir, name))).digest("hex");
    }
  };
  await requirements(join(BOARD_DIR, "requirements"));
  return out;
}

const stamp = (d: Date) => d.toISOString().replace(/[:.]/g, "-");
export const editsDir = (projectDir: string) => join(projectDir, BOARD_DIR, "edits");

async function newestCandidate(projectDir: string, id: string): Promise<string | null> {
  const names = (await readdir(editsDir(projectDir)).catch(() => [] as string[])).filter((n) => n.startsWith(`${id}-`)).sort();
  return names.length ? join(editsDir(projectDir), names[names.length - 1]!) : null;
}

function view(c: Comparison | null): ComparisonView | null {
  if (!c) return null;
  return {
    label: c.against,
    newFailures: [...c.newFailures],
    changes: c.deltas.map((d) => ({ code: d.code, name: d.name, before: d.before.pass ? "pass" : `fail(${d.before.figure})`, now: d.now.pass ? "pass" : `fail(${d.now.figure})`, change: d.change })),
  };
}

/** Bump when the scoring basis changes (DRC flags, check set): cached before-scores are then recomputed. */
export const SCORE_BASIS = "drc-error-parity-v1";

/**
 * Score the unedited copy. The result is cached by design hash under `.fabdesk/board/edits/.before/` (every edit of one
 * source starts from the same score); the candidate's own history is seeded with it so the after-run compares with it.
 */
async function beforeScore(env: EditEnv, copy: string, runners: EditRunners): Promise<{ scored: Scored; cached?: string }> {
  const dh = (await designHash(copy)).design;
  const cache = join(editsDir(env.projectDir), ".before", createHash("sha256").update(`${SCORE_BASIS}:${dh}`).digest("hex").slice(0, 24));
  // the source's DRC report travels with the score: the proof reads its violations (DRC exclusions that follow the edit)
  const drcOf = (file: string) => file.replace(/\.json$/, ".drc.json");
  const seed = async (entry: AcceptIndexEntry, result: unknown, drc: string) => {
    const dir = acceptDir(copy);
    await mkdir(dir, { recursive: true });
    await writeJsonFile(join(copy, entry.file), result);
    await writeFile(join(copy, drcOf(entry.file)), drc);
    await writeJsonFile(join(dir, "index.json"), [entry]);
  };
  const hit = await readJson<{ entry: AcceptIndexEntry; result: Scored }>(join(cache, "before.json")).catch(() => null);
  const hitDrc = hit ? await readFile(join(cache, "before.drc.json"), "utf8").catch(() => null) : null;
  if (hit?.result?.summary && hit.result.results && hitDrc !== null) {
    await seed(hit.entry, hit.result, hitDrc);
    await writeFile(join(copy,"before-native-drc.json"), runners.drc ? JSON.stringify(await runners.drc(copy, env.pcbName)) : hitDrc);
    return { scored: hit.result, cached: hit.entry.id };
  }
  const run = await runners.accept(copy, env.pcbName);
  if (runners.drc) await writeJsonFile(join(copy,"before-native-drc.json"), await runners.drc(copy, env.pcbName));
  else await cp(join(copy,drcOf(run.entry.file)),join(copy,"before-native-drc.json")).catch(()=>{});
  await writeJsonFile(join(cache, "before.json"), { entry: run.entry, result: run.result });
  await cp(join(copy, drcOf(run.entry.file)), join(cache, "before.drc.json")).catch(() => {});
  return { scored: run.result };
}

/**
 * Scoring as the toolkit's `edit.py score` did it: the folder's acceptance rules applied to its project file
 * (`apply_netclasses`), then A1-A9. A no-op for a board that keeps its native rules.
 */
export function withProjectRules(r: EditRunners): EditRunners {
  return {
    ...r,
    accept: async (dir, pcb) => {
      await applyProjectRules(dir, pcb);
      return r.accept(dir, pcb);
    },
  };
}

export async function runEdit(input0: EditRunInput): Promise<EditRunResult> {
  const input = { ...input0, runners: withProjectRules(input0.runners) };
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
    rep = { id: plan.id, board: "", missing_refs: [], parts: {}, nets: {}, unconnected_pins: [], cascade_candidates: [], copper: { delete_on_nets: [], delete_mm: 0, delete_vias: 0, prune_on_nets: [] }, requirements: {}, contracts: [], schematic: [], review: [], identity: [], verdict: e.message };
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
  const projectHashes = await designFileHashes(env.projectDir);
  projectHashes[env.pcbName] = createHash("sha256").update(env.pcbText).digest("hex");
  try {
    applied = await applyEdit(plan, env, out, { score: async (d) => (await input.runners.accept(d, env.pcbName)).result, beforeScored: async (d) => (await applyProjectRules(d, env.pcbName), beforeScore(env, d, input.runners)) });
  } catch (e) {
    if (!(e instanceof EditStop)) throw e;
    return { ...common, stage: "apply", verdict: e.message, stop: /^STOP/.test(e.message), ...(e.suggested_also_change ? { suggested_also_change: e.suggested_also_change } : {}) };
  }
  lap("apply", t);
  const pcb = join(out, env.pcbName);
  // files besides the board and the sheets the candidate changed (hole's library footprint, stack's acceptance.json), with
  // the project's hash of each when the candidate was computed: adopt carries them, and refuses when the project's moved on
  const extra: Record<string, string | null> = {};
  const hashOf = async (path: string) => {
    const b = await readFile(path).catch(() => null);
    return b ? createHash("sha256").update(b).digest("hex") : null;
  };
  for (const rel of applied.log.extra_files ?? []) extra[rel] = await hashOf(join(env.projectDir, rel));
  // the requirements the edit changed (an added or removed part in circuit.json, a moved anchor in mechanical.json):
  // without them the adopted board fails A4 against the project's old circuit (an s7-whole agent copied them by hand)
  for (const f of Object.values(REQUIREMENT_FILES)) {
    const rel = `${BOARD_DIR}/requirements/${f}`;
    if (rel in extra) continue;
    const was = await hashOf(join(env.projectDir, rel));
    const now = await hashOf(join(out, rel));
    if (now !== null && now !== was) extra[rel] = was;
  }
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
    for (const net of ledger.scope.requirement_nets) delete ledger.scope.repair_widths?.[net];
    await writeJsonFile(join(out,"edit.json"),ledger);
  }
  await cleanupCandidate(out, env.pcbName, env.pcbText, ledger, input.runners, true);
  applied.pcbText=await readFile(pcb,"utf8");
  const routeAgain = routeAgainOf(applied.log, plan);
  const candidate = { dir: out, pcb, origin: join(out, "origin.json") };
  if (mode === "apply") return { ...common, stage: "apply", verdict: "PASS apply" + ((plan.also_change || plan.allow_narrower || plan.allow_pair_change) ? `; ${editWideningMessage(checkEditContract(env.pcbText, applied.pcbText, ledger))}` : ""), stop: false, candidate, applied: applied.log, repair: { available: !!input.runners.repair, routeAgain }, ...(await diffOnly(env.pcbText, applied.pcbText, ledger)) };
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

/** Repair hook, A1-A9 proof against the project before the edit, diff. */
async function finish(
  base: Partial0,
  env: EditEnv,
  plan: EditPlan,
  ledger: EditLedger,
  routeAgain: string[],
  input: EditRunInput,
  t0: number,
  cleanupDone = false,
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
  if (!cleanupDone && input.runners.repair && routeAgain.length) {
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
  const cleaned = cleanupDone ? undefined : await cleanupCandidate(dir, env.pcbName, source, ledger, input.runners);
  if (cleaned) base = {...base, cleanupCandidate:cleaned};
  say(0.7, "A1-A9 proof");
  t = Date.now();
  const beforeRec = await readJson<Scored>(join(dir, "before-acceptance.json"));
  let run = await input.runners.accept(dir, env.pcbName);
  base.phases["proof"] = Math.round((Date.now() - t) / 100) / 10;
  let after = await readFile(base.candidate.pcb, "utf8");
  let d = diffBoards(source, after);
  let ch = churn(d, ledger);
  // churn guard (editbench): nets the plan did not touch get their original copper back if the whole board stays as good
  let guard: EditRunResult["guard"];
  if (ch.collateral_nets) {
    say(0.85, `churn guard: original copper back on ${ch.collateral_nets} untouched net(s), then score`);
    t = Date.now();
    const g = await churnGuard(dir, env.pcbName, source, after, Object.keys(ch.collateral_detail), run, input.runners);
    base.phases["guard"] = Math.round((Date.now() - t) / 100) / 10;
    guard = { nets: Object.keys(ch.collateral_detail).sort(), kept: g.kept, candidate:g.candidate, ...(g.why ? { why: g.why } : {}) };

  }
  // DRC exclusions the edit made stale (a swapped or moved part the owner had excluded), re-keyed, then scored again
  t = Date.now();
  const ex = await followExclusions(dir, env, plan.id, source, after, run, input.runners, say);
  if (ex) {
    run = ex.run;
    base.phases["exclusions"] = Math.round((Date.now() - t) / 100) / 10;
    await writeJsonFile(join(dir, "drc-exclusions.json"), { carried: ex.carried, notes: ex.notes });
  }
  const exclusions = ex && (ex.carried.length || ex.notes.length) ? { carried: ex.carried, notes: ex.notes } : undefined;
  ledger = (await readEditLedger(dir))!;
  const finalText = await readFile(base.candidate.pcb, "utf8");
  let baseline = await readJson<NativeDrc>(join(dir, "before-native-drc.json")).catch(() => null);
  if (!baseline && input.runners.drc) {
    const scratch=await mkdtemp(join(tmpdir(),"edit-baseline-proof-"));
    try {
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
  const finalDrc = input.runners.drc ? await input.runners.drc(dir, env.pcbName) : await readJson<NativeDrc>(
    join(dir, run.entry.file.replace(/\.json$/, ".drc.json")),
  ).catch(() => null);
  const evidence =
    baseline && finalDrc
      ? { before: baseline, after: finalDrc, board_sha256: boardDigest(finalText) }
      : undefined;
  const owner=await readSaveRuleContext(env.projectDir);
  const contract = checkEditContract(source, finalText, ledger, evidence, (await readRequirements(dir)) ?? env.req, owner);
  contract.siblings=[base.originalCandidate,cleaned,guard?.candidate].filter((d):d is string=>!!d).map(d=>relative(env.projectDir,d));
  const workspace = relative(env.projectDir, join(dir, ".lastmile"));
  for (const finding of contract.violations) finding.detail = editReply(finding.detail, relative(env.projectDir, dir), ledger.plan.id, workspace);
  const j = judge({...beforeRec,summary:{...beforeRec.summary,A7_widths:true,A8_pairs:true}}, {...run.result,summary:{...run.result.summary,A7_widths:true,A8_pairs:true}});
  const defaults = ["A7_widths","A8_pairs"].filter(k=>!run.result.summary[k as keyof typeof run.result.summary]);
  if(defaults.length) (contract.advice ??= []).push({kind:"guidance",subject:defaults.join(", "),detail:"Measured acceptance guidance; source: unconfirmed requirements / Fabdesk defaults. Confirmed limits are checked separately."});
  const acceptanceVerdict = j.verdict;
  if (!contract.pass) { j.pass = false; j.failing.push("edit contract"); }
  const opens = finalDrc ? openConnections(finalText, finalDrc) : [];
  // The library returns a verdict and evidence. Calls and file pointers belong to tool presentation.
  j.verdict = contract.pass ? acceptanceVerdict : "FAIL edit contract";
  await writeJsonFile(join(dir, "diff.json"), { ...d, churn: ch, ...(guard ? { guard } : {}) });
  const proof = { ...j, contract, opens, ...(guard ? {guard} : {}), ...(exclusions ? {exclusions} : {}), detail_files: { edit: "edit.json", diff: "diff.json" }, board_sha256: boardDigest(finalText), ...(evidence ? {native_evidence:evidence} : {}), id: run.entry.id, record: run.recordPath, comparison: view(run.baseline ?? run.previous), before: beforeRec.summary as Record<string, boolean>, after: run.result.summary as Record<string, boolean> };
  await writeJsonFile(join(dir, "proof.json"), proof);
  if (cleaned) {
    const candidate={dir:cleaned,pcb:join(cleaned,env.pcbName),origin:join(cleaned,"origin.json")};
    const proposed=await finish({...base,candidate,originalCandidate:dir,cleanupCandidate:cleaned},env,plan,ledger,routeAgain,input,Date.now(),true);
    // An explicit choice with its measured effect; the selected candidate is never replaced automatically.
    const cleanedText = await readFile(candidate.pcb, "utf8").catch(() => "");
    const routeEnds = (contract.advice ?? []).flatMap(v => v.kind === "leftover" && v.next?.routeEnd ? [v.next.routeEnd] : []);
    contract.cleanup = { candidate: relative(env.projectDir, cleaned), opens_before: j.figures.open ?? null, opens_after: proposed.proof?.figures.open ?? null,
      route_ends_removed: routeEnds.filter(id => !cleanedText.includes(id)).length, pass: !!proposed.proof?.pass };
    await writeJsonFile(join(dir, "proof.json"), proof);
  }
  return { ...base, opens, stage: "proof", verdict: j.verdict, stop: false, repair, proof, diff: d, churn: ch, ...(guard ? { guard } : {}), ...(exclusions ? { exclusions } : {}) };
}

/**
 * Re-key the project's DRC exclusions that the edit made stale (`carryExclusions`: parts moved together, or an identical
 * part in an excluded one's place), in the candidate's project file, and score again. A re-keyed exclusion KiCad does
 * not then match is put back as it was (and the board scored once more), so the proof never counts on a guess.
 * Null when there is nothing to look at (no exclusions, no source DRC report, nothing new).
 */
async function followExclusions(
  dir: string,
  env: EditEnv,
  editId: string,
  source: string,
  after: string,
  run: AcceptRun,
  runners: EditRunners,
  say: (p: number, note: string) => void,
): Promise<{ run: AcceptRun; carried: CarriedExclusion[]; notes: string[] } | null> {
  const pro = join(dir, dirname(env.pcbName), `${env.stem}.kicad_pro`);
  const proText = await readFile(pro, "utf8").catch(() => null);
  const exclusions = proText !== null ? readDrcExclusions(proText) : null;
  if (proText === null || !exclusions?.length) return null;
  const index = await readJson<AcceptIndexEntry[]>(join(acceptDir(dir), "index.json")).catch(() => [] as AcceptIndexEntry[]);
  const first = index[0];
  if (!first || first.id === run.entry.id) return null;
  const violations = async (file: string) =>
    ((JSON.parse(await readFile(join(dir, file.replace(/\.json$/, ".drc.json")), "utf8")) as { violations?: DrcViolation[] }).violations ?? []);
  const sourceViolations = await violations(first.file).catch(() => null);
  const afterViolations = await violations(run.entry.file).catch(() => null);
  if (!sourceViolations || !afterViolations) return null;
  const c = carryExclusions({ exclusions, source, after, sourceViolations, afterViolations, editId });
  if (!c.carried.length) return c.notes.length ? { run, carried: [], notes: c.notes } : null;
  say(0.9, `DRC exclusions: ${c.carried.length} re-keyed after the edit, scoring again`);
  await writeFile(pro, withDrcExclusions(proText, c.entries));
  let next = await runners.accept(dir, env.pcbName);
  const left = new Set((await violations(next.entry.file).catch(() => [] as DrcViolation[])).filter((v) => !v.excluded).map(violationId));
  const missed = c.carried.filter((k) => left.has(k.violation));
  const notes = [...c.notes];
  if (missed.length) {
    const back = c.entries.map((e) => {
      const m = missed.find((k) => k.to === e.key);
      return m ? exclusions.find((o) => o.key === m.from) ?? e : e;
    });
    await writeFile(pro, missed.length === c.carried.length ? proText : withDrcExclusions(proText, back));
    next = await runners.accept(dir, env.pcbName);
    for (const k of missed) notes.push(`not carried: ${k.line}: KiCad did not match the re-keyed exclusion, so this stays a new violation`);
  }
  return { run: next, carried: c.carried.filter((k) => !missed.includes(k)), notes };
}

/**
 * The editbench churn guard: a copy of the candidate with the collateral nets' copper taken from the source board,
 * scored; kept only when it is no worse on A1 opens, A2 errors, A7 and A8 nets and passes at least as many checks.
 * When kept, its board and its acceptance record (with its index entry) move into the candidate.
 */
async function churnGuard(
  dir: string,
  pcbName: string,
  source: string,
  after: string,
  nets: string[],
  run: AcceptRun,
  runners: EditRunners,
): Promise<{ kept: boolean; candidate: string; why?: string }> {
  const scratch = await mkdtemp(siblingPrefix(dir,"churn"));
  await cp(dir, scratch, { recursive: true, filter: (src) => basename(src) !== ".lastmile" });
  const text = revertNets(source, after, nets);
  await writeFile(join(scratch, pcbName), text);
  const g = await runners.accept(scratch, pcbName);
  const a = figures(g.result), b = figures(run.result);
  const worse = (["A1", "A2", "A7", "A8"] as const).filter(k=>a[k]>b[k]);
  const record = {candidate:scratch,kept:!worse.length,why:worse.length ? `worse on ${worse.join(", ")}` : "measured sibling; original retained"};
  await writeJsonFile(join(scratch,"churn-candidate.json"),record);
  return record;
}

async function proofOnly(input: EditRunInput, plan: EditPlan, env: EditEnv, base: { mode: EditMode; planId: string; agentCoordinates: number; phases: Record<string, number> }): Promise<EditRunResult> {
  const dir = input.candidate ?? (await newestCandidate(env.projectDir, plan.id));
  if (!dir || !(await editLedgerFile(dir))) throw new EditStop(`FAIL proof: no candidate for plan ${plan.id} (run mode apply first, or name the candidate folder)`);
  const ledger = await updateCandidateAllowances(dir, plan, (env.req.acceptance as unknown as {edit_policy?: {forbid_choices?:string[]}}).edit_policy, env.pcbName);
  const routeAgain = routeAgainOf(ledger.applied, ledger.plan);
  const candidate = { dir, pcb: join(dir, env.pcbName), origin: join(dir, "origin.json") };
  const res = await finish({ ...base, impact: ledger.impact, impactLines: impactLines(ledger.impact), candidate, applied: ledger.applied }, env, plan, ledger, routeAgain, input, Date.now());
  return res;
}

export { revertNets };

async function cleanupCandidate(
  dir: string,
  pcb: string,
  before: string,
  ledger: EditLedger,
  runners: EditRunners,
  applying = false,
): Promise<string | undefined> {
  if (!applying && await isCleanupSibling(dir)) return;
  const baseline = await readJson<NativeDrc>(join(dir, "before-native-drc.json")).catch(() => null);
  if (!baseline) return;
  const original = dir;
  if (!applying) {
    dir = await mkdtemp(join(dirname(dir), ".cleanup-measure-"));
    await cp(original, dir, {recursive:true,filter:src=>basename(src)!==".lastmile"});
  }
  const file = join(dir, pcb),
    initial = await readFile(file, "utf8");
  try {
    const result = await nativeCleanup(
      before,
      initial,
      new Set(ledger.scope?.nets ?? []),
      baseline,
      async (text) => {
        await writeFile(file, text);
        if (runners.drc) return runners.drc(dir, pcb);
        const run = await runners.accept(dir, pcb);
        return readJson<NativeDrc>(join(dir, run.entry.file.replace(/\.json$/, ".drc.json")));
      },
    );
    await writeFile(file, result.text);
    if(applying && ledger.scope) {
      ledger.scope.repair_widths=recordEditScope(before,result.text,ledger,ledger.scope.pairs??[]).repair_widths??{};
      await writeJsonFile((await editLedgerFile(dir))!,ledger);
    }
    await writeJsonFile(join(dir, applying ? "cleanup-apply.json" : "cleanup-repair.json"), {removed:result.removed,passes:result.passes,board_sha256:result.evidence.board_sha256});
    if (!applying && result.text === initial) { await rm(dir,{recursive:true,force:true}); return; }
    if (!applying) {
      const target=await mkdtemp(siblingPrefix(original,"cleanup"));
      await rename(dir,target);
      dir=target;
      await writeJsonFile(join(dir,"cleanup-candidate.json"),{candidate:dir,source:original,evidence:result.evidence});
      return dir;
    }
  } catch (e) {
    await writeFile(file, initial);
    throw e;
  }
}
