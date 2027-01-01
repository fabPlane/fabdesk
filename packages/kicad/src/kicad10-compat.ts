/**
 * KiCad 10 compatibility report and conversion.
 *
 * Browser-safe (no node:fs). Keep in sync with
 * TensorFleet/fabplane.com `packages/shared/src/kicad10-compat.ts`.
 *
 * KiCad 10.0 format ceilings observed on shipped KiCad 10 projects:
 * PCB / footprint 20260206, schematic / symbol 20260101.
 */

export const KICAD10_TARGET = "kicad-10" as const;
export const KICAD10_GENERATOR_VERSION = "10.0";
export const KICAD10_PCB_FORMAT = 20260206;
export const KICAD10_SCH_FORMAT = 20260101;

export type KicadSourceFile = {
  path: string;
  text: string;
};

export type CompatFate = "keep" | "convert" | "lost" | "blocked";

export type CompatFinding = {
  fate: CompatFate;
  kind: string;
  file: string;
  count: number;
  summary: string;
};

export type Kicad10FileAction = "copy" | "convert";

export type Kicad10FileReport = {
  path: string;
  action: Kicad10FileAction;
  formatVersion?: number;
  generatorVersion?: string;
};

export type Kicad10CompatReport = {
  target: typeof KICAD10_TARGET;
  newerFormat: boolean;
  canExport: boolean;
  fingerprint: string;
  files: Kicad10FileReport[];
  findings: CompatFinding[];
  warnings: string[];
};

export type Kicad10CompatResult = {
  report: Kicad10CompatReport;
  converted: KicadSourceFile[];
};

type FileKind = "pcb" | "sch" | "mod" | "sym" | "pro" | "other";

type WalkCtx = {
  file: string;
  kind: FileKind;
  newer: boolean;
  findings: Map<string, CompatFinding>;
  blocked: boolean;
  changed: boolean;
};

const WS = /[ \t\r\n]/;

