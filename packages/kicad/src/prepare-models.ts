import {illustration} from "./library-illustration";
import {familyModel} from "./library-resolver";
import {indicator,indicatorColor,alignCandidates,type AlignmentOptions} from "./model-alignment";
import { prepareSpeakers } from "./wired-speaker";
import { plugInModels } from "./plug-in-models";
import { eligible, preparePartModels } from "./part-catalog";
import { readFile } from "node:fs/promises";
import { withModelCache } from "./model-cache-budget";
import { basename,dirname } from "node:path";
import { componentModelEnvironment, componentModelLibraryRoots, type KicadCli } from "./cli";
import { readSavedBoardModels, resolveModelPath } from "./mechanical";
import { downloadStockModel, officialStockModel, recentlyMissing, stockModelCacheRoot, type ModelFetch } from "./stock-model-cache";

/** These features already exist in the board body. An explicitly declared model still counts. */
export function requiresComponentBody(fp: { footprint?: string; models: readonly unknown[]; dnp: boolean }) {
  return !fp.dnp && (fp.models.length > 0 || !/^(?:MountingHole:(?:MountingHole_)?[\d.]+mm(?:_M\d+(?:\.\d+)?)?|Fiducial(?::Fiducial_[^:]+)?|TestPoint:TestPoint_Pad_[^:]+)$/i.test(fp.footprint ?? ""));
}

/** Resolve local models first, then fetch only exact missing official STEP models. */
type PreparationOptions = {
  deferAlignment?:boolean;
  identities?: ReadonlyMap<string,{mpn:string;lcsc:string;adjustment?:{candidate?:string|undefined}|null}>;
  board: string; modelProjectDir?: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv; fetch?: ModelFetch;
  reportModel?: (ref:string,part?:string,source?:string,stage?:"Searching"|"Downloading"|"Aligning")=>void; accessories?: readonly {name:string;kind?:string|undefined;qty?:number|undefined;notes?:string|undefined;ref:string}[]; preview?: boolean; localOnly?: boolean; allowOffline?: boolean;
};
export function prepareBoardModels(cli: KicadCli, options: PreparationOptions) {
  return withModelCache(stockModelCacheRoot(options.env), () => prepare(cli, options));
}
const OFFLINE_CODES = new Set([
  "TimeoutError",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ConnectionRefused",
  "FailedToOpenSocket",
]);

function isOfflineModelError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = error;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (cur instanceof TypeError) return true;
    if (typeof cur === "object") {
      const obj = cur as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
      if (typeof obj.code === "string" && OFFLINE_CODES.has(obj.code)) return true;
      if (typeof obj.name === "string" && OFFLINE_CODES.has(obj.name)) return true;
      if (typeof obj.message === "string" && /\b(getaddrinfo|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|timed out)\b/i.test(obj.message)) return true;
      cur = obj.cause;
      continue;
    }
    break;
  }
  return false;
}

