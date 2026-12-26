// Repository script only, not an installed app feature.
// bun scripts/fabrication-drawing.ts --board FILE [--revision LABEL] > drawing.svg
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { assertKicadPcbText } from "../packages/board-diff/src/kicad-pcb";
import { readBoard } from "../packages/board-workflow/src/board";
import {
  atoms,
  kid,
  kids,
  parseSexpr,
  quotedAtom,
  type SNode,
} from "../packages/board-workflow/src/sexpr";

type Point = [number, number];
function one(parent: SNode | undefined, key: string) {
  const matches = parent && kids(parent, key);
  return matches?.length === 1 ? matches[0] : undefined;
}

function label(node?: SNode) {
  return typeof node?.[1] === "string" && node[1].trim() ? node[1] : "unknown";
}

// Restrict evidence to native nm resolution and a bounded range. Never snap endpoints.
function numeric(node: SNode, index: number) {
  const raw = node[index];
  if (
    typeof raw !== "string" ||
    quotedAtom(node, index) ||
    !/^[+-]?(?:\d+(?:\.\d{0,6})?|\.\d{1,6})$/.test(raw)
  )
    return undefined;
  const value = Number(raw);
  return Math.abs(value) <= 1e6 ? value : undefined;
}

function point(node?: SNode): Point | undefined {
  if (!node || node.length !== 3) return;
  const x = numeric(node, 1),
    y = numeric(node, 2);
  if (x !== undefined && y !== undefined) return [x, y];
}

function bounds() {
  let left = Infinity,
    right = -Infinity,
    top = Infinity,
    bottom = -Infinity;
  return {
    add([x, y]: Point, radius = 0) {
      left = Math.min(left, x - radius);
      right = Math.max(right, x + radius);
      top = Math.min(top, y - radius);
      bottom = Math.max(bottom, y + radius);
    },
    get box() {
      return Number.isFinite(left)
        ? { left, top, width: right - left, height: bottom - top }
        : undefined;
    },
  };
}

// numeric() admits only whole nanometres. Keep the circumcenter numerators
// exact even for shallow arcs far from the origin. Endpoints remain untouched.
function arcGeometry(a: Point, m: Point, b: Point) {
  const nm = (x: number) => BigInt(Math.round(x * 1e6));
  const ux = nm(m[0]) - nm(a[0]),
    uy = nm(m[1]) - nm(a[1]);
  const vx = nm(b[0]) - nm(a[0]),
    vy = nm(b[1]) - nm(a[1]);
  const det = ux * vy - uy * vx;
  if (!det) return; // Collinear or repeated points.
  const u2 = ux * ux + uy * uy,
    v2 = vx * vx + vy * vy;
  const den = 2n * det;
  const x = u2 * vy - v2 * uy,
    y = v2 * ux - u2 * vx;
  const mm = (n: bigint) => Number(n) / Number(den) / 1e6;
  const cx = a[0] + mm(x),
    cy = a[1] + mm(y);
  const r = Math.sqrt(Number(x * x + y * y) / Number(den * den)) / 1e6;
  if (!Number.isFinite(r) || r <= 0 || r > 1e6) return;

  // Positive orientation is clockwise in KiCad and SVG. An acute angle
  // at m lies on the major arc, an obtuse angle on the minor arc.
  const sweep = det > 0n ? 1 : 0;
  const large = u2 > ux * vx + uy * vy ? 1 : 0;
  // Cross(start radius, cardinal) and cross(cardinal, end radius)
  // in sweep order. The signed denominator already accounts for direction.
  const ex = vx * den - x,
    ey = vy * den - y;
  const inside = (from: bigint, to: bigint) =>
    large ? from >= 0n || to >= 0n : from >= 0n && to >= 0n;
  const extrema: Point[] = [];
  if (inside(y, ey)) extrema.push([cx + r, cy]);
  if (inside(-x, -ex)) extrema.push([cx, cy + r]);
  if (inside(-y, -ey)) extrema.push([cx - r, cy]);
  if (inside(x, ex)) extrema.push([cx, cy - r]);
  return { r, large, sweep, extrema };
}

