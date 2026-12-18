import { footprintProperties, readBoard, type Segment } from "../board";
import { arcLength } from "../lastmile/arc-length";
import { findPairs } from "../net-names";
import { capValue, ipc2221ExternalAmps, widthFor } from "../review/checks";
import { boardParts } from "../review/geometry";
import { measuredGap } from "../review/impedance";
import type { Comp } from "../review/netlist";
import { isGndNet } from "../review/pinsense";
import {
  CAP_REF,
  CONNECTOR_REF,
  POWER_STAGE_REF,
  isActiveIc,
  isBulkSupplyPin,
  isGndPinName,
  isSupplyPinName,
  isSupplyPinType,
} from "../review/supply";
import { kid, kids, num, type SNode } from "../sexpr";

export interface ElectricalScreenOptions {
  /** Schematic netlist components parsed by `loadNetlist(xml)` when a schematic is present. */
  comps?: Map<string, Comp>;
  /** Power net names declared via `.kicad_pro` power netclasses. */
  powerNets?: ReadonlySet<string>;
}

interface PadPinMeta {
  pinfunction: string;
  pintype: string;
}

function readPcbPadPinMeta(root: SNode): Map<string, PadPinMeta> {
  const out = new Map<string, PadPinMeta>();
  for (const fp of kids(root, "footprint")) {
    const ref = footprintProperties(fp)["Reference"];
    if (!ref) continue;
    for (const pad of kids(fp, "pad")) {
      const padNum = String(pad[1] ?? "");
      const fn = String(kid(pad, "pinfunction")?.[1] ?? "");
      const ty = String(kid(pad, "pintype")?.[1] ?? "");
      if (fn || ty) out.set(`${ref}\u0000${padNum}`, { pinfunction: fn, pintype: ty });
    }
  }
  return out;
}

interface ArcTrack {
  net: string;
  layer: string;
  w: number;
  len: number;
}

function readCopperArcs(root: SNode): ArcTrack[] {
  const out: ArcTrack[] = [];
  for (const arc of kids(root, "arc")) {
    const pt = (k: string): [number, number] => [num(kid(arc, k)?.[1]), num(kid(arc, k)?.[2])];
    const net = String(kid(arc, "net")?.at(-1) ?? "");
    const layer = String(kid(arc, "layer")?.[1] ?? "");
    const w = num(kid(arc, "width")?.[1]);
    const len = arcLength(pt("start"), pt("mid"), pt("end"));
    if (net && len > 0) out.push({ net, layer, w, len });
  }
  return out;
}

const SERIES_PASSIVE_REF = /^(?:[A-Z]+\d*_)?(C|R|FB)\d+$/i;

