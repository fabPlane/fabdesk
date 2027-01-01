import { z } from "zod/v4";

/** Usual KiCad copper-layer limit. Boards at or below this stay 1:1 with KiCad names. */
export const KICAD_COPPER_LAYER_LIMIT = 32;
/** Native high-layer-count ceiling for stackup, geometry, and manufacturing export. */
export const NATIVE_COPPER_LAYER_LIMIT = 160;

export const BOARD_STACKUP_PATH = "board.stackup.json";
export const BOARD_GEOMETRY_PATH = "board.geometry.json";
export const STACKUP_CONTRACT = "fabplane.board-stackup.v1" as const;
export const GEOMETRY_CONTRACT = "fabplane.board-geometry.v1" as const;

export const CopperRole = z.enum(["signal", "power", "ground"]);
export type CopperRole = z.infer<typeof CopperRole>;

export const StackupCopperLayer = z.object({
  index: z.number().int().min(0).max(NATIVE_COPPER_LAYER_LIMIT - 1),
  name: z.string().min(1).max(80),
  role: CopperRole,
  thicknessUm: z.number().positive().max(400),
  kicadName: z.string().min(1).max(32).optional(),
});
export type StackupCopperLayer = z.infer<typeof StackupCopperLayer>;

export const StackupDielectric = z.object({
  afterCopper: z.number().int().min(0).max(NATIVE_COPPER_LAYER_LIMIT - 2),
  thicknessUm: z.number().positive().max(5000),
  material: z.string().min(1).max(80),
  er: z.number().positive().max(20).optional(),
});
export type StackupDielectric = z.infer<typeof StackupDielectric>;

export const StackupViaDef = z.object({
  id: z.string().min(1).max(80),
  from: z.number().int().min(0).max(NATIVE_COPPER_LAYER_LIMIT - 1),
  to: z.number().int().min(0).max(NATIVE_COPPER_LAYER_LIMIT - 1),
  drillMm: z.number().positive().max(10),
  diameterMm: z.number().positive().max(20),
  plated: z.boolean(),
  kind: z.enum(["through", "blind", "buried", "micro"]),
});
export type StackupViaDef = z.infer<typeof StackupViaDef>;

export const BoardStackup = z.object({
  contract: z.literal(STACKUP_CONTRACT),
  version: z.literal(1),
  copper: z.array(StackupCopperLayer).min(1).max(NATIVE_COPPER_LAYER_LIMIT),
  dielectrics: z.array(StackupDielectric).max(NATIVE_COPPER_LAYER_LIMIT - 1),
  vias: z.array(StackupViaDef).max(10_000),
});
export type BoardStackup = z.infer<typeof BoardStackup>;

const PointMm = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
});

export const GeometryTrace = z.object({
  id: z.string().min(1).max(80),
  copper: z.number().int().min(0).max(NATIVE_COPPER_LAYER_LIMIT - 1),
  net: z.string().min(1).max(80),
  widthMm: z.number().positive().max(50),
  points: z.array(PointMm).min(2).max(20_000),
});
export type GeometryTrace = z.infer<typeof GeometryTrace>;

export const GeometryVia = z.object({
  id: z.string().min(1).max(80),
  net: z.string().min(1).max(80),
  x: z.number().finite(),
  y: z.number().finite(),
  from: z.number().int().min(0).max(NATIVE_COPPER_LAYER_LIMIT - 1),
  to: z.number().int().min(0).max(NATIVE_COPPER_LAYER_LIMIT - 1),
  drillMm: z.number().positive().max(10),
  diameterMm: z.number().positive().max(20),
  plated: z.boolean(),
});
export type GeometryVia = z.infer<typeof GeometryVia>;

export const GeometryPad = z.object({
  id: z.string().min(1).max(80),
  copper: z.number().int().min(0).max(NATIVE_COPPER_LAYER_LIMIT - 1),
  net: z.string().min(1).max(80),
  x: z.number().finite(),
  y: z.number().finite(),
  widthMm: z.number().positive().max(50),
  heightMm: z.number().positive().max(50),
});
export type GeometryPad = z.infer<typeof GeometryPad>;

