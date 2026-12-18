/** Offline comparison of saved boards. No writes, daemon, routing or implicit winner. */
import { createHash } from "node:crypto";
import { footprintProperties, kid, kids, release } from "@fabdesk/board-workflow";
import { intentSchema, reviewIntent, type Intent } from "./intent";
import { pathInputs } from "./saved-board";

type Sample = ReturnType<typeof sample>;

function sample(bytes: Buffer, intent: Intent | undefined, full: boolean) {
  const text = bytes.toString("utf8");
  const { root, parsed, arcs } = pathInputs(text, undefined, true);
  const parts = new Map<string, string>();
  const locks = new Set<string>();
  const ambiguous = new Set<string>();
  const components = release.boardParts(root);
  for (const p of components) {
    if (!p.ref || parts.has(p.ref)) ambiguous.add(p.ref);
    parts.set(
      p.ref,
      JSON.stringify([p.lib, p.value, p.side, p.x, p.y, p.rot, p.flags.slice().sort()]),
    );
    if (parsed.footprints.get(p.ref)?.locked) locks.add(p.ref);
  }
  const terminals = new Map<string, string[]>();
  for (const p of parsed.pads) {
    const key = p.ref + "." + p.pad;
    const nets = terminals.get(key) ?? [];
    nets.push(p.net);
    terminals.set(key, nets);
  }
  const assignments = new Map(
    [...terminals].map(([id, nets]) => [id, JSON.stringify(nets.sort())]),
  );
  const copper = new Map<string, { mm: number; vias: number; minWidthMm: number | null }>();
  const net = (name: string) => {
    if (!copper.has(name)) copper.set(name, { mm: 0, vias: 0, minWidthMm: null });
    return copper.get(name)!;
  };
  for (const s of parsed.segments) {
    const n = net(s.net);
    n.mm += Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1]);
    n.minWidthMm = Math.min(n.minWidthMm ?? Infinity, s.w);
  }
  for (const v of parsed.vias) net(v.net).vias++;
  for (const n of copper.values()) n.mm = Number(n.mm.toFixed(6));

  const drill = release.screenDrills(text, intent?.drillProfile);
  const electrical = release.electricalScreen(root, intent?.railAmps);
  const footprints = kids(root, "footprint");
  const missingCourtyards = footprints
    .filter(
      (fp) =>
        !fp.some(
          (g) =>
            Array.isArray(g) &&
            String(g[0]).startsWith("fp_") &&
            /\.CrtYd$/.test(String(kid(g, "layer")?.[1])),
        ),
    )
    .map((fp) => footprintProperties(fp)["Reference"] ?? "");
  const review = intent ? reviewIntent(text, intent) : null;
  const summary = {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    layers: parsed.copperLayers,
    outlineBounds: parsed.outline,
    footprints: footprints.length,
    ambiguousRefs: [...ambiguous],
    unreferenced: footprints.length - components.length,
    missingCourtyards,
    vias: parsed.vias.length,
    straightMm: Number([...copper.values()].reduce((sum, n) => sum + n.mm, 0).toFixed(6)),
    arcNets: [...arcs],
    zoneNets: [...new Set(parsed.zones.map((z) => z.net))],
    drill,
    electrical: full
      ? electrical
      : {
          scope: electrical.scope,
          pairs: electrical.pairs.length,
          asymmetricPairs: electrical.pairs.filter((p) => p.asymmetric).length,
          worstSkew: electrical.pairs.reduce<(typeof electrical.pairs)[number] | null>(
            (worst, p) => (!worst || p.deltaMm > worst.deltaMm ? p : worst),
            null,
          ),
          supplyPads: electrical.decoupling.length,
          withoutCapCandidate: electrical.decoupling.filter((p) => !p.nearest).length,
          farthest: electrical.decoupling.find((p) => p.nearest) ?? null,
          power: electrical.power.filter((p) => p.amps !== null),
        },
    review,
    ...(full ? { copper: Object.fromEntries(copper) } : {}),
  };
  return { summary, parts, assignments, locks, copper };
}

function changes<T>(a: Map<string, T>, b: Map<string, T>) {
  return [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k)).sort();
}

function compare(base: Sample, next: Sample) {
  const components = changes(base.parts, next.parts);
  const nets = [...new Set([...base.copper.keys(), ...next.copper.keys()])].sort();
  return {
    components,
    lockedChanged: [...base.locks]
      .filter((ref) => !next.locks.has(ref) || base.parts.get(ref) !== next.parts.get(ref))
      .sort(),
    padAssignments: changes(base.assignments, next.assignments),
    straightMm: Number((next.summary.straightMm - base.summary.straightMm).toFixed(6)),
    vias: next.summary.vias - base.summary.vias,
    nets: nets.flatMap((net) => {
      const before = base.copper.get(net) ?? null;
      const after = next.copper.get(net) ?? null;
      return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ net, before, after }];
    }),
  };
}

export function boardExperiment(
  baseline: Buffer,
  targets: { file: string; bytes: Buffer }[],
  input?: unknown,
  full = false,
) {
  const intent = input === undefined ? undefined : intentSchema.parse(input);
  const base = sample(baseline, intent, full);
  return {
    scope:
      "Saved files only. Straight track totals omit arcs and zones. Component changes cover identity, pose and flags. Missing courtyards are a coverage warning. No DRC, connectivity, fit or thermal certification.",
    source: intent?.source ?? null,
    baseline: base.summary,
    candidates: targets.map(({ file, bytes }) => {
      const next = sample(bytes, intent, full);
      return { file, ...next.summary, delta: compare(base, next) };
    }),
  };
}
