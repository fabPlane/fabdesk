/** KiCad lock readback for saved items and original-board copper. Facts shared by proof, saved readback and the owner-approval preflight. */
import { canonical, netResolver } from "./copper-items";
import { atoms, kid, kids, parseSexpr, type SNode } from "../sexpr";

export interface LockedCopperChange {
  kind: string;
  uuid: string | null;
  net: string;
  layers: string[];
  position: [number, number] | null;
  change: "changed" | "removed" | "lock removed" | "lock removed, geometry changed";
}

function itemId(node: SNode) {
  return atoms(kid(node, "uuid") ?? (node[0] === "group" ? kid(node, "id") : undefined) ?? kid(node, "tstamp"))[0];
}

function directlyLocked(node: SNode) {
  const flag = kid(node, "locked");
  // The first atom of a group is its name, which can itself be "locked".
  return node.includes("locked", node[0] === "group" ? 2 : 1) ||
    (flag !== undefined && !["no", "false", "0"].includes(String(flag[1])));
}

/** Resolve locks once per saved board. A locked ancestor protects every descendant. */
export function boardLockResolver(root: SNode) {
  const groups = kids(root, "group");
  const byId = new Map(groups.map(group => [itemId(group), group]));
  const pending = groups.filter(directlyLocked);
  const protectedIds = new Set<string>();
  while (pending.length) {
    for (const id of atoms(kid(pending.pop()!, "members"))) {
      if (protectedIds.has(id)) continue;
      protectedIds.add(id);
      const child = byId.get(id);
      if (child) pending.push(child);
    }
  }
  return (node: SNode): "direct" | "inherited" | null => {
    if (directlyLocked(node)) return "direct";
    return protectedIds.has(itemId(node) ?? "") ? "inherited" : null;
  };
}

function items(text: string) {
  const root = parseSexpr(text), net = netResolver(root);
  const lockOf = boardLockResolver(root);
  return root.filter(Array.isArray).filter(node =>
    ["segment", "arc", "via", "zone", "footprint"].includes(String(node[0])) || itemId(node)
  ).flatMap(node => {
    const kind = String(node[0]);
    const layers = (kid(node, "layers")?.slice(1) ?? kid(node, "layer")?.slice(1) ?? []).map(String);
    const locked = lockOf(node);
    // Filled polygons are KiCad's derived output; compare the zone definition, not a refill's tessellation.
    const omit = new Set(["uuid", "tstamp", "net", "net_name", "locked", "filled_polygon", "filled_segments", "fill_segments", "filled_areas_thickness"]);
    let definition: SNode = node.filter(v => v !== "locked");
    if (kind === "segment" || kind === "arc") {
      const start = kid(definition, "start"), end = kid(definition, "end");
      if (start && end && JSON.stringify(start.slice(1).map(Number)) > JSON.stringify(end.slice(1).map(Number)))
        definition = definition.map(v => v === start ? ["start", ...end.slice(1)] : v === end ? ["end", ...start.slice(1)] : v);
    }
    if (kind === "footprint") {
      definition = ["footprint", ...definition.filter(v => Array.isArray(v) &&
        (["at", "transform", "layer", "pad", "zone"].includes(String(v[0])) || String(v[0]).startsWith("fp_")))];
      const angles = (n: SNode): SNode => {
        const out = n.map(v => Array.isArray(v) ? angles(v) : v);
        if (out[0] === "at") {
          if (out.length === 3) out.push("0");
          if (out[3] !== undefined) out[3] = String(((Number(out[3]) % 360) + 360) % 360);
        }
        return out;
      };
      definition = angles(definition);
    }
    const point = kid(node, "at") ?? kid(node, "start") ?? kids(kid(kid(node, "polygon") ?? [], "pts") ?? [], "xy")[0];
    const x = Number(point?.[1]), y = Number(point?.[2]);
    return [{
      kind: kind === "segment" ? "track" as const : kind,
      uuid: itemId(node) ?? null,
      net: net(node), layers, locked,
      reference: kind === "footprint" ? String(kids(node,"property").find(p=>p[1]==="Reference")?.[2] ?? "") : "",
      geometry: JSON.stringify([net(node), canonical(definition, omit)]),
      position: Number.isFinite(x) && Number.isFinite(y) ? [x, y] as [number, number] : null,
    }];
  });
}

