import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { basename, join, posix, relative, sep } from "node:path";
import { diffBoards } from "./diff";
import { snapshotFromKicadPcb } from "./kicad-pcb";
import {
  childBlocks,
  childNamed,
  parseAt,
  parseXy,
  propertyValue,
  quoted,
  roundMm,
  topLevelBlocks,
} from "./sexpr";
import type {
  BoardDiff,
  BoardSnapshot,
  ComponentSnapshot,
  DiffOptions,
  NetSnapshot,
  Point,
  TrackSnapshot,
  ViaSnapshot,
  ZoneSnapshot,
} from "./types";

export type DesignSourceFileKind =
  | "schematic"
  | "pcb"
  | "project"
  | "dru"
  | "library"
  | "lib-table"
  | "netlist"
  | "other";

export type DesignSourceFile = {
  path: string;
  sha256: string;
  bytes: number;
  kind: DesignSourceFileKind;
};

export type SchematicPinIntent = {
  pinNumber: string;
  signalName?: string;
  electricalType?: string;
  padNumber?: string;
};

export type SchematicComponentIntent = {
  ref: string;
  sheetInstancePath: string;
  symbolIdentity?: string;
  unit: number;
  value?: string;
  footprint?: string;
  libId?: string;
  schX?: number;
  schY?: number;
  schRotation?: number;
  pins: SchematicPinIntent[];
  file?: string;
};

export type SchematicNetNodeIntent = {
  ref: string;
  pinNumber: string;
  signalName?: string;
  sheetInstancePath?: string;
  symbolIdentity?: string;
  unit?: number;
};

export type SchematicNetIntent = {
  name: string;
  code?: number;
  nodes: SchematicNetNodeIntent[];
};

export type SchematicAmbiguity = {
  kind: "duplicate-ref" | "unmapped-pin" | "ambiguous-pad" | "unresolved-label";
  ref?: string;
  pinNumber?: string;
  signalName?: string;
  detail: string;
  file?: string;
};

export type SchematicIntentView = {
  present: boolean;
  source: "kicad-xml" | "kicad-sch" | "combined" | "none";
  components: SchematicComponentIntent[];
  nets: SchematicNetIntent[];
  ambiguities: SchematicAmbiguity[];
};

export type PcbFootprintAssignment = ComponentSnapshot & {
  locked?: boolean;
};

export type PcbAssignmentsView = {
  present: boolean;
  components: PcbFootprintAssignment[];
  nets: NetSnapshot[];
  outline: Point[];
  outlinePaths?: Point[][];
  stackupLayers: string[];
  rulesPresent: boolean;
};

export type PhysicalCopperView = {
  present: boolean;
  tracks: TrackSnapshot[];
  vias: ViaSnapshot[];
  zones: ZoneSnapshot[];
  keepouts: ZoneSnapshot[];
};

export type NativeObjectKind =
  | "label"
  | "global_label"
  | "hierarchical_label"
  | "wire"
  | "junction"
  | "no_connect"
  | "symbol"
  | "sheet"
  | "footprint"
  | "segment"
  | "arc"
  | "via"
  | "zone";

export type NativeObjectScope = "local" | "global" | "hierarchical" | "sheet" | "board";

export type NativeObjectEntry = {
  file: string;
  kind: NativeObjectKind;
  scope: NativeObjectScope;
  id?: string;
  name?: string;
  position?: { x: number; y: number; rotation?: number };
  span?: { start: Point; end: Point };
};

export type NativeObjectsView = {
  byFile: Record<string, NativeObjectEntry[]>;
  totalCount: number;
};

export type DesignRevision = {
  schema: 1;
  revisionId: string;
  sourceFiles: DesignSourceFile[];
  schematicIntent: SchematicIntentView;
  pcbAssignments: PcbAssignmentsView;
  physicalCopper: PhysicalCopperView;
  nativeObjects: NativeObjectsView;
};

export type CaptureDesignFileInput = {
  path: string;
  content: string | Uint8Array;
  kind?: DesignSourceFileKind;
};

export type CaptureDesignRevisionInput = {
  files: CaptureDesignFileInput[];
  kicadXmlNetlist?: string;
  /** Optional relative path of the active root schematic (scopes sheet hierarchy). */
  rootSchematic?: string;
};

export type NativeObjectsDiff = {
  added: NativeObjectEntry[];
  removed: NativeObjectEntry[];
  unchangedCount: number;
};

export type SchematicPcbParity = {
  status: "matched" | "mismatched" | "unverified" | "inapplicable";
  reason?: string;
  schematicOnlyComponents: string[];
  pcbOnlyComponents: string[];
  valueMismatches: Array<{ ref: string; schematic?: string; pcb?: string }>;
  footprintMismatches: Array<{ ref: string; schematic?: string; pcb?: string }>;
  netMembershipMismatches: Array<{
    net: string;
    schematicOnlyPins: string[];
    pcbOnlyPins: string[];
  }>;
  ambiguousMatches: SchematicAmbiguity[];
};

