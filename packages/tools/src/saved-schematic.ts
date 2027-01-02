/**
 * Offline saved-file KiCad schematic hierarchy parser & inspector.
 *
 * Reads `.kicad_sch` (and optional `.kicad_pro`) files directly with zero KiCad CLI,
 * PCB bridge, Fabdesk desktop, or network dependency.
 *
 * Provenance rule: offline parsing never claims to be a complete electrical circuit.
 * Unresolved hierarchy, missing library caches, duplicate/unannotated references,
 * and incomplete net resolution are always surfaced explicitly.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { kid, kids, num, parseSexpr, type SNode } from "@fabdesk/board-workflow";
import type { SchematicHierarchyIssue, SchematicHierarchySheet } from "@fabdesk/kicad";
import { ToolError } from "./registry";

const slash = (p: string) => p.split(sep).join("/");
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const round4 = (v: number) => Math.round(v * 10_000) / 10_000;
const TRUTHY = new Set(["1", "true", "yes", "y", "x", "dnp"]);

/**
 * Strict S-expression validator for KiCad schematic files:
 * - balanced parentheses and properly terminated double-quoted strings
 * - exactly one top-level list (no trailing content or multiple root forms)
 * - root atom is exact `kicad_sch`
 */
export function assertValidKicadSchSexpr(text: string, relPath: string): void {
  let i = 0;
  const n = text.length;
  const skipWsAndComments = () => {
    while (i < n) {
      const ch = text[i]!;
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        i++;
      } else if (ch === ";") {
        while (i < n && text[i] !== "\n") i++;
      } else {
        break;
      }
    }
  };
  skipWsAndComments();
  if (i >= n || text[i] !== "(") {
    throw new ToolError(
      `Invalid or unsupported KiCad schematic file "${relPath}": expected a (kicad_sch ...) S-expression.`,
      "invalid_args",
      { schematic: relPath },
    );
  }
  i++;
  skipWsAndComments();
  const atomStart = i;
  while (i < n && !/[\s()";]/.test(text[i]!)) i++;
  const rootAtom = text.slice(atomStart, i);
  if (rootAtom !== "kicad_sch") {
    throw new ToolError(
      `Invalid or unsupported KiCad schematic file "${relPath}": expected root atom "kicad_sch", found "${rootAtom || "<empty>"}".`,
      "invalid_args",
      { schematic: relPath, rootAtom },
    );
  }
  let depth = 1;
  let inString = false;
  while (i < n && depth > 0) {
    const ch = text[i]!;
    if (inString) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === ";") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
    }
    i++;
  }
  if (inString || depth !== 0) {
    throw new ToolError(
      `Invalid or truncated KiCad schematic file "${relPath}": unbalanced S-expression.`,
      "invalid_args",
      { schematic: relPath },
    );
  }
  skipWsAndComments();
  if (i < n) {
    throw new ToolError(
      `Invalid KiCad schematic file "${relPath}": unexpected trailing content after root (kicad_sch ...) form.`,
      "invalid_args",
      { schematic: relPath },
    );
  }
}

export interface SavedLibPin {
  number: string;
  name: string;
  x: number;
  y: number;
  angle: number;
  /** KiCad library unit (0 = shared across all units, 1..N = unit-specific). */
  unit: number;
  /** KiCad library body style / convert (0 = shared across all body styles, 1 = default, 2 = DeMorgan). */
  bodyStyle: number;
}

export interface SavedLibSymbol {
  libId: string;
  isPower: boolean;
  pins: SavedLibPin[];
}

export interface SavedSchematicSheetRef {
  filename: string;
  name: string;
  identity: string;
  pins: Array<{ name: string; direction: string; x: number; y: number }>;
}

export interface SavedSymbolInstance {
  project: string;
  path: string;
  reference: string;
  unit?: number;
}

export interface SavedPlacedSymbol {
  libId: string;
  uuid: string;
  at: { x: number; y: number; rotation: number };
  mirror?: "x" | "y";
  unit: number;
  bodyStyle: number;
  inBom: boolean;
  onBoard: boolean;
  dnp: boolean;
  properties: Record<string, string>;
  instances: SavedSymbolInstance[];
}

export interface SavedWire {
  start: { x: number; y: number };
  end: { x: number; y: number };
}

export interface SavedLabel {
  name: string;
  scope: "local" | "global" | "hierarchical";
  x: number;
  y: number;
}

export interface ParsedSavedSchematic {
  version: number | null;
  generator: string | null;
  generatorVersion: string | null;
  uuid: string;
  libSymbols: Map<string, SavedLibSymbol>;
  sheets: SavedSchematicSheetRef[];
  symbols: SavedPlacedSymbol[];
  wires: SavedWire[];
  labels: SavedLabel[];
  junctions: Array<{ x: number; y: number }>;
  noConnects: Array<{ x: number; y: number }>;
  texts: Array<{ text: string; x: number; y: number }>;
}