function outline(root: SNode, view: ReturnType<typeof bounds>) {
  const extent = bounds();
  const shapes: string[] = [];
  const neighbors = new Map<string, Set<string>>();
  let incomplete = false;
  let circular = false;
  const issues = new Set<string>();
  function connect(a: Point, b: Point, kind = "line") {
    const adjacent = neighbors.get(String(a)) ?? new Set<string>();
    const key = `${b}:${kind}`;
    if (adjacent.has(key)) incomplete = true;
    adjacent.add(key);
    neighbors.set(String(a), adjacent);
  }
  function include(p: Point, r = 0) {
    extent.add(p, r);
    view.add(p, r);
  }
  // Unknown modifiers (e.g. corner treatments) can change the perimeter.
  const metadata = new Set([
    "layer",
    "width",
    "stroke",
    "fill",
    "locked",
    "uuid",
    "tstamp",
    "custom_property",
  ]);
  function draw(g: SNode): boolean {
    const fields =
      g[0] === "gr_arc"
        ? ["start", "mid", "end"]
        : g[0] === "gr_poly"
          ? ["pts"]
          : g[0] === "gr_circle"
            ? ["center", "end"]
            : ["start", "end"];
    for (const field of g.slice(1)) {
      if (field === "locked") continue;
      if (
        !Array.isArray(field) ||
        typeof field[0] !== "string" ||
        (!metadata.has(field[0]) && !fields.includes(field[0]))
      )
        return false;
    }
    const a = point(one(g, "start")),
      b = point(one(g, "end"));
    if (g[0] === "gr_line" && a && b && String(a) !== String(b)) {
      connect(a, b);
      connect(b, a);
      shapes.push(`<line x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}"/>`);
      include(a);
      include(b);
    } else if (g[0] === "gr_arc" && a && b) {
      const mid = point(one(g, "mid"));
      const arc = mid && arcGeometry(a, mid, b);
      if (!arc) return false;
      const { r, large, sweep, extrema } = arc;
      circular = true;
      // Distinguish a chord and complementary arcs sharing both endpoints.
      connect(a, b, `arc:${r}:${large}:${sweep}`);
      connect(b, a, `arc:${r}:${large}:${1 - sweep}`);
      shapes.push(`<path d="M${a} A${r} ${r} 0 ${large} ${sweep} ${b}"/>`);
      include(a);
      include(mid);
      include(b);
      for (const p of extrema) include(p);
    } else if (g[0] === "gr_rect" && a && b && a[0] !== b[0] && a[1] !== b[1]) {
      shapes.push(
        `<rect x="${Math.min(a[0], b[0])}" y="${Math.min(a[1], b[1])}" width="${Math.abs(a[0] - b[0])}" height="${Math.abs(a[1] - b[1])}"/>`,
      );
      include(a);
      include(b);
    } else if (g[0] === "gr_circle" && b) {
      const c = point(one(g, "center"));
      if (!c) return false;
      const r = Math.hypot(b[0] - c[0], b[1] - c[1]);
      if (!r) return false;
      circular = true;
      include(c, r);
      shapes.push(`<circle cx="${c[0]}" cy="${c[1]}" r="${r}"/>`);
    } else if (g[0] === "gr_poly") {
      const pts = one(g, "pts");
      if (!pts) return false;
      const vertices: Point[] = [];
      for (const p of pts.slice(1)) {
        const xy = Array.isArray(p) && p[0] === "xy" && point(p);
        if (!xy) return false;
        vertices.push(xy);
      }
      if (vertices.length < 3) return false;
      const [x, y] = vertices[0]!;
      const [u, v] = vertices[1]!;
      if (!vertices.some(([a, b]) => (a - x) * (v - y) !== (b - y) * (u - x))) return false;
      for (const p of vertices) include(p);
      shapes.push(`<polygon points="${vertices.join(" ")}"/>`);
    } else return false;
    return true;
  }
  function visit(n: SNode) {
    for (const g of n) {
      if (!Array.isArray(g)) continue;
      if (kids(g, "layer").some((l) => l[1] === "Edge.Cuts")) {
        if (n !== root || one(g, "layer")?.length !== 2 || !draw(g)) {
          incomplete = true;
          if (n !== root) issues.add("Unsupported nested Edge.Cuts");
          else if (g[0] === "gr_arc") issues.add("Invalid or unsupported gr_arc");
          else if (g[0] === "gr_curve") issues.add("Unsupported gr_curve");
        }
      }
      visit(g);
    }
  }
  visit(root);
  // Each connected component of a finite degree-two graph is a cycle.
  for (const adjacent of neighbors.values()) if (adjacent.size !== 2) incomplete = true;
  const box = extent.box;
  const dimensions =
    !incomplete && box?.width && box.height
      ? {
          ...box,
          prefix: circular ? "≈ " : "",
          w: +box.width.toFixed(6),
          h: +box.height.toFixed(6),
        }
      : undefined;
  return { shapes, dimensions, issues };
}

