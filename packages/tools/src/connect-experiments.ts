/** Isolated, measured router experiments. A sibling copy remains usable as a candidate. */
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { edit, layout, lastmile, parseBoard, readOperationInputs } from "@fabdesk/board-workflow";
import type { ToolContext } from "./registry";
import type { z } from "zod/v4";
import type { Connect } from "./candidate-copper";
import { krtRetry, KRT_SETTINGS, krtSettings, krtEnvironmentDefaults, krtBlockers } from "./connect-retry";
import { suggestedSetting } from "./connect-options";
import { RESOURCE_NEEDS } from "./resources";
type C = z.infer<typeof Connect>;
type Bench = Awaited<ReturnType<typeof import("./tools/board-lastmile-actions").openBench>>;
type Run = (ctx:ToolContext,dir:string,pcb:string,c:C,bench?:Bench)=>Promise<string>;
async function append(dir:string, records: edit.ConnectAttempt[]) {
 const file = await edit.editLedgerFile(dir);
 if (!file) return;
 const ledger = await edit.readEditLedger(dir);
 if (!ledger) return;
 (ledger.connect_attempts ??= []).push(...records);
 await writeFile(file,JSON.stringify(ledger,null,2)+"\n");
}
export async function runConnectExperiments(ctx:ToolContext,dir:string,pcb:string,c:C,bench:Bench|undefined,run:Run) {
 if(c.keep !== undefined && !c.variants) {
  const manifest=JSON.parse(await readFile(join(dir,"connect-variants.json"),"utf8"));
  const selected=manifest.variants[c.keep];
  if(manifest.net!==c.net || !selected || selected.error) throw new Error(`keep requires a completed variant for this net${selected?.reason ? `: ${selected.reason}` : ""}`);
  const folder=resolve(dir,selected.folder);
  if(!folder.startsWith(resolve(dirname(dir))+sep)) throw new Error("Invalid variant folder");
  await copyFile(join(folder,relative(dir,pcb)),pcb);
  return `Kept variant ${c.keep}: ${relative(ctx.requireProject().dir,folder)}`;
 }
 const opened=bench ?? await (await import("./tools/board-lastmile-actions")).openBench(ctx,join(dir,".lastmile"),await readOperationInputs(dir));
 const local=(path:string)=>relative(ctx.requireProject().dir,path) || ".";
 const before=await readFile(pcb,"utf8");
 const attempt=async(folder:string,target:string,input:C) => {
  const prior=new Set(await readdir(join(folder,".lastmile")).catch(()=>[]));
  const started=Date.now(); let reply:string; let failed=false;
  try { reply=await run(ctx,folder,target,input,opened); }
  catch(e) { failed=true; reply=`${input.router ?? "KRT"} connect failed: ${e instanceof Error ? e.message : String(e)}`; }
  const router=input.router ?? "krt";
  const effective:Record<string,unknown>={};
  let reason=reply;
  let routerWords:string[]=[];
  let blockers:string[]=[];
  let header=router === "krt" ? await krtSettings(opened.host?.tools?.krt) : "";
  let routerFailed=false;
  // Preserve complete router words and actual post-keep command settings.
  const root=join(folder,".lastmile");
  const names=(await readdir(root).catch(()=>[])).filter(n=>n.startsWith("connect-") && !n.endsWith("-options") && !prior.has(n));
  const latest=names.at(-1);
  if(latest) {
   const r=await readFile(join(root,latest,"route-result.json"),"utf8").catch(()=>"");
   if(r) {
    reason=r;
    const parsed=JSON.parse(r);
    // Errors mean no attempt was made; a router summary with failed nets still leaves copper the agent may keep.
    failed ||= !!parsed.error || (parsed.stages ?? []).some((s:any)=>!!s.error);
    blockers=krtBlockers(parsed.stages ?? []);
    const summary=parsed.stages?.at(-1)?.JSON_SUMMARY;
    if(summary) {
     if(summary.failed !== undefined) routerFailed=Number(summary.failed)>0;
     if(summary.min_clearance_used !== undefined) effective.router_clearance_used=summary.min_clearance_used;
     effective.router_design_rules=summary.design_rules ?? {};
    }
    routerWords=[...(parsed.log_tail ?? []),...(parsed.stages ?? []).flatMap((s:Record<string,unknown>)=>s.router_observations ?? [])].filter(l=>!/^\s*(?:JSON_|VIA_IN_PAD_JSON|FAB NOTE)/.test(l));
   }
   const k=JSON.parse(await readFile(join(root,latest,"krt.json"),"utf8").catch(()=>"null"));
   if(k?.stages) {
    const defaults=JSON.parse(await readFile(join(root,".options-"+latest,"option-defaults.json"),"utf8").catch(()=>"{}"));
    const envDefaults=opened.host?.tools?.krt ? await krtEnvironmentDefaults(opened.host.tools.krt).catch(()=>({})) : {};
    for(const [key,value] of Object.entries(envDefaults)) defaults[key]={default:value};
    effective["grid-step"]=defaults["grid-step"]?.default ?? 0.1;
    const plan=JSON.parse(await readFile(join(root,latest,"plan.json"),"utf8").catch(()=>"{}"));
    const baseArgs=plan.stages?.[0]?.args ?? [];
    const base:Record<string,unknown>={};
    for(let i=0;i<baseArgs.length;i++) if(baseArgs[i].startsWith("--")) {
     const key=baseArgs[i].slice(2),values=[];
     while(i+1<baseArgs.length && !baseArgs[i+1].startsWith("--")) values.push(baseArgs[++i]);
     base[key]=values.length ? values.join(" ") : true;
    }
    Object.assign(base,{KICAD_RIP_PREEXISTING:"0",KICAD_RECONCILE_RIP_ESCALATION:"0",KICAD_FINALIZE_RIP:"0"});
    header="Fabdesk sets (KRT default): "+Object.entries(base).map(([key,v])=>`${key} ${v} (${key in defaults ? defaults[key].default === null ? "native" : Array.isArray(defaults[key].default) ? JSON.stringify(defaults[key].default) : defaults[key].default : "unrecorded"})`).join(", ")+"; widths passed as KRT power-net widths.";
    for(const stage of k.stages) {
     const args=stage.args ?? [];
     for(let i=0;i<args.length;i++) if(args[i].startsWith("--")) {
      const key=args[i].slice(2), values=[];
      while(i+1<args.length && !args[i+1].startsWith("--")) values.push(args[++i]);
      const value=values.length===0 ? (defaults[key]?.const ?? true) : values.length===1 ? values[0] : values;
      if(JSON.stringify(value)!==JSON.stringify(defaults[key]?.default) && String(value)!==String(defaults[key]?.default)) effective[key]=value;
     }
     Object.assign(effective,stage.env);
    }
   }
  }
  routerFailed = routerFailed || /failed|connect error:/i.test(reply) || routerWords.some(l=>/FAILED|try a finer grid|increase.*iteration/i.test(l));
  const hint=routerWords.find(l=>/try a finer grid|increase.*(?:max.iterations|iteration limit)|(?:try|suggest|recommend|e\.g\.).*--/i.test(l));
  const failure=routerWords.find(l=>/ROUTE FAILED/i.test(l)) ?? routerWords.find(l=>/no route found|FAILED|error/i.test(l));
  const quote=routerFailed ? [...new Set([failure,hint].filter((s):s is string=>!!s))].join("; ") || reply.split("\n")[0] : undefined;
  const suggestion=quote ? suggestedSetting(quote,input.router_options ?? {}) : undefined;
  const record:edit.ConnectAttempt={net:input.net,router,settings:input.router_options ?? {},effective_settings:effective,outcome:reply,reason,folder:local(folder),time_ms:Date.now()-started,...(suggestion ? {suggestion} : {})};
  await append(folder,[record]);
  if(router === "krt" && routerFailed) {
   const call=krtRetry(input,quote ?? reply,local(folder),(await edit.readEditLedger(folder))?.plan.id ?? "original-plan-id",effective,blockers);
   reply+=`\nRouter: ${JSON.stringify(quote)}\nRetry board_edit: ${JSON.stringify(call)}`;
  }
  return {reply,record,header,failed,shortReason:routerWords.filter(l=>/Single-ended:|FAILED|already.connected/i.test(l)).at(-1) ?? quote ?? reply.split("\n")[0] ?? "not recorded"};
 };
 if(!c.variants) {
  const r=await attempt(dir,pcb,c);

  return `${r.reply.split("\n")[0]}\n${r.header || "Router: no options (bridge API)"}${c.router_options ? ` Agent settings: ${JSON.stringify(c.router_options)}.` : ""}\nCandidate: ${local(dir)}\n${r.reply.split("\n").slice(1).join("\n")}`;
 }
 const disk=await opened.host.diskFreeGiB(dir);
 if(disk < RESOURCE_NEEDS.router.diskGiB) throw new Error(`Router variants need ${RESOURCE_NEEDS.router.diskGiB} GiB free; ${disk.toFixed(2)} GiB available`);
 const memory=await opened.host.memAvailableGiB();
 const sequential=c.variants.some(v=>(v.router ?? c.router)==="tracemaker") || memory < c.variants.length*RESOURCE_NEEDS.router.memGiB;
 const root=join(dirname(dir),`${basename(dir)}-variants-${randomUUID()}`);
 await mkdir(root,{recursive:true});
 // Copy all siblings before execution: no run can observe another run's changes.
 const copies:string[]=[];
 for(let i=0;i<c.variants.length;i++) {
  const folder=join(root,String(i));
  await layout.copyDir(dir,folder,n=>![".lastmile","edit-ledger.json"].includes(n));
  const ledger=await edit.readEditLedger(dir);
  if(ledger) await writeFile(join(folder,"edit.json"),JSON.stringify(ledger,null,2));
  copies.push(folder);
 }
 const trial=async(i:number)=>{
  const folder=copies[i]!, target=join(folder,relative(dir,pcb));
  const {variants,keep,...base}=c;
  const input={...base,...variants![i],router_options:{...base.router_options,...variants![i]!.router_options}};
  const r=await attempt(folder,target,input);
  let measured="opens unavailable; KiCad DRC errors unavailable; connectivity unknown";
  try {
   const report=join(folder,"variant-drc.json");
   await opened.host.scoreDrc(target,report,false);
   const native=JSON.parse(await readFile(report,"utf8"));
   if(!Array.isArray(native.unconnected_items) || !Array.isArray(native.violations)) throw new Error("KiCad report lacks connectivity or violations");
   const live=(xs:any[])=>xs.filter(x=>!x.excluded && x.severity!=="exclusion");
   const opens=edit.openConnections(await readFile(target,"utf8"),native);
   const errors=live(native.violations).filter(x=>x.severity==="error");
   const kinds=Object.entries(errors.reduce((n:Record<string,number>,x:any)=>{n[x.type ?? "finding"]=(n[x.type ?? "finding"] ?? 0)+1;return n;},{})).map(([k,n])=>`${k} ${n}`).join(", ");
   const board=parseBoard(await readFile(target,"utf8"));
   const known=[...board.pads,...board.segments,...board.vias,...board.zones].some(p=>p.net===input.net);
   measured=`${!known ? `unknown net ${input.net}; connectivity unknown` : opens.some(o=>o.net===input.net) ? "not connected" : "connected"}; opens ${live(native.unconnected_items).length}; KiCad errors ${errors.length}${kinds ? ` (${kinds})` : ""}`;
  } catch(e) { measured+=` (${String(e)})`; }
  const after=await readFile(target,"utf8");
  const diff=edit.diffBoards(before,after);
  const pairs=(await edit.readEditLedger(folder))?.scope?.pairs?.filter(p=>[p.p,p.n].includes(input.net)) ?? [];
  const old=lastmile.pairLengthFigures(before,pairs), now=lastmile.pairLengthFigures(after,pairs);
  for(const p of pairs) if(!diff.pair_lengths?.some(row=>row.pair.includes(p.p))) {
   const key=`${p.p} / ${p.n}`,a=old[key]!,b=now[key]!;
   (diff.pair_lengths ??= []).push({pair:[p.p,p.n],before:[a.p_mm,a.n_mm],after:[b.p_mm,b.n_mm],difference:[a.difference_mm,b.difference_mm],pad_to_pad:{before:a.pad_to_pad,after:b.pad_to_pad}});
  }
  const pairLines=lastmile.pairLengthLines(diff.pair_lengths?.filter(p=>p.after.every(n=>n!==0)) ?? [],false);
  for(const pair of diff.pair_lengths ?? []) for(let j=0;j<2;j++) if(pair.after[j]===0) pairLines.push(`${pair.pair[j]} not connected`);
  const other=Object.entries(diff.copper_changed_nets).filter(([net])=>net!==input.net).map(([net,[a,b]])=>`${net} ${(b-a).toFixed(2)} mm`).join(", ") || "0 mm";
  const widths=[...new Set((await import("@fabdesk/board-workflow")).parseBoard(after).segments.filter(s=>s.net===input.net).map(s=>s.w))];
  const changes=`other nets changed ${other}; ${pairLines.join("; ")}; resulting track widths ${widths.join(", ") || "no copper"} mm${r.record.effective_settings["router_clearance_used"] !== undefined ? `; clearance ${r.record.effective_settings["router_clearance_used"]} mm` : ""}`;
  return {...r,line:`[${i}] ${input.router ?? "krt"} ${JSON.stringify(variants![i]!.router_options)}: ${r.failed ? "failed; " : ""}${measured}; ${changes || "other nets changed 0 mm"}; ${r.record.time_ms} ms; candidate: ${local(folder)}; router: ${r.shortReason.slice(0,220)}`};
 };
 const results=[];
 if(sequential) for(let i=0;i<copies.length;i++) results.push(await trial(i));
 else results.push(...await Promise.all(copies.map((_,i)=>trial(i))));
 await append(dir,results.map(r=>r.record));
 await writeFile(join(dir,"connect-variants.json"),JSON.stringify({net:c.net,variants:results.map((r,i)=>({folder:relative(dir,copies[i]!),error:r.failed,...(r.failed ? {reason:r.reply} : {})}))},null,2));
 if(c.keep!==undefined) {
  if(results[c.keep]!.failed) throw new Error(`Cannot keep failed variant ${c.keep}: ${results[c.keep]!.reply}\nCandidates remain in ${root}`);
  await copyFile(join(copies[c.keep]!,relative(dir,pcb)),pcb);
 }
 return [(results.find(r=>r.header)?.header ?? "Router: no options (bridge API)")+(c.router_options ? ` Shared agent settings: ${JSON.stringify(c.router_options)}.` : ""),`Variants ran ${sequential ? "sequentially (TraceMaker exclusivity or available memory)" : "in parallel (subject to resource admission)"}; ${c.keep===undefined ? "candidate copper unchanged" : `kept ${c.keep}`}.`,...results.map(r=>r.line),...results.filter(r=>r.reply.includes("\nRetry board_edit:")).slice(0,1).map(r=>r.reply.slice(r.reply.indexOf("\nRouter:")))].join("\n");
}