function parseAtNode(node: SNode | undefined): { x: number; y: number; rotation: number } {
  if (!node) return { x: 0, y: 0, rotation: 0 };
  return {
    x: round4(num(node[1])),
    y: round4(num(node[2])),
    rotation: round4(num(node[3])),
  };
}

function parseSymbolPose(sym: SNode): { x: number; y: number; rotation: number } {
  const tr = kid(sym, "transform");
  if (tr) {
    const translate = kid(tr, "translate");
    const rotate = kid(tr, "rotate");
    return {
      x: round4(num(translate?.[1])),
      y: round4(num(translate?.[2])),
      rotation: round4(num(rotate?.[1])),
    };
  }
  return parseAtNode(kid(sym, "at"));
}

function collectLibPins(
  node: SNode,
  out: SavedLibPin[],
  currentUnit = 0,
  currentBodyStyle = 0,
): void {
  for (const p of kids(node, "pin")) {
    const at = parseAtNode(kid(p, "at"));
    const nameNode = kid(p, "name");
    const numNode = kid(p, "number");
    const number = typeof numNode?.[1] === "string" ? numNode[1] : "";
    const name = typeof nameNode?.[1] === "string" ? nameNode[1] : "";
    if (number) {
      out.push({
        number,
        name,
        x: at.x,
        y: at.y,
        angle: at.rotation,
        unit: currentUnit,
        bodyStyle: currentBodyStyle,
      });
    }
  }
  for (const sub of kids(node, "symbol")) {
    const subName = typeof sub[1] === "string" ? sub[1] : "";
    const match = /_(\d+)_(\d+)$/.exec(subName);
    const subUnit = match ? Number(match[1]) : currentUnit;
    const subBodyStyle = match ? Number(match[2]) : currentBodyStyle;
    collectLibPins(sub, out, subUnit, subBodyStyle);
  }
}