export const GeometryPolygon = z.object({
  id: z.string().min(1).max(80),
  copper: z.number().int().min(0).max(NATIVE_COPPER_LAYER_LIMIT - 1),
  net: z.string().min(1).max(80),
  points: z.array(PointMm).min(3).max(20_000),
});
export type GeometryPolygon = z.infer<typeof GeometryPolygon>;

export const BoardGeometry = z.object({
  contract: z.literal(GEOMETRY_CONTRACT),
  version: z.literal(1),
  widthMm: z.number().positive().max(2000),
  heightMm: z.number().positive().max(2000),
  traces: z.array(GeometryTrace).max(50_000),
  vias: z.array(GeometryVia).max(50_000),
  pads: z.array(GeometryPad).max(50_000),
  polygons: z.array(GeometryPolygon).max(5_000),
});
export type BoardGeometry = z.infer<typeof BoardGeometry>;

export const CoilKind = z.enum(["coil", "transformer"]);
export type CoilKind = z.infer<typeof CoilKind>;

export const CoilSpec = z.object({
  kind: CoilKind,
  centerXMm: z.number().finite(),
  centerYMm: z.number().finite(),
  innerRadiusMm: z.number().positive().max(500),
  turns: z.number().positive().max(500),
  widthMm: z.number().positive().max(20),
  spacingMm: z.number().nonnegative().max(20),
  copper: z.array(z.number().int().min(0).max(NATIVE_COPPER_LAYER_LIMIT - 1)).min(1).max(NATIVE_COPPER_LAYER_LIMIT),
  net: z.string().min(1).max(80),
  secondaryNet: z.string().min(1).max(80).optional(),
});
export type CoilSpec = z.infer<typeof CoilSpec>;

export type StackupIssue = {
  code:
    | "index"
    | "via_span"
    | "via_ring"
    | "clearance"
    | "reference_plane"
    | "connectivity"
    | "kicad_limit";
  severity: "error" | "warning";
  message: string;
  copper?: number;
  via?: string;
};

export type KicadCompatibilityReport = {
  copperCount: number;
  kicadCompatible: boolean;
  kicadLayerLimit: number;
  projected: { index: number; name: string; kicadName: string }[];
  omitted: { index: number; name: string; role: CopperRole }[];
  summary: string;
};

export type LayerGroup = { role: CopperRole | "all"; layers: StackupCopperLayer[] };

export type LayerViewFilter = {
  hidden: ReadonlySet<number>;
  isolated: number | null;
  group: CopperRole | "all";
};

const ROLE_CYCLE: CopperRole[] = ["signal", "ground", "signal", "power"];

function viaKind(from: number, to: number, last: number): StackupViaDef["kind"] {
  if (from === 0 && to === last) return "through";
  if (to - from === 1) return "micro";
  if (from === 0 || to === last) return "blind";
  return "buried";
}

/** KiCad copper name for a 1-based inner index, or F.Cu / B.Cu at the extremes. */
export function kicadCopperName(index: number, copperCount: number): string | undefined {
  if (copperCount < 1 || index < 0 || index >= copperCount) return undefined;
  if (index === 0) return "F.Cu";
  if (index === copperCount - 1) return "B.Cu";
  if (copperCount <= KICAD_COPPER_LAYER_LIMIT) return `In${index}.Cu`;
  if (index <= KICAD_COPPER_LAYER_LIMIT - 2) return `In${index}.Cu`;
  return undefined;
}

export function nativeCopperName(index: number, copperCount: number): string {
  return kicadCopperName(index, copperCount) ?? `In${index}.Cu`;
}

export function emptyGeometry(widthMm: number, heightMm: number): BoardGeometry {
  return {
    contract: GEOMETRY_CONTRACT,
    version: 1,
    widthMm,
    heightMm,
    traces: [],
    vias: [],
    pads: [],
    polygons: [],
  };
}