export function lockedCopperChanges(before: string, after: string): LockedCopperChange[] {
  const copper = (text: string) => items(text).filter(i => ["track", "arc", "via"].includes(i.kind) || i.kind === "zone" && i.layers.some(l=>l.endsWith(".Cu")));
  const original = copper(before).filter(i => i.locked), current = copper(after), used = new Set<number>();
  const byId = new Map<string, number[]>(), byDefinition = new Map<string, number[]>();
  const append = (map: Map<string, number[]>, key: string, index: number) => {
    const indices = map.get(key) ?? [];
    indices.push(index);
    map.set(key, indices);
  };
  current.forEach((item, i) => {
    if (item.uuid !== null) append(byId, JSON.stringify([item.kind, item.uuid]), i);
    append(byDefinition, item.geometry, i);
  });
  const take = (indices: number[] | undefined) => {
    while (indices?.length) {
      const i = indices.pop()!;
      if (!used.has(i)) return i;
    }
    return -1;
  };
  return original.flatMap<LockedCopperChange>(item => {
    const sameId = item.uuid === null ? -1 : take(byId.get(JSON.stringify([item.kind, item.uuid])));
    const match = sameId >= 0 ? sameId : take(byDefinition.get(item.geometry));
    if (match >= 0) used.add(match);
    const now = current[match];
    const { locked, geometry, reference: _reference, ...fact } = item;
    if (!now) return [{ ...fact, change: "removed" as const }];
    const lostLock = !now.locked || (locked === "direct" && now.locked !== "direct");
    if (lostLock) return [{ ...fact, change: geometry === now.geometry
      ? "lock removed" as const : "lock removed, geometry changed" as const }];
    return geometry === now.geometry ? [] : [{ ...fact, change: "changed" as const }];
  });
}

/** Flag transitions and geometry changes between persisted boards, with item identities for the owner. */
export function boardLockFacts(before: string, after: string) {
  const a = items(before), b = items(after);
  type Item = (typeof a)[number];
  const fact = ({kind,uuid,net,layers,position,reference}: Item) => ({kind,uuid,net,layers,position,reference});
  const removed: ReturnType<typeof fact>[] = [], added: ReturnType<typeof fact>[] = [], changed: ReturnType<typeof fact>[] = [], deleted: ReturnType<typeof fact>[] = [];
  const used = new Set<Item>();
  const byId = new Map(b.filter(i=>i.uuid !== null).map(i=>[`${i.kind}:${i.uuid}`,i]));
  for (const old of a) {
    const now = old.uuid !== null ? byId.get(`${old.kind}:${old.uuid}`) : b.find(i => !used.has(i) && i.kind === old.kind && i.geometry === old.geometry);
    if (now) used.add(now);
    if (old.locked && !now) deleted.push(fact(old));
    // An inherited lock must not mask removal of an explicit item lock.
    if (old.locked && now && (!now.locked || (old.locked === "direct" && now.locked !== "direct"))) removed.push(fact(old));
    if (!old.locked && now?.locked) added.push(fact(now));
    if (old.locked && now?.locked && old.geometry !== now.geometry) changed.push(fact(now));
  }
  for (const now of b) if (!used.has(now) && now.locked) added.push(fact(now));
  return {removed,deleted,added,changed};
}
export function boardLockLines(locks: ReturnType<typeof boardLockFacts>): string[] {
  return ([['removed','KiCad locks removed'],['deleted','KiCad locked items deleted'],['added','KiCad locks added'],['changed','KiCad locked items changed while staying locked']] as const).flatMap(([key,label])=>{
    const facts=locks[key];
    if (!facts.length) return [];
    const counts=new Map<string,number>();
    for (const i of facts) counts.set(i.kind,(counts.get(i.kind) ?? 0)+1);
    const nets=[...new Set(facts.map(i=>i.net).filter(Boolean))].sort();
    const refs=facts.filter(i=>i.kind==='footprint').map(i=>i.reference || i.uuid || '(no UUID)').sort();
    return [`${label}: ${[...counts].map(([k,n])=>`${n} ${k}${n===1?'':'s'}`).join(', ')}${nets.length?` on ${nets.join(', ')}`:''}${refs.length?`; footprints ${refs.join(', ')}`:''}.`];
  });
}
export function lockedCopperLines(changes: LockedCopperChange[]): string[] {
  const groups = new Map<string, LockedCopperChange[]>();
  for (const i of changes) groups.set(i.change, [...(groups.get(i.change) ?? []),i]);
  return [...groups].map(([change,items])=> {
    const counts=new Map<string,number>();
    for (const i of items) counts.set(i.kind,(counts.get(i.kind) ?? 0)+1);
    const nets=[...new Set(items.map(i=>i.net).filter(Boolean))].sort();
    return `Locked copper ${change}: ${[...counts].map(([k,n])=>`${n} ${k}${n===1?'':'s'}`).join(', ')}${nets.length?` on ${nets.join(', ')}`:''}.`;
  });
}