// Fit all geometry, including outlying holes. Leaders measure only Edge.Cuts.
// Use page units for the annotation gutters, ticks and text at every zoom.
function layout(
  box: ReturnType<typeof bounds>["box"],
  d: ReturnType<typeof outline>["dimensions"],
) {
  if (!box) return { transform: "translate(0 0)", leaders: "", scale: 1 };
  const scale = box.width || box.height ? Math.min(850 / box.width, 410 / box.height) : 1;
  const left = 525 - (box.width * scale) / 2;
  const top = 365 - (box.height * scale) / 2;
  const transform = `translate(${left} ${top}) scale(${scale}) translate(${-box.left} ${-box.top})`;
  if (!d) return { scale, transform, leaders: "" };
  const x = left + (d.left - box.left) * scale;
  const y = top + (d.top - box.top) * scale;
  const right = x + d.width * scale;
  const bottom = y + d.height * scale;
  const railY = top - 28;
  const railX = left - 28;
  const labelX = Math.min(890, Math.max(150, (x + right) / 2));
  const labelY = Math.min(485, Math.max(235, (y + bottom) / 2));
  const leaders = `<g id="dimensions" fill="#006c78" text-anchor="middle">
<g fill="none" stroke="#006c78" stroke-width="1.2">
<path d="M${x} ${y - 5} V${railY - 6} M${right} ${y - 5} V${railY - 6} M${x} ${railY} H${right}"/>
<path d="M${x - 5} ${y} H${railX - 6} M${x - 5} ${bottom} H${railX - 6} M${railX} ${y} V${bottom}"/>
</g>
<text x="${labelX}" y="${railY - 10}">${d.prefix}${d.w} mm</text>
<text transform="translate(${railX - 10} ${labelY}) rotate(-90)">${d.prefix}${d.h} mm</text>
</g>`;
  return { scale, transform, leaders };
}

function placement(fp: SNode) {
  const tr = one(fp, "transform");
  if (kid(fp, "transform")) {
    if (
      !tr ||
      kid(fp, "at") ||
      tr
        .slice(1)
        .some(
          (n) =>
            !Array.isArray(n) || (n[0] !== "translate" && n[0] !== "rotate" && n[0] !== "scale"),
        )
    )
      return;
    if (kid(tr, "scale") && String(point(one(tr, "scale"))) !== "1,1") return;
    const origin = point(one(tr, "translate"));
    const rot = one(tr, "rotate");
    const angle = !kid(tr, "rotate") ? 0 : rot?.length === 2 ? numeric(rot, 1) : undefined;
    if (origin && angle !== undefined) return { origin, angle };
    return;
  }
  return at(fp);
}