export type DesignRevisionDiff = {
  fromRevisionId: string;
  toRevisionId: string;
  sourceFiles: {
    added: DesignSourceFile[];
    removed: DesignSourceFile[];
    changed: Array<{ path: string; before: DesignSourceFile; after: DesignSourceFile }>;
  };
  schematicIntent: {
    addedComponents: SchematicComponentIntent[];
    removedComponents: SchematicComponentIntent[];
    changedComponents: Array<{
      ref: string;
      before: SchematicComponentIntent;
      after: SchematicComponentIntent;
    }>;
  };
  pcbBoardDiff: BoardDiff;
  nativeObjects: NativeObjectsDiff;
};

const IGNORED_DIRS = new Set([
  ".git",
  ".fabdesk",
  "node_modules",
  "reports",
  "exports",
  "renders",
  "sketches",
  "dist",
  "backups",
]);

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function normalizePath(p: string): string {
  return p.split(sep).join("/").replace(/^\.\//, "");
}

export function classifyDesignSourceFile(filePath: string): DesignSourceFileKind {
  const lower = filePath.toLowerCase();
  const base = basename(lower);
  if (lower.endsWith(".kicad_sch")) return "schematic";
  if (lower.endsWith(".kicad_pcb")) return "pcb";
  if (lower.endsWith(".kicad_pro")) return "project";
  if (lower.endsWith(".kicad_dru")) return "dru";
  if (base === "sym-lib-table" || base === "fp-lib-table") return "lib-table";
  if (/\.kicad_(sym|mod)$/.test(lower)) return "library";
  if (base === "circuit.netlist.json") return "netlist";
  if (lower.endsWith(".xml") || lower.endsWith(".net")) return "netlist";
  return "other";
}

function extractUuid(body: string): string | undefined {
  const uuidBlock = childNamed(body, "uuid") ?? childNamed(body, "tstamp");
  if (!uuidBlock) return undefined;
  const match = /\((?:uuid|tstamp)\s+(?:"([^"\\]+)"|([^\s()"]+))\s*\)/.exec(uuidBlock.body);
  return match?.[1] ?? match?.[2];
}

function xmlDecode(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function xmlAttr(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return match?.[1] !== undefined ? xmlDecode(match[1]) : undefined;
}

/** Extract every native object (with multiplicity, position, scope, and UUID) from a `.kicad_sch` file. */
export function extractNativeObjectsFromSch(file: string, text: string): NativeObjectEntry[] {
  const out: NativeObjectEntry[] = [];
  const normFile = normalizePath(file);

  const labelKinds: Array<{ kind: "label" | "global_label" | "hierarchical_label"; scope: NativeObjectScope }> = [
    { kind: "label", scope: "local" },
    { kind: "global_label", scope: "global" },
    { kind: "hierarchical_label", scope: "hierarchical" },
  ];
  for (const { kind, scope } of labelKinds) {
    for (const block of topLevelBlocks(text, kind)) {
      const name = quoted(block.body);
      const at = childNamed(block.body, "at");
      const pos = at ? parseAt(at.body) : parseAt(block.body);
      const id = extractUuid(block.body);
      out.push({
        file: normFile,
        kind,
        scope,
        ...(id ? { id } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(pos ? { position: { x: roundMm(pos.x), y: roundMm(pos.y), rotation: roundMm(pos.rotation) } } : {}),
      });
    }
  }

  for (const block of topLevelBlocks(text, "wire")) {
    const pts: Point[] = [];
    for (const pt of block.body.matchAll(/\(xy\s+(-?[\d.]+)\s+(-?[\d.]+)\)/g)) {
      if (pt[1] && pt[2]) pts.push({ x: roundMm(Number(pt[1])), y: roundMm(Number(pt[2])) });
    }
    const id = extractUuid(block.body);
    if (pts.length >= 2) {
      out.push({
        file: normFile,
        kind: "wire",
        scope: "sheet",
        ...(id ? { id } : {}),
        span: { start: pts[0]!, end: pts[pts.length - 1]! },
      });
    } else {
      out.push({
        file: normFile,
        kind: "wire",
        scope: "sheet",
        ...(id ? { id } : {}),
      });
    }
  }

  for (const kind of ["junction", "no_connect"] as const) {
    for (const block of topLevelBlocks(text, kind)) {
      const at = childNamed(block.body, "at");
      const pos = at ? parseAt(at.body) : parseAt(block.body);
      const id = extractUuid(block.body);
      out.push({
        file: normFile,
        kind,
        scope: "sheet",
        ...(id ? { id } : {}),
        ...(pos ? { position: { x: roundMm(pos.x), y: roundMm(pos.y) } } : {}),
      });
    }
  }

  for (const block of topLevelBlocks(text, "symbol")) {
    const ref = propertyValue(block.body, "Reference");
    const lib = childNamed(block.body, "lib_id");
    const libId = lib ? quoted(lib.body) : undefined;
    const at = childNamed(block.body, "at");
    const pos = at ? parseAt(at.body) : parseAt(block.body);
    const id = extractUuid(block.body);
    const name = ref ?? libId;
    out.push({
      file: normFile,
      kind: "symbol",
      scope: "sheet",
      ...(id ? { id } : {}),
      ...(name ? { name } : {}),
      ...(pos ? { position: { x: roundMm(pos.x), y: roundMm(pos.y), rotation: roundMm(pos.rotation) } } : {}),
    });
  }

  for (const block of topLevelBlocks(text, "sheet")) {
    const sheetName = propertyValue(block.body, "Sheetname") ?? propertyValue(block.body, "Sheetfile");
    const at = childNamed(block.body, "at");
    const pos = at ? parseAt(at.body) : parseAt(block.body);
    const id = extractUuid(block.body);
    out.push({
      file: normFile,
      kind: "sheet",
      scope: "hierarchical",
      ...(id ? { id } : {}),
      ...(sheetName ? { name: sheetName } : {}),
      ...(pos ? { position: { x: roundMm(pos.x), y: roundMm(pos.y) } } : {}),
    });
  }

  return out;
}

/** Extract native objects (footprints, segments, arcs, vias, zones) from a `.kicad_pcb` file. */
export function extractNativeObjectsFromPcb(file: string, text: string): NativeObjectEntry[] {
  const out: NativeObjectEntry[] = [];
  const normFile = normalizePath(file);

  for (const block of topLevelBlocks(text, "footprint")) {
    const ref =
      propertyValue(block.body, "Reference") ??
      /\(fp_text\s+reference\s+"((?:[^"\\]|\\.)*)"/.exec(block.body)?.[1];
    const at = childNamed(block.body, "at");
    const pos = at ? parseAt(at.body) : parseAt(block.body);
    const id = extractUuid(block.body);
    out.push({
      file: normFile,
      kind: "footprint",
      scope: "board",
      ...(id ? { id } : {}),
      ...(ref ? { name: ref } : {}),
      ...(pos ? { position: { x: roundMm(pos.x), y: roundMm(pos.y), rotation: roundMm(pos.rotation) } } : {}),
    });
  }

  for (const kind of ["segment", "arc"] as const) {
    for (const block of topLevelBlocks(text, kind)) {
      const start = parseXy(childNamed(block.body, "start")?.body ?? "");
      const end = parseXy(childNamed(block.body, "end")?.body ?? "");
      const id = extractUuid(block.body);
      out.push({
        file: normFile,
        kind,
        scope: "board",
        ...(id ? { id } : {}),
        ...(start && end
          ? {
              span: {
                start: { x: roundMm(start.x), y: roundMm(start.y) },
                end: { x: roundMm(end.x), y: roundMm(end.y) },
              },
            }
          : {}),
      });
    }
  }

  for (const block of topLevelBlocks(text, "via")) {
    const at = childNamed(block.body, "at");
    const pos = at ? parseAt(at.body) : parseAt(block.body);
    const id = extractUuid(block.body);
    out.push({
      file: normFile,
      kind: "via",
      scope: "board",
      ...(id ? { id } : {}),
      ...(pos ? { position: { x: roundMm(pos.x), y: roundMm(pos.y) } } : {}),
    });
  }

  for (const block of topLevelBlocks(text, "zone")) {
    const netName = quoted(childNamed(block.body, "net_name")?.body ?? "");
    const id = extractUuid(block.body);
    out.push({
      file: normFile,
      kind: "zone",
      scope: "board",
      ...(id ? { id } : {}),
      ...(netName ? { name: netName } : {}),
    });
  }

  return out;
}