/** Screening evidence only. Never assign an entire rail's current to a branch as a hard rule. */
export function electricalScreen(
  root: SNode,
  amps: Record<string, number> = {},
  options: ElectricalScreenOptions = {},
) {
  const board = readBoard(root);
  const parts = boardParts(root).filter((p) => !p.flags.includes("dnp"));
  const pcbPinMeta = readPcbPadPinMeta(root);
  const comps = options.comps;
  const arcs = readCopperArcs(root);

  const segsByNet = new Map<string, Segment[]>();
  for (const s of board.segments) {
    let list = segsByNet.get(s.net);
    if (!list) segsByNet.set(s.net, (list = []));
    list.push(s);
  }
  const arcsByNet = new Map<string, ArcTrack[]>();
  for (const a of arcs) {
    let list = arcsByNet.get(a.net);
    if (!list) arcsByNet.set(a.net, (list = []));
    list.push(a);
  }
  const viaCounts = new Map<string, number>();
  for (const via of board.vias) viaCounts.set(via.net, (viaCounts.get(via.net) ?? 0) + 1);

  const segLen = (s: Segment) => Math.hypot(s.a[0] - s.b[0], s.a[1] - s.b[1]);

  const leg = (net: string) => {
    const tracks = segsByNet.get(net) ?? [];
    const netArcs = arcsByNet.get(net) ?? [];
    const widthBins = new Map<number, number>();
    let mm = 0;
    let minWidthMm = Infinity;
    for (const s of tracks) {
      const l = segLen(s);
      mm += l;
      minWidthMm = Math.min(minWidthMm, s.w);
      const wk = Math.round(s.w * 1000) / 1000;
      widthBins.set(wk, (widthBins.get(wk) ?? 0) + l);
    }
    for (const a of netArcs) {
      mm += a.len;
      if (a.w > 0) {
        minWidthMm = Math.min(minWidthMm, a.w);
        const wk = Math.round(a.w * 1000) / 1000;
        widthBins.set(wk, (widthBins.get(wk) ?? 0) + a.len);
      }
    }
    let nominalWidthMm: number | null = null;
    let bestBinLen = -1;
    for (const [w, l] of widthBins) {
      if (l > bestBinLen) {
        bestBinLen = l;
        nominalWidthMm = w;
      }
    }
    let narrowMm = 0;
    if (nominalWidthMm !== null) {
      for (const [w, l] of widthBins) {
        if (w < nominalWidthMm - 0.005) narrowMm += l;
      }
    }
    const layers = [...new Set([...tracks.map((s) => s.layer), ...netArcs.map((a) => a.layer)])].sort();
    return {
      net,
      mm,
      vias: viaCounts.get(net) ?? 0,
      layers,
      minWidthMm: Number.isFinite(minWidthMm) ? minWidthMm : null,
      nominalWidthMm,
      narrowPct: mm > 0 ? Math.round((1000 * narrowMm) / mm) / 10 : 0,
    };
  };

  // --- 1. Differential pairs (per-section + end-to-end channels across 2-pin series passives)
  const rawPairs = findPairs(
    new Set(board.pads.map((p) => p.net).concat([...segsByNet.keys()], [...arcsByNet.keys()])),
  );
  const pairIndexByNet = new Map<string, { idx: number; pol: "P" | "N" }>();
  const pairs = rawPairs.map(([p, n], idx) => {
    pairIndexByNet.set(p, { idx, pol: "P" });
    pairIndexByNet.set(n, { idx, pol: "N" });
    const positive = leg(p);
    const negative = leg(n);
    const pSegs = segsByNet.get(p) ?? [];
    const nSegs = segsByNet.get(n) ?? [];
    const nomW = positive.nominalWidthMm ?? negative.nominalWidthMm ?? 0.15;
    const gapByLayer =
      pSegs.length && nSegs.length ? measuredGap(pSegs, nSegs, nomW, nomW) : {};
    const totalLen = positive.mm + negative.mm;
    const narrowPct =
      totalLen > 0
        ? Math.round(
            (10 * (positive.mm * positive.narrowPct + negative.mm * negative.narrowPct)) /
              totalLen,
          ) / 10
        : 0;
    return {
      positive,
      negative,
      deltaMm: Math.abs(positive.mm - negative.mm),
      asymmetric:
        positive.vias !== negative.vias || positive.layers.join() !== negative.layers.join(),
      narrowPct,
      coupledGap: gapByLayer,
    };
  });

  // Chain differential pair sections linked by 2-pin series passives (C*, R*, FB*).
  const pairAdj = new Map<number, Set<number>>();
  const linkParts = new Map<string, Set<string>>();
  for (const part of parts) {
    if (!SERIES_PASSIVE_REF.test(part.ref) || part.pads.length !== 2) continue;
    const n0 = part.pads[0]!.net;
    const n1 = part.pads[1]!.net;
    if (!n0 || !n1 || n0 === n1 || isGndNet(n0) || isGndNet(n1)) continue;
    const a = pairIndexByNet.get(n0);
    const b = pairIndexByNet.get(n1);
    if (!a || !b || a.idx === b.idx) continue;
    (pairAdj.get(a.idx) ?? pairAdj.set(a.idx, new Set()).get(a.idx)!).add(b.idx);
    (pairAdj.get(b.idx) ?? pairAdj.set(b.idx, new Set()).get(b.idx)!).add(a.idx);
    const key = a.idx < b.idx ? `${a.idx}:${b.idx}` : `${b.idx}:${a.idx}`;
    (linkParts.get(key) ?? linkParts.set(key, new Set()).get(key)!).add(part.ref);
  }
  const visitedPairs = new Set<number>();
  const channels: Array<{
    sections: string[];
    seriesParts: string[];
    pMm: number;
    nMm: number;
    deltaMm: number;
    pVias: number;
    nVias: number;
    asymmetric: boolean;
  }> = [];
  for (let i = 0; i < pairs.length; i++) {
    if (visitedPairs.has(i) || !pairAdj.has(i)) continue;
    const comp: number[] = [];
    const stack = [i];
    visitedPairs.add(i);
    while (stack.length) {
      const u = stack.pop()!;
      comp.push(u);
      for (const v of pairAdj.get(u) ?? []) {
        if (!visitedPairs.has(v)) {
          visitedPairs.add(v);
          stack.push(v);
        }
      }
    }
    if (comp.length < 2) continue;
    comp.sort((a, b) => a - b);
    let pMm = 0;
    let nMm = 0;
    let pVias = 0;
    let nVias = 0;
    const seriesSet = new Set<string>();
    for (const idx of comp) {
      const pr = pairs[idx]!;
      pMm += pr.positive.mm;
      nMm += pr.negative.mm;
      pVias += pr.positive.vias;
      nVias += pr.negative.vias;
      for (const nb of pairAdj.get(idx) ?? []) {
        const key = idx < nb ? `${idx}:${nb}` : `${nb}:${idx}`;
        for (const r of linkParts.get(key) ?? []) seriesSet.add(r);
      }
    }
    channels.push({
      sections: comp.map((idx) => `${pairs[idx]!.positive.net}/${pairs[idx]!.negative.net}`),
      seriesParts: [...seriesSet].sort(),
      pMm,
      nMm,
      deltaMm: Math.abs(pMm - nMm),
      pVias,
      nVias,
      asymmetric: pVias !== nVias,
    });
  }
  channels.sort((a, b) => Number(b.asymmetric) - Number(a.asymmetric) || b.deltaMm - a.deltaMm);
  pairs.sort((a, b) => Number(b.asymmetric) - Number(a.asymmetric) || b.deltaMm - a.deltaMm);

  // --- 2. Grounded decoupling capacitors (keyed by non-GND net, retaining their return net)
  interface CapEntry {
    ref: string;
    x: number;
    y: number;
    gndNets: Set<string>;
  }
  const capsByNet = new Map<string, CapEntry[]>();
  for (const p of parts) {
    if (!CAP_REF.test(p.ref)) continue;
    const val = capValue(p.value);
    if (val !== null && val > 22.5e-6) continue;
    const gndNets = new Set(p.pads.map((q) => q.net).filter((n) => !!n && isGndNet(n)));
    if (!gndNets.size) continue;
    for (const q of p.pads) {
      if (!q.net || isGndNet(q.net)) continue;
      let list = capsByNet.get(q.net);
      if (!list) capsByNet.set(q.net, (list = []));
      list.push({ ref: p.ref, x: q.x, y: q.y, gndNets });
    }
  }

  // --- 3. Identify rails & IC supply pins via pin semantics + circuit topology (no net-name regex)
  const declaredRails = new Set<string>(Object.keys(amps));
  for (const n of options.powerNets ?? []) declaredRails.add(n);
  if (comps) {
    for (const c of comps.values()) {
      if (/^#PWR/i.test(c.ref)) {
        for (const pin of c.pins.values()) {
          if (pin.net && !isGndNet(pin.net)) declaredRails.add(pin.net);
        }
      }
    }
  }

  const powerStageNets = new Set<string>();
  const activeIcNets = new Set<string>();
  for (const p of parts) {
    if (POWER_STAGE_REF.test(p.ref)) {
      for (const q of p.pads) if (q.net && !isGndNet(q.net)) powerStageNets.add(q.net);
    }
    if (isActiveIc(p.ref, p.pads.length, p.value)) {
      for (const q of p.pads) if (q.net && !isGndNet(q.net)) activeIcNets.add(q.net);
    }
  }
  // Pure-topology fallback rails: non-GND net linking a power-stage element + active IC + grounded cap.
  const topologyRails = new Set<string>();
  for (const net of powerStageNets) {
    if (activeIcNets.has(net) && capsByNet.has(net)) topologyRails.add(net);
  }

  const hasNetlistSemantics = !!comps && comps.size > 0;
  const hasPcbPinSemantics = pcbPinMeta.size > 0;
  const pinSemanticsSource: "netlist" | "pcb_pads" | "topology_only" | "unavailable" =
    hasNetlistSemantics
      ? "netlist"
      : hasPcbPinSemantics
        ? "pcb_pads"
        : topologyRails.size > 0 || declaredRails.size > 0
          ? "topology_only"
          : "unavailable";

  const rails = new Set<string>(
    pinSemanticsSource === "topology_only"
      ? [...declaredRails, ...topologyRails]
      : [...declaredRails],
  );
  const decoupling: Array<{
    pin: string;
    pinName: string;
    rail: string;
    kind: "bulk" | "supply";
    limitMm: number;
    nearest: { ref: string; mm: number } | null;
  }> = [];

  for (const p of parts) {
    const comp = comps?.get(p.ref);
    const pinCount = comp ? comp.pins.size : p.pads.length;
    if (!isActiveIc(p.ref, pinCount, comp?.value || p.value)) continue;

    // Collect this IC's own ground nets (including AGND/PGND/DGND/EP).
    const ownGnd = new Set<string>();
    for (const q of p.pads) {
      if (!q.net) continue;
      const netPin = comp?.pins.get(q.n);
      const meta = pcbPinMeta.get(`${p.ref}\u0000${q.n}`);
      const pinName = netPin?.name || meta?.pinfunction || "";
      if (isGndNet(q.net) || isGndPinName(pinName)) ownGnd.add(q.net);
    }

    for (const q of p.pads) {
      if (!q.net || q.net.startsWith("unconnected-") || isGndNet(q.net) || ownGnd.has(q.net)) continue;
      const netPin = comp?.pins.get(q.n);
      if (netPin && netPin.nodes <= 1) continue;
      const meta = pcbPinMeta.get(`${p.ref}\u0000${q.n}`);
      const pinType = netPin?.type || meta?.pintype || "";
      const pinName = netPin?.name || meta?.pinfunction || "";

      // Priority chain:
      // 1. Authoritative pintype (power_in / power_out)
      // 2. Canonical pinfunction classifier (handles passive pins on custom symbols)
      // 3. Explicit declaration (#PWR, railAmps, power netclasses) or pure-topology rail
      const isSupply =
        isSupplyPinType(pinType) ||
        isSupplyPinName(pinName) ||
        (pinSemanticsSource === "topology_only" &&
          (declaredRails.has(q.net) || topologyRails.has(q.net)));

      if (!isSupply) continue;
      rails.add(q.net);

      let nearest: { ref: string; mm: number } | null = null;
      for (const c of capsByNet.get(q.net) ?? []) {
        // Respect per-IC local ground when the IC has explicit local ground nets.
        if (ownGnd.size && ![...c.gndNets].some((g) => ownGnd.has(g) || isGndNet(g))) continue;
        const mm = Math.hypot(q.x - c.x, q.y - c.y);
        if (!nearest || mm < nearest.mm) nearest = { ref: c.ref, mm };
      }
      const bulk = isBulkSupplyPin(pinName);
      decoupling.push({
        pin: `${p.ref}.${q.n}`,
        pinName,
        rail: q.net,
        kind: bulk ? "bulk" : "supply",
        limitMm: bulk ? 8.0 : 5.0,
        nearest,
      });
    }
  }

  // Surface un-decoupled supply pins first, then worst distance-to-limit ratio.
  decoupling.sort((a, b) => {
    const ra = a.nearest ? a.nearest.mm / a.limitMm : Infinity;
    const rb = b.nearest ? b.nearest.mm / b.limitMm : Infinity;
    return rb - ra;
  });

  // --- 4. Power-rail sizing (declared-current IPC-2221 + signal-width supply detection)
  const allSegLens = board.segments.map((sg) => [sg.w, segLen(sg)] as [number, number]).sort((a, b) => a[0] - b[0]);
  const totalBoardLen = allSegLens.reduce((t, [, l]) => t + l, 0);
  let accLen = 0;
  let medianTrackWidthMm = allSegLens[allSegLens.length - 1]?.[0] ?? 0;
  for (const [w, l] of allSegLens) {
    if ((accLen += l) >= totalBoardLen / 2) {
      medianTrackWidthMm = w;
      break;
    }
  }

  const fedByStage = new Map<string, Set<string>>();
  for (const p of board.pads) {
    if (p.net && (CONNECTOR_REF.test(p.ref) || /^L\d/i.test(p.ref))) {
      (fedByStage.get(p.net) ?? fedByStage.set(p.net, new Set()).get(p.net)!).add(p.ref);
    }
  }

  const power = [...rails]
    .sort()
    .map((net) => {
      const tracks = segsByNet.get(net) ?? [];
      const zones = board.zones.filter((z) => z.net === net).length;
      const current = Object.hasOwn(amps, net) ? amps[net] : undefined;
      const layers = [...new Set(tracks.map((s) => s.layer))].map((layer) => {
        const narrowest = tracks
          .filter((s) => s.layer === layer)
          .reduce((a, b) => (a.w < b.w ? a : b));
        const thickness = board.stackup.find((l) => l.name === layer)?.thickness;
        const widthMm =
          current && thickness && thickness > 0
            ? widthFor(current, 20, thickness, "ipc2221", layer !== "F.Cu" && layer !== "B.Cu")
            : null;
        return {
          layer,
          minWidthMm: narrowest.w,
          at: narrowest.a,
          thicknessMm: thickness ?? null,
          fullCurrentWidthMm: widthMm,
        };
      });

      // Signal-width supply screening when no current is declared and no pour carries the rail.
      let signalWidthWarning: string | null = null;
      if (current === undefined && zones === 0 && tracks.length && medianTrackWidthMm > 0) {
        const feeders = fedByStage.get(net);
        if (feeders?.size) {
          const totalL = tracks.reduce((t, sg) => t + segLen(sg), 0);
          const narrowL = tracks
            .filter((sg) => sg.w <= medianTrackWidthMm + 1e-6)
            .reduce((t, sg) => t + segLen(sg), 0);
          if (totalL >= 5 && narrowL / totalL >= 0.8) {
            const wmin = Math.min(...tracks.map((sg) => sg.w));
            const estAmps = ipc2221ExternalAmps(wmin, 0.035, 20);
            signalWidthWarning = `${Math.round((100 * narrowL) / totalL)}% of ${totalL.toFixed(1)} mm at <= ${medianTrackWidthMm} mm (min ${wmin} mm, ~${estAmps.toFixed(2)} A at 20 C rise, fed by ${[...feeders].sort().join(", ")})`;
          }
        }
      }

      return {
        net,
        amps: current ?? null,
        layers,
        zones,
        signalWidthWarning,
      };
    });

  const semanticsNote =
    pinSemanticsSource === "unavailable"
      ? "Schematic pin semantics unavailable (PCB-only); power-rail and decoupling screening incomplete."
      : pinSemanticsSource === "topology_only"
        ? "Schematic pin semantics unavailable (PCB-only topology fallback)."
        : `Pin semantics from ${pinSemanticsSource === "netlist" ? "schematic netlist" : "PCB pad metadata"}.`;

  return {
    scope:
      `${semanticsNote} Pairs include straight + arc lengths and end-to-end channels across 2-pin series passives. Decoupling uses per-IC local ground and bulk/core proximity limits (8/5 mm). Power sizing combines declared-current IPC-2221 estimates with signal-width supply screening.`,
    pinSemanticsSource,
    omittedArcs: 0,
    pairs,
    channels,
    power,
    decoupling,
  };
}