export function defaultStackup(copperCount: number, opts?: { throughVia?: boolean }): BoardStackup {
  const n = Math.min(Math.max(Math.trunc(copperCount), 1), NATIVE_COPPER_LAYER_LIMIT);
  const last = n - 1;
  const copper: StackupCopperLayer[] = [];
  const dielectrics: StackupDielectric[] = [];
  for (let i = 0; i < n; i++) {
    const role: CopperRole = i === 0 || i === last ? "signal" : ROLE_CYCLE[i % ROLE_CYCLE.length]!;
    const kicadName = kicadCopperName(i, n);
    copper.push({
      index: i,
      name: nativeCopperName(i, n),
      role,
      thicknessUm: 35,
      ...(kicadName ? { kicadName } : {}),
    });
    if (i < last) {
      dielectrics.push({
        afterCopper: i,
        thicknessUm: n > 32 ? 60 : 100,
        material: "FR-4",
        er: 4.5,
      });
    }
  }
  const vias: StackupViaDef[] =
    opts?.throughVia === false || n < 2
      ? []
      : [
          {
            id: "VTH",
            from: 0,
            to: last,
            drillMm: 0.3,
            diameterMm: 0.5,
            plated: true,
            kind: "through",
          },
        ];
  return { contract: STACKUP_CONTRACT, version: 1, copper, dielectrics, vias };
}

export function kicadCompatibility(stackup: BoardStackup): KicadCompatibilityReport {
  const n = stackup.copper.length;
  const projected: KicadCompatibilityReport["projected"] = [];
  const omitted: KicadCompatibilityReport["omitted"] = [];
  for (const layer of stackup.copper) {
    const kicadName = layer.kicadName ?? kicadCopperName(layer.index, n);
    if (kicadName) projected.push({ index: layer.index, name: layer.name, kicadName });
    else omitted.push({ index: layer.index, name: layer.name, role: layer.role });
  }
  const kicadCompatible = n <= KICAD_COPPER_LAYER_LIMIT && omitted.length === 0;
  const summary = kicadCompatible
    ? `${n} copper layer${n === 1 ? "" : "s"} map 1:1 to KiCad.`
    : `${n} copper layers; KiCad can represent ${projected.length} (F.Cu, In1.Cu–In${KICAD_COPPER_LAYER_LIMIT - 2}.Cu, B.Cu). ${omitted.length} native layer${omitted.length === 1 ? "" : "s"} would be dropped by a KiCad export and are kept in ${BOARD_STACKUP_PATH}.`;
  return {
    copperCount: n,
    kicadCompatible,
    kicadLayerLimit: KICAD_COPPER_LAYER_LIMIT,
    projected,
    omitted,
    summary,
  };
}