async function prepare(cli: KicadCli, options: PreparationOptions) {
  const rawEnv = options.env ?? process.env;
  const localOnly = options.localOnly === true || rawEnv["FABDESK_OFFLINE"] === "1";
  const env = componentModelEnvironment(rawEnv, cli.path);
  const projectDir = options.modelProjectDir ?? dirname(options.board), warnings: string[] = [];
  const references = new Map<string, string[]>();
  const text = await readFile(options.board, "utf8");
  const footprints=readSavedBoardModels(text,!!options.preview);
  for (const fp of footprints) {
    const identity=fp.ref && options.identities?.get(fp.ref);
    if(identity){
      if(identity.adjustment?.candidate)fp.manualDigest=identity.adjustment.candidate;
      if(identity.mpn)fp.mpn=identity.mpn;
      if(identity.lcsc)fp.lcsc=identity.lcsc;
    }
  }
  const candidates: NonNullable<AlignmentOptions["candidates"]>=[];
  const roots = componentModelLibraryRoots(env,cli.path);
  const catalog=options.preview ? await preparePartModels(footprints,stockModelCacheRoot(env),{...options,localOnly,candidates,libraryRoots:roots}, declared=>{
    const model = resolveModelPath(declared,projectDir,env,roots);
    return model.status === "resolved" || model.substitutionCandidates.length > 0;
  }) : undefined;
  if(catalog){
    catalog.pending += await prepareSpeakers(text, footprints, catalog.variants, stockModelCacheRoot(env),
      { ...options, localOnly }, warnings);
    const hardware=await plugInModels(footprints,catalog.variants,stockModelCacheRoot(env),{...options,localOnly},declared=>{
      const model=resolveModelPath(declared,projectDir,env,roots);
      return model.status==="resolved"?model.path??undefined:undefined;
    },fp=>!!eligible(fp)&&footprints.filter(f=>f.ref===fp.ref).length===1);
    catalog.pending+=hardware.pending;
    warnings.push(...hardware.warnings);
  }
  if(catalog && candidates.length){
    const selected=candidates.filter(c=>!catalog.variants.has(c.index));
    const refs=selected.map(c=>footprints[c.index]!.ref).join(", ");
    const defer=!!options.deferAlignment && localOnly;
    if(refs&&!defer)options.reportModel?.(refs,selected.length===1?selected[0]!.id:selected.length+" placements","KiCad","Aligning");
    const placements=await alignCandidates(cli,footprints,selected,options.signal,defer);
    options.reportModel?.(refs);
    for(const c of selected){
      const fp=footprints[c.index]!,placement=placements.get(c.index);
      if(!placement&&defer){catalog.pending++;continue;}
      if(!placement){
        warnings.push(fp.ref+": cached "+c.provider+" STEP for "+c.id+". Placement needs review. "+c.url+" #"+basename(c.file,".step"));
        continue;
      }
      if(c.dimensions)warnings.push(fp.ref+": manufacturer STEP centred without a pad layout. Check orientation and lead overhang before use.");
      catalog.variants.set(c.index,{...(c.tiltX?{tiltX:c.tiltX}:{}),lens:fp.footprint===indicator?indicatorColor(c.id):undefined,ref:fp.ref!,path:c.file,declared:fp.models[0]?.declared??"",placement,provider:c.provider,kind:c.registration||c.dimensions?"Candidate":c.provider==="EasyEDA"?"Supplier":"Manufacturer",url:c.url});
    }
  }
  if(catalog){
    const listings=new Map<string,string[]>();
    const refs=new Set<string>(), duplicates=new Set<string>();
    for(const fp of footprints)if(fp.ref){
      if(refs.has(fp.ref))duplicates.add(fp.ref);
      refs.add(fp.ref);
    }
    for (const [index,fp] of footprints.entries()){
      options.signal?.throwIfAborted();
      if(catalog.variants.has(index) || !eligible(fp) || duplicates.has(fp.ref!) ||
        catalog.warnings.some(w=>w.startsWith(fp.ref+": multiple part numbers")))continue;
      const family=await familyModel(fp,roots) ?? await illustration(fp,roots,options.signal,listings);
      if(family?.kind==="Illustration")warnings.push(fp.ref+": illustrative library example only. Missing pad layout. Do not use for fit or purchasing.");
      if(family) catalog.variants.set(index,family);
    }
  }
  for (const [index,fp] of footprints.entries()) {
    if (catalog?.variants.has(index) && !catalog.variants.get(index)?.socket) continue;
    if (fp.dnp) continue;
    // Copper-only test pads have no separate component body to render. Other test
    // points (loops, pins, etc.) still need their own model and must remain visible gaps.
    const boardFeature = !requiresComponentBody(fp);
    if (!fp.models.length && !boardFeature) warnings.push(`${fp.ref ?? "(unreferenced)"}: no 3D model is assigned; add the exact part model.`);
    for (const model of fp.models) {
      if (model.hidden) continue;
      const refs = references.get(model.declared) ?? []; refs.push(fp.ref ?? "(unreferenced)"); references.set(model.declared, refs);
    }
  }
  const queued: Array<[string, string[]]> = [];
  let inspected = 0;
  for (const [declared, refs] of references) {
    options.signal?.throwIfAborted();
    const resolved = resolveModelPath(declared, projectDir, env, roots);
    if (resolved.status !== "resolved" && !resolved.substitutionCandidates.length) queued.push([declared, refs]);
    if (++inspected % 32 === 0) await new Promise<void>(resolve => setImmediate(resolve));
  }
  // Track each placement even when several footprints share one download.
  const missing = new Map(queued);
  let next = 0, pendingModels = 0;
  const root = stockModelCacheRoot(env);
  let networkUnavailable = false;
  const cancellation = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, cancellation.signal]) : cancellation.signal;
  const workers = Array.from({ length: Math.min(3, queued.length) }, async () => {
    while (next < queued.length) {
      signal.throwIfAborted();
      const [declared, refs] = queued[next++]!;
      if (!officialStockModel(declared)) { warnings.push(`${refs.join(", ")}: model unavailable (${declared}); provide the original model file.`); continue; }
      if (!recentlyMissing(declared, root) && (localOnly || networkUnavailable)) {
        pendingModels++;
        warnings.push(`${refs.join(", ")}: stock model is not available locally (${declared}).`);
        continue;
      }
      let path;
      try {
        if(!options.localOnly) options.reportModel?.(refs.join(", "),declared.split("/").pop()!, "KiCad","Downloading");
        path = await downloadStockModel(declared, { root, signal, ...(options.fetch ? { fetch: options.fetch } : {}) });
      } catch (error) {
        signal.throwIfAborted();
        if (!options.allowOffline) throw error;
        if (isOfflineModelError(error)) networkUnavailable = true;
        pendingModels++;
        warnings.push(`${refs.join(", ")}: could not fetch ${declared}. ${error instanceof Error ? error.message : "Try again when online."}`);
        continue;
      } finally { options.reportModel?.(refs.join(", ")); }
      if (path) missing.delete(declared);
      else warnings.push(`${refs.join(", ")}: exact stock model unavailable (${declared}); no substitute was used.`);
    }
  });
  try { await Promise.all(workers); } catch (error) { cancellation.abort(error); await Promise.allSettled(workers); throw error; }
  options.signal?.throwIfAborted();
  const missingModelRefs = [...missing.values()].flat().sort();
  return { missingModelRefs, warnings: [...warnings,...(catalog?.warnings ?? [])].sort(), pendingModels:pendingModels+(catalog?.pending ?? 0),
    ...(catalog?.variants.size ? {partModels:catalog.variants} : {}) };
}
