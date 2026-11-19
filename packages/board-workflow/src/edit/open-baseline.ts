import { netResolver } from "./copper-items";
import { kid, kids, parseSexpr } from "../sexpr";
import type { NativeDrc } from "./native-cleanup";
/** Native opens refer either to UUIDs, an explicit net, or KiCad's [net] description. */
export function preEditOpenNets(text: string, drc: NativeDrc): string[] {
  const root = parseSexpr(text), net = netResolver(root), ids = new Map<string,string>();
  for (const node of [...kids(root,"segment"),...kids(root,"arc"),...kids(root,"via"),
    ...[...kids(root,"footprint"),...kids(root,"module")].flatMap(fp=>kids(fp,"pad"))]) {
    const id = kid(node,"uuid")?.[1] ?? kid(node,"tstamp")?.[1];
    if (id) ids.set(String(id),net(node));
  }
  return [...new Set((drc.unconnected_items ?? []).filter(v=>!v.excluded).flatMap(v=>(v.items??[]).flatMap(i=>[
    ...(i.net ? [i.net] : []), ...(i.uuid && ids.get(i.uuid) ? [ids.get(i.uuid)!] : []),
    ...descriptionNets(i.description??""),
  ])))].filter(Boolean).sort();
}

/** KiCad brackets the complete net name, which may itself contain bus-index brackets. */
function descriptionNets(description:string):string[] {
 const names:string[]=[]; let depth=0,start=0;
 for(let i=0;i<description.length;i++) {
  if(description[i]==="[") {if(depth++===0)start=i+1;}
  else if(description[i]==="]" && depth && --depth===0) names.push(description.slice(start,i));
 }
 return names;
}
