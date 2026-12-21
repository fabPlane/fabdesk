/** Definitions used by the preservation gate, rather than serialized object caches.
 * KiCad pcb_io_kicad_sexpr {format,parser}: FIRST_FP_AFFINE_TRANSFORM=20260616.
 * Coordinates are quantized to KiCad's integer nanometres after frame conversion.
 */
import { kid, kids, parseSexpr, type SNode } from "../sexpr";
import { canonical, netResolver } from "./copper-items";
import { moveEntries } from "./move-effects";
import type { EditLedger } from "./measurements";
function normalizeGraphic(g: SNode, root: SNode = []): SNode {
  const n = structuredClone(g).map((v) => (v === "locked" ? ["locked", "yes"] : v));
  if (n[0] === "gr_arc") {
    const point = (key: string) => {
      const p = kid(n, key);
      return [Number(p?.[1]), Number(p?.[2])] as [number, number];
    };
    let a = point("start"),
      b = point("end"),
      m = point("mid");
    const legacy = kid(n, "angle");
    if (legacy) {
      const c = a;
      a = b;
      const t = (Number(legacy[1]) * Math.PI) / 180;
      const rotate = (theta: number): [number, number] => [
        Number(norm(c[0] + (a[0] - c[0]) * Math.cos(theta) - (a[1] - c[1]) * Math.sin(theta))),
        Number(norm(c[1] + (a[0] - c[0]) * Math.sin(theta) + (a[1] - c[1]) * Math.cos(theta))),
      ];
      b = rotate(t);
      m = rotate(t / 2);
    }
    const u = [m[0] - a[0], m[1] - a[1]],
      v = [b[0] - a[0], b[1] - a[1]];
    const d = 2 * (u[0]! * v[1]! - u[1]! * v[0]!);
    if (d !== 0 && Number.isFinite(d)) {
      const us = u[0]! ** 2 + u[1]! ** 2,
        vs = v[0]! ** 2 + v[1]! ** 2;
      const cx = Number(norm(a[0] + (us * v[1]! - vs * u[1]!) / d));
      const cy = Number(norm(a[1] + (u[0]! * vs - v[0]! * us) / d));
      const theta = (p: number[]) => Math.atan2(p[1]! - cy, p[0]! - cx);
      const tau = 2 * Math.PI,
        delta = (x: number) => ((x % tau) + tau) % tau;
      const start = theta(a),
        end = theta(b),
        middle = theta(m);
      const sweep =
        delta(middle - start) <= delta(end - start) ? delta(end - start) : -delta(start - end);
      const r = Math.hypot(a[0] - cx, a[1] - cy);
      m = [
        Number(norm(cx + r * Math.cos(start + sweep / 2))),
        Number(norm(cy + r * Math.sin(start + sweep / 2))),
      ];
    }
    if (JSON.stringify(a) > JSON.stringify(b)) [a, b] = [b, a];
    for (const key of ["start", "mid", "end", "angle"]) {
      const child = kid(n, key);
      if (child) n.splice(n.indexOf(child), 1);
    }
    n.push(["start", ...a.map(norm)], ["mid", ...m.map(norm)], ["end", ...b.map(norm)]);
  }
  const namedNet = kid(n, "net");
  if (namedNet) namedNet[1] = `net:${netResolver(root)(g)}`;
  for (const key of ["start_shape", "end_shape"]) {
    const shape = kid(n, key);
    if (shape?.[1] === "none") n.splice(n.indexOf(shape), 1);
  }
  const width = kid(n, "width");
  if (width) {
    n.splice(n.indexOf(width), 1);
    n.push(["stroke", ["width", String(width[1])], ["type", "solid"]]);
  }
  if (String(n[0]).startsWith("gr_") && n[0] !== "gr_text") {
    const fill = kid(n, "fill");
    if (fill?.[1] === "none" || fill?.[1] === "no") n.splice(n.indexOf(fill), 1);
    else if (fill?.[1] === "solid") fill[1] = "yes";
  }
  if (n[0] === "gr_text_box") {
    const font = kid(kid(n, "effects") ?? [], "font"),
      stroke = kid(n, "stroke");
    if (!kid(n, "margins")) {
      const m = norm(
        (Math.round((Number(kid(stroke ?? [], "width")?.[1] ?? 0) * 1e6) / 2) +
          Math.round(Number(kid(font ?? [], "size")?.[2] ?? 1) * 1e6 * 0.75)) /
          1e6,
      );
      n.push(["margins", m, m, m, m]);
    }
    if (!kid(n, "border"))
      n.push(["border", Number(kid(stroke ?? [], "width")?.[1] ?? 0) >= 0 ? "yes" : "no"]);
    if (!kid(n, "knockout")) n.push(["knockout", "no"]);
  }
  if (n[0] === "dimension") {
    const generated = kids(n, "gr_text");
    for (const text of generated) n.splice(n.indexOf(text), 1);
    const style = kid(n, "style");
    if (style) {
      const i = style.indexOf("keep_text_aligned");
      if (i >= 0) style.splice(i, 1, ["keep_text_aligned", "yes"]);
      if (!kid(style, "arrow_direction")) style.push(["arrow_direction", "outward"]);
    }
    const fmt = kid(n, "format");
    if (fmt) {
      const i = fmt.indexOf("suppress_zeroes");
      if (i >= 0) fmt.splice(i, 1, ["suppress_zeroes", "yes"]);
    }
    if (fmt)
      for (const key of ["prefix", "suffix"]) {
        const v = kid(fmt, key);
        if (v?.[1] === "") fmt.splice(fmt.indexOf(v), 1);
        else if (v?.[1] !== undefined) v[1] = `text:${v[1]}`;
      }
  }
  if (n[0] === "gr_text" || n[0] === "gr_text_box") {
    // Numeric-looking text is still text: "01" and "1" have different renderings.
    n[1] = `text:${n[1]}`;
    const at = kid(n, "at");
    if (at?.includes("unlocked")) at.splice(at.indexOf("unlocked"), 1);
    if (at?.length === 3) at.push("0");
    if (at?.[3]) at[3] = String(angle(Number(at[3])));
    // Stroke text weight is recomputed by KiCad's font renderer. Preserve text, font size and effects.
    const font = kid(kid(n, "effects") ?? [], "font");
    if (font) {
      for (const flag of ["bold", "italic"]) {
        const i = font.indexOf(flag);
        if (i >= 0) font.splice(i, 1, [flag, "yes"]);
      }
      const t = kid(font, "thickness");
      if (t) font.splice(font.indexOf(t), 1);
    }
  }
  const stroke = kid(n, "stroke"),
    w = kid(stroke ?? [], "width");
  if (w && Number(w[1]) <= 0) {
    if (
      !kid(n, "fill") &&
      !kid(g, "fill") &&
      ["gr_rect", "gr_circle"].includes(String(n[0])) &&
      Number(w[1]) === 0
    )
      n.push(["fill", "yes"]);
    w[1] = kid(n, "fill")?.[1] === "yes" ? "0" : "0.1";
  }
  return n;
}

