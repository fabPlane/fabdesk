import { child, children, footprintValue, layerOf, numberAt } from "./board-features";
import { box, disk, type Shape } from "./assembly-geometry";

type Footprint = Parameters<typeof child>[0];
const tin = "#abb4c0";
const dark = "#31363d";

// Display only. Do not use silkscreen, routing, text or courtyards as a
// mechanical outline. Prefer the maker's fabrication outline over pad spans.
export function envelope(fp: Footprint): Shape[] {
  const pkg = String(fp[1]).split(":").pop() ?? "";
  const value = footprintValue(fp);
  if (
    /testpoint|fiducial|mountinghole|solderwire|jumper|nettie|logo|edge.connector|pinsocket|antenna|speaker/i.test(
      String(fp[1]),
    )
  )
    return [];
  const pads = children(fp, "pad").filter(
    (p) => p[1] && ["smd", "thru_hole"].includes(String(p[2])),
  );
  if (pads.length > 256) return [];
  const rotation = numberAt(child(fp, "at"), 3) ?? 0;
  const contacts = pads.map((p) => {
    const at = child(p, "at"),
      size = child(p, "size");
    // KiCad stores pad angles in board coordinates, unlike pad centres.
    const swap = Math.abs((numberAt(at, 3) ?? 0) - rotation) % 180 === 90;
    return {
      x: numberAt(at, 1) ?? NaN,
      y: numberAt(at, 2) ?? NaN,
      w: numberAt(size, swap ? 2 : 1) ?? NaN,
      h: numberAt(size, swap ? 1 : 2) ?? NaN,
      hole: numberAt(child(p, "drill"), 1) ?? 0,
    };
  });
  if (
    contacts.some(
      (p) =>
        !Number.isFinite(p.x + p.y + p.w + p.h + p.hole) ||
        Math.max(Math.abs(p.x), Math.abs(p.y)) > 250 ||
        p.w <= 0 ||
        p.h <= 0 ||
        p.w > 60 ||
        p.h > 60 ||
        p.hole < 0 ||
        p.hole > 20,
    )
  )
    return [];
  const points: number[][] = [];
  for (const shape of [...children(fp, "fp_rect"), ...children(fp, "fp_line")]) {
    if (layerOf(shape) !== "F.Fab") continue;
    for (const key of ["start", "end"]) {
      const p = child(shape, key),
        x = numberAt(p, 1),
        y = numberAt(p, 2);
      if (x !== null && y !== null) points.push([x, y]);
    }
    if (points.length > 1024) return [];
  }
  const extent = (a: number[]) => [Math.min(...a), Math.max(...a)] as const;
  const [left, right] = extent(points.map((p) => p[0]!)),
    [top, bottom] = extent(points.map((p) => p[1]!));
  const fab = right > left && bottom > top;
  const [x1, x2] = extent(contacts.map((p) => p.x)),
    [y1, y2] = extent(contacts.map((p) => p.y));
  const dims =
    /(?:^|[_, -])(?:L)?([1-9]\d?(?:\.\d+)?|0\.\d+)(?:[x×*]|-W)(\d+(?:\.\d+)?)(?:[x×*](\d+(?:\.\d+)?))?(?:mm|\b|_)/i.exec(
      pkg,
    );
  const metric = /(?:SMD|_)(\d\d)(\d\d)(?:Metric|[-_]|$)/i.exec(pkg);
  const x = fab ? (left + right) / 2 : contacts.length ? (x1 + x2) / 2 : 0;
  const y = fab ? (top + bottom) / 2 : contacts.length ? (y1 + y2) / 2 : 0;
  // Imperial chip size codes specify hundredths of an inch.
  const imperial = /^[RCL](\d\d)(\d\d)$/i.exec(pkg);
  const lead = Math.min(2, ...contacts.map((p) => Math.min(p.w, p.h)));
  const two = contacts.length === 2;
  const round = /(?:^|[_, ])D=?(\d+(?:\.\d+)?)mm/i.exec(pkg);
  const width = fab
    ? right - left
    : dims
      ? Number(dims[1])
      : metric
        ? Number(metric[1]) / 10
        : round
          ? Number(round[1])
          : imperial
            ? Number(imperial[1]) * 0.254
            : contacts.length >= 2
              ? Math.max(lead, x2 - x1 + (two ? 0.2 : -0.25) * lead)
              : 0;
  const depth = fab
    ? bottom - top
    : dims
      ? Number(dims[2])
      : metric
        ? Number(metric[2]) / 10
        : round
          ? width
          : imperial
            ? Number(imperial[2]) * 0.254
            : contacts.length >= 2
              ? Math.max(lead, y2 - y1 + (two ? 0.2 : -0.25) * lead)
              : 0;
  const height = children(fp, "property").find((p) =>
    /^height(?: \(mm\))?$/i.test(String(p[1])),
  )?.[2];
  const explicit = /^(\d+(?:\.\d+)?)\s*(?:mm)?$/i.exec(String(height));
  const z = Number(
    explicit?.[1] ??
      dims?.[3] ??
      Math.min(6, Math.max(0.25, Math.min(width, depth) * (two ? 0.65 : 0.32))),
  );
  if (
    ![width, depth, z].every((n) => n >= 0.08 && n <= 150) ||
    Math.max(Math.abs(x), Math.abs(y)) > 250
  )
    return [];
  const color = /capacitor|^C\d/i.test(pkg + " " + value) ? "#ad7c50" : dark;
  const shapes = [
    round
      ? disk("Estimated body", color, x, y, 0.06, width, z)
      : box(
          "Estimated body",
          color,
          x,
          y,
          0.06,
          width,
          depth,
          z,
          Math.min(0.24, width * 0.1, depth * 0.1),
        ),
  ];
  for (const p of contacts) {
    if (p.hole) shapes.push(disk("Pin", tin, p.x, p.y, -2, p.hole * 0.65, 2.15));
    else
      shapes.push(box("Contact", tin, p.x, p.y, 0, p.w * 0.8, p.h * 0.8, Math.min(0.3, z * 0.6)));
  }
  if (contacts.length > 2) {
    const i = pads.findIndex((p) => p[1] === "1");
    if (i >= 0) {
      const p = contacts[i]!,
        d = Math.min(0.55, width * 0.12, depth * 0.12);
      shapes.push(
        disk(
          "Pin one",
          "#c6cbd0",
          x + Math.sign(p.x - x) * width * 0.31,
          y + Math.sign(p.y - y) * depth * 0.31,
          z + 0.06,
          d,
          0.015,
        ),
      );
    }
  }
  return shapes;
}