export function parseSavedSchematicFile(text: string, relPath: string): ParsedSavedSchematic {
  assertValidKicadSchSexpr(text, relPath);
  const root = parseSexpr(text);
  const versionNode = kid(root, "version");
  const version = versionNode && versionNode[1] !== undefined ? Number(versionNode[1]) : null;
  const generator = typeof kid(root, "generator")?.[1] === "string" ? String(kid(root, "generator")![1]) : null;
  const generatorVersion =
    typeof kid(root, "generator_version")?.[1] === "string" ? String(kid(root, "generator_version")![1]) : null;
  const uuidNode = kid(root, "uuid");
  const uuid = typeof uuidNode?.[1] === "string" ? uuidNode[1] : "unknown";

  const libSymbols = new Map<string, SavedLibSymbol>();
  const libNode = kid(root, "lib_symbols");
  if (libNode) {
    for (const sym of kids(libNode, "symbol")) {
      const libId = typeof sym[1] === "string" ? sym[1] : "";
      if (!libId) continue;
      const isPower = Boolean(kid(sym, "power"));
      const pins: SavedLibPin[] = [];
      collectLibPins(sym, pins);
      libSymbols.set(libId, { libId, isPower, pins });
    }
  }

  const sheets: SavedSchematicSheetRef[] = [];
  for (const sh of kids(root, "sheet")) {
    const props: Record<string, string> = {};
    for (const pr of kids(sh, "property")) {
      if (typeof pr[1] === "string") props[pr[1]] = typeof pr[2] === "string" ? pr[2] : "";
    }
    const filename = props["Sheetfile"];
    const identity = typeof kid(sh, "uuid")?.[1] === "string" ? String(kid(sh, "uuid")![1]) : "unknown";
    if (!filename) {
      throw new ToolError(`Sheet ${identity} in "${relPath}" has no Sheetfile property.`, "invalid_args", {
        schematic: relPath,
        sheetIdentity: identity,
      });
    }
    const pins = kids(sh, "pin").map((pin) => {
      const at = parseAtNode(kid(pin, "at"));
      return {
        name: typeof pin[1] === "string" ? pin[1] : "",
        direction: typeof pin[2] === "string" ? pin[2] : "passive",
        x: at.x,
        y: at.y,
      };
    });
    sheets.push({
      filename,
      name: props["Sheetname"] || basename(filename, extname(filename)),
      identity,
      pins,
    });
  }

  const symbols: SavedPlacedSymbol[] = [];
  for (const sym of kids(root, "symbol")) {
    const libIdNode = kid(sym, "lib_id");
    const libId = typeof libIdNode?.[1] === "string" ? libIdNode[1] : "";
    if (!libId) continue;
    const symUuid = typeof kid(sym, "uuid")?.[1] === "string" ? String(kid(sym, "uuid")![1]) : "";
    const at = parseSymbolPose(sym);
    const mirrorRaw = kid(sym, "mirror")?.[1];
    const mirror = mirrorRaw === "x" || mirrorRaw === "y" ? mirrorRaw : undefined;
    const unitRaw = kid(sym, "unit")?.[1];
    const unit = unitRaw !== undefined && Number.isFinite(Number(unitRaw)) ? Number(unitRaw) : 1;
    const bodyStyleRaw = kid(sym, "convert")?.[1] ?? kid(sym, "body_style")?.[1];
    const bodyStyle =
      bodyStyleRaw !== undefined && Number.isFinite(Number(bodyStyleRaw)) ? Number(bodyStyleRaw) : 1;
    const inBomRaw = kid(sym, "in_bom")?.[1];
    const inBom = inBomRaw === "no" ? false : true;
    const onBoardRaw = kid(sym, "on_board")?.[1];
    const onBoard = onBoardRaw === "no" ? false : true;
    const dnpNode = kid(sym, "dnp");
    let dnp = dnpNode !== undefined && dnpNode[1] !== "no";

    const properties: Record<string, string> = {};
    for (const pr of kids(sym, "property")) {
      if (typeof pr[1] === "string") {
        properties[pr[1]] = typeof pr[2] === "string" ? pr[2] : "";
      }
    }
    if (!dnp) {
      const dnpProp = properties["dnp"] ?? properties["DNP"];
      if (dnpProp && TRUTHY.has(dnpProp.trim().toLowerCase())) dnp = true;
    }

    const instances: SavedSymbolInstance[] = [];
    const instNode = kid(sym, "instances");
    if (instNode) {
      for (const proj of kids(instNode, "project")) {
        const projectName = typeof proj[1] === "string" ? proj[1] : "";
        for (const pathNode of kids(proj, "path")) {
          const pathStr = typeof pathNode[1] === "string" ? pathNode[1] : "";
          const refVal = kid(pathNode, "reference")?.[1];
          const uVal = kid(pathNode, "unit")?.[1];
          if (pathStr && typeof refVal === "string") {
            instances.push({
              project: projectName,
              path: pathStr,
              reference: refVal,
              ...(uVal !== undefined && Number.isFinite(Number(uVal)) ? { unit: Number(uVal) } : {}),
            });
          }
        }
      }
    }

    symbols.push({
      libId,
      uuid: symUuid,
      at,
      ...(mirror ? { mirror } : {}),
      unit,
      bodyStyle,
      inBom,
      onBoard,
      dnp,
      properties,
      instances,
    });
  }

  const wires: SavedWire[] = [];
  for (const w of kids(root, "wire")) {
    const pts = kids(kid(w, "pts") ?? ([] as unknown as SNode), "xy");
    for (let i = 0; i + 1 < pts.length; i++) {
      wires.push({
        start: { x: round4(num(pts[i]![1])), y: round4(num(pts[i]![2])) },
        end: { x: round4(num(pts[i + 1]![1])), y: round4(num(pts[i + 1]![2])) },
      });
    }
  }

  const labels: SavedLabel[] = [];
  for (const [tag, scope] of [
    ["label", "local"],
    ["global_label", "global"],
    ["hierarchical_label", "hierarchical"],
  ] as const) {
    for (const node of kids(root, tag)) {
      const name = typeof node[1] === "string" ? node[1] : "";
      if (!name) continue;
      const at = parseAtNode(kid(node, "at"));
      labels.push({ name, scope, x: at.x, y: at.y });
    }
  }

  const junctions = kids(root, "junction").map((j) => {
    const at = parseAtNode(kid(j, "at"));
    return { x: at.x, y: at.y };
  });

  const noConnects = kids(root, "no_connect").map((nc) => {
    const at = parseAtNode(kid(nc, "at"));
    return { x: at.x, y: at.y };
  });

  const texts = kids(root, "text").map((t) => {
    const at = parseAtNode(kid(t, "at"));
    return { text: typeof t[1] === "string" ? t[1] : "", x: at.x, y: at.y };
  });

  return {
    version: Number.isFinite(version) ? version : null,
    generator,
    generatorVersion,
    uuid,
    libSymbols,
    sheets,
    symbols,
    wires,
    labels,
    junctions,
    noConnects,
    texts,
  };
}