const norm = (n: number) => String(Math.round(n * 1e6) / 1e6);
const angle = (n: number) => ((n % 360) + 360) % 360;
export function planEffects(ledger: Pick<EditLedger, "plan" | "applied">) {
  const p = ledger.plan;
  return {
    sides: new Map(
      [...(p.move ?? []), ...(p.swap ?? []), ...(p.add ?? [])]
        .filter((part) => part.side)
        .map((part) => [part.ref, `${part.side![0]}.Cu`]),
    ),
    netPins: new Set((p.net ?? []).map((n) => n.pin)),
    swapped: new Set((p.swap ?? []).map((s) => s.ref)),
    libraries: new Set((p.swap ?? []).filter((s) => s.footprint).map((s) => s.ref)),
    moved: new Set([
      ...(p.move ?? []).map((m) => m.ref),
      ...[ledger.applied.moves, ledger.applied.landing].flatMap((l) =>
        l ? moveEntries(l).map((m) => m.ref) : [],
      ),
    ]),
    rebuilt: new Set([
      ...(p.swap ?? []).filter((s) => s.footprint).map((s) => s.ref)]),
    removed: new Set(p.remove ?? []),
    added: new Set((p.add ?? []).map((a) => a.ref)),
    value: new Set([
      ...(p.swap ?? [])
        .filter((s) => s.value !== undefined || s.fields?.["Value"] !== undefined)
        .map((s) => s.ref),
    ]),
    zoneName:
      p.hole && p.hole.keepout !== false
        ? `Mechanical ${p.hole.ref} surface copper and via clearance`
        : undefined,
    dielectrics: new Set(Object.keys(p.stack?.dielectrics ?? {})),
  };
}
function frame(fp: SNode) {
  const tr = kid(fp, "transform"),
    at = kid(fp, "at"),
    xy = tr ? kid(tr, "translate") : at;
  const rot = Number(tr ? (kid(tr, "rotate")?.[1] ?? 0) : (at?.[3] ?? 0));
  return {
    x: Number(xy?.[1] ?? 0),
    y: Number(xy?.[2] ?? 0),
    rot,
    sx: Number(kid(tr ?? [], "scale")?.[1] ?? 1),
    sy: Number(kid(tr ?? [], "scale")?.[2] ?? 1),
  };
}
export const referenceOf = (fp: SNode) =>
  String(
    kids(fp, "property").find((p) => p[1] === "Reference")?.[2] ??
      kids(fp, "fp_text").find((p) => p[1] === "reference")?.[2] ??
      "",
  );
