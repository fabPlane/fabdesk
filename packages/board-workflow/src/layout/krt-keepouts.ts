/** KRT reads footprint rule-area outlines as absolute even in KiCad >= 20260616,
 * whose footprint outlines are local. Lift those areas into board space in the
 * disposable input only. Non-keepout footprint copper zones are not lifted. Native content is retained by the copper-only merge. */
import { childLists, listSpanAt, splice, type TextEdit } from '../sexpr';
import { boardFileVersion, topLevel, pose } from './text';
export function krtKeepoutInput(text: string): string {
  if ((boardFileVersion(text) ?? 0) < 20260616) return text;
  const edits: TextEdit[] = [], lifted: string[] = [];
  for (const [start,end] of topLevel(text,'footprint')) {
    const body=text.slice(start,end), [x,y,r]=pose(body);
    const c=Math.cos(r*Math.PI/180), s=Math.sin(r*Math.PI/180);
    for (const span of childLists(body,listSpanAt(body,0))) {
      const raw=body.slice(span.start,span.end);
      if (!/^\(zone\b/.test(raw) || !/\(keepout\b/.test(raw)) continue;
      // Transform outline vertices and arc control points; leave all flags/layers intact.
      const absolute=raw.replace(/\((xy|start|mid|end)\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s*\)/g, (_,tag,a,b)=>
        `(${tag} ${x+Number(a)*c+Number(b)*s} ${y-Number(a)*s+Number(b)*c})`);
      edits.push({start:start+span.start,end:start+span.end,text:''});
      lifted.push(absolute);
    }
  }
  const out=splice(text,edits), close=out.lastIndexOf(')');
  return out.slice(0,close)+lifted.map(z=>'\n  '+z).join('')+'\n'+out.slice(close);
}
