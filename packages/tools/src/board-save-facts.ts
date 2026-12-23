/** Reply-only readback: separate footprint poses from other footprint record changes. */
import { edit, layout, nameBoardNets, release, parseSexpr, kids, kid } from '@fabdesk/board-workflow';

type Via = ReturnType<typeof release.classifyVias>[number];
/**
 * Vias the save adds in solder pads, and vias that newly carry filling or capping. KiCad's DRC does not flag a same-net
 * via in a pad, and either one changes how the board must be fabricated (IPC-4761 Type VII), so the reply states it.
 * A via rebuilt in the same pads on the same net (a reroute gives it a new uuid) is the one that was already there.
 */
export function viaProcessFacts(before: string, saved: string): { inPad: string[]; newFillCap: number; lines: string[] } {
  const previous = release.classifyVias(before), now = release.classifyVias(saved);
  const identity = (v: Via) => v.uuid ?? `${v.net}@${v.xy.join(',')}`;
  const old = new Map(previous.map((v) => [identity(v), v]));
  const landsKey = (v: Via) => `${v.net}|${v.in_component_lands.join(',')}`;
  const left = new Map<string, number>();
  for (const v of previous) if (v.in_component_lands.length) left.set(landsKey(v), (left.get(landsKey(v)) ?? 0) + 1);
  const inPad = now.filter((v) => v.in_component_lands.length);
  const kept = new Set(inPad.filter((v) => old.get(identity(v))?.in_component_lands.length));
  for (const v of kept) left.set(landsKey(v), Math.max(0, (left.get(landsKey(v)) ?? 0) - 1));
  const added = inPad.filter((v) => {
    if (kept.has(v)) return false;
    const n = left.get(landsKey(v)) ?? 0;
    if (n > 0) { left.set(landsKey(v), n - 1); return false; }
    return true;
  });
  const newFillCap = now.filter((v) => (v.native_filling && !old.get(identity(v))?.native_filling) || (v.native_capping && !old.get(identity(v))?.native_capping)).length;
  const where = added.map((v) => `${v.in_component_lands.join('+')} (${v.net || 'no net'}) at ${v.xy.join(', ')}`);
  const lines = [
    ...(added.length ? [`New vias in solder pads: ${added.length} (${where.slice(0, 8).join('; ')}${where.length > 8 ? `; +${where.length - 8} more` : ''}). Fabrication needs them filled and capped (IPC-4761 Type VII) or solder wicks into the hole; move them out of the pads unless the owner chose via-in-pad.`] : []),
    ...(newFillCap ? [`Vias newly marked filled or capped: ${newFillCap}; this adds a fabrication process step.`] : []),
  ];
  return { inPad: added.map((v) => v.in_component_lands.join('+')), newFillCap, lines };
}

