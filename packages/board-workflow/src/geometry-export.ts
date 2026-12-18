/** GeoJSON geometry in KiCad board coordinates, suitable for planar operations in Shapely. */
import clip from "polygon-clipping";
import { footprintProperties, readBoard } from "./board";
import { netResolver } from "./edit/copper-items";
import { placement } from "./release/parts";
import { atoms, kid, kids, num, parseSexpr, type SNode } from "./sexpr";
import type { Pt } from "./silk/geometry";
import { arcPoints, circleSteps, loops, shapesOn, toBoard, type Shape } from "./silk/shapes";

const tolerance = 0.002;
const point = (n: SNode | undefined): Pt => [num(n?.[1]), num(n?.[2])];
const id = (n: SNode) => String(kid(n, "uuid")?.[1] ?? kid(n, "tstamp")?.[1] ?? "");
type Props = {
  kind: string;
  layers: string[];
  uuid?: string;
  ref?: string;
  pad?: string;
  net?: string;
  widthMm?: number;
  plated?: boolean;
};
type Selection = {
  nets?: string[] | undefined;
  references?: string[] | undefined;
  pads?: string[] | undefined;
};

function rounded(center: Pt, w: number, h: number, r: number, angle: number) {
  if (!(w > 0 && h > 0 && r >= 0 && r <= Math.min(w, h) / 2)) throw Error("invalid dimensions");
  const corners: Pt[] = [
    [1, 1],
    [-1, 1],
    [-1, -1],
    [1, -1],
  ];
  const ring: Pt[] = [];
  const steps = r ? circleSteps(r, tolerance) / 4 : 0;
  for (const [index, [sx, sy]] of corners.entries()) {
    for (let i = 0; i <= steps; i++) {
      const a = ((index + i / (steps || 1)) * Math.PI) / 2;
      ring.push(
        toBoard(
          { x: center[0], y: center[1], rot: angle },
          sx * (w / 2 - r) + r * Math.cos(a),
          sy * (h / 2 - r) + r * Math.sin(a),
        ),
      );
    }
  }
  return ring;
}