/** Parse KiCad XML netlist into `SchematicIntentView`, preserving pin number vs signal name. */
export function parseSchematicIntentFromXml(xml: string): SchematicIntentView {
  const components: SchematicComponentIntent[] = [];
  const compByRef = new Map<string, SchematicComponentIntent>();
  const ambiguities: SchematicAmbiguity[] = [];

  for (const match of xml.matchAll(/<comp\b([^>]*)>([\s\S]*?)<\/comp>/g)) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    const ref = xmlAttr(attrs, "ref");
    if (!ref || ref.startsWith("#")) continue;

    const value = /<value>([\s\S]*?)<\/value>/.exec(body)?.[1];
    const footprint = /<footprint>([\s\S]*?)<\/footprint>/.exec(body)?.[1];
    const libsource = /<libsource\b([^>]*)\/?>/.exec(body)?.[1];
    const lib = libsource ? xmlAttr(libsource, "lib") : undefined;
    const part = libsource ? xmlAttr(libsource, "part") : undefined;
    const libId = lib && part ? `${lib}:${part}` : part;
    const sheetpathTag = /<sheetpath\b([^>]*)\/?>/.exec(body)?.[1];
    const sheetInstancePath = (sheetpathTag ? xmlAttr(sheetpathTag, "names") : undefined) ?? "/";
    const tstampsTag = /<tstamps>([\s\S]*?)<\/tstamps>/.exec(body)?.[1]?.trim();

    const comp: SchematicComponentIntent = {
      ref,
      sheetInstancePath,
      ...(tstampsTag ? { symbolIdentity: tstampsTag } : {}),
      unit: 1,
      ...(value !== undefined ? { value: xmlDecode(value) } : {}),
      ...(footprint !== undefined && footprint !== "" ? { footprint: xmlDecode(footprint) } : {}),
      ...(libId ? { libId } : {}),
      pins: [],
    };
    if (compByRef.has(ref)) {
      ambiguities.push({
        kind: "duplicate-ref",
        ref,
        detail: `Duplicate component reference ${ref} in XML netlist`,
      });
    }
    compByRef.set(ref, comp);
    components.push(comp);
  }

  const nets: SchematicNetIntent[] = [];
  for (const match of xml.matchAll(/<net\b([^>]*)>([\s\S]*?)<\/net>/g)) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    const name = xmlAttr(attrs, "name");
    if (!name) continue;
    const codeStr = xmlAttr(attrs, "code");
    const code = codeStr !== undefined && Number.isFinite(Number(codeStr)) ? Number(codeStr) : undefined;

    const nodes: SchematicNetNodeIntent[] = [];
    for (const nodeMatch of body.matchAll(/<node\b([^>]*)\/?>/g)) {
      const nodeAttrs = nodeMatch[1] ?? "";
      const ref = xmlAttr(nodeAttrs, "ref");
      const pinNumber = xmlAttr(nodeAttrs, "pin");
      if (!ref || !pinNumber) continue;
      const signalName = xmlAttr(nodeAttrs, "pinfunction");
      const electricalType = xmlAttr(nodeAttrs, "pintype");
      const comp = compByRef.get(ref);
      nodes.push({
        ref,
        pinNumber,
        ...(signalName ? { signalName } : {}),
        ...(comp?.sheetInstancePath ? { sheetInstancePath: comp.sheetInstancePath } : {}),
        ...(comp?.symbolIdentity ? { symbolIdentity: comp.symbolIdentity } : {}),
        ...(comp ? { unit: comp.unit } : {}),
      });
      if (comp && !comp.pins.some((p) => p.pinNumber === pinNumber)) {
        comp.pins.push({
          pinNumber,
          ...(signalName ? { signalName } : {}),
          ...(electricalType ? { electricalType } : {}),
        });
      }
    }
    nets.push({
      name,
      ...(code !== undefined ? { code } : {}),
      nodes,
    });
  }

  return {
    present: true,
    source: "kicad-xml",
    components: components.sort((a, b) => a.ref.localeCompare(b.ref)),
    nets: nets.sort((a, b) => a.name.localeCompare(b.name)),
    ambiguities,
  };
}