function definePart(fp: SNode, net: (node: SNode) => string, version = 20260616) {
  const ref = referenceOf(fp),
    f = frame(fp),
    pins: Record<string, string[]> = Object.create(null);
  const pads = kids(fp, "pad")
    .map((rawPad) => {
      const pad = structuredClone(rawPad);
      const stack = kid(pad, "padstack");
      if (stack) {
        for (const layer of kids(stack, "layer")) {
          const size = kid(layer, "size");
          if (size) { size[1] = String(Math.max(0, Number(size[1]))); size[2] = String(Math.max(0, Number(size[2]))); }
          if (layer[1] === "F.Cu") {
            const shape = kid(layer, "shape"); if (shape) pad[3] = shape[1]!;
            for (const key of ["size", "roundrect_rratio", "chamfer_ratio", "chamfer", "rect_delta", "offset"]) {
              const value = kid(layer, key); if (!value) continue;
              const old = kid(pad, key); if (old) pad.splice(pad.indexOf(old), 1);
              pad.push(value);
            }
            stack.splice(stack.indexOf(layer), 1);
          }
        }
      }
      const padSize = kid(pad, "size");
      if (padSize && (Number(padSize[1]) <= 0 || Number(padSize[2]) <= 0)) {
        padSize[1] = "0.001";
        padSize[2] = "0.001";
      }
      for (const key of ["remove_unused_layers", "keep_end_layers"]) {
        const flag = kid(pad, key);
        if (flag?.length === 1) flag.push("yes");
      }
      if (!kid(pad, "remove_unused_layers")) pad.push(["remove_unused_layers", "no"]);
      // KiCad omits the shape's default thermal angle on save (PADSTACK).
      if (!kid(pad, "thermal_bridge_angle")) pad.push(["thermal_bridge_angle",
        ["oval", "rect", "roundrect", "chamfered_rect"].includes(String(pad[3])) ||
        (pad[3] === "custom" && (version <= 20211014 || kid(kid(pad, "options") ?? [], "anchor")?.[1] === "rect")) ? "90" : "45"]);
      if (pad[2] === "thru_hole" && !kid(pad, "drill")) pad.push(["drill", "0.000001"]);
      const number = pad[2] === "np_thru_hole" ? "" : String(pad[1]);
      (pins[number] ??= []).push(net(rawPad));
      const at = kid(pad, "at");
      // Old pad positions are FP relative, but their angles are absolute.
      const a = angle(Number(at?.[3] ?? 0) - f.rot);
      return canonical([
        "pad",
        `number:${number}`,
        String(pad[2]),
        String(pad[3]),
        ["at", norm(Number(at?.[1] ?? 0)), norm(Number(at?.[2] ?? 0)), norm(a)],
        [
          "layers",
          ...(kid(pad, "layers")?.slice(1) ?? []).map((l) => (l === "F&B.Cu" ? "*.Cu" : l)).sort(),
        ],
        ...[
          "size",
          "drill",
          "roundrect_rratio",
          "chamfer_ratio",
          "chamfer",
          "rect_delta",
          "options",
          "padstack",
          "clearance",
          "zone_connect",
          "thermal_bridge_width",
          "thermal_gap",
          "thermal_bridge_angle",
          "solder_mask_margin",
          "solder_paste_margin",
          "solder_paste_margin_ratio",
          "remove_unused_layers",
          "keep_end_layers",
          "property",
        ].flatMap((k) => kids(pad, k)),
        [
          "primitives",
          ...(kid(pad, "primitives")?.slice(1) ?? [])
            .map((v) => {
              if (
                Array.isArray(v) &&
                v[0] === "gr_poly" &&
                !kid(v, "fill") &&
                Number(kid(v, "width")?.[1] ?? 0) === 0
              )
                return [...v, ["fill", "yes"]];
              return Array.isArray(v) && v[0] === "gr_arc" ? normalizeGraphic(v) : v;
            })
            .filter((v) => !Array.isArray(v) || v[0] !== "gr_bbox"),
        ],
      ]);
    })
    .sort();
  for (const n of Object.values(pins)) n.sort();
  const locked = fp.includes("locked") || kid(fp, "locked")?.[1] === "yes";
  const orderedPins: Record<string, string[]> = Object.create(null);
  for (const pin of Object.keys(pins).sort()) orderedPins[pin] = pins[pin]!;
  return {
    ref,
    library: String(fp[1]),
    locked,
    dnp: kid(fp, "attr")?.includes("dnp") ?? false,
    fabrication: canonical([
      "fabrication",
      ["attr", ...(kid(fp, "attr")?.slice(1) ?? (kids(fp, "pad").some(p => p[2] === "thru_hole") ? ["through_hole"] : [])).filter((v) => v !== "dnp")],
      ...[
        "net_tie_pad_groups",
        "clearance",
        "zone_connect",
        "thermal_width",
        "thermal_gap",
        "solder_mask_margin",
        "solder_paste_margin",
        "solder_paste_margin_ratio",
      ].flatMap((key) => kids(fp, key)),
    ]),
    copper: canonical(
      [
        "copper",
        ...fp
          .filter(
            (v): v is SNode =>
              Array.isArray(v) &&
              String(v[0]).startsWith("fp_") &&
              String(kid(v, "layer")?.[1] ?? "").endsWith(".Cu"),
          )
          .map((v) => normalizeGraphic([String(v[0]).replace(/^fp_/, "gr_"), ...v.slice(v[0] === "fp_text" ? 2 : 1)])),
      ],
      new Set(["uuid", "tstamp", "unlocked"]),
    ),
    pose: [f.x, f.y, angle(f.rot)],
    side: String(kid(fp, "layer")?.[1] ?? "F.Cu"),
    pins: orderedPins,
    pads,
    value: String(
      kids(fp, "property").find((p) => p[1] === "Value")?.[2] ??
        kids(fp, "fp_text").find((p) => p[1] === "value")?.[2] ??
        "",
    ),
  };
}
export function partDefinitions(text: string) {
  const root = parseSexpr(text),
    net = netResolver(root),
    result = new Map<string, ReturnType<typeof definePart>>();
  const fps = [...kids(root, "footprint"), ...kids(root, "module")],
    counts = new Map<string, number>();
  for (const fp of fps) counts.set(referenceOf(fp), (counts.get(referenceOf(fp)) ?? 0) + 1);
  fps.sort((a, b) => JSON.stringify(frame(a)).localeCompare(JSON.stringify(frame(b))));
  for (const fp of fps) {
    const part = definePart(fp, net, Number(kid(root, "version")?.[1] ?? 20260616)),
      ref = part.ref,
      uuid = kid(fp, "uuid")?.[1] ?? kid(fp, "tstamp")?.[1];
    const id =
      counts.get(ref) === 1 && ref
        ? ref
        : uuid
          ? `uuid:${uuid}`
          : `${ref}@${JSON.stringify({ ...part, pose: undefined })}`;
    let key = id;
    while (result.has(key)) key += "#";
    result.set(key, part);
  }
  return result;
}
interface ZoneDefinition {
  kind: "board" | "footprint";
  owner: string;
  zones: string[];
  part?: ReturnType<typeof definePart>;
}
export function zoneDefinitions(text: string, ledger: EditLedger): ZoneDefinition[] {
  const root = parseSexpr(text),
    net = netResolver(root),
    effects = planEffects(ledger);
  const modern = Number(kid(root, "version")?.[1] ?? 20260616) >= 20260616;
  const entries = kids(root, "zone").map((z) => ({ owner: "board", z, fp: null as SNode | null }));
  const fps = [...kids(root, "footprint"), ...kids(root, "module")],
    counts = new Map<string, number>();
  for (const fp of fps) counts.set(referenceOf(fp), (counts.get(referenceOf(fp)) ?? 0) + 1);
  for (const fp of fps) {
    const ref = String(
      kids(fp, "property").find((p) => p[1] === "Reference")?.[2] ??
        kids(fp, "fp_text").find((p) => p[1] === "reference")?.[2] ??
        "",
    );
    if (effects.rebuilt.has(ref) || effects.removed.has(ref) || effects.added.has(ref)) continue;
    const owner = ref && counts.get(ref) === 1 ? ref : "";
    entries.push(...kids(fp, "zone").map((z) => ({ owner, z, fp })));
  }
  const definitions = entries
    .filter(
      ({ z }) =>
        !kid(kid(z, "attr") ?? [], "teardrop") &&
        kids(kid(kid(z, "polygon") ?? [], "pts") ?? [], "xy").length >= 3,
    )
    .map(({ owner, z, fp }) => {
      const polygons = kids(z, "polygon").map((poly) => {
        if (!fp || modern) {
          const points = kids(kid(poly, "pts") ?? [], "xy").filter(
            (pt, i, all) => i === 0 || canonical(pt) !== canonical(all[i - 1]!),
          );
          if (points.length > 1 && canonical(points[0]!) === canonical(points.at(-1)!))
            points.pop();
          return ["polygon", ["pts", ...points]];
        }
        const f = frame(fp),
          r = (f.rot * Math.PI) / 180;
        return [
          "polygon",
          [
            "pts",
            ...kids(kid(poly, "pts") ?? [], "xy").map((pt) => {
              const x = Number(pt[1]) - f.x,
                y = Number(pt[2]) - f.y;
              // KiCad EDA_ANGLE uses screen coordinates (positive rotation is clockwise in math y).
              return [
                "xy",
                norm((x * Math.cos(r) - y * Math.sin(r)) / f.sx),
                norm((x * Math.sin(r) + y * Math.cos(r)) / f.sy),
              ];
            }),
          ],
        ];
      });
      const fill = kid(z, "fill");
      const settings: SNode = fill
        ? fill.filter(
            (v, i) =>
              i === 0 ||
              (Array.isArray(v) &&
                !(v[0] === "island_removal_mode" && v[1] === "0") &&
                !(v[0] === "island_area_min" && kid(fill, "island_removal_mode")?.[1] !== "2")),
          )
        : ["fill"];
      for (const key of ["thermal_gap", "thermal_bridge_width"])
        if (!kid(settings, key)) settings.push([key, "0.5"]);
      const copperLayers = (kid(root, "layers") ?? [])
        .filter((l): l is SNode => Array.isArray(l) && String(l[1]).endsWith(".Cu"))
        .map((l) => String(l[1]));
      const layers = [...(kid(z, "layers")?.slice(1) ?? kid(z, "layer")?.slice(1) ?? [])]
        .flatMap((l) =>
          l === "F&B.Cu"
            ? ["F.Cu", "B.Cu"]
            : l === "*.Cu"
              ? copperLayers
              : l === "*.Mask"
                ? ["F.Mask", "B.Mask"]
                : [l],
        )
        .filter(
          (l) =>
            !String(l).endsWith(".Cu") || !copperLayers.length || copperLayers.includes(String(l)),
        )
        .sort();
      const placement = kid(z, "placement");
      const defaultKeepout: SNode[] =
        placement && !kid(z, "keepout")
          ? [
              [
                "keepout",
                ["tracks", "not_allowed"],
                ["vias", "not_allowed"],
                ["pads", "not_allowed"],
                ["copperpour", "allowed"],
                ["footprints", "allowed"],
              ],
            ]
          : [];
      return {
        fp,
        owner,
        definition: canonical([
          "zone",
          `owner:${owner}`,
          `net:${net(z)}`,
          ...defaultKeepout,
          ["layers", ...layers],
          ...["priority", "keepout", "connect_pads", "min_thickness", "name"].flatMap((k) =>
            kids(z, k).filter((n) => !(k === "priority" && Number(n[1]) === 0)),
          ),
          ...(kid(kid(z, "placement") ?? [], "enabled")?.[1] === "yes" ? kids(z, "placement") : []),
          settings,
          ...(effects.zoneName && kid(z, "name")?.[1] === effects.zoneName ? [] : polygons),
        ]),
      };
    });
  // Ownership is per footprint, including when references are repeated. Do not
  // flatten zone sets from different parts into one reference-named multiset.
  const board: ZoneDefinition[] = [],
    owned = new Map<SNode, { owner: string; zones: string[] }>();
  for (const d of definitions) {
    if (!d.fp) board.push({ kind: "board", owner: d.owner, zones: [d.definition] });
    else {
      const group = owned.get(d.fp) ?? { owner: d.owner, zones: [] };
      group.zones.push(d.definition);
      owned.set(d.fp, group);
    }
  }
  return [
    ...board,
    ...[...owned].map(
      ([fp, group]): ZoneDefinition => ({
        kind: "footprint",
        owner: group.owner,
        zones: group.zones.sort(),
        ...(group.owner ? {} : { part: definePart(fp, net, Number(kid(root, "version")?.[1] ?? 20260616)) }),
      }),
    ),
  ];
}
export function samePartDefinitions(
  a: ReturnType<typeof definePart> | undefined,
  b: ReturnType<typeof definePart> | undefined,
): boolean {
  if (!a || !b) return false;
  const { pads: ap, copper: ac, ...aa } = a,
    { pads: bp, copper: bc, ...bb } = b;
  return JSON.stringify(aa) === JSON.stringify(bb) && samePadDefinitions(ap, bp) && sameBoardDefinition(ac, bc);
}
function sameZoneStrings(a: string[], b: string[]) {
  if (a.length !== b.length) return false;
  const pending = [...b];
  for (const zone of a) {
    const i = pending.findIndex(other => sameBoardDefinition(zone, other));
    if (i < 0) return false;
    pending.splice(i, 1);
  }
  return true;
}
/** Compare anonymous owners as objects, using the same file-precision rule as parts. */
export function sameZoneDefinitions(a: ZoneDefinition[], b: ZoneDefinition[]): boolean {
  if (a.length !== b.length) return false;
  const pending = [...b];
  for (const x of a) {
    const index = pending.findIndex((y) => {
      if (
        x.kind !== y.kind ||
        x.owner !== y.owner ||
        !sameZoneStrings(x.zones, y.zones)
      )
        return false;
      if (!x.part && !y.part) return true;
      if (!x.part || !y.part) return false;
      return samePartDefinitions(x.part, y.part);
    });
    if (index < 0) return false;
    pending.splice(index, 1);
  }
  return true;
}
/** Board geometry is in board coordinates. Stack ownership is only epsilon_r on the named dielectric. */
export function boardDefinition(text: string, ledger: EditLedger) {
  const root = parseSexpr(text),
    e = planEffects(ledger);
  const graphics = root
    .filter(
      (v): v is SNode =>
        Array.isArray(v) &&
        (String(v[0]).startsWith("gr_") || ["dimension", "target"].includes(String(v[0]))),
    )
    .map((g) => normalizeGraphic(g, root));
  const setup = kid(root, "setup"),
    stack = kid(setup ?? [], "stackup");
  const definitions: SNode[] = [];
  const enabled = (kid(root, "layers") ?? [])
    .filter((n): n is SNode => Array.isArray(n))
    .map((n) => String(n[1]));
  const copperCount = enabled.filter((n) => n.endsWith(".Cu")).length;
  for (const layer of kids(stack ?? [], "layer")) {
    const name = String(layer[1]);
    if (enabled.length && !name.startsWith("dielectric") && !enabled.includes(name)) continue;
    if (copperCount && name.startsWith("dielectric") && Number(name.split(" ")[1]) >= copperCount)
      continue;
    if (!name.startsWith("dielectric")) {
      const attrs = layer.slice(2).filter((c) => !Array.isArray(c) || c[0] !== "type");
      if (name.endsWith(".SilkS") && !attrs.length) continue;
      if (name.endsWith(".Mask") && attrs.length === 1 && kid(layer, "thickness")?.[1] === "0.01")
        continue;
      definitions.push(layer);
      continue;
    }
    const sublayers: SNode[] = [["sublayer"]];
    const type = kid(layer, "type");
    for (const item of layer.slice(2)) {
      if (item === "addsublayer") sublayers.push(["sublayer"]);
      else if (
        item !== type &&
        !(
          Array.isArray(item) &&
          e.dielectrics.has(name) &&
          item[0] === "epsilon_r" &&
          sublayers.length === 1
        )
      )
        sublayers[sublayers.length - 1]!.push(item);
    }
    sublayers.forEach((n, i) => {
      for (const [key, value] of [
        ["dielectric_model", "constant"],
        ["spec_frequency", i === 0 ? "1000000000" : "0"],
        ["loss_tangent", "0.02"],
      ])
        if (!kid(n, key!)) n.push([key!, value!]);
    });
    definitions.push(["layer", name, ...(type ? [type] : []), ["sublayers", ...sublayers]]);
  }
  const layers: SNode = [
    "stackup",
    ...definitions.filter(
      (v, i) => definitions.findIndex((x) => canonical(x) === canonical(v)) === i,
    ),
    ...(stack
      ?.slice(1)
      .filter(
        (v) =>
          Array.isArray(v) &&
          v[0] !== "layer" &&
          !(
            ["copper_finish", "dielectric_constraints"].includes(String(v[0])) &&
            (v[1] === "None" || v[1] === "no")
          ),
      ) ?? []),
  ];
  const setupRules = structuredClone(
    setup
      ?.slice(1)
      .filter(
        (v): v is SNode =>
          Array.isArray(v) &&
          ["pad_to_mask_clearance", "solder_mask_min_width", "pad_to_paste_clearance", "pad_to_paste_clearance_ratio",
        "allow_soldermask_bridges_in_footprints", "tenting", "covering", "plugging", "capping", "filling", "zone_defaults"].includes(String(v[0])),
      ) ?? [],
  );
  for (let i = setupRules.length - 1; i >= 0; i--) {
    const rule = setupRules[i]!;
    if (rule[0] === "zone_defaults" && rule.length === 1) setupRules.splice(i, 1);
    if (
      ["tenting", "covering", "plugging"].includes(String(rule[0])) &&
      rule.slice(1).every((v) => typeof v === "string")
    )
      setupRules[i] = [
        rule[0]!,
        ...["front", "back"].map((side) => [side, rule.includes(side) ? "yes" : "no"]),
      ];
  }
  // Legacy plot parameter migrates into the copper fabrication setting (KiCad parser).
  const legacyViaMask = kid(kid(setup ?? [], "pcbplotparams") ?? [], "viasonmask");
  if (legacyViaMask) {
    const tent = ["yes", "true"].includes(String(legacyViaMask[1])) ? "no" : "yes";
    const i = setupRules.findIndex((v) => v[0] === "tenting");
    if (i >= 0) setupRules.splice(i, 1);
    setupRules.push(["tenting", ["front", tent], ["back", tent]]);
  }
  for (const [key, value] of [
    ["pad_to_mask_clearance", "0"],
    ["allow_soldermask_bridges_in_footprints", "no"],
    ["capping", "no"],
    ["filling", "no"],
  ])
    if (!setupRules.some((v) => v[0] === key)) setupRules.push([key!, value!]);
  for (const key of ["tenting", "covering", "plugging"])
    if (!setupRules.some((v) => v[0] === key))
      setupRules.push([
        key,
        ["front", key === "tenting" ? "yes" : "no"],
        ["back", key === "tenting" ? "yes" : "no"],
      ]);
  return canonical(
    [
      "board",
      ...graphics,
      [
        "copper_layers",
        ...(copperCount ? enabled.filter((name) => name.endsWith(".Cu")) : ["F.Cu", "B.Cu"]),
      ],
      ...(ledger.plan.stack?.board_setup?.sections.includes("stackup") ? [] : [layers]),
      ...(ledger.plan.stack?.board_setup?.sections.includes("fabrication") ? [] : [["fabrication_setup", ...setupRules]]),
      ...(ledger.plan.stack?.board_setup?.sections.includes("thickness") ? [] : [["thickness", String(kid(kid(root, "general") ?? [], "thickness")?.[1] ?? "1.6")]]),
    ],
    new Set(["uuid", "tstamp", "render_cache"]),
  );
}

