/** Shared frozen input adapter for save reporting and managed adoption enforcement. */
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { edit, measureOwnerRules, evaluateSave, resolveSaveRules, saveCheckLine, type SaveBundle, type SavePolicy, type SaveEvaluation, type SaveRuntime } from "@fabdesk/board-workflow";
import type { ToolContext } from "./registry";
import { jailPath, writeJson } from "./fs";
import { cachedNative, nativeSaveKey, SAVE_DRC_PROFILE } from "./save-native-cache";
import { runLiveDrc } from "./tools/common";
const digest = (s:string) => createHash("sha256").update(s).digest("hex");
export { saveCheckLine };
export async function prepareSaveCheck(ctx:ToolContext,candidate:string,board:string,originFiles?:Record<string,string>,persisted=false) {
  const project = ctx.requireProject();
  const files = await edit.designFileHashes(project.dir);
  const baseline:SaveBundle = {pcb:board,files:{}};
  for (const path of Object.keys(files)) baseline.files[path] = await readFile(await jailPath(project.dir,path),"utf8");
  // Intent/provenance are hidden metadata, outside designFileHashes' native/requirements scan.
  for (const path of [".fabdesk/board/review/intent.json",".fabdesk/board/save-rule-provenance.json"]) {
    const text = await readFile(join(project.dir,path),"utf8").catch(()=>null);
    if (text!==null) baseline.files[path]=text;
  }
  const bundle:SaveBundle = {pcb:board,files:{...baseline.files}};
  let receipt: {files?:Record<string,string>;extra?:Record<string,string|null>;project?:string} | null = null;
  for (const dir of [dirname(candidate),dirname(dirname(candidate))]) {
    receipt = await readFile(join(dir,"origin.json"),"utf8").then(JSON.parse,()=>null);
    if (receipt) break;
  }
  const context = await edit.findEditContext(candidate,project.dir);
  const root = context?.dir ?? dirname(candidate);
  for (const path of new Set([...Object.keys(files),...Object.keys(await edit.designFileHashes(root)),...Object.keys(receipt?.extra ?? {})])) {
    if (path.endsWith(".kicad_pcb")) continue;
    const bytes = await readFile(join(root,path),"utf8").catch(()=>null);
    if (bytes!==null) bundle.files[path] = bytes;
  }
  bundle.files[board] = await readFile(candidate,"utf8");
  // Native project files next to a board must carry its native stem, including nested boards.
  for (const ext of ["kicad_pro","kicad_dru"]) {
    const dst = board.replace(/kicad_pcb$/,ext);
    const bytes = await readFile(candidate.replace(/kicad_pcb$/,ext),"utf8").catch(()=>null);
    if (bytes!==null) bundle.files[dst] = bytes;
  }
  const origin = originFiles ?? (receipt?.project===project.dir ? receipt.files : undefined);
  let sourceFresh:boolean|null = origin?.[board] ? Object.entries(origin).every(([k,v])=>files[k]===v) && Object.keys(files).every(k=>Object.hasOwn(origin,k)) : !receipt && !context ? true : null;
  if (receipt?.extra) for (const [path,hash] of Object.entries(receipt.extra)) {
    const bytes = await readFile(await jailPath(project.dir,path),"utf8").catch(()=>null);
    if ((bytes===null?null:digest(bytes))!==hash) sourceFresh=false;
  }
  const sources:Record<string,unknown> = {};
  for (const [path,text] of Object.entries(baseline.files)) if (path.startsWith(".fabdesk/board/requirements/") || path.endsWith("/intent.json")) {
    try { sources[path]=JSON.parse(text); } catch { sources[path]={unparsed:text}; }
  }
  const confirmations = await readFile(join(project.dir,".fabdesk/board/save-rule-provenance.json"),"utf8").then(JSON.parse,()=>({}));
  const prior = await readFile(join(project.dir,".fabdesk/board/save-check",`${digest(baseline.files[board] ?? "")}.json`),"utf8").then(JSON.parse,()=>null) as SaveEvaluation|null;
  const ledger = await edit.readEditLedger(root);
  if (ledger) bundle.files[".fabdesk/save-input/edit-ledger.json"]=JSON.stringify(ledger);
  const rules=resolveSaveRules(sources,confirmations);
  const policy:SavePolicy = {requestedNets:ledger?edit.scopeNets(ledger):[],sourceFresh,rules,measurements:measureOwnerRules(baseline.files[board] ?? "",bundle.files[board] ?? "",rules,sources),
    ...(prior?.unfinishedCount && prior.inputs.candidate[board]===digest(baseline.files[board] ?? "")?{previousToFinish:prior.toFinish}:{}),taskComplete:null};
  const cli = await ctx.services.kicad.resolveCli().catch(()=>null);
  const adopter = ctx.services.boardAdopt;
  const executable = cli ? await stat(cli.path).then(s=>({size:s.size,mtimeMs:s.mtimeMs,ino:s.ino}),()=>null) : null;
  const runtime:SaveRuntime|null = cli ? {version:cli.version+(persisted?"/persisted":""),signal:ctx.signal,
    ...(adopter?.normalizeProject ? {
      policyCacheOwner:adopter,policyRuntime:JSON.stringify({cli,executable}),
      normalizeProject:(board:string)=>adopter.normalizeProject!({board,cli,signal:ctx.signal}),
    } : {}),measure:async (pcb,dir)=>{
    ctx.signal?.throwIfAborted();
    const profile = {...SAVE_DRC_PROFILE,refill:!persisted,saveBoard:!persisted};
    const cached=cachedNative(ctx.services.kicad,await nativeSaveKey(cli,pcb,profile,dir));
    if(cached) return cached;
    const outFile = join(dir,"save-drc.json");
    await runLiveDrc(ctx,cli,{board:pcb,outFile,parity:false,refill:!persisted,includeDangling:true,saveBoard:!persisted,nativeRoot:dir,signal:ctx.signal});
    // Counts-only service doubles cannot certify native identities.
    return {...JSON.parse(await readFile(outFile,"utf8")),...(persisted?{filledBoard:await readFile(pcb,"utf8")}:{})};
  }}:null;
  return {bundle,baseline,policy,runtime};
}
export async function reportSaveCheck(ctx:ToolContext,candidate:string,board:string,originFiles?:Record<string,string>):Promise<SaveEvaluation> {
  try {
    const p = await prepareSaveCheck(ctx,candidate,board,originFiles);
    const result = await evaluateSave(p.bundle,p.baseline,p.policy,p.runtime);
    // Detect changes made while native evidence was measured, including project/rule files.
    const after = await edit.designFileHashes(ctx.requireProject().dir);
    for (const path of [".fabdesk/board/review/intent.json",".fabdesk/board/save-rule-provenance.json"]) {
      const text = await readFile(join(ctx.requireProject().dir,path),"utf8").catch(()=>null);
      if (text!==null) after[path]=digest(text);
    }
    if (Object.entries(p.baseline.files).some(([path,text])=>after[path]!==digest(text))) {
      result.verdict="unknown";
      result.rules.push({id:"measurement-stale",authority:"integrity",source:"saved design",status:"unknown",before:null,after:null,threshold:"inputs unchanged while measuring",findings:[],reason:"Saved inputs changed during measurement"});
    }
    ctx.signal?.throwIfAborted();
    return result;
  } catch(error) {
    if(ctx.signal?.aborted || (error instanceof Error && error.name==="AbortError")) throw error;
    const e = await evaluateSave({pcb:board,files:{}},{pcb:board,files:{}},{requestedNets:[],sourceFresh:null},null);
    e.rules.push({id:"adapter-evidence",authority:"integrity",source:"candidate adapter",status:"unknown",before:null,after:null,threshold:"readable native input bundle",findings:[],reason:error instanceof Error?error.message:String(error)});
    return e;
  }
}
/** Durable status for today's stores; callers explicitly attach the receipt to an existing history point. */
export async function storeSaveCheck(ctx:ToolContext,e:SaveEvaluation):Promise<string> {
  const hash = e.inputs.candidate[e.pcb];
  if (!hash) throw new Error("Save receipt lacks a PCB hash");
  const path = `.fabdesk/board/save-check/${hash}/${e.inputHash}.json`;
  await writeJson(await jailPath(ctx.requireProject().dir,path),e);
  await writeJson(await jailPath(ctx.requireProject().dir,`.fabdesk/board/save-check/${hash}.json`),e);
  return path;
}