export function validateStackup(
  stackup: BoardStackup,
  geometry?: BoardGeometry,
): { ok: boolean; issues: StackupIssue[] } {
  const issues: StackupIssue[] = [];
  const n = stackup.copper.length;
  const byIndex = new Map<number, StackupCopperLayer>();
  for (const [i, layer] of stackup.copper.entries()) {
    if (layer.index !== i) {
      issues.push({
        code: "index",
        severity: "error",
        message: `Copper layer at position ${i} has index ${layer.index}; indices must be 0..${n - 1} in order.`,
        copper: layer.index,
      });
    }
    if (byIndex.has(layer.index)) {
      issues.push({
        code: "index",
        severity: "error",
        message: `Duplicate copper index ${layer.index}.`,
        copper: layer.index,
      });
    }
    byIndex.set(layer.index, layer);
  }
  if (n > 0 && (stackup.copper[0]?.index !== 0 || stackup.copper[n - 1]?.index !== n - 1)) {
    issues.push({
      code: "index",
      severity: "error",
      message: `Copper indices must run 0 through ${n - 1} without gaps.`,
    });
  }

  const dielectricAfter = new Set(stackup.dielectrics.map((d) => d.afterCopper));
  for (let i = 0; i < n - 1; i++) {
    if (!dielectricAfter.has(i)) {
      issues.push({
        code: "clearance",
        severity: "error",
        message: `Missing dielectric after copper ${i} (${stackup.copper[i]?.name ?? i}).`,
        copper: i,
      });
    }
  }
  for (const dielectric of stackup.dielectrics) {
    if (dielectric.afterCopper >= n - 1) {
      issues.push({
        code: "clearance",
        severity: "error",
        message: `Dielectric afterCopper ${dielectric.afterCopper} is outside the stack.`,
        copper: dielectric.afterCopper,
      });
    }
    if (dielectric.thicknessUm < 20) {
      issues.push({
        code: "clearance",
        severity: "error",
        message: `Dielectric after copper ${dielectric.afterCopper} is ${dielectric.thicknessUm} µm; minimum is 20 µm.`,
        copper: dielectric.afterCopper,
      });
    }
  }

  for (const via of stackup.vias) {
    if (via.from >= via.to) {
      issues.push({
        code: "via_span",
        severity: "error",
        message: `Via ${via.id} span ${via.from}→${via.to} is not increasing.`,
        via: via.id,
      });
    }
    if (via.from >= n || via.to >= n) {
      issues.push({
        code: "via_span",
        severity: "error",
        message: `Via ${via.id} references copper outside 0..${n - 1}.`,
        via: via.id,
      });
    }
    const ring = (via.diameterMm - via.drillMm) / 2;
    if (ring < 0.05) {
      issues.push({
        code: "via_ring",
        severity: "error",
        message: `Via ${via.id} annular ring is ${ring.toFixed(3)} mm; minimum is 0.05 mm.`,
        via: via.id,
      });
    }
    const expected = viaKind(via.from, via.to, n - 1);
    if (via.kind === "micro" && via.to - via.from !== 1) {
      issues.push({
        code: "via_span",
        severity: "error",
        message: `Microvia ${via.id} must connect adjacent layers (got ${via.from}→${via.to}).`,
        via: via.id,
      });
    } else if (via.kind === "through" && (via.from !== 0 || via.to !== n - 1) && n > 1) {
      issues.push({
        code: "via_span",
        severity: "warning",
        message: `Via ${via.id} is marked through but spans ${via.from}→${via.to} on a ${n}-layer stack (expected 0→${n - 1}).`,
        via: via.id,
      });
    } else if (via.kind !== "micro" && via.kind !== expected && expected !== "micro") {
      issues.push({
        code: "via_span",
        severity: "warning",
        message: `Via ${via.id} kind ${via.kind} looks like a ${expected} span.`,
        via: via.id,
      });
    }
  }

  const planes = stackup.copper.filter((l) => l.role === "ground" || l.role === "power");
  if (n >= 4 && planes.length === 0) {
    issues.push({
      code: "reference_plane",
      severity: "error",
      message: "Boards with 4 or more copper layers need at least one ground or power plane.",
    });
  }
  for (const layer of stackup.copper) {
    if (layer.role !== "signal") continue;
    const below = stackup.copper[layer.index - 1];
    const above = stackup.copper[layer.index + 1];
    const nearPlane =
      below?.role === "ground" ||
      below?.role === "power" ||
      above?.role === "ground" ||
      above?.role === "power";
    if (!nearPlane && n >= 4) {
      issues.push({
        code: "reference_plane",
        severity: "warning",
        message: `Signal ${layer.name} has no adjacent reference plane.`,
        copper: layer.index,
      });
    }
  }

  if (n > KICAD_COPPER_LAYER_LIMIT) {
    issues.push({
      code: "kicad_limit",
      severity: "warning",
      message: kicadCompatibility(stackup).summary,
    });
  }

  if (geometry) {
    for (const via of geometry.vias) {
      if (via.from >= n || via.to >= n || via.from >= via.to) {
        issues.push({
          code: "via_span",
          severity: "error",
          message: `Geometry via ${via.id} span ${via.from}→${via.to} is invalid on a ${n}-layer stack.`,
          via: via.id,
        });
      }
    }
    for (const trace of geometry.traces) {
      if (trace.copper >= n) {
        issues.push({
          code: "index",
          severity: "error",
          message: `Trace ${trace.id} is on copper ${trace.copper}, outside 0..${n - 1}.`,
          copper: trace.copper,
        });
      }
    }
    const nodes = new Map<string, Set<string>>();
    const add = (net: string, node: string) => {
      const set = nodes.get(net) ?? new Set<string>();
      set.add(node);
      nodes.set(net, set);
    };
    const parent = new Map<string, string>();
    const find = (id: string): string => {
      const p = parent.get(id);
      if (!p || p === id) {
        parent.set(id, id);
        return id;
      }
      const root = find(p);
      parent.set(id, root);
      return root;
    };
    const union = (a: string, b: string) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(ra, rb);
    };
    for (const pad of geometry.pads) add(pad.net, `pad:${pad.id}`);
    for (const trace of geometry.traces) {
      add(trace.net, `trace:${trace.id}`);
      if (geometry.pads.some((pad) => pad.net === trace.net && pad.copper === trace.copper)) {
        for (const pad of geometry.pads) {
          if (pad.net === trace.net && pad.copper === trace.copper) union(`pad:${pad.id}`, `trace:${trace.id}`);
        }
      }
    }
    for (const via of geometry.vias) {
      add(via.net, `via:${via.id}`);
      for (const trace of geometry.traces) {
        if (trace.net !== via.net) continue;
        if (trace.copper === via.from || trace.copper === via.to) union(`via:${via.id}`, `trace:${trace.id}`);
      }
      for (const pad of geometry.pads) {
        if (pad.net !== via.net) continue;
        if (pad.copper === via.from || pad.copper === via.to) union(`via:${via.id}`, `pad:${pad.id}`);
      }
    }
    for (const [net, set] of nodes) {
      const roots = new Set([...set].map(find));
      if (roots.size > 1 && set.size > 1) {
        issues.push({
          code: "connectivity",
          severity: "warning",
          message: `Net ${net} has ${roots.size} disconnected copper islands.`,
        });
      }
    }
  }

  return { ok: !issues.some((issue) => issue.severity === "error"), issues };
}