function at(n: SNode) {
  const pos = one(n, "at");
  if (!pos || (pos.length !== 3 && pos.length !== 4)) return;
  const x = numeric(pos, 1),
    y = numeric(pos, 2);
  const angle = pos.length === 3 ? 0 : numeric(pos, 3);
  if (x !== undefined && y !== undefined && angle !== undefined)
    return { origin: [x, y] as Point, angle };
}

const colors = {
  PTH: "#006c78",
  NPTH: "#ad4800",
  through: "#3859b3",
  blind: "#893697",
  micro: "#b31b56",
};
type Kind = keyof typeof colors;

function drills(root: SNode, copper: string[], view: ReturnType<typeof bounds>) {
  const shapes: string[] = [];
  const groups = new Map<string, { count: number; color: string }>();
  let omitted = 0;
  function add(n: SNode, kind: Kind, center: Point, angle: number, span = "") {
    const d = one(n, "drill");
    if (!d || kid(n, "padstack") || kid(n, "offset") || kid(n, "primitives") || n[3] === "custom")
      return false;
    const slot = d[1] === "oval";
    if (d.length !== (slot ? 4 : 2) || (slot && n[0] === "via")) return false;
    const w = numeric(d, slot ? 2 : 1),
      h = slot ? numeric(d, 3) : w;
    if (!w || !h || w <= 0 || h <= 0) return false;
    const color = colors[kind];
    const key = `${kind}  ${slot ? `slot ${w} × ${h}` : `Ø${w}`} mm${span}`;
    const group = groups.get(key) ?? { count: 0, color };
    group.count++;
    groups.set(key, group);
    view.add(center, Math.max(w, h) / 2);
    const [x, y] = center;
    // KiCad stores pad angles in board coordinates, even within rotated footprints.
    shapes.push(
      slot
        ? `<rect fill="${color}" transform="translate(${x} ${y}) rotate(${-angle})" x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" rx="${Math.min(w, h) / 2}"/>`
        : `<circle fill="${color}" cx="${x}" cy="${y}" r="${w / 2}"/>`,
    );
    return true;
  }
  for (const fp of [...kids(root, "footprint"), ...kids(root, "module")]) {
    const base = placement(fp);
    for (const pad of kids(fp, "pad")) {
      const kind = pad[2] === "thru_hole" ? "PTH" : pad[2] === "np_thru_hole" ? "NPTH" : undefined;
      if (!kind && !kid(pad, "drill")) continue;
      const local = at(pad);
      if (!base || !local || !kind) {
        omitted++;
        continue;
      }
      const rad = (base.angle * Math.PI) / 180;
      const [x, y] = local.origin;
      const center: Point = [
        base.origin[0] + x * Math.cos(rad) + y * Math.sin(rad),
        base.origin[1] - x * Math.sin(rad) + y * Math.cos(rad),
      ];
      if (!add(pad, kind, center, local.angle)) omitted++;
    }
  }
  for (const via of kids(root, "via")) {
    const flags = atoms(via).filter((f) => f !== "locked");
    const kind = flags[0] ?? "through";
    const pos = point(one(via, "at"));
    const layers = one(via, "layers");
    const [a, b] = atoms(layers);
    const outerPair = (a === "F.Cu" && b === "B.Cu") || (a === "B.Cu" && b === "F.Cu");
    const span =
      layers?.length === 3 &&
      a &&
      b &&
      a !== b &&
      copper.includes(a) &&
      copper.includes(b) &&
      (kind === "through") === outerPair
        ? `${a} → ${b}`
        : "unknown";
    if (
      !pos ||
      flags.length > 1 ||
      (kind !== "through" && kind !== "blind" && kind !== "micro") ||
      !add(via, kind, pos, 0, ` · span ${span}`)
    )
      omitted++;
  }
  return { shapes, groups, omitted };
}

