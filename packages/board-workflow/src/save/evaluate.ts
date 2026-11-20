/** Save measurements only. This module never adopts or authorizes a write. */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import type { NativeDrc, NativeFinding } from "../edit/native-cleanup";
import { openConnections } from "../edit/native-cleanup";
import { openPadPartitions, partitionGrew, type SaveOpen } from "./islands";
export const SAVE_EVALUATOR_VERSION = "fabplane.save-evaluation.v3";
export const hashSaveInput = (value: unknown): string => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>[k,canonical(x)]));
  return v;
}
export interface SaveBundle { pcb: string; files: Record<string,string> }
export interface OwnerRule { kind?: "recorded-decision"; id: string; source: string; provenance: "owner-confirmed" | "inferred" | "product-default" | "unresolved"; value: unknown }
export interface RuleMeasurement { before: unknown; after: unknown; pass: boolean | null; reason?: string }
export interface SavePolicy {
  requestedNets: string[];
  sourceFresh: boolean | null;
  previousToFinish?: SaveOpen[];
  rules?: OwnerRule[];
  measurements?: Record<string,RuleMeasurement>;
  taskComplete?: boolean | null;
}
export interface SaveRuntime { version: string; signal?: AbortSignal | undefined; measure(board: string, dir: string): Promise<NativeDrc> }
export interface SaveRuleResult {
  id: string; authority: string; source: string; status: "pass" | "fail" | "unknown" | "measurement";
  before: unknown; after: unknown; threshold: string; findings: NativeFinding[]; reason?: string;
}
export interface SaveEvaluation {
  pcb: string; version: typeof SAVE_EVALUATOR_VERSION; runtimeVersion: string | null; inputHash: string;
  inputs: { candidate: Record<string,string>; baseline: Record<string,string>; policy: string };
  verdict: "saveable" | "saveable-unfinished" | "not-saveable" | "unknown";
  rules: SaveRuleResult[]; toFinish: SaveOpen[]; unfinishedCount: number;
  recordedDecisions: OwnerRule[]; unresolvedProvenance: OwnerRule[]; taskComplete: boolean | null;
  nextCalls: Array<{tool:string;arguments:Record<string,unknown>}>;
}
const live = (xs: NativeFinding[]) => xs.filter(x=>!x.excluded && x.severity !== "exclusion");
const items = (f: NativeFinding) => f.items ?? [];
// Description retains pad/reference, layer, net and geometry; no count/class-only matches.
const semantic = (i: NonNullable<NativeFinding["items"]>[number]) => [i.net ?? /\[([^\]]+)\]/.exec(i.description ?? "")?.[1] ?? "", i.layer ?? "", i.layers ?? [], (i.description ?? "").replace(/[a-f0-9]{8}-[a-f0-9-]{27,}/gi,"<uuid>")];
function match(a: NativeFinding,b: NativeFinding): "yes" | "no" | "uncertain" {
  if (a.type !== b.type) return "no";
  if (!a.type || !items(a).length || !items(b).length) return "uncertain";
  if (items(a).length !== items(b).length) return "no";
  const remaining = [...items(a)];
  let uncertain = false;
  for (const i of items(b)) {
    const j = remaining.findIndex(x => {
      const located = x.pos && i.pos && Math.hypot(x.pos.x-i.pos.x,x.pos.y-i.pos.y) <= 0.01;
      const identity = i.uuid && x.uuid === i.uuid && JSON.stringify(semantic(x).slice(0,3)) === JSON.stringify(semantic(i).slice(0,3));
      const described = (i.description || i.net) && JSON.stringify(semantic(x)) === JSON.stringify(semantic(i));
      return !!located && !!(identity || described);
    });
    if (j < 0) {
      if (!i.pos || (!i.uuid && !i.description && !i.net)) uncertain = true;
      else return "no";
    } else remaining.splice(j,1);
  }
  return uncertain ? "uncertain" : "yes";
}
/** One-to-one matching preserves multiplicity; ambiguous matches are never silently inherited. */
export function compareNativeFindings(before: NativeFinding[], after: NativeFinding[]) {
  const available = new Set(before.map((_,i)=>i)), added: NativeFinding[] = [], uncertain: NativeFinding[] = [];
  for (const f of after) {
    const yes = [...available].filter(i=>match(before[i]!,f)==="yes");
    if (yes.length === 1) available.delete(yes[0]!);
    else if (yes.length > 1 && yes.every(i=>hashSaveInput(before[i])===hashSaveInput(before[yes[0]!]))) available.delete(yes[0]!);
    else if (yes.length > 1 || [...available].some(i=>match(before[i]!,f)==="uncertain")) uncertain.push(f);
    else if (!f.type || !items(f).length || items(f).some(i=>!i.pos || (!i.uuid && !i.description && !i.net))) uncertain.push(f);
    else added.push(f);
  }
  return { added, uncertain };
}
function hashes(b: SaveBundle) { return Object.fromEntries(Object.entries(b.files).map(([k,v])=>[k,createHash("sha256").update(v).digest("hex")])); }
async function privateMeasurement(bundle: SaveBundle, runtime: SaveRuntime): Promise<NativeDrc> {
  const dir = await mkdtemp(join(tmpdir(),"fabplane-save-"));
  try {
    for (const [path,bytes] of Object.entries(bundle.files)) {
      if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) throw new Error("Save input path escapes private copy");
      await mkdir(dirname(join(dir,path)),{recursive:true}); await writeFile(join(dir,path),bytes);
    }
    if (!Object.hasOwn(bundle.files,bundle.pcb)) throw new Error("Save input has no PCB bytes");
    const raw = await runtime.measure(join(dir,bundle.pcb),dir);
    if ((raw as NativeDrc & {coordinate_units?:string}).coordinate_units && (raw as NativeDrc & {coordinate_units?:string}).coordinate_units!=="mm") throw new Error("Native locations must use millimetres");
    if (!Array.isArray(raw.violations) || !Array.isArray(raw.unconnected_items)) throw new Error("Native evidence lacks findings arrays");
    if (raw.violations.some(f=>!f.excluded && !f.severity)) throw new Error("Native finding lacks project severity");
    // Native source paths/timestamps name disposable copies and are not finding evidence.
    return {violations:raw.violations,unconnected_items:raw.unconnected_items,...(raw.filledBoard?{filledBoard:raw.filledBoard}:{})};
  } finally { await rm(dir,{recursive:true,force:true}); }
}
export async function evaluateSave(bundle: SaveBundle, savedBaseline: SaveBundle, policy: SavePolicy, runtime: SaveRuntime | null): Promise<SaveEvaluation> {
  // Freeze caller data before any asynchronous measurement; runtime only receives a disposable path.
  [bundle,savedBaseline,policy] = structuredClone([bundle,savedBaseline,policy]);
  const inputs = {candidate:hashes(bundle),baseline:hashes(savedBaseline),policy:hashSaveInput(policy)};
  const result: SaveEvaluation = { pcb:bundle.pcb, version:SAVE_EVALUATOR_VERSION,runtimeVersion:runtime?.version ?? null,inputs,
    inputHash:hashSaveInput({inputs,pcb:bundle.pcb,baselinePcb:savedBaseline.pcb,runtime:runtime?.version ?? null,version:SAVE_EVALUATOR_VERSION}),
    verdict:"unknown",rules:[],toFinish:[],unfinishedCount:0,recordedDecisions:(policy.rules ?? []).filter(r=>r.kind==="recorded-decision"),unresolvedProvenance:(policy.rules ?? []).filter(r=>r.provenance==="unresolved"),taskComplete:policy.taskComplete ?? null,
    nextCalls:[{tool:"board_check",arguments:{}}] };
  const add = (id:string,authority:string,source:string,status:SaveRuleResult["status"],before:unknown,after:unknown,threshold:string,findings:NativeFinding[]=[],reason?:string) => result.rules.push({id,authority,source,status,before,after,threshold,findings,...(reason ? {reason} : {})});
  add("source-fresh","integrity","candidate source receipt",policy.sourceFresh===null?"unknown":policy.sourceFresh?"pass":"fail",true,policy.sourceFresh,"source unchanged since candidate creation");
  // Policy weakening is not a way to inherit or hide errors. Candidate native rules must match the saved profile.
  const nativePolicy = (b:SaveBundle) => Object.fromEntries(Object.entries(b.files).filter(([k])=>/\.kicad_(pro|dru)$/.test(k)));
  const samePolicy = hashSaveInput(nativePolicy(bundle))===hashSaveInput(nativePolicy(savedBaseline));
  add("native-policy","native validity","saved .kicad_pro/.kicad_dru",samePolicy?"pass":"unknown",hashSaveInput(nativePolicy(savedBaseline)),hashSaveInput(nativePolicy(bundle)),"same severities, exclusions and rules; policy edits need reviewed provenance",[],samePolicy?undefined:"Native rules changed; no automatic permission to weaken the saved policy");
  try {
    if (!runtime?.version) throw new Error("Native runtime/version unavailable");
    const before = await privateMeasurement(savedBaseline,runtime), after = await privateMeasurement(bundle,runtime);
    const errors = (r:NativeDrc) => live(r.violations!).filter(f=>f.severity==="error");
    const observations = (r:NativeDrc) => ({violations:r.violations,unconnected_items:r.unconnected_items});
    add("native-measurements","measurement","KiCad project profile","measurement",observations(before),observations(after),"warnings and excluded findings remain measurements");
    const b = errors(before), a = errors(after), delta = compareNativeFindings(b,a);
    add("no-new-native-errors","native validity","KiCad project severities and exclusions",delta.added.length?"fail":delta.uncertain.length?"unknown":"pass",b,a,"no new error identities; position tolerance 0.01 mm",[...delta.added,...delta.uncertain]);
    const bo = live(before.unconnected_items!), ao = live(after.unconnected_items!);
    const bp = openPadPartitions(before.filledBoard ?? savedBaseline.files[savedBaseline.pcb]!,bo), ap = openPadPartitions(after.filledBoard ?? bundle.files[bundle.pcb]!,ao);
    const bc = openConnections(savedBaseline.files[savedBaseline.pcb]!,{unconnected_items:bo});
    const ac = openConnections(bundle.files[bundle.pcb]!,{unconnected_items:ao});
    const priorNets=policy.previousToFinish ? openConnections(savedBaseline.files[savedBaseline.pcb]!,{unconnected_items:policy.previousToFinish}) : undefined;
    const added:NativeFinding[]=[], byCount:string[]=[], uncertain:NativeFinding[]=[];
    for(const net of new Set(ac.map(c=>c.net))) {
      if(net==="?") { uncertain.push(...ao.filter((_,i)=>ac[i]?.net===net)); continue; }
      const current=ap.get(net), old=bp.get(net);
      const afterNet=ao.filter((_,i)=>ac[i]?.net===net), beforeNet=bo.filter((_,i)=>bc[i]?.net===net);
      const prior=policy.previousToFinish?.find(f=>f.padPartition?.net===net)?.padPartition;

      if(current && old) {
        if(partitionGrew(old,current) || (prior && partitionGrew(prior,current))) added.push(...afterNet);
      } else {
        byCount.push(net);
        const priorCount=priorNets?.filter(c=>c.net===net).length;
        if(afterNet.length>beforeNet.length || (priorCount!==undefined && afterNet.length>priorCount)) added.push(...afterNet);
      }
    }
    const outside=added.filter(f=>{const net=ac[ao.indexOf(f)]?.net;return policy.previousToFinish || !net || !policy.requestedNets.includes(net);});
    // Receipts from v1 lack partitions: the hash-bound saved board supplies the
    // migration baseline. New receipts carry the pad islands explicitly.
    result.toFinish=ao.map((f,i)=>{const p=ap.get(ac[i]?.net??"");return {...f,...(p?{padPartition:p}:{})};});
    result.unfinishedCount=ao.length;
    add("open-connections","native validity","KiCad connectivity + pad islands + saved to-finish receipt",outside.length?"fail":uncertain.length?"unknown":"pass",bo,result.toFinish,"new opens only on requested nets; saved pad islands may only merge; unresolved partitions by count",[...outside,...uncertain],byCount.length?`by count: ${byCount.join(", ")} (native opens must not exceed saved / previous to-finish per net)`:undefined);
  } catch(e) { if(runtime?.signal?.aborted || (e instanceof Error && e.name==="AbortError")) throw e; add("native-evidence","native validity","KiCad runtime","unknown",null,null,"complete native evidence required",[],e instanceof Error?e.message:String(e)); }
  for (const rule of policy.rules ?? []) {
    if(rule.kind==="recorded-decision") continue;
    const m = policy.measurements?.[rule.id];
    add(rule.id,rule.provenance,rule.source,rule.provenance!=="owner-confirmed"?"measurement":!m || m.pass===null?"unknown":m.pass?"pass":"fail",m?.before ?? null,m?.after ?? null,JSON.stringify(rule.value),[],m?.reason ?? (!m?"No supported measurement for this rule":undefined));
  }
  result.verdict = result.rules.some(r=>r.status==="fail")?"not-saveable":result.rules.some(r=>r.status==="unknown")?"unknown":result.unfinishedCount?"saveable-unfinished":"saveable";
  return result;
}
export function saveCheckLine(e: SaveEvaluation): string {
  const first = e.rules.find(r=>r.status==="fail" || r.status==="unknown");
  const count = e.rules.find(r=>r.id==="open-connections" && r.reason?.startsWith("by count:"));
  return `Save check: ${e.verdict}${e.unfinishedCount?` (${e.unfinishedCount} to finish)`:""}${count?`; by count`:""}${first?`; ${first.id}${first.reason && first!==count?`: ${first.reason.slice(0,140)}`:""}`:""}. Measurement only.`;
}