function spiralPoints(
  cx: number,
  cy: number,
  innerRadius: number,
  pitch: number,
  turns: number,
  reverse: boolean,
): { x: number; y: number }[] {
  const steps = Math.max(16, Math.round(turns * 32));
  const points: { x: number; y: number }[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = reverse ? 1 - i / steps : i / steps;
    const theta = t * turns * Math.PI * 2;
    const r = innerRadius + (pitch * theta) / (Math.PI * 2);
    points.push({ x: cx + r * Math.cos(theta), y: cy + r * Math.sin(theta) });
  }
  return points;
}

export function parseCoilRequest(
  request: string,
  stackup: BoardStackup,
): Omit<CoilSpec, "centerXMm" | "centerYMm" | "innerRadiusMm"> & {
  centerXMm?: number;
  centerYMm?: number;
  innerRadiusMm?: number;
} {
  const text = request.toLowerCase();
  const turns = Number(/(\d+(?:\.\d+)?)\s*-?\s*turns?/.exec(text)?.[1] ?? 6);
  const widthMm = Number(/(\d+(?:\.\d+)?)\s*mm\s*(?:trace|track|width)/.exec(text)?.[1] ?? 0.2);
  const spacingMm = Number(/(\d+(?:\.\d+)?)\s*mm\s*spac/.exec(text)?.[1] ?? widthMm);
  const layerCount = Number(/(\d+)\s*-?\s*layers?/.exec(text)?.[1]);
  const last = Math.max(0, stackup.copper.length - 1);
  const count = Number.isFinite(layerCount)
    ? Math.min(Math.max(Math.trunc(layerCount), 1), stackup.copper.length)
    : Math.min(4, stackup.copper.length);
  const copper = Array.from({ length: count }, (_, i) => Math.min(i, last));
  const kind: CoilKind = /transform/.test(text) ? "transformer" : "coil";
  return {
    kind,
    turns,
    widthMm,
    spacingMm,
    copper,
    net: kind === "transformer" ? "PRI" : "COIL",
    ...(kind === "transformer" ? { secondaryNet: "SEC" } : {}),
  };
}

