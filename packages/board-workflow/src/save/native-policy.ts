/** DRC policy, independent of KiCad's UI/export settings and JSON serialization. */
import { readDrcExclusions, carryExclusions, parseExclusionKey, NIL_UUID, type CarriedExclusion } from "../edit/exclusions";
import type { SaveBundle } from "./evaluate";
import type { NativeDrc } from "../edit/native-cleanup";

// KiCad serializes absent/empty map entries as either null or {}. Arrays remain arrays.
function emptyMaps(value: unknown): unknown {
  if (value === null) return {};
  if (Array.isArray(value)) return value.map(emptyMaps);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,emptyMaps(v)]));
  return value;
}

export function nativePolicy(bundle: SaveBundle) {
  return Object.fromEntries(Object.entries(bundle.files).filter(([p])=>/\.kicad_(pro|dru)$/.test(p)).map(([path,text])=>{
    if(path.endsWith('.kicad_dru')) return [path,text];
    const pro=JSON.parse(text);
    const ds=pro.board?.design_settings ?? {};
    // Defaults have already been materialized by the selected KiCad runtime.
    return [path,{rules:ds.rules ?? {},rule_severities:ds.rule_severities ?? {},
      net_settings:emptyMaps(pro.net_settings ?? {}),track_widths:ds.track_widths ?? [],via_dimensions:ds.via_dimensions ?? [],
      diff_pair_dimensions:ds.diff_pair_dimensions ?? []}];
  }));
}

/** Recompute provenance from geometry and native identities; a caller's carry record alone grants no permission. */
export function exclusionPolicy(before:SaveBundle,after:SaveBundle,b:NativeDrc,a:NativeDrc) {
  const carried:CarriedExclusion[]=[];
  for(const path of new Set([...Object.keys(before.files),...Object.keys(after.files)].filter(p=>p.endsWith('.kicad_pro')))) {
    const old=readDrcExclusions(before.files[path] ?? '{}') ?? [], next=readDrcExclusions(after.files[path] ?? '{}') ?? [];
    const keys=(xs:typeof old)=>xs.map(x=>x.key).sort();
    if(JSON.stringify(keys(old))===JSON.stringify(keys(next))) continue;
    // Excluded findings remain in the native report. Unmask only for identity matching;
    // carryExclusions checks the rigid motion / identical replacement and rule itself.
    const proof=carryExclusions({exclusions:old,source:before.files[before.pcb]!,after:after.files[after.pcb]!,
      sourceViolations:b.violations ?? [],afterViolations:(a.violations ?? []).map(f=>({...f,excluded:false})),editId:'save-check'});
    if(new Set(proof.carried.map(c=>c.from)).size!==proof.carried.length || new Set(proof.carried.map(c=>c.to)).size!==proof.carried.length ||
      JSON.stringify(keys(proof.entries))!==JSON.stringify(keys(next))) return {pass:false,carried};
    for(const carry of proof.carried) {
      const key=parseExclusionKey(carry.from);
      const ids=key?[key.a,key.b].filter(u=>u!==NIL_UUID).sort():[];
      if(!key || !(b.violations ?? []).some(f=>(f.excluded || f.severity==='exclusion') && f.type===key.rule &&
        JSON.stringify((f.items ?? []).map(i=>i.uuid?.toLowerCase()).sort())===JSON.stringify(ids))) return {pass:false,carried};
    }
    carried.push(...proof.carried);
  }
  return {pass:true,carried};
}
