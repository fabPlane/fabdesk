/** Reply-only readback: separate footprint poses from other footprint record changes. */
import { edit, layout, parseSexpr, kids, kid } from '@fabdesk/board-workflow';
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
 const delta=edit.diffBoards(before,saved);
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
 const locks=edit.boardLockFacts(layout.convertTransforms(before).text,layout.convertTransforms(saved).text);
 return {
   locks, lockLines:edit.boardLockLines(locks),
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
    return {locks:null,lockLines:["KiCad lock details unavailable: could not read or parse the board readback."],changed:"Saved-board part details unavailable: could not read or parse the board readback.",residual:null,available:false};
  }
}