function escapeXml(value: string) {
  return value
    .replace(/[^\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "�")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function drawing(bytes: Buffer, revision?: string) {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  assertKicadPcbText(source);
  const root = parseSexpr(source);
  const { copperLayers } = readBoard(root);
  const view = bounds();
  const edge = outline(root, view);
  const holes = drills(root, copperLayers, view);
  const d = edge.dimensions;
  const { transform, scale, leaders } = layout(view.box, d);
  const size = d
    ? `${d.prefix}${d.w} × ${d.h} mm`
    : "unknown (missing, open or unsupported geometry)";
  const title = one(root, "title_block");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const rows: string[] = [];
  function row(value: string, color = "#243649") {
    const chars = Array.from(value);
    for (let i = 0; i < chars.length; i += 85) {
      const line = chars.slice(i, i + 85).join("");
      rows.push(
        `<text x="36" y="${654 + rows.length * 23}" fill="${color}">${escapeXml(line)}</text>`,
      );
    }
  }
  row(
    `Board   ${label(one(title, "title"))}    Revision   ${revision ?? label(one(title, "rev"))}`,
  );
  row(`SHA-256   ${hash}`);
  row(`Edge.Cuts bounding box   ${size}`);
  for (const issue of edge.issues) row(issue, "#ad4800");
  row("Edge.Cuts centerline excludes stroke · ≈ indicates approximate dimensions");
  row("Bounding dimensions only · Topology and manufacturability unchecked");
  row(`Copper layers   ${copperLayers.join(" · ") || "unknown"}`);
  const stack = one(one(root, "setup"), "stackup");
  const layers = stack ? kids(stack, "layer") : [];
  row(`SETUP STACKUP   /   thickness · material${layers.length ? "" : "   unknown"}`, "#006c78");
  for (const layer of layers) {
    const t = one(layer, "thickness");
    const mm =
      !kid(layer, "addsublayer") &&
      t &&
      (t.length === 2 || (t.length === 3 && t[2] === "locked")) &&
      numeric(t, 1);
    row(
      `${label(layer)}   ${mm && mm > 0 ? mm + " mm" : "unknown"} · ${kid(layer, "addsublayer") ? "unknown" : label(one(layer, "material"))}`,
    );
  }
  row(`DRILLS   /   ${holes.shapes.length} drawn`, "#006c78");
  if (holes.omitted)
    row(
      `Incomplete drills · ${holes.omitted} omitted (missing, invalid or unsupported geometry)`,
      "#ad4800",
    );
  for (const [key, group] of holes.groups) row(`${group.count} × ${key}`, group.color);
  const height = 680 + rows.length * 23;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="${height}" viewBox="0 0 1000 ${height}" font-family="monospace" font-size="16">
<title>PCB fabrication drawing · Engineering reference</title>
<rect width="100%" height="100%" fill="white"/>
<path fill="#162d41" d="M0 0H1000V90H0Z"/>
<text x="36" y="39" fill="white" font-size="24">PCB FABRICATION DRAWING</text>
<text x="36" y="69" fill="#b7ebe7">Engineering reference only · Not CAM or manufacturing approval</text>
<g transform="${transform}">
<g fill="none" stroke="#162d41" stroke-width="${1.6 / scale}">${edge.shapes.join("\n")}</g>
${holes.shapes.join("\n")}
</g>
${leaders}
<text x="36" y="606" fill="#435669">Native KiCad coordinates · mm · +X right · +Y down · fitted view</text>
<path stroke="#9cadb8" d="M36 624H964"/>
${rows.join("\n")}
</svg>\n`;
}

const usage =
  "Usage: bun scripts/fabrication-drawing.ts --board FILE [--revision LABEL] > drawing.svg";
try {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      help: { type: "boolean" },
      board: { type: "string" },
      revision: { type: "string" },
    },
  });
  if (values.help) console.log(usage + "\nRepository script only, not an installed app feature.");
  else {
    if (!values.board) throw new Error(usage);
    process.stdout.write(drawing(readFileSync(values.board), values.revision));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Drawing failed");
  process.exitCode = 1;
}
