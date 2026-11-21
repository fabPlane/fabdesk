/** Edit-only width history. A length-weighted mode preserves the local trunk rather than a pad neck. */
import { footprintPose } from "../review/geometry";
import { toBoard } from "../silk/shapes";
import { parseBoard } from "../board";
import { kid, kids, parseSexpr, type SNode } from "../sexpr";
import { copperItems, netResolver } from "./copper-items";
import { arcPoints } from "../silk/shapes";
import { carriedCopperBefore } from "./carried-copper";
import type { EditLedger } from "./measurements";
export type RepairWidths = Record<
  string,
  { width: number; minimum: number; removed_narrow?: Array<{ width: number; length: number }> }
>;
/** Immutable design measurements, independent of any requirement-file format. */
export type MeasuredWidths = Record<string, RepairWidths[string] & {
  source: "pre_edit_copper" | "current_board";
  method: "length_weighted_mode";
}>;
export function recordMeasuredWidths(...args: Parameters<typeof recordRepairWidths>): MeasuredWidths {
  return Object.fromEntries(Object.entries(recordRepairWidths(...args)).map(([net, w]) =>
    [net, {...w, source: "pre_edit_copper" as const, method: "length_weighted_mode" as const}]));
}
/** Pair width differences are measurements, not an impedance verdict. */
export function pairWidthFacts(widths: RepairWidths, req: import("../operation-input-types").OperationInputs): string[] {
  return Object.entries(req.acceptance?.net_classes?.classes ?? {}).flatMap(([name,c]) =>
    (c.pairs ?? []).flatMap(([p,n]) => {
      const measured = [widths[p]?.width, widths[n]?.width].filter((w): w is number => w !== undefined);
      if (!measured.length || c.diff_pair_width === undefined) return [];
      const width = Math.max(...measured);
      return Math.abs(width-c.diff_pair_width) < 1e-6 ? [] : [
        `Pair ${p} / ${n}: measured track width ${width} mm; KiCad class ${c.source_class ?? name} diff_pair_width ${c.diff_pair_width} mm.`,
      ];
    }));
}
function tracks(text: string) {
  const root = parseSexpr(text),
    net = netResolver(root);
  return [...kids(root, "segment"), ...kids(root, "arc")].map((node) => {
    const pt = (key: string): [number, number] => [
      Number(kid(node, key)?.[1]),
      Number(kid(node, key)?.[2]),
    ];
    const path = (
      node[0] === "arc"
        ? arcPoints(pt("start"), pt("mid"), pt("end"), 0.0001)
        : [pt("start"), pt("end")]
    ).map(([x, y]) => ({ x, y }));
    const copper = {
      layers: (kid(node, "layers")?.slice(1) ?? [kid(node, "layer")?.[1]])
        .map(String)
        .filter((l) => l.endsWith(".Cu")),
    };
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
export function recordRepairWidths(
  before: string,
  applied: string,
  nets: string[],
  neck = 0,
  ledger?: EditLedger,
): RepairWidths {
  const a = tracks(before),
    removed = difference(tracks(carriedCopperBefore(before, ledger)), tracks(applied)),
    out: RepairWidths = {};
  const terminals = ends(before);
  const main = (ts: ReturnType<typeof tracks>) => {
    const weights = new Map<number, number>();
    for (const t of ts) {
      if (t.length <= neck && terminals.some((p) => p.net === t.net && touchesEnd(t, p))) continue;
      weights.set(t.width, (weights.get(t.width) ?? 0) + t.length);
    }
    return [...weights].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0];
  };
  for (const net of nets) {
    const all = a.filter((t) => t.net === net && t.width > 0),
      cut = removed.filter((t) => t.net === net && t.width > 0);
    const width = main(all) ?? 0;
    if (width > 0)
      out[net] = {
        width,
        minimum: Math.min(...all.map((t) => t.width)),
        ...(cut.some((t) => t.width < width - 1e-6)
          ? {
              removed_narrow: cut
                .filter((t) => t.width < width - 1e-6)
                .map((t) => ({ width: t.width, length: t.length })),
            }
          : {}),
      };
  }
  return out;
}
type End = {
  id: string;
  pad?: boolean;
  net: string;
  layers: string[];
  contains(x: number, y: number): boolean;
};
function ends(text: string): End[] {
  const root = parseSexpr(text),
    net = netResolver(root),
    out: End[] = [];
  const stack = parseBoard(text).copperLayers;
  for (const raw of kids(root, "via")) {
    const at = kid(raw, "at"),
      r = Number(kid(raw, "size")?.[1]) / 2;
    out.push({
      id: `via:${kid(raw, "uuid")?.[1] ?? kid(raw, "tstamp")?.[1] ?? JSON.stringify(at)}`,
      net: net(raw),
      layers: (() => {
        const ls = (kid(raw, "layers")?.slice(1) ?? []).map(String),
          a = stack.indexOf(ls[0]!),
          b = stack.indexOf(ls[1]!);
        return a >= 0 && b >= 0 ? stack.slice(Math.min(a, b), Math.max(a, b) + 1) : ls;
      })(),
      contains: (x, y) => Math.hypot(x - Number(at?.[1]), y - Number(at?.[2])) <= r + 1e-6,
    });
  }
  for (const fp of [...kids(root, "footprint"), ...kids(root, "module")])
    for (const raw of kids(fp, "pad")) {
      const at = kid(raw, "at"),
        pose = footprintPose(fp),
        [cx, cy] = toBoard(pose, Number(at?.[1] ?? 0), Number(at?.[2] ?? 0));
      const angle = (Number(at?.[3] ?? 0) * Math.PI) / 180,
        c = Math.cos(angle),
        s = Math.sin(angle);
      const size = kid(raw, "size"),
        w = Number(size?.[1]) / 2,
        h = Number(size?.[2]) / 2;
      const polygon = (pts: number[][], x: number, y: number) => {
        let inside = false;
        for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
          const a = pts[i]!,
            b = pts[j]!;
          if (
            a[1]! > y !== b[1]! > y &&
            x < ((b[0]! - a[0]!) * (y - a[1]!)) / (b[1]! - a[1]!) + a[0]!
          )
            inside = !inside;
        }
        return inside;
      };
      out.push({
        pad: true,
        id: `pad:${kids(fp, "property").find((p) => p[1] === "Reference")?.[2] ?? JSON.stringify(kid(fp, "at"))}:${raw[1]}`,
        net: net(raw),
        layers: (kid(raw, "layers")?.slice(1) ?? []).map(String),
        contains: (x, y) => {
          // Pad angles in KiCad are absolute; positions are footprint-local.
          const dx = x - cx,
            dy = y - cy,
            px = dx * c - dy * s - Number(kid(raw, "offset")?.[1] ?? 0),
            py = dx * s + dy * c - Number(kid(raw, "offset")?.[2] ?? 0);
          if (raw[3] === "circle") return Math.hypot(px, py) <= Math.min(w, h) + 1e-6;
          if (raw[3] === "oval")
            return (
              Math.hypot(
                Math.max(0, Math.abs(px) - Math.max(0, w - h)),
                Math.max(0, Math.abs(py) - Math.max(0, h - w)),
              ) <=
              Math.min(w, h) + 1e-6
            );
          if (raw[3] === "roundrect") {
            const r = 2 * Math.min(w, h) * Number(kid(raw, "roundrect_rratio")?.[1] ?? 0);
            return (
              Math.hypot(Math.max(0, Math.abs(px) - w + r), Math.max(0, Math.abs(py) - h + r)) <=
              r + 1e-6
            );
          }
          if (raw[3] === "rect") return Math.abs(px) <= w + 1e-6 && Math.abs(py) <= h + 1e-6;
          if (raw[3] === "trapezoid") {
            const d = kid(raw, "rect_delta"),
              a = Number(d?.[1] ?? 0) / 2,
              b = Number(d?.[2] ?? 0) / 2;
            return polygon(
              [
                [-w - b, -h + a],
                [w + b, -h - a],
                [w - b, h + a],
                [-w + b, h - a],
              ],
              px,
              py,
            );
          }
          if (raw[3] === "custom") {
            const anchor = kid(kid(raw, "options") ?? [], "anchor")?.[1];
            if (
              anchor === "rect"
                ? Math.abs(px) <= w && Math.abs(py) <= h
                : Math.hypot(px, py) <= Math.min(w, h)
            )
              return true;
            for (const g of (kid(raw, "primitives") ?? []).filter(Array.isArray) as SNode[]) {
              const pt = (k: string): [number, number] => [
                Number(kid(g, k)?.[1]),
                Number(kid(g, k)?.[2]),
              ];
              const [a, b] = [pt("start"), pt("end")],
                width = Number(kid(g, "width")?.[1] ?? 0);
              let path: [number, number][] = [],
                filled = false;
              if (g[0] === "gr_line") path = [a, b];
              else if (g[0] === "gr_arc") path = arcPoints(a, pt("mid"), b, 0.0001);
              else if (g[0] === "gr_poly") {
                path = kids(kid(g, "pts") ?? [], "xy").map((p) => [Number(p[1]), Number(p[2])]);
                filled = kid(g, "fill")?.[1] !== "none";
                if (path.length) path.push(path[0]!);
              } else if (g[0] === "gr_rect") {
                path = [a, [b[0], a[1]], b, [a[0], b[1]], a];
                filled = kid(g, "fill")?.[1] !== "none";
              } else if (g[0] === "gr_circle") {
                const o = pt("center"),
                  r = Math.hypot(b[0] - o[0], b[1] - o[1]),
                  d = Math.hypot(px - o[0], py - o[1]);
                if (
                  kid(g, "fill")?.[1] !== "none" ? d <= r + width / 2 : Math.abs(d - r) <= width / 2
                )
                  return true;
              } else if (g[0] === "gr_curve") {
                const q = kids(kid(g, "pts") ?? [], "xy").map((p) => [Number(p[1]), Number(p[2])]);
                if (q.length === 4)
                  for (let i = 0; i <= 128; i++) {
                    const t = i / 128,
                      u = 1 - t;
                    path.push([
                      u * u * u * q[0]![0]! +
                        3 * u * u * t * q[1]![0]! +
                        3 * u * t * t * q[2]![0]! +
                        t * t * t * q[3]![0]!,
                      u * u * u * q[0]![1]! +
                        3 * u * u * t * q[1]![1]! +
                        3 * u * t * t * q[2]![1]! +
                        t * t * t * q[3]![1]!,
                    ]);
                  }
              }
              if (filled && polygon(path, px, py)) return true;
              for (let i = 1; i < path.length; i++) {
                const a = path[i - 1]!,
                  b = path[i]!,
                  d = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2,
                  t = d
                    ? Math.max(
                        0,
                        Math.min(
                          1,
                          ((px - a[0]) * (b[0] - a[0]) + (py - a[1]) * (b[1] - a[1])) / d,
                        ),
                      )
                    : 0;
                if (
                  Math.hypot(px - a[0] - t * (b[0] - a[0]), py - a[1] - t * (b[1] - a[1])) <=
                  width / 2 + 1e-6
                )
                  return true;
              }
            }
          }
          return false;
        },
      });
    }
  return out;
}
function touchesEnd(t: ReturnType<typeof tracks>[number], p: End) {
  return (
    t.copper.layers.some((l) => p.layers.includes(l) || p.layers.includes("*.Cu")) &&
    [kid(t.node, "start"), kid(t.node, "end")].some((a) =>
      p.contains(Number(a?.[1]), Number(a?.[2])),
    )
  );
}
/** Narrow copper may replace removed narrow length at no less than its old width,
 * plus one product neck allowance per pre-existing terminal reached by the repair. */
export function widthViolations(
  before: string,
  now: string,
  widths: RepairWidths,
  neck: number,
  ledger?: EditLedger,
) {
  const fresh = difference(tracks(now), tracks(carriedCopperBefore(before, ledger))),
    existing = ends(before),
    terminals = [
      ...ends(now).filter((p) => p.pad && existing.some((e) => e.id === p.id)),
      ...existing.filter((p) => !p.pad),
    ],
    bad: Array<{ net: string; old: number; new: number; items: string[] }> = [];
  for (const [name, rule] of Object.entries(widths)) {
    const added = fresh.filter((t) => t.net === name),
      narrow = added.filter((t) => t.width < rule.width - 1e-6);
    if (!narrow.length) continue;
    // Cumulative width bands prevent a wider removed branch buying thinner replacement.
    const legal = narrow.every(
      (t) =>
        t.width >= rule.minimum - 1e-6 &&
        narrow.filter((n) => n.width <= t.width + 1e-6).reduce((sum, n) => sum + n.length, 0) <=
          (rule.removed_narrow ?? [])
            .filter((n) => n.width <= t.width + 1e-6)
            .reduce((sum, n) => sum + n.length, 0) +
            neck *
              terminals.filter(
                (p) =>
                  p.net === name &&
                  narrow.some((n) => n.width <= t.width + 1e-6 && touchesEnd(n, p)),
              ).length +
            1e-6,
    );
    if (!legal)
      bad.push({ net: name, old: rule.width, new: Math.min(...narrow.map((t) => t.width)), items: narrow.map(t => t.signature) });
  }
  return bad;
}