/** Parse one or more `.kicad_sch` files directly into `SchematicIntentView`. */
export function parseSchematicIntentFromSch(
  sheets: Array<{ path: string; text: string }>,
): SchematicIntentView {
  if (sheets.length === 0) {
    return { present: false, source: "none", components: [], nets: [], ambiguities: [] };
  }

  const components: SchematicComponentIntent[] = [];
  const seenRefUnit = new Map<string, string>();
  const ambiguities: SchematicAmbiguity[] = [];
  const netNames = new Set<string>();

  for (const sheet of sheets) {
    const normFile = normalizePath(sheet.path);
    for (const block of topLevelBlocks(sheet.text, "symbol")) {
      const ref = propertyValue(block.body, "Reference");
      if (!ref || ref.startsWith("#")) continue;
      const value = propertyValue(block.body, "Value");
      const footprint = propertyValue(block.body, "Footprint");
      const lib = childNamed(block.body, "lib_id");
      const libId = lib ? quoted(lib.body) : undefined;
      const at = childNamed(block.body, "at");
      const place = at ? parseAt(at.body) : parseAt(block.body);
      const unitBlock = childNamed(block.body, "unit");
      const unitNum = unitBlock ? Number(/\(unit\s+(\d+)\)/.exec(unitBlock.body)?.[1] ?? "1") : 1;
      const unit = Number.isFinite(unitNum) && unitNum > 0 ? unitNum : 1;
      const symbolIdentity = extractUuid(block.body);

      const pins: SchematicPinIntent[] = [];
      for (const child of childBlocks(block.body)) {
        if (child.name !== "pin") continue;
        const pinNumber = quoted(child.body);
        if (pinNumber) pins.push({ pinNumber });
      }

      const key = `${ref}#${unit}`;
      if (seenRefUnit.has(key)) {
        ambiguities.push({
          kind: "duplicate-ref",
          ref,
          file: normFile,
          detail: `Duplicate symbol instance ${ref} (unit ${unit}) across schematic sheets`,
        });
      }
      seenRefUnit.set(key, normFile);

      components.push({
        ref,
        sheetInstancePath: "/",
        ...(symbolIdentity ? { symbolIdentity } : {}),
        unit,
        ...(value !== undefined ? { value } : {}),
        ...(footprint !== undefined && footprint !== "" ? { footprint } : {}),
        ...(libId ? { libId } : {}),
        ...(place ? { schX: place.x, schY: place.y, schRotation: place.rotation } : {}),
        pins,
        file: normFile,
      });
    }

    for (const kind of ["label", "global_label", "hierarchical_label"] as const) {
      for (const block of topLevelBlocks(sheet.text, kind)) {
        const name = quoted(block.body);
        if (name) netNames.add(name);
      }
    }
  }

  return {
    present: true,
    source: "kicad-sch",
    components: components.sort((a, b) => a.ref.localeCompare(b.ref) || a.unit - b.unit),
    nets: [...netNames].sort().map((name) => ({ name, nodes: [] })),
    ambiguities,
  };
}