function stroke(a: Pt, b: Pt, w: number) {
  const dx = b[0] - a[0],
    dy = b[1] - a[1];
  return rounded(
    [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
    Math.hypot(dx, dy) + w,
    w,
    w / 2,
    (-Math.atan2(dy, dx) * 180) / Math.PI,
  );
}

export function boardGeometry(text: string, selection: Selection = {}) {
  const root = parseSexpr(text);
  if (root[0] !== "kicad_pcb") throw Error("Expected a KiCad PCB");
  const stack = readBoard(root).copperLayers;
  const net = netResolver(root);
  const features: {
    type: "Feature";
    properties: Props;
    geometry: { type: "Polygon"; coordinates: Pt[][] };
  }[] = [];
  const warnings: { source: Props; reason: string }[] = [];
  const selected = (p: Props) =>
    !(selection.references || selection.nets || selection.pads) ||
    (p.net !== undefined && selection.nets?.includes(p.net)) ||
    (p.ref !== undefined && selection.references?.includes(p.ref)) ||
    (p.pad !== undefined && selection.pads?.includes(p.ref + "." + p.pad));
  function warn(source: Props, reason: string) {
    if (selected(source)) warnings.push({ source, reason });
  }
  function emit(properties: Props, build: () => Pt[][][]) {
    if (!selected(properties)) return;
    try {
      const polys = build();
      if (!polys.length) throw Error("empty polygon");
      for (const coordinates of polys)
        features.push({ type: "Feature", properties, geometry: { type: "Polygon", coordinates } });
    } catch (e) {
      warn(properties, e instanceof Error ? e.message : "invalid geometry");
    }
  }
  function expandLayers(raw: string[]) {
    if (!stack.length) return raw;
    const out: string[] = [];
    for (const layer of raw) {
      if (layer === "*.Cu") out.push(...stack);
      else if (layer === "F&B.Cu") out.push(...stack.filter((l) => l === "F.Cu" || l === "B.Cu"));
      else out.push(layer);
    }
    return [...new Set(out)];
  }
  function land(p: Props, center: Pt, w: number, h: number, r: number, angle = 0) {
    emit(p, () => clip.union([rounded(center, w, h, r, angle)]));
  }
  const edges: Shape[] = [];
  function graphics(node: SNode, layer: string, ref?: string) {
    const prefix = ref === undefined ? "gr_" : "fp_";
    const props: Props = {
      kind: layer === "Edge.Cuts" ? "outline" : "courtyard",
      layers: [layer],
      ...(ref !== undefined ? { ref, uuid: id(node) } : {}),
    };
    const drawings = node.filter(
      (n): n is SNode =>
        Array.isArray(n) && String(n[0]).startsWith(prefix) && kid(n, "layer")?.[1] === layer,
    );
    if (!drawings.length) return;
    const supported = drawings.filter(
      (n) =>
        /_(line|rect|arc|circle|poly)$/.test(String(n[0])) &&
        (!String(n[0]).endsWith("_arc") || kid(n, "mid")) &&
        !kid(kid(n, "pts") ?? [], "arc"),
    );
    if (supported.length !== drawings.length) warn(props, "unsupported outline primitive omitted");
    const shapes = shapesOn(supported, layer, prefix, tolerance);
    if (ref !== undefined) {
      const pose = placement(node);
      for (const shape of shapes) shape.pts = shape.pts.map(([x, y]) => toBoard(pose, x, y));
    }
    if (layer === "Edge.Cuts") edges.push(...shapes);
    else outline(props, shapes);
  }
  function outline(props: Props, shapes: Shape[]) {
    const rings = loops(shapes, 0.00001, () => warn(props, "open contour omitted"));
    if (rings.length) emit(props, () => clip.xor([rings[0]!], ...rings.slice(1).map((r) => [r])));
  }
  graphics(root, "Edge.Cuts");
  for (const fp of kids(root, "footprint")) {
    const ref = footprintProperties(fp).Reference ?? "";
    const pose = placement(fp);
    for (const layer of ["F.CrtYd", "B.CrtYd", "Edge.Cuts"]) graphics(fp, layer, ref);
    for (const pad of kids(fp, "pad")) {
      const at = kid(pad, "at"),
        angle = num(at?.[3]);
      const center = toBoard(pose, ...point(at));
      const raw = atoms(kid(pad, "layers")).filter((l) => l.endsWith(".Cu"));
      const layers = expandLayers(raw);
      const p: Props = {
        kind: "pad",
        ref,
        pad: String(pad[1]),
        uuid: id(pad),
        net: net(pad),
        layers,
      };
      const drill = kid(pad, "drill");
      if (drill) {
        const oval = drill[1] === "oval",
          w = num(drill[oval ? 2 : 1]),
          h = oval ? num(drill[3]) : w;
        land(
          { ...p, kind: "drill", plated: pad[2] !== "np_thru_hole", layers: stack },
          center,
          w,
          h,
          Math.min(w, h) / 2,
          angle,
        );
      }
      if (!layers.length || pad[2] === "np_thru_hole") continue;
      const [w, h] = point(kid(pad, "size"));
      const shape = String(pad[3]);
      if (
        kid(pad, "padstack") ||
        kid(pad, "chamfer") ||
        !["circle", "oval", "rect", "roundrect"].includes(shape)
      ) {
        warn(p, "unsupported pad shape or stack omitted: " + shape);
        continue;
      }
      if (kid(pad, "remove_unused_layers")?.[1] === "yes")
        warn(p, "nominal layers only, unused lands may be removed");
      const radius =
        shape === "rect"
          ? 0
          : shape === "roundrect"
            ? Math.min(w, h) * num(kid(pad, "roundrect_rratio")?.[1], 0.25)
            : Math.min(w, h) / 2;
      // KiCad stores the anchor at the drill and offsets the copper in the pad's own frame.
      const offset = point(kid(drill ?? [], "offset"));
      land(p, toBoard({ x: center[0], y: center[1], rot: angle }, ...offset), w, h, radius, angle);
    }
  }
  if (edges.length) outline({ kind: "outline", layers: ["Edge.Cuts"] }, edges);
  for (const kind of ["segment", "arc"]) {
    for (const item of kids(root, kind)) {
      const w = num(kid(item, "width")?.[1]);
      const p = {
        kind,
        uuid: id(item),
        net: net(item),
        layers: atoms(kid(item, "layer")),
        widthMm: w,
      };
      emit(p, () => {
        const a = point(kid(item, "start")),
          b = point(kid(item, "end"));
        if (kind === "arc" && !kid(item, "mid")) throw Error("missing arc midpoint");
        const path =
          kind === "arc" ? arcPoints(a, point(kid(item, "mid")), b, tolerance, 0.001) : [a, b];
        return clip.union(
          [stroke(path[0]!, path[1]!, w)],
          ...path.slice(2).map((v, i) => [stroke(path[i + 1]!, v, w)]),
        );
      });
    }
  }
  for (const via of kids(root, "via")) {
    const span = atoms(kid(via, "layers"));
    const [a, b] = span.map((l) => stack.indexOf(l)).sort((a, b) => a - b);
    const layers = a !== undefined && a >= 0 && b !== undefined ? stack.slice(a, b + 1) : span;
    const p = { kind: "via", uuid: id(via), net: net(via), layers };
    const center = point(kid(via, "at")),
      size = num(kid(via, "size")?.[1]),
      drill = num(kid(via, "drill")?.[1]);
    if (kid(via, "remove_unused_layers")?.[1] === "yes")
      warn(p, "nominal layers only, unused lands may be removed");
    if (kid(via, "padstack")) warn(p, "custom via stack omitted");
    else land(p, center, size, size, size / 2);
    land({ ...p, kind: "drill", plated: true }, center, drill, drill, drill / 2);
  }
  for (const zone of kids(root, "zone")) {
    const p = {
      kind: kid(zone, "keepout") ? "keepout" : "zoneBoundary",
      uuid: id(zone),
      net: net(zone),
      layers: expandLayers(atoms(kid(zone, "layers") ?? kid(zone, "layer"))),
    };
    function polygon(item: SNode) {
      const pts = kid(item, "pts") ?? [];
      if (kid(pts, "arc")) throw Error("curved zone boundary omitted");
      return kids(pts, "xy").map(point);
    }
    emit(p, () => clip.union(kids(zone, "polygon").map(polygon)));
    for (const fill of kids(zone, "filled_polygon")) {
      emit(
        {
          ...p,
          kind: "zoneFill",
          layers: kid(fill, "layer") ? atoms(kid(fill, "layer")) : p.layers,
        },
        () => clip.union([polygon(fill)]),
      );
    }
  }
  return {
    type: "FeatureCollection",
    units: "mm",
    axes: "KiCad board X right, Y down",
    copperLayers: stack,
    scope:
      "Nominal lands and tracks. Drills are separate. Saved zone fills may be stale. Excludes footprint zones, copper drawings and text. No refill or DRC. Curves are tessellated.",
    toleranceMm: tolerance,
    features,
    warnings,
  };
}