export function savedBoardFacts(before:string,candidate:string,saved:string) {
 // Older KiCad files store footprint zone points in board coordinates; v20260901 stores them relative to the footprint.
 const fps=(text:string)=>{
   const root=parseSexpr(layout.convertTransforms(text).text);
   const relativeZones=Number(kid(root,'version')?.[1] ?? 0)>=20260901;
   return new Map(kids(root,'footprint').map(fp=>{
     const at=kid(fp,'at'), x=Number(at?.[1] ?? 0), y=Number(at?.[2] ?? 0), angle=Number(at?.[3] ?? 0)*Math.PI/180;
     const c=Math.cos(angle),s=Math.sin(angle);
     const point=(n:ReturnType<typeof parseSexpr>):ReturnType<typeof parseSexpr>=>{
       if (['xy','start','mid','end','center'].includes(String(n[0])) && n.length===3 && n.slice(1).every(v=>typeof v==='string'&&Number.isFinite(Number(v)))) {
         const px=Number(n[1]),py=Number(n[2]);
         return [n[0]!,String(Number((x+px*c+py*s).toFixed(8))),String(Number((y-px*s+py*c).toFixed(8)))];
       }
       return n.map(v=>Array.isArray(v)?point(v):v);
     };
     const geometry=fp.map(v=>Array.isArray(v) && (String(v[0]).startsWith('fp_') || relativeZones && v[0]==='zone') ? point(v) : v);
     return [String(kid(fp,'uuid')?.[1] ?? ''),geometry] as const;
   }));
 };
 const name=(fp:ReturnType<typeof parseSexpr>)=>String(kids(fp,'property').find(p=>p[1]==='Reference')?.[2] ?? kid(fp,'uuid')?.[1] ?? 'unknown');
 // Readback only. Resolve legacy numeric copper and zone nets without rewriting the saved file.
 const namedBefore = nameBoardNets(before).text;
 const namedSaved = nameBoardNets(saved).text;
 const delta=edit.diffBoards(namedBefore,namedSaved);
 const a=fps(candidate),b=fps(saved),old=fps(before);
 const canon=(n:ReturnType<typeof parseSexpr>):unknown=> {
   if (n[0]==='uuid') return n;
   if (n[0]==='property') return n.map(v=>Array.isArray(v)?canon(v):v);
   const out=n.map(v=>Array.isArray(v)?canon(v):/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(v)?Number(v):v);
   if(n[0]==='at' && n.length===3)out.push(0);
   if(n[0]==='at' && typeof out[3]==='number') out[3]=((out[3]%360)+360)%360;
   if(n[0]==='fp_rect') {
     const a=kid(n,'start')!.slice(1).map(Number),b=kid(n,'end')!.slice(1).map(Number);
     return ['fp_rect',Math.min(a[0]!,b[0]!),Math.min(a[1]!,b[1]!),Math.max(a[0]!,b[0]!),Math.max(a[1]!,b[1]!),...n.filter(Array.isArray).filter(c=>c[0]!=='start'&&c[0]!=='end').map(canon)];
   }
   if(n[0]==='pts') {
     const points=n.slice(1).filter(Array.isArray).map(canon);
     if(points.length>1 && JSON.stringify(points[0])===JSON.stringify(points.at(-1)))points.pop();
     const rotations=[points,[...points].reverse()].flatMap(ps=>ps.map((_,i)=>JSON.stringify([...ps.slice(i),...ps.slice(0,i)])));
     return ['pts',rotations.sort()[0]];
   }
   if(n[0]==='fp_line') {
     const ends=[kid(n,'start'),kid(n,'end')].map(p=>p?.slice(1).map(Number)).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
     return [n[0],ends,...n.filter(Array.isArray).filter(c=>c[0]!=='start'&&c[0]!=='end').map(canon)];
   }
   return out;
 };
 const changed=(x:ReturnType<typeof parseSexpr>,y:ReturnType<typeof parseSexpr>)=>{
   const fields=new Set([...x,...y].filter(Array.isArray).map(n=>String(n[0])));
   return [...fields].filter(f=>JSON.stringify(kids(x,f).map(canon).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))))!==JSON.stringify(kids(y,f).map(canon).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))));
 };
 const rawA=new Map(kids(parseSexpr(candidate),'footprint').map(fp=>[String(kid(fp,'uuid')?.[1] ?? ''),fp]));
 const rawB=new Map(kids(parseSexpr(saved),'footprint').map(fp=>[String(kid(fp,'uuid')?.[1] ?? ''),fp]));
 const normalized=[...b].filter(([id,fp])=>a.has(id)&&!changed(a.get(id)!,fp).length&&JSON.stringify(rawA.get(id))!==JSON.stringify(rawB.get(id))).map(([,fp])=>name(fp));
 const residual=[...b].flatMap(([id,fp])=>{const prev=a.get(id);if(!prev)return [];const fields=changed(prev,fp);return fields.length?[`${name(fp)} (${fields.join(', ')})`]:[];});
 const records=[...b].filter(([id,fp])=>old.has(id)&&changed(old.get(id)!,fp).length&&!delta.moved.includes(name(fp))).map(([,fp])=>name(fp));
 const locks=edit.boardLockFacts(layout.convertTransforms(namedBefore).text,layout.convertTransforms(namedSaved).text);
 const vias=viaProcessFacts(namedBefore,namedSaved);
 return {
   locks, lockLines:edit.boardLockLines(locks), vias, viaLines:vias.lines,
   changed:`Parts: ${[delta.moved.length?`moved ${delta.moved.join(', ')}`:'',delta.added.length?`added ${delta.added.join(', ')}`:'',delta.removed.length?`removed ${delta.removed.join(', ')}`:'',records.length?`other footprint records changed: ${records.length<=8?records.join(', '):records.length}`:''].filter(Boolean).join('; ') || 'none'}.`,
   residual:[normalized.length?`KiCad save normalization (pose representation, angle/number format, footprint geometry coordinates or item order): ${normalized.length<=8?normalized.join(', '):`${normalized.length} footprint records`}.`:null,residual.length?`Saved footprint fields differ from the candidate: ${residual.length<=8?residual.join('; '):`${residual.length} footprints`}.`:null].filter(Boolean).join(' ') || null,
 };
}

/** A completed save must still reply when detailed readback is unreadable or malformed. */
export async function readSavedBoardFacts(read: () => Promise<[string,string,string]>) {
  try {
    const [before,candidate,saved] = await read();
    return {...savedBoardFacts(before,candidate,saved),available:true};
  } catch {
    return {locks:null,lockLines:["KiCad lock details unavailable: could not read or parse the board readback."],vias:null,viaLines:["Via details unavailable: could not read or parse the board readback."],changed:"Saved-board part details unavailable: could not read or parse the board readback.",residual:null,available:false};
  }
}