function transformPinTip(
  sym: SavedPlacedSymbol,
  pin: SavedLibPin,
): { x: number; y: number } {
  let px = pin.x;
  let py = pin.y;
  if (sym.mirror === "y") px = -px;
  if (sym.mirror === "x") py = -py;
  const rad = (sym.at.rotation * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  // KiCad symbol coordinates are Y-up; schematic sheet coordinates are Y-down.
  return {
    x: round4(sym.at.x + (px * c - py * s)),
    y: round4(sym.at.y - (px * s + py * c)),
  };
}

function normalizeInstancePath(p: string): string {
  const trimmed = p.replace(/\/+$/, "");
  return trimmed || "/";
}

function resolveSymbolInstance(
  sym: SavedPlacedSymbol,
  symbolInstancePath: string | undefined,
): { reference: string; unit: number } {
  if (symbolInstancePath && sym.instances.length > 0) {
    const target = normalizeInstancePath(symbolInstancePath);
    const exact = sym.instances.find((inst) => normalizeInstancePath(inst.path) === target);
    if (exact) {
      return { reference: exact.reference, unit: exact.unit ?? sym.unit };
    }
    // Fallback: match by suffix when project root UUID differs from the saved sheet UUID.
    const parts = target.split("/").filter(Boolean);
    if (parts.length > 1) {
      const suffix = "/" + parts.slice(1).join("/");
      const bySuffix = sym.instances.find((inst) => normalizeInstancePath(inst.path).endsWith(suffix));
      if (bySuffix) {
        return { reference: bySuffix.reference, unit: bySuffix.unit ?? sym.unit };
      }
    }
  }
  return {
    reference: sym.properties["Reference"] ?? "",
    unit: sym.unit,
  };
}

export interface OfflineSchematicComponent {
  ref: string;
  value: string;
  libId: string;
  footprint: string;
  sheet: string;
  nativePath: string;
  dnp: boolean;
  excludeFromBom: boolean;
  excludeFromBoard: boolean;
  units: number[];
  fields: Record<string, string>;
}

export interface OfflineSchematicNet {
  name: string;
  scope: "local" | "global" | "hierarchical" | "power";
  sheets: string[];
  connectedPins: string[];
}

export interface OfflineSheetObjects {
  hierarchyPath: string;
  nativePath: string;
  name: string;
  sha256: string;
  symbols: Array<{
    reference: string;
    value: string;
    libId: string;
    footprint: string;
    unit: number;
    dnp: boolean;
    excludeFromBom: boolean;
    excludeFromBoard: boolean;
    position: { x: number; y: number; rotation: number };
    pins: Array<{ number: string; name: string; position: { x: number; y: number } }>;
  }>;
  wires: SavedWire[];
  localLabels: Array<{ name: string; x: number; y: number }>;
  globalLabels: Array<{ name: string; x: number; y: number }>;
  hierarchicalLabels: Array<{ name: string; x: number; y: number }>;
  junctions: Array<{ x: number; y: number }>;
  noConnects: Array<{ x: number; y: number }>;
  texts: Array<{ text: string; x: number; y: number }>;
}

export interface OfflineSchematicInspection {
  reader: "file";
  rootFile: string;
  projectFile: string | null;
  aggregateRevision: string;
  /** Always false offline: full netlist, bus/sheet-pin resolution, and ERC require kicad-cli. */
  complete: false;
  /** True when every referenced sheet file was found and parsed without hierarchy/parse errors. */
  hierarchyResolved: boolean;
  counts: { components: number; nets: number; sheets: number };
  sheets: SchematicHierarchySheet[];
  referencedFiles: string[];
  orphanFiles: string[];
  sourceFiles: Array<{ path: string; sha256: string }>;
  issues: SchematicHierarchyIssue[];
  components: OfflineSchematicComponent[];
  nets: OfflineSchematicNet[];
  sheetObjects: OfflineSheetObjects[];
  unresolved: {
    hierarchy: string[];
    missingLibraries: string[];
    duplicateReferences: string[];
    unannotatedReferences: string[];
    incompleteNetResolution: string;
  };
  source: {
    hierarchy: "saved-kicad-sch";
    electrical: "saved-file-partial";
    kicadCli: null;
  };
}

export async function readOwnedSchematicFile(projectDir: string, path: string): Promise<Buffer> {
  const rel = relative(projectDir, path);
  if (
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    (await realpath(projectDir)) !== projectDir ||
    (await realpath(path)) !== path
  ) {
    throw new Error("Native hierarchy file is outside the source or aliased");
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size > 16 * 1024 * 1024) {
      throw new Error("Native hierarchy file is not independently owned or exceeds 16 MiB");
    }
    const bytes = await file.readFile();
    const after = await file.stat();
    const named = await lstat(path);
    const same = (a: typeof before, b: typeof before) =>
      a.dev === b.dev &&
      a.ino === b.ino &&
      a.size === b.size &&
      a.mtimeMs === b.mtimeMs &&
      a.ctimeMs === b.ctimeMs &&
      b.nlink === 1;
    if (!same(before, after) || !same(after, named) || (await realpath(path)) !== path) {
      throw new Error("Native hierarchy file changed during inspection");
    }
    return bytes;
  } finally {
    await file.close();
  }
}