function parsePcbStackupLayers(pcbText: string): string[] {
  const layersBlock = topLevelBlocks(pcbText, "layers")[0];
  if (!layersBlock) return [];
  const out: string[] = [];
  for (const child of childBlocks(layersBlock.body)) {
    const name = quoted(child.body);
    if (name) out.push(name);
  }
  return out;
}

function parsePcbFootprintLocks(pcbText: string): Map<string, boolean> {
  const locked = new Map<string, boolean>();
  for (const block of topLevelBlocks(pcbText, "footprint")) {
    const ref =
      propertyValue(block.body, "Reference") ??
      /\(fp_text\s+reference\s+"((?:[^"\\]|\\.)*)"/.exec(block.body)?.[1];
    if (!ref) continue;
    const isLocked =
      /\(locked\s+yes\)/.test(block.body) ||
      /\(\s*locked\s*\)/.test(block.body) ||
      /^\(footprint\s+"(?:[^"\\]|\\.)*"\s+locked\b/.test(block.body);
    if (isLocked) locked.set(ref, true);
  }
  return locked;
}

function parsePcbKeepouts(pcbText: string): ZoneSnapshot[] {
  const keepouts: ZoneSnapshot[] = [];
  for (const block of topLevelBlocks(pcbText, "zone")) {
    if (!childNamed(block.body, "keepout")) continue;
    const poly = childNamed(block.body, "polygon");
    const ptsBlock = poly ? childNamed(poly.body, "pts") : undefined;
    const points: Point[] = [];
    if (ptsBlock) {
      for (const m of ptsBlock.body.matchAll(/\(xy\s+(-?[\d.]+)\s+(-?[\d.]+)\)/g)) {
        if (m[1] && m[2]) points.push({ x: Number(m[1]), y: Number(m[2]) });
      }
    }
    const layersBlock = childNamed(block.body, "layers");
    const layers = layersBlock
      ? [...layersBlock.body.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!)
      : [];
    const id = extractUuid(block.body) ?? `keepout:${keepouts.length}`;
    keepouts.push({ id, points, layers });
  }
  return keepouts;
}

/**
 * Resolve the active schematic hierarchy starting from the root schematic, following
 * `(sheet ... (property "Sheetfile" "..."))` links. Unreferenced backup schematics
 * (e.g. under `scratch/` or unpacked release copies) are excluded while legitimate
 * nested/reused sheets and active-sheet duplicates remain intact (#191).
 */