/** S-expression heads KiCad 10 already represents. Unknown heads on a newer file are blocked. */
const KICAD10_HEADS = new Set([
  "kicad_pcb",
  "kicad_sch",
  "kicad_mod",
  "kicad_sym",
  "kicad_dru",
  "version",
  "generator",
  "generator_version",
  "general",
  "thickness",
  "legacy_teardrops",
  "paper",
  "title_block",
  "title",
  "date",
  "rev",
  "company",
  "comment",
  "layers",
  "layer",
  "signal",
  "user",
  "power",
  "jumper",
  "mixed",
  "setup",
  "pad_to_mask_clearance",
  "solder_mask_min_width",
  "pad_to_paste_clearance",
  "pad_to_paste_clearance_ratio",
  "allow_soldermask_bridges_in_footprints",
  "duplicate_pad_numbers_are_jumpers",
  "aux_axis_origin",
  "grid_origin",
  "visible_elements",
  "pcbplotparams",
  "layerselection",
  "plot_on_all_layers_selection",
  "disableapertmacros",
  "usegerberextensions",
  "usegerberattributes",
  "usegerberadvancedattributes",
  "creategerberjobfile",
  "dashed_line_dash_ratio",
  "dashed_line_gap_ratio",
  "svgprecision",
  "plotframeref",
  "mode",
  "useauxorigin",
  "hpglpennumber",
  "hpglpenspeed",
  "hpglpendiameter",
  "pdf_front_fp_property_popups",
  "pdf_back_fp_property_popups",
  "pdf_metadata",
  "pdf_single_document",
  "dxfpolygonmode",
  "dxfimperialunits",
  "dxfuselegacyunit",
  "dxfusepcbnewfont",
  "dxfminlinewidth",
  "psnegative",
  "psa4output",
  "plotreference",
  "plotvalue",
  "plotfptext",
  "plotothertext",
  "sketchpadsongerbers",
  "sketchpadsonfab",
  "sketchdnponfab",
  "hidednponfab",
  "crossoutdnponfab",
  "plot_black_and_white",
  "plotpadnumbers",
  "tentviasfront",
  "tentviasback",
  "coverviasfront",
  "coverviasback",
  "covering",
  "plugviasfront",
  "plugviasback",
  "plugging",
  "capping",
  "filling",
  "hidevias",
  "parentheses",
  "pngantialias",
  "pngdpi",
  "subtractmaskfromsilk",
  "outputformat",
  "mirror",
  "drillshape",
  "scaleselection",
  "outputdirectory",
  "net",
  "net_name",
  "net_class",
  "add_net",
  "clearance",
  "trace_width",
  "via_dia",
  "via_drill",
  "uvia_dia",
  "uvia_drill",
  "diff_pair_width",
  "diff_pair_gap",
  "embedded_fonts",
  "uuid",
  "path",
  "sheetname",
  "sheetfile",
  "sheet_name",
  "sheet_file",
  "footprint",
  "at",
  "descr",
  "tags",
  "attr",
  "smd",
  "through_hole",
  "virtual",
  "exclude_from_pos_files",
  "exclude_from_bom",
  "allow_missing_courtyard",
  "dnp",
  "unlocked",
  "locked",
  "hide",
  "tstamp",
  "fp_line",
  "fp_rect",
  "fp_circle",
  "fp_arc",
  "fp_poly",
  "fp_curve",
  "fp_text",
  "fp_text_box",
  "gr_line",
  "gr_rect",
  "gr_circle",
  "gr_arc",
  "gr_poly",
  "gr_curve",
  "gr_text",
  "gr_text_box",
  "gr_bbox",
  "start",
  "mid",
  "end",
  "center",
  "angle",
  "sweep",
  "stroke",
  "width",
  "type",
  "default",
  "dash",
  "dash_dot",
  "dot",
  "solid",
  "fill",
  "none",
  "yes",
  "no",
  "true",
  "false",
  "effects",
  "font",
  "face",
  "size",
  "italic",
  "bold",
  "justify",
  "left",
  "right",
  "top",
  "bottom",
  "knockout",
  "color",
  "property",
  "reference",
  "value",
  "datasheet",
  "description",
  "ki_fp_filters",
  "pad",
  "drill",
  "oval",
  "offset",
  "roundrect_rratio",
  "chamfer",
  "chamfer_ratio",
  "pinfunction",
  "pintype",
  "primitives",
  "options",
  "anchor",
  "rect",
  "roundrect",
  "circle",
  "trapezoid",
  "custom",
  "zone",
  "hatch",
  "connect_pads",
  "min_thickness",
  "filled_areas_thickness",
  "thermal_gap",
  "thermal_bridge_width",
  "thermal_bridge_angle",
  "smoothing",
  "radius",
  "island_removal_mode",
  "island_area_min",
  "keepout",
  "tracks",
  "vias",
  "pads",
  "copperpour",
  "footprints",
  "priority",
  "polygon",
  "filled_polygon",
  "pts",
  "xy",
  "segment",
  "arc",
  "via",
  "micro_via",
  "blind",
  "zone_connect",
  "thermal_width",
  "teardrop",
  "best_length_ratio",
  "max_length",
  "best_width_ratio",
  "max_width",
  "curve_points",
  "filter_ratio",
  "target",
  "via_pad",
  "track_end",
  "dimension",
  "format",
  "units",
  "units_format",
  "precision",
  "suppress_zeroes",
  "style",
  "leader",
  "height",
  "orientation",
  "border",
  "image",
  "data",
  "scale",
  "model",
  "rotate",
  "translate",
  "xyz",
  "3d",
  "opacity",
  "offset",
  "group",
  "members",
  "lib_id",
  "in_bom",
  "on_board",
  "dnp",
  "symbol",
  "extends",
  "pin",
  "pin_names",
  "pin_numbers",
  "offset",
  "hide",
  "unit",
  "body_style",
  "instance",
  "project",
  "instances",
  "reference",
  "wire",
  "bus",
  "bus_entry",
  "junction",
  "no_connect",
  "text",
  "label",
  "global_label",
  "hierarchical_label",
  "netclass_flag",
  "directive_label",
  "sheet",
  "sheet_instances",
  "symbol_instances",
  "hierarchical_label",
  "pin",
  "shape",
  "rectangle",
  "polyline",
  "circle",
  "arc",
  "bezier",
  "name",
  "number",
  "electrical_type",
  "lib_symbols",
  "embedded_fonts",
  "paper",
  "bus_alias",
  "rule_area",
  "group",
  "text_box",
  "table",
  "table_cell",
  "span",
  "fields_autoplaced",
  "private_layers",
  "tenting",
  "front",
  "back",
  "both",
  "solder_mask_margin",
  "solder_paste_margin",
  "solder_paste_margin_ratio",
  "zone_connect",
  "clearance",
  "die_length",
  "thermal_bridge_angle",
  "padstack",
  "layers",
  "copper",
  "mask",
  "paste",
  "tented",
  "not_tented",
  "shape",
  "roundrect",
  "custom",
  "options",
  "clearance",
  "outline",
  "netclass",
  "tuning_profile",
  "trackwidth",
  "via_sizes",
  "kicad_sch",
  "lib_symbols",
  "symbol",
  "property",
  "uuid",
  "at",
  "effects",
  "sheet_instances",
  "symbol_instances",
  "embedded_fonts",
  "fp-lib-table",
  "sym-lib-table",
  "lib",
  "name",
  "type",
  "uri",
  "options",
  "descr",
  "in_bom",
  "on_board",
  "exclude_from_sim",
  "duplicate_sheet_pins_action",
  "drawing_sheet",
  "sheet_flag",
]);