async function listSchematicFiles(projectDir: string): Promise<string[]> {
  const entries = await readdir(projectDir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".kicad_sch"))
    .map((entry) => slash(relative(projectDir, join(entry.parentPath, entry.name))))
    .filter((path) => !path.startsWith(".fabdesk/") && !path.startsWith("reports/"))
    .sort();
}

const ptKey = (x: number, y: number) => `${Math.round(x * 100)},${Math.round(y * 100)}`;

function pointOnSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): boolean {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(px - ax, py - ay) <= 0.02;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy)) <= 0.02;
}

/**
 * Basic sheet-local connectivity from wires, labels, power symbols, and cached library pin tips.
 * Explicitly partial: does not resolve buses, multi-sheet hierarchical pin links, or ERC.
 */
function sheetLocalConnectivity(
  parsed: ParsedSavedSchematic,
  resolvedSymbols: Array<{
    reference: string;
    isPower: boolean;
    value: string;
    pins: Array<{ number: string; position: { x: number; y: number } }>;
  }>,
): {
  labels: Array<{ name: string; scope: "local" | "global" | "hierarchical" | "power"; pins: string[] }>;
} {
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let cur = k;
    while (parent.has(cur) && parent.get(cur) !== cur) cur = parent.get(cur)!;
    let p = k;
    while (parent.has(p) && parent.get(p) !== cur) {
      const next = parent.get(p)!;
      parent.set(p, cur);
      p = next;
    }
    return cur;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  const ensure = (k: string) => {
    if (!parent.has(k)) parent.set(k, k);
    return k;
  };

  for (const w of parsed.wires) {
    const a = ensure(ptKey(w.start.x, w.start.y));
    const b = ensure(ptKey(w.end.x, w.end.y));
    union(a, b);
  }
  for (const j of parsed.junctions) {
    const jk = ensure(ptKey(j.x, j.y));
    for (const w of parsed.wires) {
      if (pointOnSegment(j.x, j.y, w.start.x, w.start.y, w.end.x, w.end.y)) {
        union(jk, ptKey(w.start.x, w.start.y));
      }
    }
  }

  const attachPointToWires = (x: number, y: number): string => {
    const k = ensure(ptKey(x, y));
    for (const w of parsed.wires) {
      if (pointOnSegment(x, y, w.start.x, w.start.y, w.end.x, w.end.y)) {
        union(k, ptKey(w.start.x, w.start.y));
      }
    }
    return k;
  };

  const pinsByRoot = new Map<string, Set<string>>();
  const pinAttachments: Array<{ pinId: string; key: string }> = [];
  for (const sym of resolvedSymbols) {
    if (sym.isPower) continue;
    for (const pin of sym.pins) {
      const key = attachPointToWires(pin.position.x, pin.position.y);
      pinAttachments.push({ pinId: `${sym.reference}.${pin.number}`, key });
    }
  }

  const labelEntries: Array<{ name: string; scope: "local" | "global" | "hierarchical" | "power"; key: string }> = [];
  for (const lbl of parsed.labels) {
    const key = attachPointToWires(lbl.x, lbl.y);
    labelEntries.push({ name: lbl.name, scope: lbl.scope, key });
  }
  for (const sym of resolvedSymbols) {
    if (!sym.isPower || !sym.value) continue;
    for (const pin of sym.pins) {
      const key = attachPointToWires(pin.position.x, pin.position.y);
      labelEntries.push({ name: sym.value, scope: "power", key });
    }
  }

  // Merge same-name labels on the same sheet.
  const firstByLabel = new Map<string, string>();
  for (const entry of labelEntries) {
    const id = `${entry.scope}:${entry.name}`;
    const prev = firstByLabel.get(id);
    if (prev) union(prev, entry.key);
    else firstByLabel.set(id, entry.key);
  }

  for (const { pinId, key } of pinAttachments) {
    const r = find(key);
    let set = pinsByRoot.get(r);
    if (!set) {
      set = new Set();
      pinsByRoot.set(r, set);
    }
    set.add(pinId);
  }

  const seen = new Map<string, { name: string; scope: "local" | "global" | "hierarchical" | "power"; pins: Set<string> }>();
  for (const entry of labelEntries) {
    const id = `${entry.scope}:${entry.name}`;
    let rec = seen.get(id);
    if (!rec) {
      rec = { name: entry.name, scope: entry.scope, pins: new Set() };
      seen.set(id, rec);
    }
    for (const pinId of pinsByRoot.get(find(entry.key)) ?? []) {
      rec.pins.add(pinId);
    }
  }

  return {
    labels: [...seen.values()].map((r) => ({
      name: r.name,
      scope: r.scope,
      pins: [...r.pins].sort(),
    })),
  };
}

type TopLevelSheet = { filename?: unknown; name?: unknown; uuid?: unknown };