export function selectActiveSchematicSheets(
  schSheets: ReadonlyArray<{ path: string; text: string }>,
  pcbPath?: string,
  explicitRoot?: string,
): Array<{ path: string; text: string }> {
  if (schSheets.length <= 1) return [...schSheets];
  const byPath = new Map(schSheets.map((s) => [normalizePath(s.path), s]));
  let rootPath: string | undefined;
  if (explicitRoot) {
    const norm = normalizePath(explicitRoot);
    if (byPath.has(norm)) rootPath = norm;
  }
  if (!rootPath && pcbPath) {
    const candidate = normalizePath(pcbPath).replace(/\.kicad_pcb$/i, ".kicad_sch");
    if (byPath.has(candidate)) rootPath = candidate;
  }
  if (!rootPath && byPath.has("board.kicad_sch")) {
    rootPath = "board.kicad_sch";
  }
  if (!rootPath) {
    const topLevel = [...byPath.keys()].filter((p) => !p.includes("/"));
    if (topLevel.length === 1) rootPath = topLevel[0];
  }
  if (!rootPath) return [...schSheets];

  const visited = new Set<string>();
  const queue: string[] = [rootPath];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    const sheet = byPath.get(current);
    if (!sheet) continue;
    visited.add(current);
    const dir = posix.dirname(current);
    for (const block of topLevelBlocks(sheet.text, "sheet")) {
      const target =
        propertyValue(block.body, "Sheetfile") ??
        propertyValue(block.body, "Sheet file");
      if (!target) continue;
      const cleanTarget = target.replace(/\\/g, "/").trim();
      if (!cleanTarget) continue;
      const resolved = posix.normalize(dir === "." ? cleanTarget : posix.join(dir, cleanTarget));
      if (byPath.has(resolved) && !visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }
  return [...visited]
    .sort((a, b) => a.localeCompare(b))
    .map((p) => byPath.get(p)!);
}

/**
 * Capture a four-view `DesignRevision` from raw source files and an optional KiCad XML netlist.
 * Never merges schematic-only parts away when a PCB is present, and preserves per-file native object multisets.
 */
export function captureDesignRevision(input: CaptureDesignRevisionInput): DesignRevision {
  const sourceFiles: DesignSourceFile[] = [];
  const schSheets: Array<{ path: string; text: string }> = [];
  let pcbSource: { path: string; text: string } | undefined;
  let rulesPresent = false;
  const nativeByFile: Record<string, NativeObjectEntry[]> = {};

  const sortedInputs = [...input.files].sort((a, b) =>
    normalizePath(a.path).localeCompare(normalizePath(b.path)),
  );

  for (const file of sortedInputs) {
    const normPath = normalizePath(file.path);
    const kind = file.kind ?? classifyDesignSourceFile(normPath);
    const bytes = typeof file.content === "string" ? Buffer.byteLength(file.content, "utf8") : file.content.byteLength;
    const sha256 = sha256Hex(file.content);
    sourceFiles.push({ path: normPath, sha256, bytes, kind });

    const text =
      typeof file.content === "string" ? file.content : Buffer.from(file.content).toString("utf8");

    if (kind === "schematic") {
      schSheets.push({ path: normPath, text });
      nativeByFile[normPath] = extractNativeObjectsFromSch(normPath, text);
    } else if (kind === "pcb") {
      if (!pcbSource || normPath === "board.kicad_pcb") pcbSource = { path: normPath, text };
      nativeByFile[normPath] = extractNativeObjectsFromPcb(normPath, text);
    } else if (kind === "dru") {
      rulesPresent = true;
    }
  }

  // Deterministic revision ID from sorted source file paths + hashes
  const revisionSeed = sourceFiles.map((f) => `${f.path}\0${f.sha256}`).join("\n");
  const revisionId = sha256Hex(revisionSeed);

  // View 1: Schematic Intent (prefer XML netlist for electrical truth, enrich with active schematic hierarchy)
  const activeSchSheets = selectActiveSchematicSheets(schSheets, pcbSource?.path, input.rootSchematic);
  let schematicIntent: SchematicIntentView;
  if (input.kicadXmlNetlist && activeSchSheets.length > 0) {
    const fromXml = parseSchematicIntentFromXml(input.kicadXmlNetlist);
    const fromSch = parseSchematicIntentFromSch(activeSchSheets);
    const schByRef = new Map(fromSch.components.map((c) => [c.ref, c]));
    const enriched = fromXml.components.map((c) => {
      const s = schByRef.get(c.ref);
      return {
        ...c,
        ...(s?.schX !== undefined ? { schX: s.schX } : {}),
        ...(s?.schY !== undefined ? { schY: s.schY } : {}),
        ...(s?.schRotation !== undefined ? { schRotation: s.schRotation } : {}),
        ...(s?.file ? { file: s.file } : {}),
      };
    });
    schematicIntent = {
      present: true,
      source: "combined",
      components: enriched,
      nets: fromXml.nets,
      ambiguities: [...fromXml.ambiguities, ...fromSch.ambiguities],
    };
  } else if (input.kicadXmlNetlist) {
    schematicIntent = parseSchematicIntentFromXml(input.kicadXmlNetlist);
  } else if (activeSchSheets.length > 0) {
    schematicIntent = parseSchematicIntentFromSch(activeSchSheets);
  } else {
    schematicIntent = { present: false, source: "none", components: [], nets: [], ambiguities: [] };
  }

  // View 2 & 3: PCB Assignments + Physical Copper
  let pcbAssignments: PcbAssignmentsView;
  let physicalCopper: PhysicalCopperView;
  if (pcbSource) {
    const pcbSnap = snapshotFromKicadPcb(pcbSource.text);
    const locks = parsePcbFootprintLocks(pcbSource.text);
    const keepouts = parsePcbKeepouts(pcbSource.text);
    const stackupLayers = parsePcbStackupLayers(pcbSource.text);
    pcbAssignments = {
      present: true,
      components: pcbSnap.components.map((c) => ({
        ...c,
        ...(locks.get(c.ref) ? { locked: true } : {}),
      })),
      nets: pcbSnap.nets,
      outline: pcbSnap.outline,
      ...(pcbSnap.outlinePaths ? { outlinePaths: pcbSnap.outlinePaths } : {}),
      stackupLayers,
      rulesPresent,
    };
    physicalCopper = {
      present: true,
      tracks: pcbSnap.tracks,
      vias: pcbSnap.vias,
      zones: pcbSnap.zones,
      keepouts,
    };
  } else {
    pcbAssignments = {
      present: false,
      components: [],
      nets: [],
      outline: [],
      stackupLayers: [],
      rulesPresent,
    };
    physicalCopper = {
      present: false,
      tracks: [],
      vias: [],
      zones: [],
      keepouts: [],
    };
  }

  // View 4: Native Objects
  const totalCount = Object.values(nativeByFile).reduce((sum, list) => sum + list.length, 0);

  return {
    schema: 1,
    revisionId,
    sourceFiles,
    schematicIntent,
    pcbAssignments,
    physicalCopper,
    nativeObjects: {
      byFile: nativeByFile,
      totalCount,
    },
  };
}

/**
 * Pure read-only capture of a KiCad directory into a `DesignRevision`.
 * Never writes, creates, or mutates any file in `dir`.
 */
export async function captureDesignRevisionFromDirectory(
  dir: string,
  opts: { kicadXmlNetlist?: string; pcbFile?: string; rootSchematic?: string } = {},
): Promise<DesignRevision> {
  const collected: CaptureDesignFileInput[] = [];

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        await walk(join(current, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const fullPath = join(current, entry.name);
      const relPath = normalizePath(relative(dir, fullPath));
      const kind = classifyDesignSourceFile(relPath);
      if (kind === "other") continue;
      if (kind === "pcb" && opts.pcbFile && normalizePath(opts.pcbFile) !== relPath) continue;
      const content = await readFile(fullPath);
      collected.push({ path: relPath, content, kind });
    }
  }

  await walk(dir);
  return captureDesignRevision({
    files: collected,
    ...(opts.kicadXmlNetlist ? { kicadXmlNetlist: opts.kicadXmlNetlist } : {}),
    ...(opts.rootSchematic ? { rootSchematic: opts.rootSchematic } : {}),
  });
}

function nativeObjectSignature(entry: NativeObjectEntry): string {
  const pos = entry.position
    ? `${entry.position.x},${entry.position.y},${entry.position.rotation ?? 0}`
    : "";
  const span = entry.span
    ? `${entry.span.start.x},${entry.span.start.y}->${entry.span.end.x},${entry.span.end.y}`
    : "";
  return [entry.file, entry.kind, entry.scope, entry.id ?? "", entry.name ?? "", pos, span].join("|");
}

/**
 * Multiset diff over `NativeObjectsView`.
 * Preserves multiplicity: 2 vs 4 identical `VMID` labels produces 2 added entries;
 * a paired delete + add at different coordinates or UUIDs produces 1 removed + 1 added.
 */
export function diffNativeObjects(from: NativeObjectsView, to: NativeObjectsView): NativeObjectsDiff {
  const fromAll = Object.values(from.byFile).flat();
  const toAll = Object.values(to.byFile).flat();

  const buckets = new Map<string, NativeObjectEntry[]>();
  for (const entry of fromAll) {
    const sig = nativeObjectSignature(entry);
    const list = buckets.get(sig);
    if (list) list.push(entry);
    else buckets.set(sig, [entry]);
  }

  const added: NativeObjectEntry[] = [];
  let unchangedCount = 0;
  for (const entry of toAll) {
    const sig = nativeObjectSignature(entry);
    const list = buckets.get(sig);
    if (list && list.length > 0) {
      list.pop();
      unchangedCount++;
    } else {
      added.push(entry);
    }
  }

  const removed: NativeObjectEntry[] = [];
  for (const list of buckets.values()) {
    removed.push(...list);
  }

  return { added, removed, unchangedCount };
}

/**
 * Explicitly compare `schematicIntent` against `pcbAssignments` without merging them first.
 * Never reports `"matched"` when either schematic or PCB is absent.
 */
export function compareSchematicPcbParity(revision: DesignRevision): SchematicPcbParity {
  const { schematicIntent, pcbAssignments } = revision;
  if (!schematicIntent.present && !pcbAssignments.present) {
    return {
      status: "inapplicable",
      reason: "Neither schematic nor PCB source is present.",
      schematicOnlyComponents: [],
      pcbOnlyComponents: [],
      valueMismatches: [],
      footprintMismatches: [],
      netMembershipMismatches: [],
      ambiguousMatches: schematicIntent.ambiguities,
    };
  }
  if (!schematicIntent.present) {
    return {
      status: "inapplicable",
      reason: "No schematic source is present; schematic-to-PCB parity cannot be verified.",
      schematicOnlyComponents: [],
      pcbOnlyComponents: pcbAssignments.components.map((c) => c.ref).sort(),
      valueMismatches: [],
      footprintMismatches: [],
      netMembershipMismatches: [],
      ambiguousMatches: schematicIntent.ambiguities,
    };
  }
  if (!pcbAssignments.present) {
    return {
      status: "inapplicable",
      reason: "No PCB source is present; schematic-to-PCB parity cannot be verified.",
      schematicOnlyComponents: schematicIntent.components.map((c) => c.ref).sort(),
      pcbOnlyComponents: [],
      valueMismatches: [],
      footprintMismatches: [],
      netMembershipMismatches: [],
      ambiguousMatches: schematicIntent.ambiguities,
    };
  }

  const schByRef = new Map<string, SchematicComponentIntent>();
  for (const c of schematicIntent.components) {
    if (!schByRef.has(c.ref)) schByRef.set(c.ref, c);
  }
  const pcbByRef = new Map<string, PcbFootprintAssignment>();
  for (const c of pcbAssignments.components) {
    pcbByRef.set(c.ref, c);
  }

  const schematicOnlyComponents = [...schByRef.keys()]
    .filter((ref) => !pcbByRef.has(ref))
    .sort();
  const pcbOnlyComponents = [...pcbByRef.keys()]
    .filter((ref) => !schByRef.has(ref))
    .sort();

  const valueMismatches: SchematicPcbParity["valueMismatches"] = [];
  const footprintMismatches: SchematicPcbParity["footprintMismatches"] = [];
  for (const [ref, sch] of schByRef) {
    const pcb = pcbByRef.get(ref);
    if (!pcb) continue;
    if (sch.value !== undefined && pcb.value !== undefined && sch.value !== pcb.value) {
      valueMismatches.push({ ref, schematic: sch.value, pcb: pcb.value });
    }
    if (sch.footprint !== undefined && pcb.footprint !== undefined && sch.footprint !== pcb.footprint) {
      footprintMismatches.push({ ref, schematic: sch.footprint, pcb: pcb.footprint });
    }
  }

  const netMembershipMismatches: SchematicPcbParity["netMembershipMismatches"] = [];
  const hasSchNetNodes = schematicIntent.nets.some((n) => n.nodes.length > 0);
  if (hasSchNetNodes) {
    const schNetMap = new Map<string, Set<string>>();
    for (const net of schematicIntent.nets) {
      schNetMap.set(
        net.name,
        new Set(net.nodes.map((n) => `${n.ref}.${n.pinNumber}`)),
      );
    }
    const pcbNetMap = new Map<string, Set<string>>();
    for (const net of pcbAssignments.nets) {
      pcbNetMap.set(
        net.name,
        new Set(net.nodes.map((n) => `${n.ref}.${n.pin}`)),
      );
    }
    const allNets = new Set([...schNetMap.keys(), ...pcbNetMap.keys()]);
    for (const net of [...allNets].sort()) {
      const schPins = schNetMap.get(net) ?? new Set<string>();
      const pcbPins = pcbNetMap.get(net) ?? new Set<string>();
      const schematicOnlyPins = [...schPins].filter((p) => !pcbPins.has(p)).sort();
      const pcbOnlyPins = [...pcbPins].filter((p) => !schPins.has(p)).sort();
      if (schematicOnlyPins.length > 0 || pcbOnlyPins.length > 0) {
        netMembershipMismatches.push({ net, schematicOnlyPins, pcbOnlyPins });
      }
    }
  }

  const hasIssues =
    schematicOnlyComponents.length > 0 ||
    pcbOnlyComponents.length > 0 ||
    valueMismatches.length > 0 ||
    footprintMismatches.length > 0 ||
    netMembershipMismatches.length > 0 ||
    schematicIntent.ambiguities.length > 0;

  return {
    status: hasIssues ? "mismatched" : hasSchNetNodes ? "matched" : "unverified",
    ...(!hasSchNetNodes ? {reason:"Schematic endpoint membership unavailable without an XML netlist."}:{}),
    schematicOnlyComponents,
    pcbOnlyComponents,
    valueMismatches,
    footprintMismatches,
    netMembershipMismatches,
    ambiguousMatches: schematicIntent.ambiguities,
  };
}

function pcbViewsToBoardSnapshot(rev: DesignRevision): BoardSnapshot {
  return {
    components: rev.pcbAssignments.components,
    nets: rev.pcbAssignments.nets,
    tracks: rev.physicalCopper.tracks,
    vias: rev.physicalCopper.vias,
    zones: rev.physicalCopper.zones,
    outline: rev.pcbAssignments.outline,
    ...(rev.pcbAssignments.outlinePaths ? { outlinePaths: rev.pcbAssignments.outlinePaths } : {}),
  };
}

/** Diff two `DesignRevision` envelopes across all four views and source files. */
export function diffDesignRevisions(
  from: DesignRevision,
  to: DesignRevision,
  opts: DiffOptions = {},
): DesignRevisionDiff {
  const fromFiles = new Map(from.sourceFiles.map((f) => [f.path, f]));
  const toFiles = new Map(to.sourceFiles.map((f) => [f.path, f]));
  const addedFiles = to.sourceFiles.filter((f) => !fromFiles.has(f.path));
  const removedFiles = from.sourceFiles.filter((f) => !toFiles.has(f.path));
  const changedFiles: Array<{ path: string; before: DesignSourceFile; after: DesignSourceFile }> = [];
  for (const after of to.sourceFiles) {
    const before = fromFiles.get(after.path);
    if (before && before.sha256 !== after.sha256) {
      changedFiles.push({ path: after.path, before, after });
    }
  }

  const fromSch = new Map(from.schematicIntent.components.map((c) => [`${c.ref}#${c.unit}`, c]));
  const toSch = new Map(to.schematicIntent.components.map((c) => [`${c.ref}#${c.unit}`, c]));
  const addedComponents = to.schematicIntent.components.filter((c) => !fromSch.has(`${c.ref}#${c.unit}`));
  const removedComponents = from.schematicIntent.components.filter((c) => !toSch.has(`${c.ref}#${c.unit}`));
  const changedComponents: Array<{
    ref: string;
    before: SchematicComponentIntent;
    after: SchematicComponentIntent;
  }> = [];
  for (const after of to.schematicIntent.components) {
    const before = fromSch.get(`${after.ref}#${after.unit}`);
    if (!before) continue;
    if (
      before.value !== after.value ||
      before.footprint !== after.footprint ||
      before.libId !== after.libId ||
      before.schX !== after.schX ||
      before.schY !== after.schY ||
      before.schRotation !== after.schRotation
    ) {
      changedComponents.push({ ref: after.ref, before, after });
    }
  }

  return {
    fromRevisionId: from.revisionId,
    toRevisionId: to.revisionId,
    sourceFiles: {
      added: addedFiles,
      removed: removedFiles,
      changed: changedFiles,
    },
    schematicIntent: {
      addedComponents,
      removedComponents,
      changedComponents,
    },
    pcbBoardDiff: diffBoards(pcbViewsToBoardSnapshot(from), pcbViewsToBoardSnapshot(to), opts),
    nativeObjects: diffNativeObjects(from.nativeObjects, to.nativeObjects),
  };
}