const LOST_HEADS = new Set(["custom_property"]);

export function kicadFileKind(path: string): FileKind {
  const lower = path.replace(/\\/g, "/").toLowerCase();
  if (lower.endsWith(".kicad_pcb")) return "pcb";
  if (lower.endsWith(".kicad_sch")) return "sch";
  if (lower.endsWith(".kicad_mod")) return "mod";
  if (lower.endsWith(".kicad_sym")) return "sym";
  if (lower.endsWith(".kicad_pro")) return "pro";
  return "other";
}

export function kicad10FormatCeiling(kind: FileKind): number | null {
  if (kind === "pcb" || kind === "mod") return KICAD10_PCB_FORMAT;
  if (kind === "sch" || kind === "sym") return KICAD10_SCH_FORMAT;
  return null;
}

export function parseGeneratorVersion(value: string): [number, number, number] {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(value);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

export function generatorNewerThanKicad10(value: string): boolean {
  const [major, minor] = parseGeneratorVersion(value);
  return major > 10 || (major === 10 && minor > 0);
}

export async function fingerprintKicadFiles(
  files: readonly KicadSourceFile[],
): Promise<string> {
  const ordered = [...files].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const payload = ordered
    .map((file) => `${file.path}\n${file.text}`)
    .join("\n\u001e\n");
  return sha256Hex(payload);
}

export async function analyzeKicad10Compat(
  files: readonly KicadSourceFile[],
): Promise<Kicad10CompatResult> {
  if (files.length === 0) {
    return {
      report: {
        target: KICAD10_TARGET,
        newerFormat: false,
        canExport: false,
        fingerprint: await fingerprintKicadFiles(files),
        files: [],
        findings: [
          {
            fate: "blocked",
            kind: "empty",
            file: "",
            count: 1,
            summary: "No KiCad source files were found to export.",
          },
        ],
        warnings: [
          "Open a project that contains a .kicad_pcb, .kicad_sch, or .kicad_pro file.",
        ],
      },
      converted: [],
    };
  }

  const converted: KicadSourceFile[] = [];
  const fileReports: Kicad10FileReport[] = [];
  const findings = new Map<string, CompatFinding>();
  let newerFormat = false;
  let blocked = false;

  for (const file of files) {
    const kind = kicadFileKind(file.path);
    const header = readFormatHeader(file.text, kind);
    const fileNewer =
      header.newerFormat ||
      /\(\s*transform\b/.test(file.text) ||
      /\(\s*custom_property\b/.test(file.text);
    newerFormat ||=
      header.newerFormat ||
      Boolean(
        header.generatorVersion &&
          generatorNewerThanKicad10(header.generatorVersion),
      );
    if (kind === "other" || (!fileNewer && kind !== "pro")) {
      converted.push({ path: file.path, text: file.text });
      fileReports.push(fileReport(file.path, "copy", header));
      note(
        findings,
        "keep",
        "file",
        file.path,
        "Already representable in KiCad 10; copied unchanged.",
      );
      continue;
    }
    if (kind === "pro") {
      const jsonResult = convertProjectFile(file, findings);
      converted.push({ path: file.path, text: jsonResult.text });
      fileReports.push(
        fileReport(file.path, jsonResult.changed ? "convert" : "copy", header),
      );
      blocked ||= jsonResult.blocked;
      continue;
    }

    const ctx: WalkCtx = {
      file: file.path,
      kind,
      newer: fileNewer,
      findings,
      blocked: false,
      changed: false,
    };
    const text = rewriteDocument(file.text, ctx);
    newerFormat ||= fileNewer;
    blocked ||= ctx.blocked;
    converted.push({ path: file.path, text });
    fileReports.push(
      fileReport(file.path, ctx.changed ? "convert" : "copy", header),
    );
    if (!ctx.changed && !ctx.blocked) {
      note(
        findings,
        "keep",
        "file",
        file.path,
        "Already representable in KiCad 10; copied unchanged.",
      );
    }
  }

  const canExport = !blocked;
  const warnings: string[] = [];
  if (newerFormat) {
    warnings.push(
      "This project uses a newer KiCad format than KiCad 10. Review the report before exporting a separate copy.",
    );
  }
  if (!canExport) {
    warnings.push(
      "Export is blocked until every construct that cannot be converted safely is removed or replaced.",
    );
  }

  return {
    report: {
      target: KICAD10_TARGET,
      newerFormat,
      canExport,
      fingerprint: await fingerprintKicadFiles(files),
      files: fileReports,
      findings: [...findings.values()].sort(
        (a, b) =>
          fateRank(a.fate) - fateRank(b.fate) || a.kind.localeCompare(b.kind),
      ),
      warnings,
    },
    converted,
  };
}

export function formatKicad10CompatText(report: Kicad10CompatReport): string {
  const lines = [
    report.newerFormat
      ? "This project uses a newer KiCad format than KiCad 10."
      : "This project is already within the KiCad 10 format.",
    report.canExport
      ? "A separate KiCad 10 copy can be written after you accept this report. The original project is left untouched."
      : "Export is blocked: a construct cannot be converted safely.",
    "",
  ];
  const groups: Record<CompatFate, CompatFinding[]> = {
    keep: [],
    convert: [],
    lost: [],
    blocked: [],
  };
  for (const finding of report.findings) groups[finding.fate].push(finding);
  const labels: Record<CompatFate, string> = {
    keep: "Keep",
    convert: "Convert",
    lost: "Lost",
    blocked: "Cannot convert",
  };
  for (const fate of ["keep", "convert", "lost", "blocked"] as const) {
    const items = groups[fate];
    if (items.length === 0) continue;
    lines.push(`${labels[fate]}:`);
    for (const item of items) {
      const where = item.file ? ` (${item.file})` : "";
      lines.push(`- ${item.kind}${where} ×${item.count}: ${item.summary}`);
    }
    lines.push("");
  }
  if (report.warnings.length) {
    lines.push("Warnings:");
    for (const warning of report.warnings) lines.push(`- ${warning}`);
  }
  return lines.join("\n").trim();
}

export function formatKicad10CompatMarkdown(
  report: Kicad10CompatReport,
): string {
  const lines = [
    "# KiCad 10 compatibility report",
    "",
    report.newerFormat
      ? "This project uses a **newer KiCad format** than KiCad 10."
      : "This project is already within the KiCad 10 format.",
    "",
    report.canExport
      ? "Export was accepted. This folder is a separate copy; the original project was not modified."
      : "Export was not written because a construct cannot be converted safely.",
    "",
    `Fingerprint: \`${report.fingerprint}\``,
    "",
    "## Files",
    "",
  ];
  for (const file of report.files) {
    const extras = [
      ...(file.formatVersion !== undefined
        ? [`format ${file.formatVersion}`]
        : []),
      ...(file.generatorVersion ? [`generator ${file.generatorVersion}`] : []),
    ];
    lines.push(
      `- \`${file.path}\` — ${file.action}${extras.length ? ` (${extras.join(", ")})` : ""}`,
    );
  }
  lines.push("", "## Findings", "");
  for (const finding of report.findings) {
    const where = finding.file ? ` in \`${finding.file}\`` : "";
    lines.push(
      `- **${finding.fate}** \`${finding.kind}\`${where} ×${finding.count} — ${finding.summary}`,
    );
  }
  if (report.warnings.length) {
    lines.push("", "## Warnings", "");
    for (const warning of report.warnings) lines.push(`- ${warning}`);
  }
  lines.push("");
  return lines.join("\n");
}

function fileReport(
  path: string,
  action: Kicad10FileAction,
  header: { version: number | null; generatorVersion: string | null },
): Kicad10FileReport {
  return {
    path,
    action,
    ...(header.version !== null ? { formatVersion: header.version } : {}),
    ...(header.generatorVersion
      ? { generatorVersion: header.generatorVersion }
      : {}),
  };
}

function fateRank(fate: CompatFate): number {
  return { blocked: 0, lost: 1, convert: 2, keep: 3 }[fate];
}

function note(
  findings: Map<string, CompatFinding>,
  fate: CompatFate,
  kind: string,
  file: string,
  summary: string,
): void {
  const key = `${fate}:${kind}:${file}`;
  const existing = findings.get(key);
  if (existing) {
    existing.count += 1;
    return;
  }
  findings.set(key, { fate, kind, file, count: 1, summary });
}

function readFormatHeader(
  text: string,
  kind: FileKind,
): {
  version: number | null;
  generatorVersion: string | null;
  newerFormat: boolean;
} {
  const versionMatch = /\(\s*version\s+(\d+)/.exec(text);
  const generatorMatch = /\(\s*generator_version\s+"([^"]*)"/.exec(text);
  const version = versionMatch ? Number(versionMatch[1]) : null;
  const generatorVersion = generatorMatch?.[1] ?? null;
  const ceiling = kicad10FormatCeiling(kind);
  const newerFormat =
    (version !== null && ceiling !== null && version > ceiling) ||
    (generatorVersion !== null && generatorNewerThanKicad10(generatorVersion));
  return { version, generatorVersion, newerFormat };
}

function convertProjectFile(
  file: KicadSourceFile,
  findings: Map<string, CompatFinding>,
): { text: string; changed: boolean; blocked: boolean } {
  try {
    JSON.parse(file.text) as unknown;
  } catch {
    note(
      findings,
      "blocked",
      "invalid_project",
      file.path,
      ".kicad_pro is not valid JSON, so a KiCad 10 copy cannot be written safely.",
    );
    return { text: file.text, changed: false, blocked: true };
  }
  note(
    findings,
    "keep",
    "project_file",
    file.path,
    "KiCad project JSON is copied unchanged.",
  );
  return { text: file.text, changed: false, blocked: false };
}

function rewriteDocument(src: string, ctx: WalkCtx): string {
  const start = skipWs(src, 0);
  if (src[start] !== "(") {
    note(
      ctx.findings,
      "blocked",
      "invalid_sexpr",
      ctx.file,
      "File is not a KiCad S-expression document.",
    );
    ctx.blocked = true;
    return src;
  }
  const rewritten = rewriteList(src, start, ctx);
  return rewritten.text + src.slice(rewritten.end);
}

function rewriteList(
  src: string,
  open: number,
  ctx: WalkCtx,
): { text: string; end: number } {
  let i = open + 1;
  i = skipWs(src, i);
  if (i >= src.length) return { text: src.slice(open), end: src.length };
  const headTok = parseAtom(src, i);
  const head = unquote(headTok.raw);
  i = headTok.end;
  const children: { start: number; end: number; text: string }[] = [];
  while (i < src.length) {
    i = skipWs(src, i);
    if (i >= src.length) break;
    if (src[i] === ")") {
      const end = i + 1;
      const converted = convertList(src, open, end, head, children, ctx);
      return { text: converted, end };
    }
    if (src[i] === "(") {
      const child = rewriteList(src, i, ctx);
      children.push({ start: i, end: child.end, text: child.text });
      i = child.end;
      continue;
    }
    const atom = parseAtom(src, i);
    children.push({ start: i, end: atom.end, text: atom.raw });
    i = atom.end;
  }
  note(
    ctx.findings,
    "blocked",
    "unclosed_list",
    ctx.file,
    `Unclosed S-expression list starting with ${head}.`,
  );
  ctx.blocked = true;
  return { text: src.slice(open), end: src.length };
}

function convertList(
  src: string,
  open: number,
  end: number,
  head: string,
  children: { start: number; end: number; text: string }[],
  ctx: WalkCtx,
): string {
  if (head === "custom_property") {
    note(
      ctx.findings,
      "lost",
      "custom_property",
      ctx.file,
      "Nightly custom_property metadata is not in KiCad 10; it is omitted.",
    );
    ctx.changed = true;
    return "";
  }

  if (head === "version" && children.length >= 1) {
    const ceiling = kicad10FormatCeiling(ctx.kind);
    const value = Number(unquote(children[0]!.text));
    if (ceiling !== null && Number.isFinite(value) && value > ceiling) {
      note(
        ctx.findings,
        "convert",
        "format_version",
        ctx.file,
        `File format ${value} is newer than KiCad 10 (${ceiling}); the copy records ${ceiling}.`,
      );
      ctx.changed = true;
      return `(version ${ceiling})`;
    }
  }

  if (head === "generator_version" && children.length >= 1) {
    const value = unquote(children[0]!.text);
    if (generatorNewerThanKicad10(value)) {
      note(
        ctx.findings,
        "convert",
        "generator_version",
        ctx.file,
        `generator_version ${value} is newer than KiCad 10; the copy records "${KICAD10_GENERATOR_VERSION}".`,
      );
      ctx.changed = true;
      return `(generator_version "${KICAD10_GENERATOR_VERSION}")`;
    }
  }

  if (head === "transform") {
    const converted = convertTransform(
      children.map((child) => child.text),
      ctx,
    );
    if (converted) {
      ctx.changed = true;
      return converted;
    }
    return src.slice(open, end);
  }

  if (ctx.newer && !isKnownHead(head)) {
    note(
      ctx.findings,
      "blocked",
      `unknown:${head}`,
      ctx.file,
      `\`(${head} …)\` has no KiCad 10 representation, so a copy is not written.`,
    );
    ctx.blocked = true;
  }

  const rebuilt = rebuildList(src, open, end, head, children);
  if (rebuilt !== src.slice(open, end)) ctx.changed = true;
  return rebuilt;
}

function convertTransform(childTexts: string[], ctx: WalkCtx): string | null {
  let x = 0;
  let y = 0;
  let rotation: number | null = null;
  let scaleX = 1;
  let scaleY = 1;
  let sawTranslate = false;
  for (const child of childTexts) {
    const inner = child.trim();
    const translate =
      /^\(\s*translate\s+([^\s)]+)\s+([^\s)]+)(?:\s+([^\s)]+))?\s*\)$/.exec(
        inner,
      );
    const rotate = /^\(\s*rotate\s+([^\s)]+)\s*\)$/.exec(inner);
    const scale = /^\(\s*scale\s+([^\s)]+)(?:\s+([^\s)]+))?\s*\)$/.exec(inner);
    if (translate) {
      const z = translate[3] !== undefined ? Number(translate[3]) : 0;
      x = Number(translate[1]);
      y = Number(translate[2]);
      if (
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        (translate[3] !== undefined && (!Number.isFinite(z) || z !== 0))
      ) {
        note(
          ctx.findings,
          "blocked",
          "transform_3d",
          ctx.file,
          "A 3D or non-numeric footprint transform cannot be represented as KiCad 10 (at x y r).",
        );
        ctx.blocked = true;
        return null;
      }
      sawTranslate = true;
      continue;
    }
    if (rotate) {
      rotation = Number(rotate[1]);
      if (!Number.isFinite(rotation)) {
        note(
          ctx.findings,
          "blocked",
          "transform_rotate",
          ctx.file,
          "A non-numeric rotate in transform cannot be converted.",
        );
        ctx.blocked = true;
        return null;
      }
      continue;
    }
    if (scale) {
      scaleX = Number(scale[1]);
      scaleY = Number(scale[2] ?? scale[1]);
      if (
        !Number.isFinite(scaleX) ||
        !Number.isFinite(scaleY) ||
        scaleX !== 1 ||
        scaleY !== 1
      ) {
        note(
          ctx.findings,
          "blocked",
          "transform_scale",
          ctx.file,
          "A scaled footprint transform cannot be represented as KiCad 10 (at x y r).",
        );
        ctx.blocked = true;
        return null;
      }
      continue;
    }
    note(
      ctx.findings,
      "blocked",
      "transform_unknown",
      ctx.file,
      "A transform child other than translate/rotate/scale cannot be converted safely.",
    );
    ctx.blocked = true;
    return null;
  }
  if (!sawTranslate) {
    note(
      ctx.findings,
      "blocked",
      "transform_translate",
      ctx.file,
      "A transform without translate cannot be converted to (at …).",
    );
    ctx.blocked = true;
    return null;
  }
  note(
    ctx.findings,
    "convert",
    "footprint_transform",
    ctx.file,
    "Nightly (transform translate/rotate/scale) is written as KiCad 10 (at x y r).",
  );
  if (rotation && rotation !== 0)
    return `(at ${fmtNum(x)} ${fmtNum(y)} ${fmtNum(rotation)})`;
  return `(at ${fmtNum(x)} ${fmtNum(y)})`;
}

