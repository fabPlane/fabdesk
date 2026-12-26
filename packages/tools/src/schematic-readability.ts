import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { kid, kids, parseSexpr, type SNode } from "@fabdesk/board-workflow";
import { ToolError } from "./registry";
import { assertValidKicadSchSexpr, readOwnedSchematicFile } from "./saved-schematic";

// Default KiCad stroke advances in 1/21 of the square font size. Measured
// from repeated glyph origins in KiCad 10.0.4 sch export svg at 2.1 mm.
// Only full-height capitals/digits at the ends, no markup or substitutions.
const advances = new Map<string, number>();
for (const [units, chars] of [
  [10, "I"],
  [16, "JT_"],
  [17, "L"],
  [18, "AFVY"],
  [19, "E"],
  [20, "SXZ0123456789"],
  [21, "BCDGKPR"],
  [22, "HNOQU"],
  [24, "MW"],
  [26, "+-"],
] as const) {
  for (const char of chars) advances.set(char, units);
}

function numeric(value: unknown) {
  if (typeof value !== "string" || !/^-?\d+(?:\.\d+)?$/.test(value)) return null;
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) <= 1e6 ? n : null;
}

type Box = { left: number; top: number; right: number; bottom: number };

function measure(
  node: SNode,
  text: string,
  x: number,
  y: number,
  angle: number | null,
): Box | string {
  const label = node[0] === "label";
  if (!label && node[0] !== "text") return "unsupported outline";
  if (angle === null || !(label ? [0, 90, 180, 270] : [0, 90]).includes(angle))
    return "unsupported rotation";
  if (
    kids(node, "at").length !== 1 ||
    kid(node, "at")?.length !== 4 ||
    kid(node, "mirror") ||
    kid(node, "hide") ||
    kids(node, "effects").length > 1
  )
    return "unsupported placement or style";
  const effects = kid(node, "effects");
  const font = effects && kid(effects, "font");
  const size = font && kid(font, "size");
  const h = numeric(size?.[1]);
  if (!h || h < 1 || h > 3 || numeric(size?.[2]) !== h || size?.length !== 3)
    return "unsupported font size";
  if (
    !effects ||
    font?.length !== 2 ||
    kids(effects, "font").length !== 1 ||
    kids(effects, "justify").length > 1 ||
    effects.slice(1).some((e) => !Array.isArray(e) || (e[0] !== "font" && e[0] !== "justify"))
  )
    return "unsupported style";
  if (text.length > 128 || !/^[A-Z0-9](?:[A-Z0-9_+-]*[A-Z0-9])?$/.test(text))
    return "unsupported glyphs";
  const justify = kid(effects, "justify")?.slice(1) ?? [];
  const left = justify.includes("left"),
    right = justify.includes("right");
  const top = justify.includes("top"),
    bottom = justify.includes("bottom");
  if (
    (left && right) ||
    (top && bottom) ||
    justify.length !== Number(left || right) + Number(top || bottom) ||
    (label && (!bottom || !(angle < 180 ? left : right)))
  )
    return "unsupported justification";

  // KiCad keeps labels upright. 180/270 reverse the anchor end via
  // justification. Positive baseline runs right or up in sheet coordinates.
  const vertical = angle === 90 || angle === 270;
  let width = 0;
  for (const char of text) {
    const advance = advances.get(char);
    if (advance === undefined) return "unsupported glyphs";
    width += (advance * h) / 21;
  }
  const origin = left ? 0 : right ? -width : -width / 2;
  // Inner rectangles, not ink or outline claims. SVG stroke extrema at
  // 1–3 mm leave <0.4h end bearings plus a 0.25 mm vertical note offset.
  // Keep only the common interior of the supported baseline placements.
  const inset = 0.4 * h + (vertical && !label ? 0.25 : 0);
  if (width <= 2 * inset) return "insufficient measurable interior";
  const start = origin + inset,
    end = origin + width - inset;
  const low = h * (bottom ? -1 : top ? 0.1 : -0.45);
  const high = h * (bottom ? -0.5 : top ? 0.6 : 0.1);
  return vertical
    ? { left: x + low, right: x + high, top: y - end, bottom: y - start }
    : { left: x + start, right: x + end, top: y + low, bottom: y + high };
}

