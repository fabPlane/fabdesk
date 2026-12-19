import type { Board } from "../board";
import { findPairs } from "../net-names";
import { isGndNet } from "../review/pinsense";
import {
  copperLayer,
  GeosArena,
  type CamCopperItem,
  type Point,
} from "./cam-geometry";
import { readDrills } from "./cam-drill";

export interface PlotSet {
  copper: string[];
  plated: string;
  nonplated: string;
}

export interface CamGapMetric {
  rule: string;
  limitMm: number | null;
  minimumMm: number;
  below: number | null;
  xy: Point;
  layer: number;
  other: string;
}

export interface CamHoleGapMetric {
  rule: "viaToVia" | "padHoleInvolved";
  limitMm: number | null;
  minimumMm: number;
  below: number | null;
  xy: Point;
  holes: [string, string];
}

export interface CamPairGapMetric {
  rule: "smdPadToPad" | "copperSpacing";
  limitMm: number | null;
  minimumMm: number;
  below: number | null;
  xy: Point;
  layer: number;
  between: [string, string];
}

export interface CamAnnularRingMetric {
  rule: "viaRing" | "componentRing";
  limitMm: number | null;
  minimumMm: number;
  below: number | null;
  xy: Point;
  layer: number;
  holeDiameterMm: number;
}

export interface CamReferenceSpan {
  net: string;
  under: string;
  layer: number;
  xy: Point;
  mm: number;
}

interface DrillItem {
  geom: number;
  pts: Point[];
  radius: number;
  bbox: [number, number, number, number];
  plated: boolean;
  isSlot: boolean;
}

const TOL = 0.001;