function rebuildList(
  src: string,
  open: number,
  end: number,
  _head: string,
  children: { start: number; end: number; text: string }[],
): string {
  let cursor = open;
  let out = "";
  let dropped = false;
  for (const child of children) {
    const gap = src.slice(cursor, child.start);
    if (child.text === "") {
      dropped = true;
      cursor = child.end;
      continue;
    }
    out += gap + child.text;
    cursor = child.end;
  }
  out += src.slice(cursor, end);
  if (
    !dropped &&
    children.every(
      (child, index) =>
        child.text === src.slice(child.start, child.end) || index < 0,
    )
  ) {
    return src.slice(open, end);
  }
  return out.startsWith("(") ? out : src.slice(open, end);
}

function isKnownHead(head: string): boolean {
  if (KICAD10_HEADS.has(head)) return true;
  if (LOST_HEADS.has(head)) return true;
  if (/^-?\d+(\.\d+)?$/.test(head)) return true;
  if (head.startsWith('"') && head.endsWith('"')) return true;
  if (/^[FB]\.[A-Za-z0-9_.]+$/.test(head)) return true;
  if (/^[A-Z]{1,4}\d+$/.test(head)) return true;
  return false;
}

function skipWs(src: string, i: number): number {
  while (i < src.length && WS.test(src[i]!)) i += 1;
  return i;
}

function parseAtom(src: string, i: number): { raw: string; end: number } {
  if (src[i] === '"') {
    let j = i + 1;
    while (j < src.length) {
      if (src[j] === "\\") {
        j += 2;
        continue;
      }
      if (src[j] === '"') return { raw: src.slice(i, j + 1), end: j + 1 };
      j += 1;
    }
    return { raw: src.slice(i), end: src.length };
  }
  let j = i;
  while (
    j < src.length &&
    src[j] !== "(" &&
    src[j] !== ")" &&
    !WS.test(src[j]!)
  )
    j += 1;
  return { raw: src.slice(i, j), end: j };
}

function unquote(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return raw;
}

function fmtNum(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(value);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** Avoid calling rewriteList twice in rewriteDocument. */
export function convertKicadDocumentForTest(
  src: string,
  file = "board.kicad_pcb",
): { text: string; blocked: boolean } {
  const ctx: WalkCtx = {
    file,
    kind: kicadFileKind(file),
    newer: true,
    findings: new Map(),
    blocked: false,
    changed: false,
  };
  return { text: rewriteDocument(src, ctx), blocked: ctx.blocked };
}
