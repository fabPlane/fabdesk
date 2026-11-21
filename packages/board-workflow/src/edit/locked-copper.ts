/** Changes to copper locked in the original KiCad board. Evidence only; never an edit veto. */
import { canonical, netResolver } from "./copper-items";
import { kid, kids, parseSexpr, type SNode } from "../sexpr";

export interface LockedCopperChange {
  kind: "track" | "arc" | "via" | "zone";
  uuid: string | null;
  net: string;
  layers: string[];
  position: [number, number] | null;
  change: "changed" | "removed";
}

function items(text: string) {
  const root = parseSexpr(text), net = netResolver(root);
  return (["segment", "arc", "via", "zone"] as const).flatMap(kind => kids(root, kind).flatMap(node => {
    const layers = (kid(node, "layers")?.slice(1) ?? kid(node, "layer")?.slice(1) ?? []).map(String);
    if (kind === "zone" && !layers.some(l => l.endsWith(".Cu"))) return [];
    const flag = kid(node, "locked");
    const locked = node.includes("locked") || (flag !== undefined && flag[1] !== "no");
    // Filled polygons are KiCad's derived output; compare the zone definition, not a refill's tessellation.
    const omit = new Set(["uuid", "tstamp", "net", "net_name", "locked", "filled_polygon", "filled_segments", "fill_segments", "filled_areas_thickness"]);
    let definition: SNode = node.filter(v => v !== "locked");
    if (kind === "segment" || kind === "arc") {
      const start = kid(definition, "start"), end = kid(definition, "end");
      if (start && end && JSON.stringify(start.slice(1).map(Number)) > JSON.stringify(end.slice(1).map(Number)))
        definition = definition.map(v => v === start ? ["start", ...end.slice(1)] : v === end ? ["end", ...start.slice(1)] : v);
    }
    const point = kid(node, "at") ?? kid(node, "start") ?? kids(kid(kid(node, "polygon") ?? [], "pts") ?? [], "xy")[0];
    const x = Number(point?.[1]), y = Number(point?.[2]);
    return [{
      kind: kind === "segment" ? "track" as const : kind,
      uuid: String(kid(node, "uuid")?.[1] ?? kid(node, "tstamp")?.[1] ?? "") || null,
      net: net(node), layers, locked,
      position: Number.isFinite(x) && Number.isFinite(y) ? [x, y] as [number, number] : null,
      definition: JSON.stringify([net(node), locked, canonical(definition, omit)]),
    }];
  }));
}

export function lockedCopperChanges(before: string, after: string): LockedCopperChange[] {
  const original = items(before).filter(i => i.locked), current = items(after), used = new Set<number>();
  const byId = new Map<string, number[]>(), byDefinition = new Map<string, number[]>();
  const append = (map: Map<string, number[]>, key: string, index: number) => {
    const indices = map.get(key) ?? [];
    indices.push(index);
    map.set(key, indices);
  };
  current.forEach((item, i) => {
    if (item.uuid !== null) append(byId, JSON.stringify([item.kind, item.uuid]), i);
    append(byDefinition, item.definition, i);
  });
  const take = (indices: number[] | undefined) => {
    while (indices?.length) {
      const i = indices.pop()!;
      if (!used.has(i)) return i;
    }
    return -1;
  };
  return original.flatMap(item => {
    const sameId = item.uuid === null ? -1 : take(byId.get(JSON.stringify([item.kind, item.uuid])));
    const match = sameId >= 0 ? sameId : take(byDefinition.get(item.definition));
    if (match >= 0) used.add(match);
    if (match >= 0 && current[match]!.definition === item.definition) return [];
    const { locked: _locked, definition: _definition, ...fact } = item;
    return [{ ...fact, change: match >= 0 ? "changed" as const : "removed" as const }];
  });
}
