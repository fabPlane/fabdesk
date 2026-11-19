/** Edit-only width history. A length-weighted mode preserves the local trunk rather than a pad neck. */
import { footprintPose } from "../review/geometry";
import { toBoard } from "../silk/shapes";
import { parseBoard } from "../board";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { kid, kids, parseSexpr, type SNode } from "../sexpr";
import { copperItems, netResolver } from "./copper-items";
import { routeCopper } from "./prune-copper";
import { copperContact } from "../copper-contact";
import type { EditLedger } from "./contract";
export type RepairWidths = Record<string, { width: number; minimum: number }>;
function tracks(text: string) {
  const root = parseSexpr(text),
    net = netResolver(root);
  return [...kids(root, "segment"), ...kids(root, "arc")].map((node) => {
    const copper = routeCopper(node, []),
      path = copper.shape.centerline?.path ?? ("path" in copper.shape ? copper.shape.path : []);
    const chordLength = path
      .slice(1)
      .reduce((s, p, i) => s + Math.hypot(p.x - path[i]!.x, p.y - path[i]!.y), 0);
    // Sum true circular lengths, not chords (arcs may be the dominant copper).
    const point = (key: string) => {
      const p = kid(node, key);
      return [Number(p?.[1]), Number(p?.[2])] as const;
    };
    const [a, m, b] = [point("start"), point("mid"), point("end")];
    const cross = Math.abs((m[0] - a[0]) * (b[1] - a[1]) - (m[1] - a[1]) * (b[0] - a[0]));
    const distance = (p: readonly number[], q: readonly number[]) =>
      Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!);
    const radius =
      node[0] === "arc" && cross > 1e-12
        ? (distance(a, m) * distance(m, b) * distance(b, a)) / (2 * cross)
        : 0;
    const length = radius
      ? path
          .slice(1)
          .reduce(
            (sum, p, i) =>
              sum +
              2 *
                radius *
                Math.asin(
                  Math.min(1, Math.hypot(p.x - path[i]!.x, p.y - path[i]!.y) / (2 * radius)),
                ),
            0,
          )
      : chordLength;
    const signature = copperItems(
      `(kicad_pcb ${serialize(node.filter((v) => !Array.isArray(v) || v[0] !== "net"))})`,
    ).get("")![0]!;
    return {
      node,
      net: net(node),
      width: Number(kid(node, "width")?.[1]),
      length,
      copper,
      signature,
    };
  });
}
function serialize(n: SNode): string {
  return `(${n.map((v) => (Array.isArray(v) ? serialize(v) : JSON.stringify(v))).join(" ")})`;
}
function difference(a: ReturnType<typeof tracks>, b: ReturnType<typeof tracks>) {
  const counts = new Map<string, number>();
  const key = (t: (typeof a)[number]) => `${t.net}:${t.signature}`;
  for (const t of b) counts.set(key(t), (counts.get(key(t)) ?? 0) + 1);
  return a.filter((t) => {
    const k = key(t),
      n = counts.get(k) ?? 0;
    if (n) {
      counts.set(k, n - 1);
      return false;
    }
    return true;
  });
}
export function recordRepairWidths(before: string, applied: string, nets: string[]): RepairWidths {
  const a = tracks(before),
    removed = difference(a, tracks(applied)),
    out: RepairWidths = {};
  for (const net of nets) {
    const all = a.filter((t) => t.net === net && t.width > 0),
      cut = removed.filter((t) => t.net === net && t.width > 0);
    const weights = new Map<number, number>();
    for (const t of cut.length ? cut : all)
      weights.set(t.width, (weights.get(t.width) ?? 0) + t.length);
    // Equal-length modes choose the wider width: do not resolve ambiguity by narrowing.
    const width = [...weights].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0];
    if (width !== undefined) out[net] = { width, minimum: Math.min(...all.map((t) => t.width)) };
  }
  return out;
}
/** Necks are connected components of NEW under-width copper, bounded in total length by acceptance's neck_allowance.
 * They must actually touch a same-net pad or via on the same layer. Splitting a long neck into segments cannot evade the check. */