export function generateCoil(spec: CoilSpec, geometry: BoardGeometry): BoardGeometry {
  const pitch = spec.widthMm + spec.spacingMm;
  const traces: GeometryTrace[] = [...geometry.traces];
  const vias: GeometryVia[] = [...geometry.vias];
  const pads: GeometryPad[] = [...geometry.pads];
  const stamp = `coil-${spec.kind}-${spec.copper.join("_")}`;
  const split = Math.max(1, Math.floor(spec.copper.length / 2));
  const windings =
    spec.kind === "transformer"
      ? [
          { copper: spec.copper.slice(0, split), net: spec.net, reverseStart: false },
          {
            copper: spec.copper.slice(split),
            net: spec.secondaryNet ?? `${spec.net}_SEC`,
            reverseStart: true,
          },
        ]
      : [{ copper: spec.copper, net: spec.net, reverseStart: false }];

  for (const winding of windings) {
    if (winding.copper.length === 0) continue;
    let prevEnd: { x: number; y: number } | undefined;
    for (const [i, copper] of winding.copper.entries()) {
      const reverse = winding.reverseStart ? i % 2 === 0 : i % 2 === 1;
      const points = spiralPoints(
        spec.centerXMm,
        spec.centerYMm,
        spec.innerRadiusMm,
        pitch,
        spec.turns,
        reverse,
      );
      const start = points[0]!;
      const end = points[points.length - 1]!;
      traces.push({
        id: `${stamp}-${winding.net}-L${copper}`,
        copper,
        net: winding.net,
        widthMm: spec.widthMm,
        points,
      });
      if (i === 0) {
        pads.push({
          id: `${stamp}-${winding.net}-A`,
          copper,
          net: winding.net,
          x: start.x,
          y: start.y,
          widthMm: spec.widthMm * 3,
          heightMm: spec.widthMm * 3,
        });
      }
      if (i === winding.copper.length - 1) {
        pads.push({
          id: `${stamp}-${winding.net}-B`,
          copper,
          net: winding.net,
          x: end.x,
          y: end.y,
          widthMm: spec.widthMm * 3,
          heightMm: spec.widthMm * 3,
        });
      }
      if (prevEnd && i > 0) {
        const prevCopper = winding.copper[i - 1]!;
        const join = prevEnd;
        vias.push({
          id: `${stamp}-${winding.net}-V${prevCopper}-${copper}`,
          net: winding.net,
          x: join.x,
          y: join.y,
          from: Math.min(prevCopper, copper),
          to: Math.max(prevCopper, copper),
          drillMm: Math.max(0.15, spec.widthMm),
          diameterMm: Math.max(0.3, spec.widthMm * 2),
          plated: true,
        });
      }
      prevEnd = end;
    }
  }

  return {
    ...geometry,
    traces,
    vias,
    pads,
  };
}

function gerberCoord(mm: number): string {
  return Math.round(mm * 1e6).toString();
}

function gerberLayer(
  name: string,
  traces: GeometryTrace[],
  pads: GeometryPad[],
  polygons: GeometryPolygon[],
  vias: GeometryVia[],
  copper: number,
): string {
  const lines = [
    `G04 fabPlane ${name}*`,
    "%FSLAX46Y46*%",
    "%MOMM*%",
    "%LPD*%",
    "%TA.AperFunction,Conductor*%",
  ];
  const apertures = new Map<string, number>();
  const aperture = (kind: "C" | "R", a: number, b?: number): number => {
    const key = b === undefined ? `${kind}${a}` : `${kind}${a}x${b}`;
    const existing = apertures.get(key);
    if (existing) return existing;
    const id = 10 + apertures.size;
    apertures.set(key, id);
    if (kind === "C") lines.push(`%ADD${id}C,${a.toFixed(4)}*%`);
    else lines.push(`%ADD${id}R,${a.toFixed(4)}X${(b ?? a).toFixed(4)}*%`);
    return id;
  };
  for (const trace of traces) {
    if (trace.copper !== copper) continue;
    const d = aperture("C", trace.widthMm);
    lines.push(`D${d}*`);
    const first = trace.points[0]!;
    lines.push(`X${gerberCoord(first.x)}Y${gerberCoord(first.y)}D02*`);
    for (const point of trace.points.slice(1)) {
      lines.push(`X${gerberCoord(point.x)}Y${gerberCoord(point.y)}D01*`);
    }
  }
  for (const pad of pads) {
    if (pad.copper !== copper) continue;
    const d = aperture("R", pad.widthMm, pad.heightMm);
    lines.push(`D${d}*`);
    lines.push(`X${gerberCoord(pad.x)}Y${gerberCoord(pad.y)}D03*`);
  }
  for (const via of vias) {
    if (copper < via.from || copper > via.to) continue;
    const d = aperture("C", via.diameterMm);
    lines.push(`D${d}*`);
    lines.push(`X${gerberCoord(via.x)}Y${gerberCoord(via.y)}D03*`);
  }
  for (const polygon of polygons) {
    if (polygon.copper !== copper) continue;
    lines.push("G36*");
    const first = polygon.points[0]!;
    lines.push(`X${gerberCoord(first.x)}Y${gerberCoord(first.y)}D02*`);
    for (const point of polygon.points.slice(1)) {
      lines.push(`X${gerberCoord(point.x)}Y${gerberCoord(point.y)}D01*`);
    }
    lines.push(`X${gerberCoord(first.x)}Y${gerberCoord(first.y)}D01*`);
    lines.push("G37*");
  }
  lines.push("M02*");
  return lines.join("\n") + "\n";
}