/** Two integer coordinate roundings during the legacy inverse transform can move a local
 * coordinate by at most two nanometres. Sizes, drill, shapes and angles remain exact. */
export function samePadDefinitions(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const pending = [...b];
  const at = /\["at",([^|]+)\|\]/;
  for (const x of a) {
    const px = at.exec(x)?.[1]?.split(",").map(Number);
    const i = pending.findIndex((y) => {
      if (x === y) return true;
      const py = at.exec(y)?.[1]?.split(",").map(Number);
      return (
        sameBoardDefinition(x.replace(at, "AT"), y.replace(at, "AT")) &&
        px?.length === 3 &&
        py?.length === 3 &&
        Math.abs(px[0]! - py[0]!) <= 0.000002000001 &&
        Math.abs(px[1]! - py[1]!) <= 0.000002000001 &&
        px[2] === py[2]
      );
    });
    if (i < 0) return false;
    pending.splice(i, 1);
  }
  return true;
}
/** Board coordinates use the same two integer-rounding bound as local pad coordinates. */
export function sameBoardDefinition(a: string, b: string): boolean {
  if (a === b) return true;
  const expression = /\["(start|mid|end|xy|at)",([^|]+)\|\]/g;
  const numbers = (s: string) =>
    [...s.matchAll(expression)].map((m) => ({ key: m[1], values: m[2]!.split(",").map(Number) }));
  const x = numbers(a),
    y = numbers(b);
  if (
    a.replace(expression, "[$1,COORD]") !== b.replace(expression, "[$1,COORD]") ||
    x.length !== y.length
  )
    return false;
  return x.every(
    (p, i) =>
      p.values.length === y[i]!.values.length &&
      p.values.every((v, j) => {
        // KiCad trigo.cpp CalcArcCenter can snap the centre onto a 100 nm grid.
        // The refitted midpoint's per-axis bound is 2*sqrt(2)*50 nm plus
        // two integer roundings (trigo.cpp CalcArcCenter/GetArcMid).
        // This is not a bound on the raw displacement of an arbitrary written mid.
        const tolerance = p.key === "mid" ? 2 * Math.SQRT2 * 0.00005 + 0.000002 : 0.000002000001;
        return j < 2 ? Math.abs(v - y[i]!.values[j]!) <= tolerance : v === y[i]!.values[j];
      }),
  );
}

/** A reference-only plan cannot choose between multiple footprint identities. */
export function ambiguousEffectReferences(
  text: string,
  ledger: Pick<EditLedger, "plan" | "applied">,
): string[] {
  const effects = planEffects(ledger);
  const owned = new Set([
    ...effects.moved,
    ...effects.swapped,
    ...effects.rebuilt,
    ...effects.removed,
    ...effects.value,
    ...effects.sides.keys(),
    ...[...effects.netPins].map((p) => p.slice(0, p.lastIndexOf("."))),
  ]);
  if (!owned.size) return [];
  const counts = new Map<string, number>();
  for (const part of partDefinitions(text).values())
    counts.set(part.ref, (counts.get(part.ref) ?? 0) + 1);
  return [...owned].filter((ref) => (counts.get(ref) ?? 0) > 1).sort();
}
