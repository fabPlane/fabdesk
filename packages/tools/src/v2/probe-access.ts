import { kids, parseSexpr, type SNode } from "@fabdesk/board-workflow";
import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { z } from "zod/v4";
import { assertValidKicadPcbSexpr } from "../board-file-rows";
import { jailPath, PROJECT_FILES } from "../fs";
import { ToolError } from "../registry";
import { ok } from "../tools/common";

const identifier = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[^\s\x00-\x1f]+$/);
export const probeTargets = z
  .array(
    z.strictObject({
      ref: identifier,
      pad: identifier,
      side: z.enum(["F", "B"]),
    }),
  )
  .min(1)
  .max(32)
  .describe(
    "Standalone saved-board advisory for exact reference and pad strings. Only screens the pad's own nominal mask opening.",
  );
type Target = z.infer<typeof probeTargets>[number];

const scope =
  "Saved SMD pad's own nominal mask opening only, dimensions in pad axes. Other openings or graphics may expose copper even without a dedicated opening. No plotted coverage, manufacturing, physical probe reach or electrical conclusions.";
const unknown = (reason: string) => ({ status: "UNKNOWN", reason });

async function boundedRead(path: string, limit: number) {
  const info = await stat(path);
  if (!info.isFile() || info.size > limit) throw new ToolError("Probe inspection file limit exceeded", "precondition");
  const file = await open(path, "r");
  try {
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== info.size) throw new ToolError("Incomplete or changing probe input", "precondition");
    return bytes.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

// KiCad 10.0.4 scratch plots used setup even with a conflicting project
// clearance. Require agreement anyway, and never synthesize a missing setup.
function supportedProject(value: unknown, setupMargin: number, path: string[] = []): boolean {
  if (!value || typeof value !== "object") return false;
  const design = path[0] === "board" && path[1] === "design_settings";
  const settings = path.length === 3 && design;
  if (path.length > 64) return false;
  return Object.entries(value).every(([key, item]) => {
    const section =
      (path.length === 0 && key === "board") ||
      (path.length === 1 && path[0] === "board" && key === "design_settings") ||
      (path.length === 2 && design && (key === "rules" || key === "rule_severities"));
    if (section && (!item || typeof item !== "object" || Array.isArray(item))) return false;
    if (!/mask/i.test(key)) {
      if (item && typeof item === "object") return supportedProject(item, setupMargin, [...path, key]);
      return true;
    }
    if (!settings) return false;
    if (path[2] === "rule_severities")
      return key === "solder_mask_bridge" && ["error", "warning", "ignore"].includes(item);
    if (path[2] !== "rules" || typeof item !== "number") return false;
    const length = nm(String(item));
    if (key === "solder_mask_clearance") return length === setupMargin;
    // Web merging and copper clearance do not define the pad's own opening.
    return (key === "solder_mask_min_width" || key === "solder_mask_to_copper_clearance") && length >= 0;
  });
}

async function projectUncertain(dir: string, pcb: string, board: SNode) {
  const setup = single(board, "setup");
  const margin = setup && single(setup, "pad_to_mask_clearance");
  const setupMargin = nm(margin?.[1]);
  for (const rel of new Set([pcb.replace(/\.kicad_pcb$/i, ".kicad_pro"), PROJECT_FILES.boardPro])) {
    try {
      const bytes = await boundedRead(await jailPath(dir, rel), 512 * 1024);
      const project: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (Array.isArray(project) || !supportedProject(project, setupMargin)) return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
  }
  return false;
}

function single(node: SNode, key: string) {
  const matches = kids(node, key);
  return matches.length === 1 ? matches[0] : undefined;
}

// KiCad length resolution in integer nanometres. Reject sub-resolution inputs.
function nm(value: unknown) {
  return typeof value === "string" && /^-?(?:\d{1,4}(?:\.\d{1,6})?|\.\d{1,6})$/.test(value)
    ? Math.round(Number(value) * 1e6)
    : NaN;
}

// Rotations leave lengths in local axes unchanged. Scaling is unsupported.
function angle(value: unknown) {
  return Math.abs(nm(value)) <= 360e6;
}

function position(at: SNode | undefined, allowAngle = true) {
  return (
    at &&
    (at.length === 3 || (allowAngle && at.length === 4 && angle(at[3]))) &&
    Number.isFinite(nm(at[1])) &&
    Number.isFinite(nm(at[2]))
  );
}

function simplePose(fp: SNode) {
  if (!kids(fp, "transform").length) return position(single(fp, "at"));
  const t = single(fp, "transform");
  if (!t || t.length !== 4 || kids(fp, "at").length) return false;
  const scale = single(t, "scale"),
    rotate = single(t, "rotate");
  return (
    scale?.length === 3 &&
    nm(scale[1]) === 1e6 &&
    nm(scale[2]) === 1e6 &&
    rotate?.length === 2 &&
    angle(rotate[1]) &&
    position(single(t, "translate"), false)
  );
}

function simpleShape(pad: SNode) {
  const ratio = single(pad, "roundrect_rratio");
  if (pad[3] !== "roundrect")
    return (pad[3] === "rect" || pad[3] === "circle") && !kids(pad, "roundrect_rratio").length;
  // Libraries use dimensionless ratios with more precision than mm lengths.
  return (
    ratio?.length === 2 &&
    typeof ratio[1] === "string" &&
    /^(?:0|0?\.\d{1,12})$/.test(ratio[1]) &&
    Number(ratio[1]) <= 0.5
  );
}

const padFields = new Set([
  "at",
  "size",
  "roundrect_rratio",
  "layers",
  "solder_mask_margin",
  "solder_paste_margin",
  "solder_paste_margin_ratio",
  "net",
  "pinfunction",
  "pintype",
  "uuid",
  "tstamp",
  "clearance",
  "zone_connect",
  "thermal_bridge_width",
  "thermal_gap",
  "locked",
]);

function screen(board: SNode, fp: SNode, target: Target) {
  const pads = kids(fp, "pad").filter((p) => p[1] === target.pad);
  if (pads.length !== 1) return unknown(pads.length ? "ambiguous_pad" : "pad_not_found");
  const pad = pads[0]!;
  if (
    pad[2] !== "smd" ||
    !simpleShape(pad) ||
    pad.slice(4).some((field) => !Array.isArray(field) || typeof field[0] !== "string" || !padFields.has(field[0]))
  )
    return unknown("unsupported_pad");
  const size = single(pad, "size");
  const w = nm(size?.[1]),
    h = nm(size?.[2]);
  if (
    size?.length !== 3 ||
    !(w > 0 && h > 0) ||
    (pad[3] === "circle" && w !== h) ||
    !simplePose(fp) ||
    !position(single(pad, "at"))
  )
    return unknown("unsupported_geometry");

  const layer = single(fp, "layer"),
    layers = single(pad, "layers")?.slice(1);
  const cu = target.side + ".Cu",
    mask = target.side + ".Mask";
  const table = single(board, "layers");
  if (
    !table ||
    [cu, mask].some((name) => table.filter((entry) => Array.isArray(entry) && entry[1] === name).length !== 1)
  )
    return unknown("missing_or_ambiguous_layers");
  if (layer?.length !== 2 || !layers?.includes(cu) || layer[1] !== cu) return unknown("wrong_or_missing_side");
  if (
    new Set(layers).size !== layers.length ||
    layers.some((l) => l !== cu && l !== mask && l !== target.side + ".Paste")
  )
    return unknown("unsupported_layers");

  if (
    kids(fp, "padstack").length ||
    kids(fp, "overrides").length ||
    kids(fp, "pad_overrides").length ||
    kids(fp, "scale").length ||
    kids(fp, "rotate").length ||
    kids(fp, "mirror").length ||
    kids(fp, "property").some((p) => typeof p[1] === "string" && /mask/i.test(p[1]))
  )
    return unknown("unsupported_footprint");
  const setup = single(board, "setup");
  if (!setup) return unknown("missing_or_ambiguous_setup");
  const minWidth = single(setup, "solder_mask_min_width");
  const bridges = single(setup, "allow_soldermask_bridges_in_footprints");
  if (
    (kids(setup, "solder_mask_min_width").length && (minWidth?.length !== 2 || !(nm(minWidth[1]) >= 0))) ||
    (kids(setup, "allow_soldermask_bridges_in_footprints").length &&
      (bridges?.length !== 2 || (bridges[1] !== "yes" && bridges[1] !== "no")))
  )
    return unknown("unsupported_mask_setting");
  let margin: number | undefined;
  let source = "";
  for (const [node, name, key] of [
    [setup, "setup", "pad_to_mask_clearance"],
    [fp, "footprint", "solder_mask_margin"],
    [pad, "pad", "solder_mask_margin"],
  ] as const) {
    if (
      node.some(
        (f) =>
          Array.isArray(f) &&
          typeof f[0] === "string" &&
          /mask/i.test(f[0]) &&
          f[0] !== key &&
          (node !== setup || !["solder_mask_min_width", "allow_soldermask_bridges_in_footprints"].includes(f[0])),
      )
    )
      return unknown("unsupported_mask_setting");
    if (!kids(node, key).length) continue;
    const field = single(node, key);
    const value = nm(field?.[1]);
    // A local zero may mean inheritance in older files.
    if (field?.length !== 2 || !Number.isFinite(value) || (name !== "setup" && value === 0 && margin !== 0))
      return unknown("ambiguous_margin");
    margin = value;
    source = name;
  }
  if (margin === undefined) return unknown("missing_margin");
  const facts = {
    shape: pad[3],
    sizeMm: [w / 1e6, h / 1e6],
    marginMm: margin / 1e6,
    marginSource: source,
  };
  if (!layers.includes(mask)) return { ...facts, status: "NO_DEDICATED_OPENING", reason: "mask_layer_omitted" };
  const width = w + 2 * margin,
    height = h + 2 * margin;
  if (width <= 0 || height <= 0)
    return { ...facts, status: "NO_DEDICATED_OPENING", reason: "nominal_aperture_collapsed" };
  return { ...facts, status: "POSSIBLY_EXPOSED", nominalOpeningMm: [width / 1e6, height / 1e6] };
}

export async function inspectProbeAccess(dir: string, pcb: string, targets: Target[]) {
  if (!/\.kicad_pcb$/i.test(pcb)) throw new ToolError("Expected a saved .kicad_pcb", "invalid_args");
  const bytes = await boundedRead(await jailPath(dir, pcb), 4 * 1024 * 1024);
  const revision = createHash("sha256").update(bytes).digest("hex");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  assertValidKicadPcbSexpr(text, pcb);
  // parseSexpr doesn't skip comments. Never let a commented pad become evidence.
  let quoted = false,
    lists = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted && c === "\\") i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && (c === ";" || (c === "(" && ++lists > 100_000)))
      throw new ToolError("Unsupported comments or probe scan limit exceeded", "precondition");
  }
  const board = parseSexpr(text);
  const refs = new Map<string, SNode | null>();
  for (const fp of kids(board, "footprint")) {
    const labels = kids(fp, "property").filter((p) => p[1] === "Reference");
    const legacy = kids(fp, "fp_text").filter((t) => t[1] === "reference");
    for (const label of [...labels, ...legacy]) {
      const ref = label[2];
      if (typeof ref === "string") refs.set(ref, refs.has(ref) || labels.length + legacy.length !== 1 ? null : fp);
    }
  }
  const uncertain = await projectUncertain(dir, pcb, board);
  const version = single(board, "version");
  const native =
    version?.length === 2 &&
    typeof version[1] === "string" &&
    /^20\d{6}$/.test(version[1]) &&
    !kids(board, "module").length;
  const probeAccess = targets.map((target) => {
    const fp = refs.get(target.ref);
    const result = !fp
      ? unknown(fp === null ? "ambiguous_reference" : "reference_not_found")
      : !native
        ? unknown("unsupported_board_metadata")
        : uncertain
          ? unknown("unsupported_project_settings")
          : screen(board, fp, target);
    return { ...target, ...result };
  });
  return ok([scope, ...probeAccess.map((row) => JSON.stringify(row))].join("\n"), {
    pcb,
    revision,
    scope,
    probeAccess,
  });
}