function drillFileName(via: GeometryVia, lastCopper: number): string {
  if (!via.plated) return "board-NPTH.drl";
  if (via.from === 0 && via.to === lastCopper) return "board-PTH.drl";
  return `board-PTH-L${via.from}-L${via.to}.drl`;
}

function excellon(vias: GeometryVia[]): string {
  const tools = new Map<string, { id: number; drill: number; plated: boolean }>();
  for (const via of vias) {
    const key = `${via.plated ? "P" : "N"}:${via.drillMm.toFixed(4)}`;
    if (!tools.has(key)) tools.set(key, { id: tools.size + 1, drill: via.drillMm, plated: via.plated });
  }
  const lines = ["M48", "METRIC,TZ"];
  for (const tool of tools.values()) {
    lines.push(`T${String(tool.id).padStart(2, "0")}C${tool.drill.toFixed(3)}`);
  }
  lines.push("%", "G90", "G05");
  for (const [key, tool] of tools) {
    lines.push(`T${String(tool.id).padStart(2, "0")}`);
    for (const via of vias) {
      const viaKey = `${via.plated ? "P" : "N"}:${via.drillMm.toFixed(4)}`;
      if (viaKey !== key) continue;
      lines.push(`X${via.x.toFixed(3)}Y${via.y.toFixed(3)}`);
    }
  }
  lines.push("M30");
  return lines.join("\n") + "\n";
}

export function geometryHasContent(geometry: BoardGeometry): boolean {
  return (
    geometry.traces.length > 0 ||
    geometry.vias.length > 0 ||
    geometry.pads.length > 0 ||
    geometry.polygons.length > 0
  );
}

export type NativeCamFile = { name: string; contents: string; role: "copper" | "drill" | "report" };

export function generateNativeCam(
  stackup: BoardStackup,
  geometry: BoardGeometry,
): { files: NativeCamFile[]; report: KicadCompatibilityReport } {
  const report = kicadCompatibility(stackup);
  const files: NativeCamFile[] = [];
  for (const layer of stackup.copper) {
    const fileName = `board-${layer.name.replace(/\./g, "_")}.gbr`;
    files.push({
      name: fileName,
      role: "copper",
      contents: gerberLayer(layer.name, geometry.traces, geometry.pads, geometry.polygons, geometry.vias, layer.index),
    });
  }
  const lastCopper = Math.max(0, stackup.copper.length - 1);
  const drills = new Map<string, GeometryVia[]>();
  for (const via of geometry.vias) {
    const name = drillFileName(via, lastCopper);
    const group = drills.get(name) ?? [];
    group.push(via);
    drills.set(name, group);
  }
  for (const [name, vias] of drills) {
    files.push({ name, role: "drill", contents: excellon(vias) });
  }
  files.push({
    name: "kicad-compatibility.json",
    role: "report",
    contents: JSON.stringify(report, null, 2) + "\n",
  });
  return { files, report };
}

export function groupCopperLayers(stackup: BoardStackup): LayerGroup[] {
  const groups: LayerGroup[] = [
    { role: "all", layers: stackup.copper },
    { role: "signal", layers: stackup.copper.filter((l) => l.role === "signal") },
    { role: "power", layers: stackup.copper.filter((l) => l.role === "power") },
    { role: "ground", layers: stackup.copper.filter((l) => l.role === "ground") },
  ];
  return groups;
}

export function visibleCopper(stackup: BoardStackup, filter: LayerViewFilter): StackupCopperLayer[] {
  return stackup.copper.filter((layer) => {
    if (filter.isolated !== null) return layer.index === filter.isolated;
    if (filter.hidden.has(layer.index)) return false;
    if (filter.group !== "all" && layer.role !== filter.group) return false;
    return true;
  });
}

const ROLE_COLOR: Record<CopperRole, string> = {
  signal: "#c9a227",
  power: "#c45c26",
  ground: "#2f6fed",
};