async function defaultDrawing(dir: string, projectFile: string) {
  try {
    const data = await readOwnedSchematicFile(dir, resolve(dir, projectFile));
    const drawing = JSON.parse(data.toString()).schematic?.drawing;
    return (
      (drawing?.default_line_thickness ?? 6) === 6 && (drawing?.text_offset_ratio ?? 0.15) === 0.15
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export async function inspectReadability(
  projectDir: string,
  sheet: string,
  projectFile: string,
  limit: number,
) {
  if (isAbsolute(sheet) || sheet.split(/[\\/]/).includes("..") || !sheet.endsWith(".kicad_sch")) {
    throw new ToolError("Use a project-relative .kicad_sch file for readability.", "invalid_args");
  }
  const dir = await realpath(projectDir);
  const bytes = await readOwnedSchematicFile(dir, resolve(dir, sheet)).catch(() => {
    throw new ToolError("Expected an owned, readable schematic file up to 16 MiB.", "precondition");
  });
  const source = bytes.toString();
  assertValidKicadSchSexpr(source, sheet);
  const root = parseSexpr(source);
  const defaults = await defaultDrawing(dir, projectFile);
  type Citation = {
    ref: string;
    kind: string;
    text: string;
    x: number | null;
    y: number | null;
    angle: number | null;
  };
  const measured: Array<Citation & Box> = [];
  const unknown: Array<Citation & { reason: string }> = [];
  const overlaps: Array<{ a: Citation & Box; b: Citation & Box }> = [];
  let scanned = 0,
    unknownCount = 0,
    comparisons = 0,
    truncated = false;
  for (const node of root) {
    if (!Array.isArray(node)) continue;
    const kind = node[0];
    if (
      typeof kind !== "string" ||
      ![
        "label",
        "global_label",
        "hierarchical_label",
        "text",
        "text_box",
        "directive_label",
      ].includes(kind)
    )
      continue;
    if (scanned === 5000) {
      truncated = true;
      break;
    }
    scanned++;
    const at = kid(node, "at");
    const x = numeric(at?.[1]),
      y = numeric(at?.[2]),
      angle = numeric(at?.[3]);
    const uuid = kid(node, "uuid")?.[1];
    const ref = typeof uuid === "string" && uuid ? uuid.slice(0, 64) : `item-${scanned}`;
    const text = typeof node[1] === "string" ? node[1] : "";
    const item = { ref, kind, text: text.slice(0, 128), x, y, angle };
    const box =
      x === null || y === null
        ? "missing position"
        : !defaults
          ? "unsupported project drawing settings"
          : measure(node, text, x, y, angle);
    if (typeof box === "string") {
      unknownCount++;
      if (unknown.length < limit) unknown.push({ ...item, reason: box });
    } else measured.push({ ...item, ...box });
  }

  measured.sort((a, b) => a.left - b.left);
  pairs: for (let i = 0; i < measured.length; i++) {
    const a = measured[i]!;
    for (let j = i + 1; j < measured.length; j++) {
      const b = measured[j]!;
      if (b.left >= a.right - 1e-6) break;
      if (++comparisons > 100000) {
        truncated = true;
        break pairs;
      }
      if (a.x === b.x && a.y === b.y) continue;
      if (Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) <= 1e-6) continue;
      if (overlaps.length === limit) {
        truncated = true;
        break pairs;
      }
      overlaps.push({ a, b });
    }
  }
  return {
    scope: "saved-sheet",
    sheet,
    units: "mm",
    advisory: true,
    method:
      "Inset text bounds for plain KiCad stroke capitals and digits, 1–3 mm. Shared anchors exempt. No wire, pin, symbol or electrical checks.",
    scanned,
    measured: measured.length,
    overlaps,
    unknownCount,
    unknown,
    truncated: truncated || unknownCount > unknown.length,
  };
}