export function widthViolations(before: string, now: string, widths: RepairWidths, neck: number) {
  const all = tracks(now),
    fresh = difference(all, tracks(before));
  const root = parseSexpr(now),
    net = netResolver(root);
  const stack = parseBoard(now).copperLayers;
  const layers = stack.length
    ? stack
    : ["F.Cu", ...Array.from({ length: 30 }, (_, i) => `In${i + 1}.Cu`), "B.Cu"];
  const names = new Map(
    kids(root, "net")
      .filter((n) => n.length > 2)
      .map((n) => [String(n[1]), String(n[2])]),
  );
  // An outer retention envelope cannot authorize a neck. Use an inscribed
  // disk of ordinary pads, and the centre of a via; unknown pad geometry refuses
  // the exception rather than treating a bounding circle as actual copper.
  const terminals: Array<{ net: string; x: number; y: number; radius: number; layers: string[] }> =
    [];
  for (const fp of [...kids(root, "footprint"), ...kids(root, "module")]) {
    for (const raw of kids(fp, "pad")) {
      if (
        !["circle", "rect", "oval", "roundrect"].includes(String(raw[3])) ||
        ["offset", "primitives", "padstack", "chamfer", "rect_delta"].some((k) => kid(raw, k)) ||
        kid(kid(raw, "drill") ?? [], "offset")
      )
        continue;
      const at = kid(raw, "at"),
        [x, y] = toBoard(footprintPose(fp), Number(at?.[1] ?? 0), Number(at?.[2] ?? 0));
      const size = kid(raw, "size"),
        rawLayers = (kid(raw, "layers")?.slice(1) ?? []).map(String);
      terminals.push({
        net: net(raw),
        x,
        y,
        radius: Math.min(Number(size?.[1]), Number(size?.[2])) / 2,
        layers: rawLayers.includes("*.Cu") ? layers : rawLayers,
      });
    }
  }
  for (const raw of kids(root, "via")) {
    const at = kid(raw, "at");
    terminals.push({
      net: net(raw),
      x: Number(at?.[1]),
      y: Number(at?.[2]),
      radius: 0,
      layers: routeCopper(raw, layers).layers,
    });
  }
  const bad: Array<{ net: string; old: number; new: number }> = [];
  const touches = (a: ReturnType<typeof tracks>[number]["copper"], b: typeof a) =>
    a.layers.some((l) => copperContact(a.shape, a.layers, b.shape, b.layers, l, 0.000001).mayTouch);
  for (const [name, rule] of Object.entries(widths)) {
    const pending = new Set(fresh.filter((t) => t.net === name && t.width < rule.width - 0.000001));
    while (pending.size) {
      const first = pending.values().next().value!;
      pending.delete(first);
      const group = [first];
      for (let i = 0; i < group.length; i++)
        for (const t of pending)
          if (touches(group[i]!.copper, t.copper)) {
            pending.delete(t);
            group.push(t);
          }
      const legal =
        group.every((t) => t.width >= rule.minimum - 0.000001) &&
        group.reduce((s, t) => s + t.length, 0) <= neck + 0.000001 &&
        group.some((t) =>
          terminals.some(
            (p) =>
              p.net === name &&
              t.copper.layers.some((l) => p.layers.includes(l)) &&
              [kid(t.node, "start"), kid(t.node, "end")].some(
                (at) =>
                  Math.hypot(Number(at?.[1]) - p.x, Number(at?.[2]) - p.y) <= p.radius + 0.000001,
              ),
          ),
        );
      if (!legal)
        bad.push({ net: name, old: rule.width, new: Math.min(...group.map((t) => t.width)) });
    }
  }
  return bad;
}
/** Only edit stages get overlays; whole-board routing retains its current behaviour. */
export async function repairRoutingWidths(dir: string): Promise<Record<string, number>> {
  let ledger: EditLedger;
  try {
    ledger = JSON.parse(await readFile(join(dir, "edit.json"), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  return Object.fromEntries(
    Object.entries(ledger.scope?.repair_widths ?? {}).map(([n, w]) => [
      n,
      ledger.plan.allow_narrower?.nets.includes(n) ? 0 : w.width,
    ]),
  );
}