export async function inspectSavedSchematicOffline(opts: {
  projectDir: string;
  rootSchematic: string;
  projectFile?: string;
  ownedFilesOnly?: boolean;
}): Promise<OfflineSchematicInspection> {
  const requestedDir = resolve(opts.projectDir);
  const projectDir = await realpath(requestedDir).catch(() => requestedDir);
  // Rebase only the project root. Preserve links within it for the ownership checks.
  const projectPath = (file: string) => {
    const rel = relative(requestedDir, resolve(file));
    return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)
      ? resolve(file)
      : resolve(projectDir, rel);
  };
  const rootAbsolute = projectPath(opts.rootSchematic);
  const rootFile = slash(relative(projectDir, rootAbsolute));
  const projectAbsolute = opts.projectFile
    ? projectPath(opts.projectFile)
    : rootAbsolute.replace(/\.kicad_sch$/i, ".kicad_pro");
  const projectMetadata = await stat(projectAbsolute).catch(() => null);
  const projectFile = projectMetadata?.isFile()
    ? slash(relative(projectDir, projectAbsolute))
    : null;

  const issues: SchematicHierarchyIssue[] = [];
  const fileCache = new Map<string, Buffer>();

  const readNative = async (absPath: string): Promise<Buffer> => {
    const key = slash(relative(projectDir, absPath));
    const cached = fileCache.get(key);
    if (cached) return cached;
    const bytes = opts.ownedFilesOnly
      ? await readOwnedSchematicFile(projectDir, absPath)
      : await readFile(absPath);
    fileCache.set(key, bytes);
    return bytes;
  };

  let top: TopLevelSheet[] = [];
  if (projectFile) {
    try {
      const metadata = JSON.parse((await readNative(projectAbsolute)).toString("utf8")) as {
        schematic?: { top_level_sheets?: unknown };
      };
      top = Array.isArray(metadata.schematic?.top_level_sheets)
        ? (metadata.schematic.top_level_sheets as TopLevelSheet[])
        : [];
    } catch (error) {
      issues.push({
        kind: "parse",
        path: projectFile,
        detail: `could not parse native project hierarchy metadata: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  type PendingSheet = {
    absolute: string;
    hierarchyPath: string;
    identity: string;
    name: string;
    depth: number;
    ancestry: string[];
    instancePath: string;
    rootIdentity?: string;
  };

  const pending: PendingSheet[] = [];
  if (top.length) {
    for (let index = 0; index < top.length; index++) {
      const item = top[index]!;
      if (typeof item.filename !== "string") {
        issues.push({
          kind: "parse",
          path: projectFile!,
          detail: `top-level sheet ${index + 1} has no filename`,
        });
        continue;
      }
      const file =
        index === 0 && slash(item.filename) !== rootFile
          ? rootAbsolute
          : resolve(dirname(projectAbsolute), item.filename);
      const name =
        typeof item.name === "string" && item.name
          ? item.name
          : basename(item.filename, extname(item.filename));
      pending.push({
        absolute: file,
        hierarchyPath: top.length === 1 ? "/" : `/${name}/`,
        identity: typeof item.uuid === "string" ? item.uuid : `top:${index}`,
        name,
        depth: 0,
        ancestry: [],
        instancePath: "/",
      });
    }
  } else {
    pending.push({
      absolute: rootAbsolute,
      hierarchyPath: "/",
      identity: "root",
      name: basename(rootFile, extname(rootFile)),
      depth: 0,
      ancestry: [],
      instancePath: "/",
    });
  }

  const sheets: SchematicHierarchySheet[] = [];
  const referencedFiles = new Set<string>();
  const identities = new Map<string, string>();
  const missingLibraries = new Set<string>();
  const duplicateReferences = new Set<string>();
  const unannotatedReferences = new Set<string>();
  const seenRefUnit = new Map<string, string>(); // `${ref}\0${unit}` -> hierarchyPath
  const componentMap = new Map<string, OfflineSchematicComponent>();
  const netMap = new Map<string, { name: string; scope: OfflineSchematicNet["scope"]; sheets: Set<string>; connectedPins: Set<string> }>();
  const sheetObjects: OfflineSheetObjects[] = [];

  const parsedCache = new Map<string, ParsedSavedSchematic>();

  while (pending.length) {
    const item = pending.shift()!;
    const nativePath = slash(relative(projectDir, item.absolute));
    if (nativePath === ".." || nativePath.startsWith("../")) {
      issues.push({
        kind: "parse",
        path: nativePath,
        detail: `schematic reference escapes project directory at ${item.hierarchyPath}`,
      });
      continue;
    }
    if (item.ancestry.includes(item.absolute)) {
      issues.push({
        kind: "cycle",
        path: nativePath,
        detail: `cyclic reference at ${item.hierarchyPath}`,
      });
      continue;
    }
    const previous = identities.get(item.identity);
    if (previous) {
      issues.push({
        kind: "duplicate",
        path: nativePath,
        detail: `sheet identity ${item.identity} is also used at ${previous}`,
      });
      continue;
    }
    identities.set(item.identity, item.hierarchyPath);

    let data: Buffer;
    try {
      data = await readNative(item.absolute);
    } catch (error) {
      issues.push({
        kind: (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "unreadable",
        path: nativePath,
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    let parsed = parsedCache.get(nativePath);
    if (!parsed) {
      try {
        parsed = parseSavedSchematicFile(data.toString("utf8"), nativePath);
        parsedCache.set(nativePath, parsed);
      } catch (error) {
        issues.push({
          kind: "parse",
          path: nativePath,
          detail: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
    }

    referencedFiles.add(nativePath);
    const identity = item.identity === "root" ? parsed.uuid : item.identity;
    const rootIdentity = item.rootIdentity ?? parsed.uuid;
    const symbolInstancePath =
      rootIdentity !== "unknown"
        ? `/${rootIdentity}${item.instancePath}`.replace(/\/$/, "")
        : undefined;

    const sheetComponentRefs = new Set<string>();
    const resolvedForConnectivity: Array<{
      reference: string;
      isPower: boolean;
      value: string;
      pins: Array<{ number: string; position: { x: number; y: number } }>;
    }> = [];
    const sheetSymbols: OfflineSheetObjects["symbols"] = [];

    for (const sym of parsed.symbols) {
      const { reference, unit } = resolveSymbolInstance(sym, symbolInstancePath);
      const lib = parsed.libSymbols.get(sym.libId);
      if (!lib) {
        missingLibraries.add(sym.libId);
      }
      const isPower = reference.startsWith("#") || Boolean(lib?.isPower);
      const value = sym.properties["Value"] ?? "";
      const footprint = sym.properties["Footprint"] ?? "";

      const pins = (lib?.pins ?? [])
        .filter(
          (pin) =>
            (pin.unit === 0 || pin.unit === unit) &&
            (pin.bodyStyle === 0 || pin.bodyStyle === sym.bodyStyle),
        )
        .map((pin) => ({
          number: pin.number,
          name: pin.name,
          position: transformPinTip(sym, pin),
        }));

      resolvedForConnectivity.push({ reference, isPower, value, pins });

      if (!isPower) {
        sheetSymbols.push({
          reference,
          value,
          libId: sym.libId,
          footprint,
          unit,
          dnp: sym.dnp,
          excludeFromBom: !sym.inBom,
          excludeFromBoard: !sym.onBoard,
          position: sym.at,
          pins,
        });

        if (!reference || reference.includes("?")) {
          unannotatedReferences.add(`${item.hierarchyPath}:${reference || sym.libId}`);
        } else {
          const refUnitKey = `${reference}\0${unit}`;
          const prevSheet = seenRefUnit.get(refUnitKey);
          if (prevSheet) {
            duplicateReferences.add(reference);
          } else {
            seenRefUnit.set(refUnitKey, item.hierarchyPath);
          }
          sheetComponentRefs.add(reference);

          const fields: Record<string, string> = {};
          for (const [k, v] of Object.entries(sym.properties)) {
            if (["Reference", "Value", "Footprint"].includes(k)) continue;
            const trimmed = v.trim();
            if (trimmed && trimmed !== "~") fields[k] = trimmed;
          }

          const existing = componentMap.get(reference);
          if (existing) {
            if (!existing.units.includes(unit)) {
              existing.units.push(unit);
              existing.units.sort((a, b) => a - b);
            }
            if (!existing.footprint && footprint) existing.footprint = footprint;
            if (!existing.value && value) existing.value = value;
            if (sym.dnp) existing.dnp = true;
            if (!sym.inBom) existing.excludeFromBom = true;
            if (!sym.onBoard) existing.excludeFromBoard = true;
            for (const [k, v] of Object.entries(fields)) {
              existing.fields[k] ??= v;
            }
          } else {
            componentMap.set(reference, {
              ref: reference,
              value,
              libId: sym.libId,
              footprint,
              sheet: item.hierarchyPath,
              nativePath,
              dnp: sym.dnp,
              excludeFromBom: !sym.inBom,
              excludeFromBoard: !sym.onBoard,
              units: [unit],
              fields,
            });
          }
        }
      }
    }

    const conn = sheetLocalConnectivity(parsed, resolvedForConnectivity);
    for (const lbl of conn.labels) {
      // Only global and power labels merge across sheets; local and hierarchical labels stay
      // scoped to their sheet instance until parent-child sheet-pin links are resolved natively.
      const netKey =
        lbl.scope === "local" || lbl.scope === "hierarchical"
          ? `${lbl.scope}:${item.hierarchyPath}:${lbl.name}`
          : `${lbl.scope}:${lbl.name}`;
      let rec = netMap.get(netKey);
      if (!rec) {
        rec = { name: lbl.name, scope: lbl.scope, sheets: new Set(), connectedPins: new Set() };
        netMap.set(netKey, rec);
      }
      rec.sheets.add(item.hierarchyPath);
      for (const pinId of lbl.pins) rec.connectedPins.add(pinId);
    }

    const fileSha = sha256(data);
    sheets.push({
      hierarchyPath: item.hierarchyPath,
      nativePath,
      identity,
      name: item.name,
      depth: item.depth,
      sha256: fileSha,
      bytes: data.byteLength,
      components: sheetComponentRefs.size,
      nets: conn.labels.length,
      instancePath: item.instancePath,
      ...(symbolInstancePath ? { symbolInstancePath } : {}),
    });

    sheetObjects.push({
      hierarchyPath: item.hierarchyPath,
      nativePath,
      name: item.name,
      sha256: fileSha,
      symbols: sheetSymbols,
      wires: parsed.wires,
      localLabels: parsed.labels.filter((l) => l.scope === "local").map(({ name, x, y }) => ({ name, x, y })),
      globalLabels: parsed.labels.filter((l) => l.scope === "global").map(({ name, x, y }) => ({ name, x, y })),
      hierarchicalLabels: parsed.labels
        .filter((l) => l.scope === "hierarchical")
        .map(({ name, x, y }) => ({ name, x, y })),
      junctions: parsed.junctions,
      noConnects: parsed.noConnects,
      texts: parsed.texts,
    });

    for (const child of parsed.sheets) {
      const childAbs = resolve(dirname(item.absolute), child.filename);
      const nextHierarchyPath = `${item.hierarchyPath === "/" ? "/" : item.hierarchyPath}${child.name}/`;
      pending.push({
        absolute: childAbs,
        hierarchyPath: nextHierarchyPath,
        identity: `${item.identity}/${child.identity}`,
        name: child.name,
        depth: item.depth + 1,
        ancestry: [...item.ancestry, item.absolute],
        instancePath: `${item.instancePath}${child.identity}/`,
        rootIdentity,
      });
    }
  }

  if (opts.ownedFilesOnly) {
    for (const [path, bytes] of fileCache) {
      try {
        if (sha256(await readOwnedSchematicFile(projectDir, join(projectDir, path))) !== sha256(bytes)) {
          throw new Error("Saved bytes changed during inspection");
        }
      } catch (error) {
        issues.push({
          kind: "unreadable",
          path,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  const allFiles = await listSchematicFiles(projectDir);
  const orphanFiles = allFiles.filter((path) => !referencedFiles.has(path));

  const aggregateRevision = sha256(
    [
      ...sheets.map(
        (sheet) => `${sheet.hierarchyPath}\0${sheet.nativePath}\0${sheet.identity}\0${sheet.sha256}`,
      ),
      ...(opts.ownedFilesOnly && projectFile && fileCache.has(projectFile)
        ? [`project\0${projectFile}\0${sha256(fileCache.get(projectFile)!)}`]
        : []),
    ]
      .sort()
      .join("\n"),
  );

  const sourceFiles = [...fileCache.entries()]
    .filter(([path]) => referencedFiles.has(path) || path === projectFile)
    .map(([path, bytes]) => ({ path, sha256: sha256(bytes) }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
  const components = [...componentMap.values()].sort((a, b) => collator.compare(a.ref, b.ref));
  const nets: OfflineSchematicNet[] = [...netMap.values()]
    .map((n) => ({
      name: n.name,
      scope: n.scope,
      sheets: [...n.sheets].sort(),
      connectedPins: [...n.connectedPins].sort(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope));

  const hierarchyIssues = issues.map((issue) => `${issue.kind}: ${issue.path} (${issue.detail})`);
  const hierarchyResolved = issues.length === 0 && sheets.length > 0;

  return {
    reader: "file",
    rootFile,
    projectFile,
    aggregateRevision,
    complete: false,
    hierarchyResolved,
    counts: {
      components: components.length,
      nets: nets.length,
      sheets: sheets.length,
    },
    sheets,
    referencedFiles: [...referencedFiles].sort(),
    orphanFiles,
    sourceFiles,
    issues,
    components,
    nets,
    sheetObjects,
    unresolved: {
      hierarchy: hierarchyIssues,
      missingLibraries: [...missingLibraries].sort(),
      duplicateReferences: [...duplicateReferences].sort(collator.compare),
      unannotatedReferences: [...unannotatedReferences].sort(),
      incompleteNetResolution:
        "Saved-file schematic inspection extracts sheet-local labels, power symbols, and cached pin-tip wire connections only. Full hierarchical bus/sheet-pin netlist resolution and ERC require kicad-cli.",
    },
    source: {
      hierarchy: "saved-kicad-sch",
      electrical: "saved-file-partial",
      kicadCli: null,
    },
  };
}