export async function auditPlots(board: Board, files: PlotSet, jlc = false) {
  const arena = await GeosArena.create();
  try {
    const layers = files.copper
      .map((text) => copperLayer(arena, text))
      .sort((a, b) => a.index - b.index);
    if (
      !layers.length ||
      layers.length !== board.copperLayers.length ||
      layers.some((l, i) => l.index !== i + 1)
    )
      throw Error("Missing or duplicate copper layers");

    const isTwoLayer = layers.length === 2;
    const minTrackLimit = jlc ? (isTwoLayer ? 0.127 : 0.09) : null;
    const minSpacingLimit = jlc ? (isTwoLayer ? 0.127 : 0.09) : null;
    const smdPadGapLimit = jlc ? 0.15 : null;
    const compRingLimit = jlc ? (isTwoLayer ? 0.18 : 0.15) : null;
    const viaRingLimit = jlc ? 0.05 : null;

    // Build GEOS drill shapes (round holes as circles, routed slots as capsules).
    const buildDrills = (text: string, plated: boolean): DrillItem[] =>
      readDrills(text).map((d) => {
        const isSlot = d.pts.length > 1;
        const geom = isSlot
          ? arena.capsule(d.pts[0]!, d.pts[1]!, d.radius, 16)
          : arena.circle(d.pts[0]![0], d.pts[0]![1], d.radius, 16);
        return {
          geom,
          pts: d.pts,
          radius: d.radius,
          bbox: arena.bbox(geom),
          plated,
          isSlot,
        };
      });

    const plated = buildDrills(files.plated, true);
    const npth = buildDrills(files.nonplated, false);
    const allDrills = [...plated, ...npth];

    // Union-Find over integer node IDs:
    //   0 .. totalCopper-1           -> copper items across layers
    //   totalCopper .. +plated-1     -> plated drills
    const layerOffsets: number[] = [];
    let totalCopper = 0;
    for (const l of layers) {
      layerOffsets.push(totalCopper);
      totalCopper += l.items.length;
    }
    const drillOffset = totalCopper;
    const uf = new Int32Array(totalCopper + plated.length);
    for (let i = 0; i < uf.length; i++) uf[i] = i;
    const find = (x: number): number => {
      let r = x;
      while (uf[r] !== r) r = uf[r]!;
      while (uf[x] !== r) {
        const n = uf[x]!;
        uf[x] = r;
        x = n;
      }
      return r;
    };
    const join = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) uf[ra] = rb;
    };

    // Build per-layer STRtrees and prepared geometries for large zone polygons.
    const layerTrees = layers.map((l) => arena.strtree(l.items.map((it) => it.geom)));
    const preparedMap = new Map<number, ReturnType<GeosArena["prepare"]>>();
    const getPrepared = (geom: number) => {
      let p = preparedMap.get(geom);
      if (!p) {
        p = arena.prepare(geom);
        preparedMap.set(geom, p);
      }
      return p;
    };
    const itemIntersects = (it: CamCopperItem, other: number) =>
      it.isLarge ? getPrepared(it.geom).intersects(other) : arena.intersects(it.geom, other);
    const itemCovers = (it: CamCopperItem, other: number) =>
      it.isLarge ? getPrepared(it.geom).covers(other) : arena.covers(it.geom, other);
    const itemDistance = (it: CamCopperItem, other: number) =>
      it.isLarge ? getPrepared(it.geom).distance(other) : arena.distance(it.geom, other);
    const platedTree = arena.strtree(plated.map((d) => d.geom));
    const npthTree = arena.strtree(npth.map((d) => d.geom));
    const allDrillTree = arena.strtree(allDrills.map((d) => d.geom));

    for (let li = 0; li < layers.length; li++) {
      const l = layers[li]!;
      const off = layerOffsets[li]!;
      const tree = layerTrees[li]!;
      for (let i = 0; i < l.items.length; i++) {
        const a = l.items[i]!;
        const hits = tree.queryGeom(a.geom);
        for (const j of hits) {
          if (j <= i) continue;
          if (find(off + i) === find(off + j)) continue;
          const b = l.items[j]!;
          const hit = a.isLarge
            ? itemIntersects(a, b.geom)
            : b.isLarge
              ? itemIntersects(b, a.geom)
              : arena.intersects(a.geom, b.geom);
          if (hit) join(off + i, off + j);
        }
      }
      for (let hi = 0; hi < plated.length; hi++) {
        const h = plated[hi]!;
        const hits = tree.queryGeom(h.geom);
        for (const j of hits) {
          if (find(drillOffset + hi) === find(off + j)) continue;
          if (itemIntersects(l.items[j]!, h.geom)) join(drillOffset + hi, off + j);
        }
      }
    }

    // Probe board vias and pads against physical CAM copper and drills.
    const intended = new Map<string, Set<number>>();
    const labels = new Map<number, Set<string>>();
    const missing: string[] = [];
    const padHoleIndices = new Set<number>();

    const drillAt = (
      drills: DrillItem[],
      tree: ReturnType<GeosArena["strtree"]>,
      x: number,
      y: number,
    ): number => {
      const pt = arena.point(x, y);
      const hits = tree.queryGeom(pt);
      for (const idx of hits) {
        if (arena.intersects(drills[idx]!.geom, pt)) return idx;
      }
      return -1;
    };

    for (const via of board.vias) {
      if (via.kind !== "through")
        throw Error("Blind and buried vias require a separate stack-aware check");
      if (drillAt(plated, platedTree, via.x, -via.y) < 0)
        missing.push("via drill @ " + via.x + "," + -via.y);
    }

    interface SmdPadEntry {
      id: string;
      net: string;
      layerIndex: number;
      geom: number;
      bbox: [number, number, number, number];
      xy: Point;
    }
    const smdPadsByLayer = new Map<number, SmdPadEntry[]>();

    let probes = 0;
    for (const p of board.pads) {
      const id = p.ref + "." + p.pad;
      const net = p.net || "isolated:" + id;
      const px = p.x;
      const py = -p.y;
      if (p.land?.type === "np_thru_hole") {
        if (drillAt(npth, npthTree, px, py) < 0) missing.push(id + " NPTH");
        continue;
      }
      const through = p.land?.type === "thru_hole";
      if (through) {
        const hit = drillAt(plated, platedTree, px, py);
        if (hit >= 0) padHoleIndices.add(hit);
        else missing.push(id + " drill");
      }
      const isSmd = p.land?.type === "smd";
      const pt = arena.point(px, py);
      for (let li = 0; li < layers.length; li++) {
        const l = layers[li]!;
        if (
          through
            ? li !== 0 && li !== layers.length - 1
            : !p.layers.includes(board.copperLayers[li]!) && !p.layers.includes("*.Cu")
        )
          continue;
        probes++;
        const tree = layerTrees[li]!;
        const hits = tree.queryGeom(pt);
        let hitIdx = -1;
        let smdItem: CamCopperItem | null = null;
        let smdArea = Infinity;
        for (const j of hits) {
          const it = l.items[j]!;
          if (itemIntersects(it, pt)) {
            if (hitIdx < 0) hitIdx = j;
            if (isSmd && it.kind !== "draw" && !it.isLarge) {
              // Prefer exact X2 pad match (%TO.P,ref,pad%), else smallest non-zone land covering pad center.
              if (it.pad && it.pad[0] === p.ref && it.pad[1] === p.pad) {
                smdItem = it;
                smdArea = -1;
              } else if (smdArea >= 0) {
                const a = (it.bbox[2] - it.bbox[0]) * (it.bbox[3] - it.bbox[1]);
                if (a < smdArea) {
                  smdArea = a;
                  smdItem = it;
                }
              }
            }
          }
        }
        if (hitIdx < 0) {
          missing.push(id + " L" + l.index);
          continue;
        }
        const group = find(layerOffsets[li]! + hitIdx);
        if (!intended.has(net)) intended.set(net, new Set());
        intended.get(net)!.add(group);
        if (!labels.has(group)) labels.set(group, new Set());
        labels.get(group)!.add(net);

        if (isSmd && smdItem) {
          const list = smdPadsByLayer.get(l.index) ?? [];
          list.push({
            id,
            net,
            layerIndex: l.index,
            geom: smdItem.geom,
            bbox: smdItem.bbox,
            xy: [px, py],
          });
          smdPadsByLayer.set(l.index, list);
        }
      }
    }
    if (!probes) throw Error("No copper pad probes");

    const opens = [...intended].filter(([, s]) => s.size > 1).map(([n]) => n);
    const shorts = [...labels.values()]
      .filter((s) => s.size > 1)
      .map((s) => [...s].slice(0, 8));

    // 1. Hole-wall-to-other-copper clearance (exact GEOS distance via STRtree).
    const gaps = new Map<string, CamGapMetric>();
    for (let di = 0; di < allDrills.length; di++) {
      const h = allDrills[di]!;
      const isPlated = h.plated;
      const kind = isPlated
        ? padHoleIndices.has(di)
          ? "component"
          : "via"
        : "npth";
      const holeRoot = isPlated ? find(drillOffset + di) : -1;
      const own = holeRoot >= 0 ? labels.get(holeRoot) : undefined;
      for (const inner of [false, true]) {
        let worst = Infinity;
        let layer = 0;
        let other = "";
        for (let li = 0; li < layers.length; li++) {
          const l = layers[li]!;
          if (inner !== (l.index > 1 && l.index < layers.length)) continue;
          const off = layerOffsets[li]!;
          const search = Math.min(1, worst);
          const hits = layerTrees[li]!.queryBox(
            h.bbox[0] - search,
            h.bbox[1] - search,
            h.bbox[2] + search,
            h.bbox[3] + search,
          );
          for (const j of hits) {
            const c = l.items[j]!;
            const cRoot = find(off + j);
            if (holeRoot >= 0 && holeRoot === cRoot) continue;
            const nets = labels.get(cRoot);
            if (own?.size === 1 && nets?.size === 1 && own.has([...nets][0]!)) continue;
            const d = itemDistance(c, h.geom);
            if (d < worst) {
              worst = d;
              layer = l.index;
              other = nets?.values().next().value ?? c.net;
            }
          }
        }
        if (worst > 1) continue;
        const rule = kind + (inner ? "Inner" : "Outer");
        const limitMm = jlc ? (kind === "component" ? (inner ? 0.3 : 0.28) : 0.2) : null;
        const prev = gaps.get(rule);
        const below =
          limitMm === null ? null : (prev?.below ?? 0) + Number(worst < limitMm - TOL);
        if (!prev || prev.minimumMm > worst) {
          gaps.set(rule, {
            rule,
            limitMm,
            minimumMm: worst,
            below,
            xy: h.pts[0]!,
            layer,
            other,
          });
        } else {
          prev.below = below;
        }
      }
    }

    // 2. Hole-to-hole clearance (via-to-via and pad-hole-involved, including routed slots).
    const holeGapsMap = new Map<CamHoleGapMetric["rule"], CamHoleGapMetric>();
    for (let i = 0; i < allDrills.length; i++) {
      const a = allDrills[i]!;
      const aVia = a.plated && !padHoleIndices.has(i);
      const aLabel = aVia
        ? `via ${(a.radius * 2).toFixed(2)}`
        : a.plated
          ? `component ${(a.radius * 2).toFixed(2)}${a.isSlot ? " slot" : ""}`
          : `npth ${(a.radius * 2).toFixed(2)}${a.isSlot ? " slot" : ""}`;
      const hits = allDrillTree.queryBox(
        a.bbox[0] - 1,
        a.bbox[1] - 1,
        a.bbox[2] + 1,
        a.bbox[3] + 1,
      );
      for (const j of hits) {
        if (j <= i) continue;
        const b = allDrills[j]!;
        const bVia = b.plated && !padHoleIndices.has(j);
        const rule: CamHoleGapMetric["rule"] =
          aVia && bVia ? "viaToVia" : "padHoleInvolved";
        const limitMm = jlc ? (rule === "viaToVia" ? 0.2 : 0.45) : null;
        const d = arena.distance(a.geom, b.geom);
        if (d > 1) continue;
        const prev = holeGapsMap.get(rule);
        const below =
          limitMm === null ? null : (prev?.below ?? 0) + Number(d < limitMm - TOL);
        if (!prev || prev.minimumMm > d) {
          const bLabel = bVia
            ? `via ${(b.radius * 2).toFixed(2)}`
            : b.plated
              ? `component ${(b.radius * 2).toFixed(2)}${b.isSlot ? " slot" : ""}`
              : `npth ${(b.radius * 2).toFixed(2)}${b.isSlot ? " slot" : ""}`;
          holeGapsMap.set(rule, {
            rule,
            limitMm,
            minimumMm: d,
            below,
            xy: [
              (a.pts[0]![0] + b.pts[0]![0]) / 2,
              (a.pts[0]![1] + b.pts[0]![1]) / 2,
            ],
            holes: [aLabel, bLabel],
          });
        } else {
          prev.below = below;
        }
      }
    }

    // 3. SMD pad-to-pad clearance on outer layers (JLCPCB 0.15 mm).
    let smdPadToPad: CamPairGapMetric | null = null;
    let smdBelowCount = 0;
    for (const [layerIndex, entries] of smdPadsByLayer) {
      if (entries.length < 2) continue;
      const tree = arena.strtree(entries.map((e) => e.geom));
      const search = 0.5;
      for (let i = 0; i < entries.length; i++) {
        const a = entries[i]!;
        const hits = tree.queryBox(
          a.bbox[0] - search,
          a.bbox[1] - search,
          a.bbox[2] + search,
          a.bbox[3] + search,
        );
        for (const j of hits) {
          if (j <= i) continue;
          const b = entries[j]!;
          if (a.net === b.net) continue;
          const d = arena.distance(a.geom, b.geom);
          if (d > search) continue;
          if (smdPadGapLimit !== null && d < smdPadGapLimit - TOL) smdBelowCount++;
          const below = smdPadGapLimit === null ? null : smdBelowCount;
          if (!smdPadToPad || smdPadToPad.minimumMm > d) {
            smdPadToPad = {
              rule: "smdPadToPad",
              limitMm: smdPadGapLimit,
              minimumMm: d,
              below,
              xy: [(a.xy[0] + b.xy[0]) / 2, (a.xy[1] + b.xy[1]) / 2],
              layer: layerIndex,
              between: [a.id, b.id],
            };
          } else {
            smdPadToPad.below = below;
          }
        }
      }
    }

    // 4. Different-net copper-to-copper spacing per layer (JLCPCB 0.09 mm / 0.127 mm).
    const copperSpacing: CamPairGapMetric[] = [];
    for (let li = 0; li < layers.length; li++) {
      const l = layers[li]!;
      const off = layerOffsets[li]!;
      const tree = layerTrees[li]!;
      let best: CamPairGapMetric | null = null;
      let bestBelowCount = 0;
      const search = 0.25;
      for (let i = 0; i < l.items.length; i++) {
        const a = l.items[i]!;
        const rA = find(off + i);
        const netsA = labels.get(rA);
        const hits = tree.queryBox(
          a.bbox[0] - search,
          a.bbox[1] - search,
          a.bbox[2] + search,
          a.bbox[3] + search,
        );
        for (const j of hits) {
          if (j <= i) continue;
          const rB = find(off + j);
          if (rA === rB) continue;
          const netsB = labels.get(rB);
          if (netsA?.size === 1 && netsB?.size === 1 && netsA.has([...netsB][0]!)) continue;
          const b = l.items[j]!;
          const d = a.isLarge
            ? itemDistance(a, b.geom)
            : b.isLarge
              ? itemDistance(b, a.geom)
              : arena.distance(a.geom, b.geom);
          if (d > search) continue;
          if (minSpacingLimit !== null && d < minSpacingLimit - TOL) bestBelowCount++;
          const below = minSpacingLimit === null ? null : bestBelowCount;
          if (!best || best.minimumMm > d) {
            best = {
              rule: "copperSpacing",
              limitMm: minSpacingLimit,
              minimumMm: d,
              below,
              xy: [
                (a.bbox[0] + a.bbox[2] + b.bbox[0] + b.bbox[2]) / 4,
                (a.bbox[1] + a.bbox[3] + b.bbox[1] + b.bbox[3]) / 4,
              ],
              layer: l.index,
              between: [
                netsA?.values().next().value ?? a.net,
                netsB?.values().next().value ?? b.net,
              ],
            };
          } else {
            best.below = below;
          }
        }
      }
      if (best) copperSpacing.push(best);
    }

    // 5. True annular rings via drill subtraction / boundary distance on each layer.
    const boundaryPrepared = new Map<number, ReturnType<GeosArena["prepare"]>>();
    const getBoundaryPrepared = (geom: number) => {
      let p = boundaryPrepared.get(geom);
      if (!p) {
        p = arena.prepare(arena.boundary(geom));
        boundaryPrepared.set(geom, p);
      }
      return p;
    };
    const annularRingsMap = new Map<CamAnnularRingMetric["rule"], CamAnnularRingMetric>();
    for (let hi = 0; hi < plated.length; hi++) {
      const h = plated[hi]!;
      const isComp = padHoleIndices.has(hi);
      const rule: CamAnnularRingMetric["rule"] = isComp ? "componentRing" : "viaRing";
      const limitMm = isComp ? compRingLimit : viaRingLimit;
      for (let li = 0; li < layers.length; li++) {
        const l = layers[li]!;
        const hits = layerTrees[li]!.queryGeom(h.geom);
        const smallTouching: number[] = [];
        let largeCover: CamCopperItem | null = null;
        for (const j of hits) {
          const it = l.items[j]!;
          if (!itemIntersects(it, h.geom)) continue;
          if (it.isLarge) {
            if (itemCovers(it, h.geom)) largeCover = it;
          } else {
            smallTouching.push(it.geom);
          }
        }
        if (!smallTouching.length && !largeCover) continue;
        let ring = 0;
        if (smallTouching.length) {
          const land =
            smallTouching.length === 1 ? smallTouching[0]! : arena.unaryUnion(smallTouching);
          if (arena.covers(land, h.geom)) {
            ring = Math.max(ring, arena.distance(h.geom, arena.boundary(land)));
          }
        }
        if (largeCover) {
          ring = Math.max(ring, getBoundaryPrepared(largeCover.geom).distance(h.geom));
        }
        const prev = annularRingsMap.get(rule);
        const below =
          limitMm === null ? null : (prev?.below ?? 0) + Number(ring < limitMm - TOL);
        if (!prev || prev.minimumMm > ring) {
          annularRingsMap.set(rule, {
            rule,
            limitMm,
            minimumMm: ring,
            below,
            xy: h.pts[0]!,
            layer: l.index,
            holeDiameterMm: h.radius * 2,
          });
        } else {
          prev.below = below;
        }
      }
    }

    // 6. Track width screen (drawn strokes below minimum limit).
    const minTrackWidthMm = layers.reduce<number | null>(
      (acc, l) =>
        l.minTrackWidthMm === null
          ? acc
          : acc === null
            ? l.minTrackWidthMm
            : Math.min(acc, l.minTrackWidthMm),
      null,
    );
    const tracksBelowLimit =
      minTrackLimit === null
        ? null
        : layers.reduce(
            (sum, l) =>
              sum +
              l.items.filter(
                (it) =>
                  it.kind === "draw" &&
                  it.strokeWidthMm !== undefined &&
                  it.strokeWidthMm < minTrackLimit - TOL,
              ).length,
            0,
          );

    // 7. Return-path reference continuity under outer-layer differential pairs.
    const spans = new Map<string, CamReferenceSpan>();
    let samples = 0;
    const pairs = findPairs(new Set([...board.segments, ...board.pads].map((s) => s.net)));
    const pairNets = new Set(pairs.flat());
    for (const s of board.segments) {
      if (!pairNets.has(s.net)) continue;
      const adjIdx =
        s.layer === "F.Cu" ? 1 : s.layer === "B.Cu" ? layers.length - 2 : -1;
      if (adjIdx < 0 || adjIdx >= layers.length) continue;
      const adj = layers[adjIdx]!;
      const adjOff = layerOffsets[adjIdx]!;
      const adjTree = layerTrees[adjIdx]!;
      const len = Math.hypot(s.a[0] - s.b[0], s.a[1] - s.b[1]);
      const n = Math.max(1, Math.ceil(len / 0.05));
      for (let i = 0; i < n; i++) {
        samples++;
        const t = (i + 0.5) / n;
        const xy: Point = [
          s.a[0] + t * (s.b[0] - s.a[0]),
          -s.a[1] - t * (s.b[1] - s.a[1]),
        ];
        const pt = arena.point(xy[0], xy[1]);
        const hits = adjTree.queryGeom(pt);
        let under = "";
        for (const j of hits) {
          const c = adj.items[j]!;
          if (itemIntersects(c, pt)) {
            under = labels.get(find(adjOff + j))?.values().next().value ?? c.net;
            break;
          }
        }
        if (isGndNet(under) || under === s.net) continue;
        const key = JSON.stringify([s.net, under, adj.index]);
        const prev = spans.get(key);
        if (prev) prev.mm += len / n;
        else
          spans.set(key, {
            net: s.net,
            under: under || "gap",
            layer: adj.index,
            xy,
            mm: len / n,
          });
      }
    }

    return {
      scope:
        "GEOS planar CAM geometry (curved regions, macros, arcs, clear polarity, routed slots). Gerber XY mm (Y up). Checks connectivity, annular rings, hole-to-copper, hole-to-hole, SMD pad-to-pad, copper spacing, track width, and outer-pair reference planes.",
      samples,
      probes,
      missingCount: missing.length,
      missing: missing.slice(0, 15),
      opens,
      shorts,
      holes: allDrills.length,
      gaps: [...gaps.values()],
      holeGaps: [...holeGapsMap.values()],
      smdPadToPad,
      copperSpacing,
      annularRings: [...annularRingsMap.values()],
      minTrackWidthMm,
      tracksBelowLimit,
      referenceExceptions: [...spans.values()].sort((a, b) => b.mm - a.mm),
    };
  } finally {
    arena.dispose();
  }
}
