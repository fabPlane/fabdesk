/** Conservative copper subgraph. Native open count certifies its pad partition:
 * every edge below is a physical contact; missing geometry can only split it.
 * If the component count disagrees with KiCad, identity remains unknown.
 */
import { parseBoard } from "../board";
import { kid, kids, num, parseSexpr } from "../sexpr";
import { netResolver } from "../edit/copper-items";
import { openConnections, type NativeFinding } from "../edit/native-cleanup";
type Pt = [number, number];
export interface PadPartition {
  net: string;
  islands: string[][];
}
export type SaveOpen = NativeFinding & { padPartition?: PadPartition };
const point = (n: ReturnType<typeof kid>): Pt => [num(n?.[1]), num(n?.[2])];
function distance(p: Pt, a: Pt, b: Pt) {
  const dx = b[0] - a[0],
    dy = b[1] - a[1],
    d = dx * dx + dy * dy;
  const t = d ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / d)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}
function gap(a: Pt, b: Pt, c: Pt, d: Pt) {
  const cross = (p: Pt, q: Pt, r: Pt) =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) return 0;
  return Math.min(distance(a, c, d), distance(b, c, d), distance(c, a, b), distance(d, a, b));
}
export function openPadPartitions(text: string, opens: NativeFinding[]): Map<string, PadPartition> {
  const root = parseSexpr(text),
    net = netResolver(root),
    board = parseBoard(text);
  const openNets = openConnections(text, { unconnected_items: opens });
  const counts = new Map<string, number>();
  for (const c of openNets) counts.set(c.net, (counts.get(c.net) ?? 0) + 1);
  const result = new Map<string, PadPartition>();
  for (const [name, count] of counts) {
    type Copper = { a: Pt; b: Pt; r: number; layers: string[]; pad?: string; uuid: string; polygon?: Pt[] };
    const uuid = (n: ReturnType<typeof parseSexpr>) =>
      String((kid(n, "uuid") ?? kid(n, "tstamp"))?.[1] ?? "");
    const copper: Copper[] = [];
    for (const fp of kids(root, "footprint")) {
      const ref =
        kids(fp, "property").find((p) => p[1] === "Reference")?.[2] ?? kid(fp, "fp_text")?.[2];
      const occurrences = new Map<string, number>();
      for (const pad of kids(fp, "pad")) {
        if (net(pad) !== name) continue;
        const number = String(pad[1]),
          index = occurrences.get(number) ?? 0;
        occurrences.set(number, index + 1);
        const p = board.pads.filter((p) => p.ref === ref && p.pad === number)[index];
        if (!p) continue;
        const size = point(kid(pad, "size"));
        const layers = p.layers.filter(l=>l.endsWith("Cu"));
        const padKey = `${ref}/${number}/${index}`;
        const angle = num(kid(pad,"at")?.[3]) * Math.PI / 180;
        const transform = ([x,y]:Pt):Pt => [p.x+x*Math.cos(angle)+y*Math.sin(angle),p.y-x*Math.sin(angle)+y*Math.cos(angle)];
        const push = (a:Pt,b:Pt,r:number,polygon?:Pt[]) => copper.push({uuid:uuid(pad),a:transform(a),b:transform(b),r,layers,pad:padKey,...(polygon?{polygon:polygon.map(transform)}:{})});
        const offset = point(kid(pad,"offset"));
        const shape = String(pad[3]);
        const [w,h] = size;
        if(shape==="rect") push(offset,offset,0,[[-w/2,-h/2],[w/2,-h/2],[w/2,h/2],[-w/2,h/2]].map(([x,y])=>[x!+offset[0],y!+offset[1]] as Pt));
        else if(shape==="oval") {
          const dx=Math.max(0,(w-h)/2),dy=Math.max(0,(h-w)/2);
          push([offset[0]-dx,offset[1]-dy],[offset[0]+dx,offset[1]+dy],Math.min(w,h)/2);
        } else if(shape==="roundrect") {
          const r=Math.min(w,h)*num(kid(pad,"roundrect_rratio")?.[1]);
          const poly:Pt[]=[];
          for(let corner=0;corner<4;corner++) for(let j=0;j<=12;j++) {
            const t=(corner*90+j*90/12)*Math.PI/180;
            const cx=(corner===0||corner===3?1:-1)*(w/2-r),cy=(corner<2?1:-1)*(h/2-r);
            poly.push([offset[0]+cx+r*Math.cos(t),offset[1]+cy+r*Math.sin(t)]);
          }
          push(offset,offset,0,poly);
        } else if(shape==="circle") push(offset,offset,Math.min(w,h)/2);
        else if(shape==="custom") {
          // The anchor and each filled primitive are copper, never their bounding box.
          const anchor=String(kid(kid(pad,"options")??[],"anchor")?.[1]??"circle");
          if(anchor==="rect") push([0,0],[0,0],0,[[-w/2,-h/2],[w/2,-h/2],[w/2,h/2],[-w/2,h/2]]);
          else push([0,0],[0,0],Math.min(w,h)/2);
          for(const g of (kid(pad,"primitives")??[]).slice(1)) if(Array.isArray(g)) {
            const width=num(kid(g,"width")?.[1]);
            if(g[0]==="gr_poly" && kid(g,"fill")?.[1]==="yes") {
              const poly=kids(kid(g,"pts")??[],"xy").map(point);
              if(poly.length>=3) push(poly[0]!,poly[0]!,0,poly);
            } else if(g[0]==="gr_line") push(point(kid(g,"start")),point(kid(g,"end")),width/2);
            else if(g[0]==="gr_circle") {
              const c=point(kid(g,"center")),e=point(kid(g,"end"));
              if(kid(g,"fill")?.[1]==="yes") push(c,c,Math.hypot(c[0]-e[0],c[1]-e[1]));
            }
          }
        } else push([0,0],[0,0],-Infinity);
      }
    }
    for (const s of kids(root, "segment"))
      if (net(s) === name)
        copper.push({
          uuid: uuid(s),
          a: point(kid(s, "start")),
          b: point(kid(s, "end")),
          r: num(kid(s, "width")?.[1]) / 2,
          layers: [String(kid(s, "layer")?.[1])],
        });
    for (const v of kids(root, "via"))
      if (net(v) === name) {
        const ends = kid(v, "layers")?.slice(1).map(String) ?? [];
        const start = board.copperLayers.indexOf(ends[0] ?? ""),
          end = board.copperLayers.indexOf(ends[1] ?? "");
        copper.push({
          uuid: uuid(v),
          a: point(kid(v, "at")),
          b: point(kid(v, "at")),
          r: num(kid(v, "size")?.[1]) / 2,
          layers:
            start >= 0 && end >= 0
              ? board.copperLayers.slice(Math.min(start, end), Math.max(start, end) + 1)
              : ends,
        });
      }
    // Only KiCad's saved filled polygons are copper; zone outlines are not.
    for (const zone of kids(root, "zone")) if (net(zone) === name)
      for (const fill of kids(zone, "filled_polygon")) {
        const polygon = kids(kid(fill, "pts") ?? [], "xy").map(point);
        if (polygon.length < 3) continue;
        copper.push({uuid:uuid(zone),a:polygon[0]!,b:polygon[0]!,r:0,
          layers:[String(kid(fill,"layer")?.[1] ?? kid(zone,"layer")?.[1])],polygon});
      }
    const inside = (p:Pt, poly:Pt[]) => {
      let yes=false;
      for(let i=0,j=poly.length-1;i<poly.length;j=i++) {
        const a=poly[i]!,b=poly[j]!;
        if(distance(p,a,b)<1e-7) return true;
        if((a[1]>p[1])!==(b[1]>p[1]) && p[0]<(b[0]-a[0])*(p[1]-a[1])/(b[1]-a[1])+a[0]) yes=!yes;
      }
      return yes;
    };
    const touches = (poly:Pt[], c:Copper):boolean => {
      if(c.polygon) return c.polygon.some(p=>inside(p,poly)) || poly.some(p=>inside(p,c.polygon!)) ||
        c.polygon.some((p,i)=>poly.some((q,j)=>gap(p,c.polygon![(i+1)%c.polygon!.length]!,q,poly[(j+1)%poly.length]!)<1e-7));
      if(c.r<0) return false; // Unsupported pad shapes cannot prove contact, even inside a fill.
      return inside(c.a,poly) || inside(c.b,poly) || poly.some((p,i)=>gap(c.a,c.b,p,poly[(i+1)%poly.length]!)<=c.r+1e-7);
    };
    const bounds = copper.map(c=>{
      const pts=c.polygon ?? [c.a,c.b], radius=c.polygon?0:Math.max(0,c.r);
      return [Math.min(...pts.map(p=>p[0]))-radius,Math.min(...pts.map(p=>p[1]))-radius,
        Math.max(...pts.map(p=>p[0]))+radius,Math.max(...pts.map(p=>p[1]))+radius];
    });
    const parents = copper.map((_, i) => i);
    const find = (i: number): number => (parents[i] === i ? i : (parents[i] = find(parents[i]!)));
    for (let i = 0; i < copper.length; i++)
      for (let j = 0; j < i; j++) {
        const a = copper[i]!, b = copper[j]!, ab=bounds[i]!, bb=bounds[j]!;
        if(ab[0]!>bb[2]!+1e-7 || bb[0]!>ab[2]!+1e-7 || ab[1]!>bb[3]!+1e-7 || bb[1]!>ab[3]!+1e-7) continue;
        // Distinct fills of the same zone on one layer are native-disconnected regions.
        if(!a.pad && !b.pad && a.polygon && b.polygon && a.uuid===b.uuid && a.layers[0]===b.layers[0]) continue;
        if (
          !a.layers.some((l) => b.layers.includes(l) || l === "*.Cu" || b.layers.includes("*.Cu"))
        )
          continue;
        if (a.polygon ? touches(a.polygon,b) : b.polygon ? touches(b.polygon,a) : gap(a.a, a.b, b.a, b.b) <= a.r + b.r + 1e-7) parents[find(i)] = find(j);
      }
    const groups = new Map<number, string[]>();
    copper.forEach((c, i) => {
      const k = find(i);
      groups.set(k, [...(groups.get(k) ?? []), ...(c.pad ? [c.pad] : [])]);
    });
    // Every native endpoint must reach a copper node, including padless fragments.
    // Also require the native open edges to span these groups. This prevents
    // an omitted zone contact from being hidden by a copper-only island.
    const endpoint = (item:NonNullable<NativeFinding["items"]>[number]) => {
      const matches = copper.flatMap((c,i)=>c.uuid===item.uuid?[i]:[]);
      const roots = new Set(matches.map(find));
      if(roots.size===1) return [...roots][0];
      if(item.pos) {
        const p:Pt=[item.pos.x,item.pos.y];
        const located=new Set(matches.filter(i=>copper[i]!.polygon && inside(p,copper[i]!.polygon!)).map(find));
        if(located.size===1) return [...located][0];
      }
      return undefined;
    };
    const nativeParents = new Map([...groups.keys()].map((k) => [k, k]));
    const nativeFind = (k: number): number =>
      nativeParents.get(k) === k ? k : nativeFind(nativeParents.get(k)!);
    let complete = true;
    opens.forEach((f, i) => {
      if (openNets[i]?.net !== name) return;
      const ends = (f.items ?? []).map((item) => endpoint(item));
      if (ends.length !== 2 || ends.some((k) => k === undefined || !groups.has(k))) {
        complete = false;
        return;
      }
      const a = nativeFind(ends[0]!),
        b = nativeFind(ends[1]!);
      if (a === b) complete = false;
      else nativeParents.set(a, b);
    });
    if (!complete || new Set([...groups.keys()].map(nativeFind)).size !== 1) continue;
    // Native ratsnest has k-1 opens for k islands. Unrepresented copper-only
    // islands, zones and arcs cannot silently authorize an approximate partition.
    if (groups.size === count + 1)
      result.set(name, {
        net: name,
        islands: [...groups.values()].filter(g=>g.length)
          .map((g) => [...new Set(g)].sort())
          .sort((a, b) => a.join().localeCompare(b.join())),
      });
  }
  return result;
}
export function partitionGrew(before: PadPartition, after: PadPartition): boolean {
  const oldPads = new Set(before.islands.flat());
  return (
    after.islands.flat().some((p) => !oldPads.has(p)) ||
    before.islands.some((g) => !after.islands.some((h) => g.every((p) => h.includes(p))))
  );
}