export function stackupCrossSectionSvg(stackup: BoardStackup, filter: LayerViewFilter, width = 640, height = 360): string {
  const visible = visibleCopper(stackup, filter);
  const shown = new Set(visible.map((l) => l.index));
  const bands: { label: string; color: string; um: number; copper?: StackupCopperLayer }[] = [];
  for (let i = 0; i < stackup.copper.length; i++) {
    const layer = stackup.copper[i]!;
    if (shown.has(layer.index)) {
      bands.push({
        label: `${layer.name} · ${layer.role} · ${layer.thicknessUm} µm`,
        color: ROLE_COLOR[layer.role],
        um: layer.thicknessUm,
        copper: layer,
      });
    }
    const dielectric = stackup.dielectrics.find((d) => d.afterCopper === i);
    if (dielectric && (shown.has(i) || shown.has(i + 1))) {
      bands.push({
        label: `${dielectric.material} ${dielectric.thicknessUm} µm`,
        color: "#1f3d32",
        um: dielectric.thicknessUm,
      });
    }
  }
  const total = bands.reduce((sum, band) => sum + band.um, 0) || 1;
  const pad = 24;
  const caption = 18;
  const innerW = width - pad * 2;
  const innerH = height - pad * 2 - caption;
  const first = visible[0];
  const last = visible[visible.length - 1];
  const groupLabel = filter.group === "all" ? "copper" : filter.group;
  const title = first && last
    ? `${visible.length} ${groupLabel} layers · ${first.name} to ${last.name}`
    : `Stackup cross-section (${groupLabel})`;
  let y = pad;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXml(title)}">`,
    `<title>${escapeXml(title)}</title>`,
    `<rect width="${width}" height="${height}" fill="#101817"/>`,
  ];
  for (const band of bands) {
    const h = (band.um / total) * innerH;
    parts.push(`<rect x="${pad}" y="${y.toFixed(2)}" width="${innerW}" height="${Math.max(h, 0.4).toFixed(2)}" fill="${band.color}"/>`);
    const named = band.copper && (band.copper === first || band.copper === last || h >= 10);
    if (named && band.copper) {
      parts.push(
        `<text x="${pad + 8}" y="${(y + Math.max(h, 10) / 2 + 4).toFixed(2)}" fill="#f4f1ea" font-size="11" font-family="ui-sans-serif,system-ui">${escapeXml(band.copper.name)}</text>`,
      );
    }
    y += h;
  }
  parts.push(
    `<text x="${pad}" y="${height - 10}" fill="#c5d0cb" font-size="12" font-family="ui-sans-serif,system-ui">${escapeXml(title)}</text>`,
  );
  parts.push("</svg>");
  return parts.join("");
}

export function stackupIsometricSvg(stackup: BoardStackup, filter: LayerViewFilter, width = 640, height = 420): string {
  const visible = visibleCopper(stackup, filter);
  const pad = 40;
  const layerH = (height - pad * 2) / Math.max(visible.length, 1);
  const first = visible[0];
  const last = visible[visible.length - 1];
  const groupLabel = filter.group === "all" ? "copper" : filter.group;
  const title = first && last
    ? `${visible.length} ${groupLabel} layers · ${first.name} to ${last.name}`
    : `Stackup 3D view (${groupLabel})`;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXml(title)}">`,
    `<title>${escapeXml(title)}</title>`,
    `<rect width="${width}" height="${height}" fill="#101817"/>`,
  ];
  visible.forEach((layer, i) => {
    const y = pad + i * layerH;
    const skew = 48;
    const x = pad + Math.max(0, visible.length - i) * Math.min(2, 80 / Math.max(visible.length, 1));
    const w = width - pad * 2 - 40;
    const color = ROLE_COLOR[layer.role];
    parts.push(
      `<polygon points="${x},${y + layerH} ${x + skew},${y} ${x + skew + w},${y} ${x + w},${y + layerH}" fill="${color}" fill-opacity="0.85" stroke="#0b1210" stroke-width="0.6"/>`,
    );
    if (i === 0 || i === visible.length - 1 || (layerH >= 8 && i % 8 === 0)) {
      parts.push(
        `<text x="${x + 8}" y="${(y + Math.max(layerH, 10) - 2).toFixed(1)}" fill="#f4f1ea" font-size="10" font-family="ui-sans-serif,system-ui">${escapeXml(layer.name)}</text>`,
      );
    }
  });
  parts.push("</svg>");
  return parts.join("");
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
