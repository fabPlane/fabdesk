/**
 * `DesignService` on a FabPlane PCB bridge: the netlist is compiled by the bridge's compile job,
 * routing by its route job, and everything else (queries, unroute, scope, library search) goes
 * through the typed client on the project's session. Positions come back in millimetres; the
 * client speaks nanometres.
 */
import { captureProjectSettings } from "./project-settings-guard";
import { captureProjectLibraryRows } from "./project-library-tables";
import { jailPath, projectRelative } from "@fabdesk/tools";
import { stat } from "node:fs/promises";
import { assertNativeBoardOwnership } from "./assembly-board-binding";
import { resizeNativeOutlineShapes, nativeGroupLocksAny, nativeLockedGroupMembers } from "./pcb-outline-resize";
import { createHash } from "node:crypto";
import { resolveSchematicSheet } from "./schematic-sheet";
import {
  assertConsistentSymbolMetadata,
  assertEditableSymbolField,
} from "./schematic-symbol-update-validation";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
  DrcErrorType,
  MarkerType,
  ElectricalPinType,
  ErcErrorType,
  BoardGraphicShapeSchema,
  BoardLayer,
  HorizontalAlignment,
  PadType,
  PadstackPresence,
  BusEntrySchema, BusEntryType, SheetSymbolSchema, HierarchicalLabelSchema,
  GlobalLabelSchema,
  JunctionSchema,
  KiCadObjectType,
  LocalLabelSchema,
  NoConnectMarkerSchema,
  SchematicLabelSpinStyle,
  SchematicLineSchema,
  SchematicLineType,
  SchematicSymbolOrientation,
  SchematicSymbolType,
  SchematicTextSchema,
  TextSchema,
  SchematicFieldSchema,
  type PolyLine,
  type PolygonWithHoles,
} from "@fp-pcb/proto";
import {
  BusEntry, Sheet, HierarchicalLabel,
  GlobalLabel,
  Junction,
  LocalLabel,
  NoConnect,
  BoardShape,
  BoardText,
  Footprint,
  Track,
  Arc,
  Zone,
  LibFootprint,
  LibSymbol,
  SchematicLine,
  SchematicPin,
  SchematicSymbol,
  SchematicText,
  Via,
  createBoardGraphic,
  createBoardText,
  createTrack,
  createVia,
  createZone,
  inspectBoardGeometry as inspectNativeBoardGeometry,
  mm as toNm,
  placeNativeSymbol,
  schematicPinSheetPosition,
  normalizeNativeSymbolTransform,
  moveNativeSymbol,
  CommitRecoveryError,
  toVector2,
  toMm,
  vec2,
  type Board,
  type KiCad,
} from "@fp-pcb/client";
import { expandPowerFlags, NetlistFile } from "@fabdesk/protocol";
import { readFootprintPlacements, stackedFootprints } from "@fabdesk/kicad";
import type {
  FpPcbBoardSpec,
  FpPcbCompileJob,
  FpPcbDiagnostic,
  FpPcbRouteJob,
} from "@fabdesk/protocol";
import {
  PROJECT_FILES,
  ToolError,
  type BuildError,
  type BuildOptions,
  type BuildResult,
  type ComponentScope,
  type DesignRow,
  type DesignSelect,
  type DesignService,
  type FootprintHit,
  type NativeSchematicEdit,
  type NativeSchematicSnapshot,
  type PartDescription,
  type PartCompatibility,
  type PcbFootprintEdit,
  type PcbGeometryEdit,
  type PcbGeometrySnapshot,
  type PcbPlacementResult,
  type RouteJobOptions,
  type RouteProgress,
  type RouteSummary,
} from "@fabdesk/tools";
import { probePcbBridge, type FpPcbBridgeClient } from "./fp-pcb-bridge";
import { BOARD_PCB, BOARD_PRO, NativeRevisionConflict, type FpPcbSessions, type ProjectSession } from "./fp-pcb-session";
import { describeSourceSymbol, type KicadLibraryCatalog } from "./kicad-library-catalog";
import { partSearchTokens, rankPartSearch } from "./part-search-ranking";
import {
  analyzeStaleCopper,
  type CopperPad,
  type CopperPoint,
  type CopperPolygon,
  type CopperRoute,
  type CopperZone,
} from "./stale-copper";

/** The `@fp-pcb/compile` frontend that reads `circuit.netlist.json` (its `NETLIST_JSON_KIND`). */
export const NETLIST_JSON_KIND = "netlist-json";

const STAGE_FRACTION: Record<string, number> = {
  queued: 0.05,
  frontend: 0.1,
  validating: 0.15,
  checking: 0.25,
  cleaning: 0.3,
  outlining: 0.35,
  importing: 0.5,
  placing: 0.7,
  schematic: 0.2,
  parity: 0.8,
  saving: 0.85,
};
// Nanometres are integral. Preserve enough decimal places for exact pad/track joins instead of
// rounding inspected coordinates to 1 um and creating tiny disconnected gaps on re-use.
const mm = (nm: number) => Math.round(toMm(nm) * 1_000_000) / 1_000_000;

const HORIZONTAL_ALIGN = {
  left: HorizontalAlignment.HA_LEFT,
  center: HorizontalAlignment.HA_CENTER,
  right: HorizontalAlignment.HA_RIGHT,
} as const;

function copperLayersOf(layers: readonly BoardLayer[]): BoardLayer[] {
  return [
    ...new Set(
      layers.filter((layer) => layer >= BoardLayer.BL_F_Cu && layer <= BoardLayer.BL_B_Cu),
    ),
  ].sort((a, b) => a - b);
}

function copperLayerUserName(id: BoardLayer): string {
  if (id === BoardLayer.BL_F_Cu) return "F.Cu";
  if (id === BoardLayer.BL_B_Cu) return "B.Cu";
  if (id >= BoardLayer.BL_In1_Cu && id < BoardLayer.BL_B_Cu)
    return `In${id - BoardLayer.BL_In1_Cu + 1}.Cu`;
  return BoardLayer[id] ?? String(id);
}

function copperLayerIdFromInput(layer: unknown): BoardLayer | undefined {
  if (typeof layer === "number") return layer as BoardLayer;
  if (layer === "F.Cu") return BoardLayer.BL_F_Cu;
  if (layer === "B.Cu") return BoardLayer.BL_B_Cu;
  if (typeof layer === "string") {
    const inner = /^In(\d+)\.Cu$/.exec(layer);
    if (inner) {
      const n = Number(inner[1]);
      if (n >= 1 && n <= 30) return (BoardLayer.BL_In1_Cu + n - 1) as BoardLayer;
    }
  }
  return undefined;
}

/** Normalize caller route settings onto the bridge `FpPcbRouteRequest.options` contract. */
export function normalizeBridgeRouteSettings(
  settings: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!settings) return {};
  const { widthMm, layers, ...rest } = settings;
  const mappedLayers = Array.isArray(layers)
    ? layers.map(copperLayerIdFromInput).filter((id): id is BoardLayer => id !== undefined)
    : undefined;
  return {
    ...rest,
    ...(rest["trackWidthMm"] === undefined && typeof widthMm === "number"
      ? { trackWidthMm: widthMm }
      : {}),
    ...(mappedLayers?.length ? { layers: mappedLayers } : {}),
    ...(typeof settings["viaDiameterMm"] === "number" &&
    typeof settings["viaDrillMm"] === "number"
      ? {
          viaDiameterNm: settings["viaDiameterMm"] * 1e6,
          viaDrillNm: settings["viaDrillMm"] * 1e6,
        }
      : {}),
  };
}

function arcPoints(start: CopperPoint, mid: CopperPoint, end: CopperPoint): CopperPoint[] {
  const d = 2 * (start.x * (mid.y - end.y) + mid.x * (end.y - start.y) + end.x * (start.y - mid.y));
  if (Math.abs(d) < 1) return [start, end];
  const s2 = start.x * start.x + start.y * start.y;
  const m2 = mid.x * mid.x + mid.y * mid.y;
  const e2 = end.x * end.x + end.y * end.y;
  const center = {
    x: (s2 * (mid.y - end.y) + m2 * (end.y - start.y) + e2 * (start.y - mid.y)) / d,
    y: (s2 * (end.x - mid.x) + m2 * (start.x - end.x) + e2 * (mid.x - start.x)) / d,
  };
  const tau = Math.PI * 2;
  const norm = (angle: number) => ((angle % tau) + tau) % tau;
  const a0 = Math.atan2(start.y - center.y, start.x - center.x);
  const am = Math.atan2(mid.y - center.y, mid.x - center.x);
  const a1 = Math.atan2(end.y - center.y, end.x - center.x);
  const ccwEnd = norm(a1 - a0);
  const ccwMid = norm(am - a0);
  const sweep = ccwMid <= ccwEnd ? ccwEnd : ccwEnd - tau;
  const steps = Math.max(2, Math.ceil(Math.abs(sweep) / (Math.PI / 180)));
  const radius = Math.hypot(start.x - center.x, start.y - center.y);
  return Array.from({ length: steps + 1 }, (_, index) => {
    if (index === 0) return start;
    if (index === steps) return end;
    const angle = a0 + (sweep * index) / steps;
    return { x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) };
  });
}

function polyLinePoints(line: PolyLine | undefined): CopperPoint[] {
  const points: CopperPoint[] = [];
  for (const node of line?.nodes ?? []) {
    if (node.geometry.case === "point") points.push(vec2(node.geometry.value));
    else if (node.geometry.case === "arc") {
      const arc = node.geometry.value;
      const part = arcPoints(vec2(arc.start), vec2(arc.mid), vec2(arc.end));
      if (
        points.length &&
        part.length &&
        points.at(-1)!.x === part[0]!.x &&
        points.at(-1)!.y === part[0]!.y
      )
        part.shift();
      points.push(...part);
    }
  }
  return points;
}

function copperPolygon(polygon: PolygonWithHoles): CopperPolygon {
  return {
    outline: polyLinePoints(polygon.outline),
    holes: polygon.holes.map(polyLinePoints),
  };
}

// Read the compiler's markers on the same live document. Re-entering sessions.board()
// would reconcile the rejected, unsaved board against disk before we can inspect it.
async function compileParityDetails(session: ProjectSession): Promise<string[]> {
  const board = await session.kicad.currentBoard();
  if (!board) return [];
  const drc = await board.drc.markers();
  const parityTypes = new Set<DrcErrorType>([
    DrcErrorType.DRCET_MISSING_FOOTPRINT,
    DrcErrorType.DRCET_DUPLICATE_FOOTPRINT,
    DrcErrorType.DRCET_NET_CONFLICT,
    DrcErrorType.DRCET_EXTRA_FOOTPRINT,
    DrcErrorType.DRCET_SCHEMATIC_PARITY,
    DrcErrorType.DRCET_SCHEMATIC_FIELDS_PARITY,
    DrcErrorType.DRCET_FOOTPRINT_FILTERS,
  ]);
  const markers = drc.markers.filter(
    (m) => !m.excluded && (m.markerType === MarkerType.MT_PARITY || parityTypes.has(m.errorType)),
  );
  const refs = new Map<string, string>();
  if (markers.some((m) => m.items?.length)) {
    for (const fp of await board.getFootprints().catch(() => []))
      refs.set(fp.id, fp.reference);
  }
  return markers
    .flatMap((m) => {
      const detail = m.description?.trim() || m.violatingRule?.trim();
      const names = (m.items ?? []).map((id) => refs.get(id.value)).filter(Boolean);
      return detail ? [(names.length ? names.join(", ") + ": " : "") + detail] : [];
    })
    .slice(0, 10);
}

async function copperPads(board: Board): Promise<CopperPad[]> {
  const [pads, footprints, enabled] = await Promise.all([
    board.getPads(),
    board.getFootprints(),
    board.enabledLayers(),
  ]);
  const references = new Map(footprints.map((footprint) => [footprint.id, footprint.reference]));
  const layers = copperLayersOf(enabled.layers);
  const presence = await board.padstackPresence(
    pads.map((pad) => pad.id),
    layers,
  );
  const hasCopper = (pad: (typeof pads)[number], layer: BoardLayer) => {
    const value = presence.get(`${pad.id}|${BoardLayer[layer]}`);
    return (
      value === PadstackPresence.PSP_PRESENT ||
      (value === PadstackPresence.PSP_UNKNOWN && pad.layers.includes(layer))
    );
  };
  const shapes = new Map<BoardLayer, Map<string, PolygonWithHoles>>();
  for (const layer of layers)
    shapes.set(
      layer,
      await board.padShapesAsPolygons(
        pads.filter((pad) => hasCopper(pad, layer)).map((pad) => pad.id),
        layer,
      ),
    );
  return pads.flatMap((pad) => {
    const parent = pad.parent;
    const reference = parent ? references.get(parent) : undefined;
    if (!parent || !reference) return [];
    return [
      {
        id: pad.id,
        parent,
        reference,
        number: pad.number,
        net: pad.net ?? "",
        shapes: layers
          .filter((layer) => hasCopper(pad, layer))
          .flatMap((layer) => {
            const polygon = shapes.get(layer)?.get(pad.id);
            return polygon ? [{ layer, polygon: copperPolygon(polygon) }] : [];
          }),
      },
    ];
  });
}

/** Check the exact deletion set, including membership in nested locked groups. */
async function assertLockedItemApproval(
  board: Board,
  items: Array<{ id: string; locked: boolean; net: string | undefined; typeName: string }>,
  locksApproved?: string,
) {
  if (!items.length || locksApproved?.trim()) return;
  const grouped = nativeLockedGroupMembers(await board.getGroups());
  const lockedItems = items
    .filter(item => item.locked || grouped.has(item.id))
    .map(item => ({ id: item.id, kind: item.typeName, net: item.net ?? null }));
  if (!lockedItems.length) return;
  const examples = lockedItems.slice(0, 5).map(item => item.net ? `${item.id} (${item.net})` : item.id);
  throw new ToolError(
    `Deletion would affect ${lockedItems.length} locked item(s), including locked group members: ${examples.join(", ")}. Ask the owner and pass their words in locksApproved.`,
    "precondition",
    { lockedItems, repeat: { locksApproved: "<the owner's words>" } },
  );
}

async function routedItems(board: Board, nets?: string[]) {
  const wanted = nets?.length ? new Set(nets) : null;
  // A free prefab via with no net is part of the blank, not routed copper.
  return (await board.getTracks()).filter(
    item => (!(item instanceof Via) || Boolean(item.net)) && (!wanted || wanted.has(item.net ?? "")),
  );
}

function copperRoutes(
  items: Awaited<ReturnType<Board["getTracks"]>>,
  enabledLayers: BoardLayer[],
): CopperRoute[] {
  return items.flatMap<CopperRoute>((item) => {
    if (item instanceof Track)
      return [
        {
          id: item.id,
          kind: "track" as const,
          net: item.net ?? "",
          layers: [item.layerId],
          path: [item.start, item.end],
          width: item.width,
          locked: item.locked,
        },
      ];
    if (item instanceof Arc)
      return [
        {
          id: item.id,
          kind: "arc" as const,
          net: item.net ?? "",
          layers: [item.layerId],
          path: arcPoints(item.start, item.mid, item.end),
          width: item.width,
          locked: item.locked,
        },
      ];
    if (item instanceof Via) {
      const span = copperLayersOf(item.layers);
      const first = span[0];
      const last = span.at(-1);
      const layers =
        first === undefined || last === undefined
          ? span
          : enabledLayers.filter(
              (layer) => layer >= Math.min(first, last) && layer <= Math.max(first, last),
            );
      return [
        {
          id: item.id,
          kind: "via" as const,
          net: item.net ?? "",
          layers,
          path: [item.position],
          width: item.diameter,
          locked: item.locked,
        },
      ];
    }
    return [];
  });
}

function copperZones(zones: Zone[]): CopperZone[] {
  return zones.flatMap((zone) =>
    zone.filledPolygons.flatMap((filled) =>
      filled.shapes
        ? [{ layer: filled.layer, polygons: filled.shapes.polygons.map(copperPolygon) }]
        : [],
    ),
  );
}

type FootprintCopperTransform = {
  anchor: CopperPoint;
  flip: boolean;
  translation: CopperPoint;
  rotation: number;
};

function transformedCopperPads(
  pads: CopperPad[],
  byReference: ReadonlyMap<string, FootprintCopperTransform>,
): CopperPad[] {
  const flipLayer = (layer: BoardLayer): BoardLayer => {
    if (layer === BoardLayer.BL_F_Cu) return BoardLayer.BL_B_Cu;
    if (layer === BoardLayer.BL_B_Cu) return BoardLayer.BL_F_Cu;
    return layer;
  };
  return pads.map((pad) => {
    const transform = byReference.get(pad.reference);
    if (!transform) return pad;
    const center = {
      x: transform.anchor.x + transform.translation.x,
      y: transform.anchor.y + transform.translation.y,
    };
    const radians = (transform.rotation * Math.PI) / 180;
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    const point = (original: CopperPoint): CopperPoint => {
      const flipped = transform.flip
        ? { x: 2 * transform.anchor.x - original.x, y: original.y }
        : original;
      const translated = {
        x: flipped.x + transform.translation.x,
        y: flipped.y + transform.translation.y,
      };
      const x = translated.x - center.x;
      const y = translated.y - center.y;
      // Match Footprint.rotate(): KiCad angles are counterclockwise while board Y grows down.
      return {
        x: Math.round(center.x + x * cos + y * sin),
        y: Math.round(center.y - x * sin + y * cos),
      };
    };
    return {
      ...pad,
      shapes: pad.shapes.map(({ layer, polygon }) => ({
        layer: transform.flip ? flipLayer(layer) : layer,
        polygon: {
          outline: polygon.outline.map(point),
          ...(polygon.holes ? { holes: polygon.holes.map((hole) => hole.map(point)) } : {}),
        },
      })),
    };
  });
}

async function normalizePowerSymbolMarkers(path: string): Promise<boolean> {
  const text = await readFile(path, "utf8");
  const lines = text.split("\n");
  let changed = false;
  for (let index = 0; index < lines.length - 1; index++) {
    const match = /^(\s*)\(symbol "power:[^"]+"$/.exec(lines[index]!);
    if (!match || lines[index + 1]!.trim() === "(power)") continue;
    lines.splice(index + 1, 0, `${match[1]}\t(power)`);
    changed = true;
    index++;
  }
  if (changed) await writeFile(path, lines.join("\n"), "utf8");
  return changed;
}

function pointOnSegment(
  point: { x: number; y: number },
  start: { x: number; y: number },
  end: { x: number; y: number },
) {
  const cross = (point.x - start.x) * (end.y - start.y) - (point.y - start.y) * (end.x - start.x);
  if (Math.abs(cross) > 1) return false;
  return (
    point.x >= Math.min(start.x, end.x) &&
    point.x <= Math.max(start.x, end.x) &&
    point.y >= Math.min(start.y, end.y) &&
    point.y <= Math.max(start.y, end.y)
  );
}

function segmentsIntersect(
  a: { start: { x: number; y: number }; end: { x: number; y: number } },
  b: { start: { x: number; y: number }; end: { x: number; y: number } },
) {
  const side = (line: typeof a, p: typeof a.start) =>
    Math.sign(
      (line.end.x - line.start.x) * (p.y - line.start.y) -
        (line.end.y - line.start.y) * (p.x - line.start.x),
    );
  return (
    pointOnSegment(a.start, b.start, b.end) ||
    pointOnSegment(a.end, b.start, b.end) ||
    pointOnSegment(b.start, a.start, a.end) ||
    pointOnSegment(b.end, a.start, a.end) ||
    (side(a, b.start) * side(a, b.end) < 0 && side(b, a.start) * side(b, a.end) < 0)
  );
}

function toBuildError(d: FpPcbDiagnostic): BuildError {
  return {
    message: d.message,
    type: d.code ?? d.stage,
    ...(d.file ? { file: d.file } : {}),
    ...(d.line !== undefined ? { line: d.line } : {}),
    ...(d.column !== undefined ? { column: d.column } : {}),
  };
}

/** The netlist file's own `board.rules`, when the tool did not pass a board spec of its own. */
function fileRules(text: string | undefined): FpPcbBoardSpec["rules"] | undefined {
  if (!text) return undefined;
  try {
    const rules = (JSON.parse(text) as { board?: { rules?: FpPcbBoardSpec["rules"] } }).board
      ?.rules;
    return rules && typeof rules === "object" ? rules : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The `Default` net class into `board.kicad_pro`. The compile sets it on the live project through
 * `SetNetClasses`, but the KiCad fork's project save wrote no `net_settings.classes` (fab_pcb G33),
 * so kicad-cli DRC (and anything else reading the files) fell back to KiCad's stock 0.2 mm
 * clearance and track width. Merging the class in ourselves keeps the files and the session saying
 * the same thing; when the save already wrote it, the file is left untouched.
 */
export async function persistDefaultNetClass(
  proPath: string,
  rules: NonNullable<FpPcbBoardSpec["rules"]>,
  io: {
    readText: (p: string) => Promise<string>;
    writeText: (p: string, text: string) => Promise<void>;
  },
): Promise<boolean> {
  const text = await io.readText(proPath).catch(() => null);
  if (text === null) return false;
  let pro: Record<string, unknown>;
  try {
    pro = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (!pro || typeof pro !== "object" || Array.isArray(pro)) return false;
  const settings = (pro["net_settings"] ??= {}) as Record<string, unknown>;
  const classes = (settings["classes"] ??= []) as Array<Record<string, unknown>>;
  if (!Array.isArray(classes)) return false;
  let cls = classes.find((c) => c["name"] === "Default");
  const before = JSON.stringify(cls ?? null);
  if (!cls) {
    cls = { name: "Default", priority: 2147483647 };
    classes.unshift(cls);
  }
  if (rules.clearanceMm !== undefined) cls["clearance"] = rules.clearanceMm;
  if (rules.trackWidthMm !== undefined) cls["track_width"] = rules.trackWidthMm;
  if (rules.viaDiameterMm !== undefined) cls["via_diameter"] = rules.viaDiameterMm;
  if (rules.viaDrillMm !== undefined) cls["via_drill"] = rules.viaDrillMm;
  // Nothing to change (the save already kept the class): leave the file and its mtime alone.
  if (JSON.stringify(cls) === before) return true;
  await io.writeText(proPath, `${JSON.stringify(pro, null, 2)}\n`);
  return true;
}

export function toRouteProgress(job: FpPcbRouteJob): RouteProgress {
  const p = job.progress;
  return {
    state: job.state,
    log: job.log,
    ...(p?.phase ? { phase: p.phase } : {}),
    ...(p?.percent !== undefined ? { percent: p.percent } : {}),
    ...(p?.message ? { message: p.message } : {}),
    ...(p?.pass !== undefined ? { pass: p.pass } : {}),
    ...(p?.routed !== undefined ? { routed: p.routed } : {}),
    ...(p?.total !== undefined ? { total: p.total } : {}),
    ...(p?.violations !== undefined ? { violations: p.violations } : {}),
  };
}

export type FpPcbDesignDeps = {
  bridge: () => FpPcbBridgeClient;
  sessions: FpPcbSessions;
  readText?: (path: string) => Promise<string>;
  writeText?: (path: string, text: string) => Promise<void>;
  exists?: (path: string) => Promise<boolean>;
  catalog?: KicadLibraryCatalog;
};

export function createFpPcbDesign(deps: FpPcbDesignDeps): DesignService {
  const readText = deps.readText ?? ((p: string) => readFile(p, "utf8"));
  const writeText = deps.writeText ?? ((p: string, text: string) => writeFile(p, text, "utf8"));
  const exists = deps.exists ?? ((p: string) => Bun.file(p).exists());
  const active = new Map<string, string>(); // projectDir -> session id with a running route

  /** The rules the last build applied per project, so later saves can re-persist the net class. */
  const rulesByProject = new Map<string, NonNullable<FpPcbBoardSpec["rules"]>>();
  /**
   * Every `SaveDocument` on the fork rewrote `board.kicad_pro` without the net classes the session
   * holds (fab_pcb G33; the compile job re-writes them after its own save, other saves do not), so
   * the `Default` class goes back into the file after each board save the design service makes:
   * from the rules the build applied, or the netlist file's own. A project with no netlist rules
   * (a native schematic-first one) is left alone.
   */
  const keepNetClass = async (projectDir: string): Promise<void> => {
    const rules =
      rulesByProject.get(projectDir) ??
      fileRules(await readText(join(projectDir, PROJECT_FILES.netlistJson)).catch(() => undefined));
    if (!rules || !Object.values(rules).some((v) => v !== undefined)) return;
    await persistDefaultNetClass(join(projectDir, BOARD_PRO), rules, { readText, writeText }).catch(
      () => false,
    );
  };

  const build = async (opts: BuildOptions): Promise<BuildResult> => {
    const started = performance.now();
    const entrypoint = opts.entrypoint ?? PROJECT_FILES.netlistJson;
    const entryPath = join(opts.projectDir, entrypoint);
    if (!(await exists(entryPath))) {
      return {
        ok: false,
        errors: [
          {
            type: "missing_entrypoint",
            message: `${entrypoint} not found in ${opts.projectDir}`,
            file: entrypoint,
          },
        ],
        warnings: [],
        counts: { components: 0, nets: 0, footprintsAdded: 0, footprintsPlaced: 0 },
        durationMs: 0,
      };
    }
    let sourceText = await readText(entryPath);
    const registered = (await Promise.all((["footprint", "symbol"] as const).map(async kind =>
      (await projectRows(opts.projectDir, kind)).map(row => ({ kind, row }))))).flat();
    let parsed: Record<string, unknown> | null = null;
    try {
      const value: unknown = JSON.parse(sourceText);
      if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
    } catch {
      /* Let the compiler diagnose malformed sources. */
    }
    if (
      parsed &&
      (parsed["libraries"] === undefined || Array.isArray(parsed["libraries"])) &&
      (registered.length > 0 || (Array.isArray(parsed["libraries"]) && parsed["libraries"].length > 0))
    ) {
      // The bridge already supports frontend libraries after its bundled defaults. Normalize any
      // project-relative inline library URIs to ${KIPRJMOD}/... (matching describePart and
      // registerLibrary) and supply project table overrides so symbol generation/import use them.
      // Deduplicate case-colliding library names (e.g. Power vs power) so exports never collide.
      const rawInline = (parsed["libraries"] as Array<Record<string, unknown>> | undefined) ?? [];
      const normalizedInline = await Promise.all(
        rawInline.map(async (entry) => {
          const uri = entry["uri"];
          if (
            typeof uri === "string" &&
            uri.trim().length > 0 &&
            !/^\$\{/.test(uri) &&
            !isAbsolute(uri) &&
            !/^[a-zA-Z]:[\\/]/.test(uri)
          ) {
            const absolute = await jailPath(opts.projectDir, uri);
            return { ...entry, uri: "${KIPRJMOD}/" + projectRelative(opts.projectDir, absolute) };
          }
          return entry;
        }),
      );
      const seenLibs = new Set<string>();
      const libraries = [
        ...normalizedInline,
        ...registered
          .filter(({ row }) => !row.disabled)
          .map(({ kind, row }) => {
            if (row.type !== "KiCad" || row.options)
              throw new ToolError(
                `compile cannot represent project library ${row.name} (${row.type}, options=${row.options}); use native editing`,
                "precondition",
              );
            return { kind, nickname: row.name, uri: row.uri, description: row.descr };
          }),
      ].filter((entry) => {
        const key = `${String(entry["kind"] ?? "").toLowerCase()}:${String(entry["nickname"] ?? "").toLowerCase()}`;
        if (seenLibs.has(key)) return false;
        seenLibs.add(key);
        return true;
      });
      const components = (parsed["netlist"] as { components?: Array<{ footprint?: string; libSource?: { lib?: string } }> } | undefined)?.components ?? [];
      for (const { kind, row } of registered.filter(({ row }) => row.disabled))
        if (components.some(component => kind === "footprint" ? component.footprint?.split(":")[0] === row.name : component.libSource?.lib === row.name))
          throw new ToolError(`project library ${row.name} is disabled; compile refused`, "precondition");
      sourceText = JSON.stringify({ ...parsed, libraries });
    }
    if (sourceText.includes("powerDriven")) {
      try {
        const raw = JSON.parse(sourceText);
        if (NetlistFile.safeParse(raw).success) sourceText = JSON.stringify(expandPowerFlags(raw));
      } catch {
        /* Let the compiler diagnose malformed sources. */
      }
    }
    const source = {
      kind: NETLIST_JSON_KIND,
      files: { [entrypoint]: sourceText },
      entrypoint,
    };
    if (opts.fresh) {
      // The session keeps the board in memory and the compile only draws an outline when none
      // exists, so a size change (or a placement the user wants redone) needs the slate wiped:
      // drop the session, then the generated files, and let the compile create the project anew.
      await deps.sessions.release(opts.projectDir);
      for (const f of ["board.kicad_pcb", "board.kicad_pro", "board.kicad_prl", "board.kicad_sch"])
        await rm(join(opts.projectDir, f), { force: true });
    }
    const generatedFiles = ["board.kicad_pcb", "board.kicad_pro", "board.kicad_prl", "board.kicad_sch"] as const;
    const existedBefore = new Map<string, boolean>();
    for (const f of generatedFiles) {
      existedBefore.set(
        f,
        await stat(join(opts.projectDir, f))
          .then((s) => s.isFile())
          .catch(() => false),
      );
    }
    const cleanupStubsFromFailedCompile = async (): Promise<void> => {
      for (const f of generatedFiles) {
        if (!existedBefore.get(f)) {
          await rm(join(opts.projectDir, f), { force: true }).catch(() => undefined);
        }
      }
    };
    opts.progress?.(0.05, "session");
    const { job, parityDetails } = await deps.sessions.withRetry(opts.projectDir, (s) => {
      // The compile registers libraries, which saves KiCad's in-memory tables over the saved ones.
      return deps.sessions.preservingProjectLibraries(opts.projectDir, s, async () => {
        const job = await deps.bridge().compile(
          s.id,
          {
            source,
            ...(s.path ? {} : { project: { path: join(opts.projectDir, BOARD_PRO) } }),
            ...(opts.board ? { board: opts.board } : {}),
            ...(opts.rebuild ? { rebuild: opts.rebuild } : {}),
            autoplace: true,
            save: true,
            netlistPath: PROJECT_FILES.compileNet,
          },
          {
            ...(opts.signal ? { signal: opts.signal } : {}),
            onProgress: (j: FpPcbCompileJob) =>
              opts.progress?.(STAGE_FRACTION[j.state] ?? 0.5, j.state),
          },
        );
        const parityDetails = job.result?.diagnostics.some((d) => d.code === "schematic_parity")
          ? await compileParityDetails(s).catch(() => [])
          : [];
        return { job, parityDetails };
      });
    });
    // The project may have been created by this job: the session now has a board and a path.
    if (job.state === "cancelled") throw new ToolError("compile cancelled", "cancelled");
    const durationMs = Math.round(performance.now() - started);
    const empty = { components: 0, nets: 0, footprintsAdded: 0, footprintsPlaced: 0 };
    if (!job.result) {
      // A failed compile job may have created stub files or left dirty in-memory state on the
      // session; release it and remove any empty stubs that did not exist before the failed run.
      await deps.sessions.release(opts.projectDir).catch(() => undefined);
      await cleanupStubsFromFailedCompile();
      return {
        ok: false,
        errors: [
          {
            type: "compile_job_failed",
            message:
              job.error ?? `compile job ${job.id} ended in state ${job.state} with no result`,
          },
        ],
        warnings: [],
        counts: empty,
        durationMs,
      };
    }
    const errors = job.result.diagnostics.filter((d) => d.severity === "error").map(toBuildError);
    const warnings = job.result.diagnostics
      .filter((d) => d.severity === "warning")
      .map(toBuildError);
    const ok = job.result.ok && errors.length === 0;
    if (ok) {
      await deps.sessions.adoptSaved?.(opts.projectDir, BOARD_PCB);
      await deps.sessions.adoptSaved?.(opts.projectDir, "board.kicad_sch");
      await afterSuccessfulBuild(opts, source.files[entrypoint], warnings);
    } else {
      for (const err of errors) {
        if (err.type !== "schematic_parity") continue;
        // The rejected board will be discarded. DRC on disk would check another revision.
        err.message = err.message.replace("; inspect DRC before routing or release.", ".");
        err.message += parityDetails.length
          ? ` Rejected board: ${parityDetails.join("; ")}`
          : " Rejected board was not saved. Check source symbol, footprint and net assignments.";
      }
      // A rejected compile can leave the live KiCad session dirty relative to disk or leave empty
      // stub files behind on a first greenfield compile. Close the session and remove any stub
      // files that did not exist before this failed compile.
      await deps.sessions.restart(opts.projectDir).catch(() => undefined);
      await cleanupStubsFromFailedCompile();
    }
    // The stackup the compile actually left on the board, so circuit_build can keep fabdesk.json
    // in step with it. Best effort: a build is not failed because this read failed.
    const copperLayers = ok
      ? await deps.sessions
          .board(opts.projectDir)
          .then((board) => board.enabledLayers())
          .then((enabled) => enabled.copperLayerCount)
          .catch(() => undefined)
      : undefined;
    return {
      ok,
      errors,
      warnings,
      counts: job.result.counts,
      durationMs,
      ...(copperLayers !== undefined ? { copperLayers } : {}),
      ...(job.revision !== undefined ? { revision: job.revision } : {}),
      ...(job.removedCopper ? { removedCopper: job.removedCopper } : {}),
      ...(job.rejectedSchematicPath ? { rejectedSchematicPath: job.rejectedSchematicPath } : {}),
    };
  };

  /**
   * What the compile's own report could not be trusted with, checked against the board it saved:
   * - KiCad's autoplace count (fab_pcb G32: "238 placed" with 198 parts never moved): read where
   *   the parts sit in the file and warn `footprints_stacked` when several share one origin.
   * - The session's footprint positions (fork G31: 0,0 after an autoplace until the board is
   *   reloaded from disk): when they disagree with the file, reopen the board so queries and
   *   `circuit_place`'s deltas start from where the parts really are.
   * - The project file's `Default` net class (G33).
   * Each step is a no-op once the underlying bug is fixed.
   */
  const afterSuccessfulBuild = async (
    opts: BuildOptions,
    netlistText: string | undefined,
    warnings: BuildError[],
  ): Promise<void> => {
    const pcb = join(opts.projectDir, BOARD_PCB);
    const saved = await readText(pcb).catch(() => null);
    const placements = saved !== null ? readFootprintPlacements(saved) : [];
    const stacks = stackedFootprints(placements);
    if (stacks.length && !warnings.some((w) => w.type === "footprints_stacked")) {
      const stacked = stacks.reduce((n, g) => n + g.length, 0);
      const refs = stacks.flat();
      warnings.push({
        type: "footprints_stacked",
        message: `${stacked} footprints share ${stacks.length === 1 ? "one position" : `${stacks.length} positions`} and overlap: the autoplacer ran out of room on this outline (or did not run). Give the board more area, or place them with circuit_place: ${refs.slice(0, 20).join(", ")}${refs.length > 20 ? `, … (${refs.length - 20} more)` : ""}.`,
      });
    }
    if (placements.length) {
      const inFile = new Map(placements.map((p) => [p.ref, p]));
      await deps.sessions
        .withRetry(opts.projectDir, async (s) => {
          const board = await s.kicad.currentBoard();
          if (!board) return;
          const stale = (await board.getFootprints()).some((fp) => {
            const want = inFile.get(fp.reference);
            return (
              want !== undefined &&
              (Math.abs(toMm(fp.position.x) - want.x) > 1e-3 ||
                Math.abs(toMm(fp.position.y) - want.y) > 1e-3)
            );
          });
          if (!stale) return;
          await board.close().catch(() => undefined);
          await s.kicad.openBoard(pcb);
        })
        .catch((e: unknown) => {
          warnings.push({
            type: "reload_failed",
            message: `the board could not be reopened after the build (${e instanceof Error ? e.message : String(e)}); circuit_query may report footprints at stale positions until a rebuild.`,
          });
        });
    }
    const rules = opts.board?.rules ?? fileRules(netlistText);
    if (rules) rulesByProject.set(opts.projectDir, rules);
    await keepNetClass(opts.projectDir);
    await ensureSchematicSheetFits(opts.projectDir, { readText, writeText })
      .then(async (resized) => {
        if (!resized) return;
        // Reload the live KiCad schematic from disk before adopting the new revision so a
        // subsequent schematic.save() does not overwrite the expanded paper size with A4.
        await deps.sessions
          .withRetry(opts.projectDir, async (s) => {
            const openSch = await s.kicad.currentSchematic?.().catch(() => null);
            if (!openSch) return;
            if (typeof deps.sessions.reloadSchematicFromDisk === "function") {
              await deps.sessions.reloadSchematicFromDisk(opts.projectDir, s, openSch);
            } else {
              await openSch.close().catch(() => undefined);
              await s.kicad.openSchematic(join(opts.projectDir, "board.kicad_sch")).catch(() => undefined);
            }
          })
          .catch(() => undefined);
        await deps.sessions.adoptSaved?.(opts.projectDir, "board.kicad_sch");
      })
      .catch(() => undefined);
  };

  const boardUnsaved = async (projectDir: string, board: Board): Promise<boolean> =>
    typeof deps.sessions.isBoardUnsaved === "function"
      ? deps.sessions.isBoardUnsaved(projectDir, board)
      : (await board.modified()) !== false;

  const schematicInspect = async (
    projectDir: string,
    selectedSheet?: string,
  ): Promise<NativeSchematicSnapshot> => {
    const { session, schematic, board } = await deps.sessions.ensureProject(projectDir, {
      registerLibraries: false,
    });
    const hierarchy = await schematic.hierarchy();
    const { selected: selectedEntry } = resolveSchematicSheet(hierarchy, selectedSheet);
    const root = schematic.sheet(selectedEntry.path, selectedEntry);
    const wasUnsaved =
      typeof deps.sessions.isSchematicUnsaved === "function"
        ? await deps.sessions.isSchematicUnsaved(projectDir).catch(() => true)
        : (await schematic.modified().catch(() => undefined)) !== false;
    const opsBefore = nativeOperations.get(projectDir) ?? 0;
    const [symbols, items, nets, erc, revision, pcbRevision] = await Promise.all([
      root.getSymbols(),
      root.getAllItems(),
      schematic.netlist(),
      schematic.erc.run(),
      schematic.revision(),
      board.revision(),
    ]);
    // Read-only ERC in KiCad 10 can mark a schematic modified or increment its revision in memory
    // (including pre-KiCad-10 schematics that were already load-dirty). Reload it from disk and
    // re-record load state whenever it had no genuine unsaved user edits beforehand and no
    // concurrent native operation overlapped this inspection.
    const nowUnsaved =
      typeof deps.sessions.isSchematicUnsaved === "function"
        ? await deps.sessions.isSchematicUnsaved(projectDir).catch(() => false)
        : (await schematic.modified().catch(() => false)) === true;
    const concurrentOps = Math.max(opsBefore, nativeOperations.get(projectDir) ?? 0) > 1;
    if (!wasUnsaved && !concurrentOps && nowUnsaved) {
      if (typeof deps.sessions.reloadSchematicFromDisk === "function") {
        await deps.sessions.reloadSchematicFromDisk(projectDir, session, schematic);
      } else {
        const schPath = join(projectDir, "board.kicad_sch");
        await schematic.close().catch(() => undefined);
        await session.kicad.openSchematic(schPath).catch(() => undefined);
      }
    }
    const netByItem = new Map<string, string>();
    for (const net of nets)
      for (const sheet of net.sheets)
        for (const item of sheet.items) netByItem.set(item.value, net.name);
    return {
      revision: Number(revision ?? 0n),
      pcbRevision: Number(pcbRevision ?? 0n),
      symbols: symbols.map((symbol) => ({
        id: symbol.id,
        reference: symbol.reference,
        unit: symbol.unit,
        value: symbol.value,
        footprint: symbol.footprint,
        libId: symbol.libraryId,
        position: { x: mm(symbol.position.x), y: mm(symbol.position.y) },
        rotation: symbol.rotation,
        mirrorX: symbol.mirrorX,
        mirrorY: symbol.mirrorY,
        pins: symbol.pins.map((pin) => {
          const point = schematicPinSheetPosition(symbol, pin);
          return {
            id: pin.id,
            number: pin.number,
            name: pin.name,
            ...(netByItem.get(pin.id) ? { net: netByItem.get(pin.id)! } : {}),
            position: { x: mm(point.x), y: mm(point.y) },
          };
        }),
      })),
      wires: items
        .filter((item): item is SchematicLine => item instanceof SchematicLine && item.isWire)
        .map((wire) => ({
          id: wire.id,
          start: { x: mm(wire.start.x), y: mm(wire.start.y) },
          end: { x: mm(wire.end.x), y: mm(wire.end.y) },
        })),
      localLabels: items
        .filter((item): item is LocalLabel => item instanceof LocalLabel)
        .map((label) => ({
          id: label.id,
          text: label.text,
          position: { x: mm(label.position.x), y: mm(label.position.y) },
        })),
      globalLabels: items
        .filter((item): item is GlobalLabel => item instanceof GlobalLabel)
        .map((label) => ({
          id: label.id,
          text: label.text,
          position: { x: mm(label.position.x), y: mm(label.position.y) },
        })),
      junctions: items
        .filter((item): item is Junction => item instanceof Junction)
        .map((junction) => ({
          id: junction.id,
          position: { x: mm(junction.position.x), y: mm(junction.position.y) },
        })),
      noConnects: items
        .filter((item): item is NoConnect => item instanceof NoConnect)
        .map((marker) => ({
          id: marker.id,
          position: { x: mm(marker.position.x), y: mm(marker.position.y) },
        })),
      texts: items
        .filter((item): item is SchematicText => item instanceof SchematicText)
        .map((note) => ({
          id: note.id,
          text: note.text,
          position: { x: mm(note.position.x), y: mm(note.position.y) },
        })),
      nets: nets.map((net) => ({
        name: net.name,
        itemCount: net.sheets.reduce((count, sheet) => count + sheet.items.length, 0),
        itemIds: net.sheets.flatMap((sheet) => sheet.items.map((item) => item.value)),
      })),
      erc: {
        errors: erc.errorCount,
        warnings: erc.warningCount,
        issues: erc.markers
          .filter((m) => !m.excluded)
          .slice(0, 200)
          .map((m) => ({
            type: ErcErrorType[m.errorType] ?? String(m.errorType),
            description: m.description,
            itemIds: m.items.map((id) => id.value),
          })),
        issueCount: erc.markers.filter((m) => !m.excluded).length,
        danglingItemIds: [
          ...new Set(
            erc.markers
              .filter((m) => !m.excluded && /unconnected.*endpoint|dangling/i.test(m.description))
              .flatMap((m) => m.items.map((id) => id.value)),
          ),
        ],
      },
      scope: {
        kind: selectedSheet ? "selected-sheet" : "current/root-sheet",
        identity: `uuid:${selectedEntry.path.path.map((id) => id.value).join("/")}`,
        hierarchyPath:
          selectedEntry.path.pathHumanReadable && selectedEntry.path.pathHumanReadable !== "/"
            ? selectedEntry.path.pathHumanReadable
            : hierarchy.length > 1
              ? `/${selectedEntry.name || basename(selectedEntry.filename, ".kicad_sch")}/`
              : "/",
        nativePath: selectedEntry.filename || null,
        name: selectedEntry.name || (selectedSheet ?? "root"),
      },
    };
  };

  const schematicEdit = async (projectDir: string, edit: NativeSchematicEdit) => {
    // Existing embedded symbols, text, wires and labels need no library-table rewrite.
    // Register bundled libraries only when resolving newly added library symbols.
    const { schematic, session } = await deps.sessions.ensureProject(projectDir, {
      registerLibraries: (edit.symbols?.length ?? 0) > 0,
    });
    const hierarchy = await schematic.hierarchy();
    const { selected: selectedEntry, flat } = resolveSchematicSheet(hierarchy, edit.sheet);
    const root = schematic.sheet(selectedEntry.path, selectedEntry);
    const beforeItems = await root.getAllItems();
    const existing = beforeItems.filter(
      (item): item is SchematicSymbol => item instanceof SchematicSymbol,
    );
    // Native geometry may be normalized on save. Compare compact editable properties, never
    // embedded library definitions or reload-only metadata on untouched symbols.
    const signature = (item: (typeof beforeItems)[number]) => {
      if (item instanceof SchematicSymbol) return null;
      if (item instanceof SchematicLine) return JSON.stringify([item.start, item.end, item.isWire]);
      if (item instanceof Junction || item instanceof NoConnect)
        return JSON.stringify(item.position);
      if (
        item instanceof LocalLabel ||
        item instanceof GlobalLabel ||
        item instanceof SchematicText
      )
        return JSON.stringify([item.position, item.text]);
      return null;
    };
    const beforeById = new Map(beforeItems.map((item) => [item.id, signature(item)]));
    const requestedDeletes = new Set(edit.deleteItemIds ?? []);
    const preserveNets = edit.cleanup || edit.moveConnected;
    const connectivity = async () => {
      const nets = await schematic.netlist([
        KiCadObjectType.KOT_SCH_PIN,
        KiCadObjectType.KOT_SCH_SHEET_PIN,
      ]);
      const entries = nets.flatMap((net) =>
        net.sheets.flatMap((sheet) =>
          sheet.items.map((item) =>
            JSON.stringify([net.name, sheet.path?.pathHumanReadable, item.value]),
          ),
        ),
      );
      if (!entries.length && existing.some((s) => s.pins.length))
        throw new ToolError("Cannot verify native pin membership.", "precondition");
      return JSON.stringify(entries.sort());
    };
    if (preserveNets && (await deps.sessions.isSchematicUnsaved(projectDir)))
      throw new ToolError("Save pending schematic changes first.", "precondition");
    const beforeNets = preserveNets ? await connectivity() : undefined;
    const positionKey = (p: { x: number; y: number }) => p.x + "," + p.y;
    const stretched = new Map<string, { x: number; y: number }>();
    const changedWires: SchematicLine[] = [];
    if (edit.cleanup) {
      const seen = new Set<string>();
      for (const item of beforeItems)
        if (item instanceof SchematicLine && item.isWire) {
          const key = [positionKey(item.start), positionKey(item.end)].sort().join("/");
          if (seen.has(key)) requestedDeletes.add(item.id);
          seen.add(key);
        }
    }
    const projectSymbols = existing.filter((symbol) => !requestedDeletes.has(symbol.id));
    const referencesOnOtherSheets = new Set<string>();
    const projectReferences = new Map(
      projectSymbols.map((symbol) => [symbol.reference, symbol.id]),
    );
    if (
      (edit.symbols?.length ?? 0) ||
      edit.symbolUpdates?.some(
        (update) =>
          update.newReference !== undefined ||
          update.value !== undefined ||
          update.footprint !== undefined,
      )
    )
      for (const sheet of flat) {
        if (sheet === selectedEntry || !sheet.path) continue;
        for (const symbol of await schematic.sheet(sheet.path, sheet).getSymbols()) {
          projectSymbols.push(symbol);
          referencesOnOtherSheets.add(symbol.reference);
          projectReferences.set(symbol.reference, symbol.id);
        }
      }
    const gridProblems: Array<{
      object: string;
      position: { x: number; y: number };
      gridSpacing: number;
    }> = [];
    const checkGrid = (object: string, position: { x: number; y: number }) => {
      if (
        Math.abs(position.x / 1.27 - Math.round(position.x / 1.27)) > 1e-6 ||
        Math.abs(position.y / 1.27 - Math.round(position.y / 1.27)) > 1e-6
      )
        gridProblems.push({ object, position, gridSpacing: 1.27 });
    };
    for (const [kind, inputs] of Object.entries({
      symbols: edit.symbols ?? [],
      symbolUpdates: edit.symbolUpdates ?? [],
      localLabels: edit.localLabels ?? [],
      globalLabels: edit.globalLabels ?? [],
      texts: edit.texts ?? [],
      hierarchicalLabels: edit.hierarchicalLabels ?? [],
      sheets: edit.sheets ?? [],
      busEntries: edit.busEntries ?? [],
    }))
      inputs.forEach((input, i) => {
        if (input.position) checkGrid(`${kind}[${i}]`, input.position);
      });
    (edit.wires ?? []).forEach((wire, i) => {
      checkGrid(`wires[${i}].start`, wire.start);
      checkGrid(`wires[${i}].end`, wire.end);
    });
    (edit.buses ?? []).forEach((bus, i) => {
      checkGrid(`buses[${i}].start`, bus.start);
      checkGrid(`buses[${i}].end`, bus.end);
    });
    for(const [kind,items] of Object.entries({sheets:edit.sheets??[],busEntries:edit.busEntries??[]})){
      items.forEach((item,i)=>checkGrid(kind+"["+i+"].end",{
        x:item.position.x+item.size.x,y:item.position.y+item.size.y,
      }));
    }
    (edit.junctions ?? []).forEach((point, i) => checkGrid(`junctions[${i}]`, point));
    (edit.noConnects ?? []).forEach((point, i) => checkGrid(`noConnects[${i}]`, point));
    const byReference = new Map(existing.map((symbol) => [symbol.reference, symbol]));
    const createdSymbols: SchematicSymbol[] = [];
    const updatedSymbols: SchematicSymbol[] = [];
    for (const input of edit.symbolUpdates ?? []) {
      const matches = existing.filter(
        (symbol) =>
          symbol.reference === input.reference &&
          (input.unit === undefined || (symbol.proto.unit?.unit ?? 1) === input.unit),
      );
      if (matches.length > 1)
        throw new ToolError(
          `symbolUpdates: ${input.reference} has multiple units; specify unit to select one, or inspect IDs and deleteItemIds to replace it`,
          "invalid_args",
        );
      const symbol = matches[0];
      if (!symbol)
        throw new ToolError(
          `cannot update missing schematic symbol ${input.reference}`,
          "invalid_args",
        );
      if (edit.moveConnected && input.position) {
        for (const pin of symbol.pins) {
          const old = schematicPinSheetPosition(symbol, pin);
          const next = {
            x: old.x + toNm(input.position.x) - symbol.position.x,
            y: old.y + toNm(input.position.y) - symbol.position.y,
          };
          const key = positionKey(old);
          if (stretched.has(key) && positionKey(stretched.get(key)!) !== positionKey(next))
            throw new ToolError("Ambiguous shared wire endpoint.", "invalid_args");
          stretched.set(key, next);
        }
      }
      if (input.position)
        moveNativeSymbol(symbol, { x: toNm(input.position.x), y: toNm(input.position.y) });
      if (input.rotation !== undefined)
        symbol.proto.transform!.orientation = {
          0: SchematicSymbolOrientation.SSO_0,
          90: SchematicSymbolOrientation.SSO_90,
          180: SchematicSymbolOrientation.SSO_180,
          270: SchematicSymbolOrientation.SSO_270,
        }[input.rotation];
      if (input.mirrorX !== undefined) symbol.proto.transform!.mirrorX = input.mirrorX;
      if (input.mirrorY !== undefined) symbol.proto.transform!.mirrorY = input.mirrorY;
      normalizeNativeSymbolTransform(symbol);
      if (
        input.newReference !== undefined &&
        projectSymbols.filter((item) => item.reference === input.reference).length > 1
      )
        throw new ToolError(
          `symbolUpdates: ${input.reference} is a multi-unit part; replace all its inspected symbol IDs in one schematic_edit batch to change its reference consistently`,
          "invalid_args",
        );
      if (input.newReference !== undefined) {
        if (
          projectReferences.has(input.newReference) &&
          projectReferences.get(input.newReference) !== symbol.id
        )
          throw new ToolError(
            `cannot annotate ${input.reference} as existing reference ${input.newReference}`,
            "invalid_args",
          );
        projectReferences.delete(input.reference);
        projectReferences.set(input.newReference, symbol.id);
        symbol.reference = input.newReference;
        byReference.delete(input.reference);
        byReference.set(input.newReference, symbol);
      }
      if (input.value !== undefined) symbol.value = input.value;
      if (input.footprint !== undefined) symbol.footprint = input.footprint;
      for (const [name, value] of Object.entries(input.fields ?? {})) {
        assertEditableSymbolField(name);
        const field = symbol.field(name);
        if (field) field.text = value;
        else symbol.proto.userFields.push(create(SchematicFieldSchema, {
          name, visible: false, allowAutoPlace: true,
          text: { text: value, ...(symbol.proto.position ? { position: symbol.proto.position } : {}) },
        }));
      }
      updatedSymbols.push(symbol);
    }
    assertConsistentSymbolMetadata(
      projectSymbols,
      (edit.symbolUpdates ?? [])
        .filter((update) => update.value !== undefined || update.footprint !== undefined)
        .map((update) => update.reference),
      referencesOnOtherSheets,
    );
    const pins = new Map<
      string,
      Array<{
        x: number;
        y: number;
        symbol: SchematicSymbol;
        node: { reference: string; pin: string };
      }>
    >();
    const addPin = (
      symbol: SchematicSymbol,
      number: string,
      position: { x: number; y: number },
    ) => {
      const key = `${symbol.reference}:${number}`;
      const values = pins.get(key) ?? [];
      values.push({ ...position, symbol, node: { reference: symbol.reference, pin: number } });
      pins.set(key, values);
    };
    for (const symbol of existing.filter((item) => !requestedDeletes.has(item.id)))
      for (const pin of symbol.pins)
        addPin(symbol, pin.number, schematicPinSheetPosition(symbol, pin));

    for (const input of edit.symbols ?? []) {
      // Library lookup resolves inherited pins; a symbol-editor document exposes only the
      // editable definition's own children and can be pinless for a derived symbol.
      const definition = await session.kicad.libraries
        .get("symbol", input.libId)
        .catch((error: unknown) => {
          throw new ToolError(
            `cannot load symbol ${input.libId}: ${error instanceof Error ? error.message : String(error)}`,
            "invalid_args",
          );
        });
      if (!(definition instanceof LibSymbol))
        throw new ToolError(`cannot load symbol ${input.libId}`, "invalid_args");
      const unit = input.unit ?? 1;
      const unitCount = Math.max(1, definition.proto.unitCount);
      if (unit < 1 || unit > unitCount)
        throw new ToolError(
          `${input.reference}: ${input.libId} has units 1..${unitCount}; choose a valid unit in schematic_edit`,
          "invalid_args",
        );
      const companions = projectSymbols.filter((symbol) => symbol.reference === input.reference);
      const duplicate = companions.find((symbol) => (symbol.proto.unit?.unit ?? 1) === unit);
      if (duplicate)
        throw new ToolError(
          `schematic hierarchy already contains ${input.reference} unit ${unit}; use symbolUpdates with reference and unit, or deleteItemIds:["${duplicate.id}"] before replacing it`,
          "invalid_args",
        );
      const footprint = input.footprint ?? companions[0]?.footprint ?? "";
      if (
        companions.some(
          (symbol) =>
            symbol.libraryId !== input.libId ||
            symbol.value !== input.value ||
            symbol.footprint !== footprint,
        )
      )
        throw new ToolError(
          `${input.reference}: additional units must use the same libId, value and footprint; inspect the part or replace all its symbol IDs with schematic_edit`,
          "invalid_args",
        );
      if (input.libId.startsWith("power:"))
        definition.proto.type = SchematicSymbolType.SST_GLOBAL_POWER;
      const placed = placeNativeSymbol(definition, {
        reference: input.reference,
        value: input.value,
        footprint,
        position: { x: toNm(input.position.x), y: toNm(input.position.y) },
        ...(input.unit !== undefined ? { unit: input.unit } : {}),
        ...(input.bodyStyle !== undefined ? { bodyStyle: input.bodyStyle } : {}),
        ...(input.rotation !== undefined ? { rotation: input.rotation } : {}),
        ...(input.mirrorX !== undefined ? { mirrorX: input.mirrorX } : {}),
        ...(input.mirrorY !== undefined ? { mirrorY: input.mirrorY } : {}),
        ...(input.fields ? { fields: input.fields } : {}),
      });
      // Pin visibility belongs to the library definition and must also be copied to the instance.
      // A hard-coded value makes KiCad report every R/C/LED as a modified library symbol.
      placed.symbol.proto.showPinNames = definition.proto.showPinNames;
      placed.symbol.proto.showPinNumbers = definition.proto.showPinNumbers;
      placed.symbol.proto.pinNameOffset = definition.proto.pinNameOffset;
      createdSymbols.push(placed.symbol);
      projectSymbols.push(placed.symbol);
      for (const [number, position] of placed.pins) addPin(placed.symbol, number, position);
      byReference.set(input.reference, placed.symbol);
      projectReferences.set(input.reference, placed.symbol.id);
    }

    for (const item of beforeItems)
      if (item instanceof SchematicLine && item.isWire) {
        const start = stretched.get(positionKey(item.start));
        const end = stretched.get(positionKey(item.end));
        if (!start && !end) continue;
        if (start) item.start = start;
        if (end) item.end = end;
        if (positionKey(item.start) === positionKey(item.end))
          throw new ToolError("Move collapses a wire.", "invalid_args");
        changedWires.push(item);
      }
    const vector = (p: { x: number; y: number }) => toVector2({ x: toNm(p.x), y: toNm(p.y) });
    const buses = (edit.buses ?? []).map(
      (b) =>
        new SchematicLine(
          create(SchematicLineSchema, {
            start: vector(b.start),
            end: vector(b.end),
            type: SchematicLineType.SLT_BUS,
          }),
        ),
    );
    const entries = (edit.busEntries ?? []).map(
      (e) =>
        new BusEntry(
          create(BusEntrySchema, {
            position: vector(e.position),
            size: vector(e.size),
            type: BusEntryType.BET_WIRE_TO_BUS,
          }),
        ),
    );
    const labels = (edit.hierarchicalLabels ?? []).map(
      (l) =>
        new HierarchicalLabel(
          create(HierarchicalLabelSchema, {
            position: vector(l.position),
            text: { text: l.text, position: vector(l.position) },
            spinStyle: SchematicLabelSpinStyle.SLSS_LEFT,
          }),
        ),
    );
    const sheets: Sheet[] = [];
    for (const child of edit.sheets ?? []) {
      await jailPath(projectDir, child.filename);
      if (
        child.filename === "board.kicad_sch" ||
        flat.some((f) => basename(f.filename) === child.filename) ||
        sheets.some((s) => s.filename === child.filename)
      )
        throw new ToolError("Sheet filename already in hierarchy.", "invalid_args");
      sheets.push(
        new Sheet(
          create(SheetSymbolSchema, {
            position: vector(child.position),
            size: vector(child.size),
            nameField: { text: { text: child.name } },
            filenameField: { text: { text: child.filename } },
          }),
        ),
      );
    }
    const wires: SchematicLine[] = [];
    const addWire = (start: { x: number; y: number }, end: { x: number; y: number }) => {
      if (start.x === end.x && start.y === end.y) return;
      wires.push(
        new SchematicLine(
          create(SchematicLineSchema, {
            start: toVector2(start),
            end: toVector2(end),
            type: SchematicLineType.SLT_WIRE,
          }),
        ),
      );
    };
    for (const wire of edit.wires ?? [])
      addWire(
        { x: toNm(wire.start.x), y: toNm(wire.start.y) },
        { x: toNm(wire.end.x), y: toNm(wire.end.y) },
      );

    const globalLabels: GlobalLabel[] = (edit.globalLabels ?? []).map(
      (label) =>
        new GlobalLabel(
          create(GlobalLabelSchema, {
            position: toVector2({ x: toNm(label.position.x), y: toNm(label.position.y) }),
            text: create(TextSchema, {
              text: label.text,
              position: toVector2({ x: toNm(label.position.x), y: toNm(label.position.y) }),
            }),
            spinStyle: SchematicLabelSpinStyle.SLSS_LEFT,
          }),
        ),
    );
    const localLabels: LocalLabel[] = (edit.localLabels ?? []).map((label) => {
      const position = { x: toNm(label.position.x), y: toNm(label.position.y) };
      return new LocalLabel(
        create(LocalLabelSchema, {
          position: toVector2(position),
          text: create(TextSchema, { text: label.text, position: toVector2(position) }),
          spinStyle: SchematicLabelSpinStyle.SLSS_LEFT,
        }),
      );
    });
    const junctions = (edit.junctions ?? []).map(
      (position) =>
        new Junction(
          create(JunctionSchema, {
            position: toVector2({ x: toNm(position.x), y: toNm(position.y) }),
          }),
        ),
    );
    const noConnects = (edit.noConnects ?? []).map(
      (position) =>
        new NoConnect(
          create(NoConnectMarkerSchema, {
            position: toVector2({ x: toNm(position.x), y: toNm(position.y) }),
          }),
        ),
    );
    const texts = (edit.texts ?? []).map((note) => {
      const position = { x: toNm(note.position.x), y: toNm(note.position.y) };
      return new SchematicText(
        create(SchematicTextSchema, {
          text: create(TextSchema, { text: note.text, position: toVector2(position) }),
        }),
      );
    });

    const explicitObstacles = [...wires,...buses];
    const explicitMarkers = [...junctions,...noConnects,...labels,...localLabels,...globalLabels];
    const pinNets = new Map<string, string>();
    for (const connection of edit.connections ?? [])
      for (const node of connection.nodes) {
        const key = `${node.reference}:${node.pin}`;
        const previous = pinNets.get(key);
        if (previous && previous !== connection.name)
          throw new ToolError(
            `schematic pin ${key} is assigned to both ${previous} and ${connection.name}`,
            "invalid_args",
          );
        pinNets.set(key, connection.name);
      }
    const plannedStubs: Array<{
      net: string;
      node: string;
      start: { x: number; y: number };
      end: { x: number; y: number };
    }> = [];
    for (const connection of edit.connections ?? []) {
      if (
        connection.nodes.length < 1 ||
        ((connection.label ?? "local") === "none" && connection.nodes.length < 2)
      )
        throw new ToolError(
          `net ${connection.name} needs one labelled node or at least two direct-wire nodes`,
          "invalid_args",
        );
      const points = connection.nodes.flatMap((node) => {
        const point = pins.get(`${node.reference}:${node.pin}`);
        if (!point)
          throw new ToolError(
            `net ${connection.name}: unknown schematic pin ${node.reference}:${node.pin}`,
            "invalid_args",
          );
        return point;
      });
      // A routed Manhattan chain can silently merge unrelated nets when independently generated
      // chains cross or share an elbow. Give every endpoint a short outward wire stub and the same
      // label instead: connectivity stays explicit and safe while the rendered schematic still
      // shows a connection at each pin.
      const labelKind = connection.label ?? "local";
      if (labelKind === "none") {
        for (let index = 1; index < points.length; index++) {
          const start = points[index - 1]!;
          const end = points[index]!;
          const elbow = { x: end.x, y: start.y };
          const firstWire = wires.length;
          addWire(start, elbow);
          addWire(elbow, end);
          for (const wire of wires.slice(firstWire)) {
            if (
              plannedStubs.some(
                (stub) => stub.net !== connection.name && segmentsIntersect(wire, stub),
              )
            )
              throw new ToolError("Direct wire crosses a planned stub.", "invalid_args");
            explicitObstacles.push(wire);
          }
        }
        continue;
      }
      for (const pin of points) {
        const node = pin.node;
        const symbol = pin.symbol;
        const center = symbol?.position ?? pin;
        const dx = pin.x - center.x;
        const dy = pin.y - center.y;
        const horizontal = Math.abs(dx) >= Math.abs(dy);
        const step = toNm(2.54);
        const anchor = horizontal
          ? { x: pin.x + (dx >= 0 ? step : -step), y: pin.y }
          : { x: pin.x, y: pin.y + (dy >= 0 ? step : -step) };
        const nodeKey = `${node.reference}:${node.pin}`;
        for (const [otherKey, otherPins] of pins) {
          for (const otherPin of otherPins) {
            if (otherKey === nodeKey) continue;
            if (pinNets.get(otherKey) === connection.name) continue;
            if (pointOnSegment(otherPin, pin, anchor))
              throw new ToolError(
                `net ${connection.name} stub ${nodeKey} would cross ${otherKey} at ${mm(otherPin.x)},${mm(otherPin.y)}; move a symbol or use explicit wiring`,
                "invalid_args",
              );
          }
        }
        const candidate = { net: connection.name, node: nodeKey, start: pin, end: anchor };
        for (const item of beforeItems) {
          if (requestedDeletes.has(item.id)) continue;
          if (
            (item instanceof SchematicLine && (item.isWire || item.isBus) && segmentsIntersect(item, candidate)) ||
            ((item instanceof Junction ||
              item instanceof NoConnect ||
              item instanceof LocalLabel ||
              item instanceof GlobalLabel ||
              item instanceof HierarchicalLabel) &&
              pointOnSegment(item.position, pin, anchor))
          )
            throw new ToolError(
              "Stub intersects existing schematic item " + item.id,
              "invalid_args",
            );
        }
        if (
          explicitObstacles.some((w) => segmentsIntersect(w, candidate)) ||
          explicitMarkers.some((i) => pointOnSegment(i.position, pin, anchor))
        )
          throw new ToolError("Stub intersects explicit wiring.", "invalid_args");
        const crossing = plannedStubs.find(
          (stub) => stub.net !== connection.name && segmentsIntersect(stub, candidate),
        );
        if (crossing)
          throw new ToolError(
            `net ${connection.name} stub ${nodeKey} would cross net ${crossing.net} stub ${crossing.node}; move a symbol or use explicit wiring`,
            "invalid_args",
          );
        plannedStubs.push(candidate);
        const spinStyle = horizontal
          ? dx >= 0
            ? SchematicLabelSpinStyle.SLSS_LEFT
            : SchematicLabelSpinStyle.SLSS_RIGHT
          : dy >= 0
            ? SchematicLabelSpinStyle.SLSS_UP
            : SchematicLabelSpinStyle.SLSS_BOTTOM;
        const sheetPath = selectedEntry?.path?.pathHumanReadable ?? "/";
        const sheetPrefix = sheetPath.endsWith("/") ? sheetPath : `${sheetPath}/`;
        const labelText = (() => {
          const raw = connection.name;
          if (labelKind === "local" && raw.startsWith(sheetPrefix)) {
            const rest = raw.slice(sheetPrefix.length);
            if (rest && !rest.includes("/")) return rest;
          }
          if (raw.startsWith("/") && raw.length > 1 && !raw.slice(1).includes("/")) {
            return raw.slice(1);
          }
          return raw;
        })();
        addWire(pin, anchor);
        if (labelKind === "global")
          globalLabels.push(
            new GlobalLabel(
              create(GlobalLabelSchema, {
                position: toVector2(anchor),
                text: create(TextSchema, { text: labelText, position: toVector2(anchor) }),
                spinStyle,
              }),
            ),
          );
        else if (labelKind === "local")
          localLabels.push(
            new LocalLabel(
              create(LocalLabelSchema, {
                position: toVector2(anchor),
                text: create(TextSchema, { text: labelText, position: toVector2(anchor) }),
                spinStyle,
              }),
            ),
          );
      }
    }

    const deleteItems = beforeItems.filter((item) => requestedDeletes.has(item.id));
    const deleteIds = new Set(deleteItems.map((item) => item.id));
    for (const id of edit.deleteItemIds ?? [])
      if (!deleteIds.has(id))
        throw new ToolError(
          `deleteItemIds: unknown object ${id} on selected sheet; expected an inspected native object ID`,
          "invalid_args",
        );
    for (const symbol of updatedSymbols)
      if (deleteIds.has(symbol.id))
        throw new ToolError(
          `symbolUpdates: ${symbol.reference} is also in deleteItemIds; choose update or deletion`,
          "invalid_args",
        );
    const createdItems = [
      ...buses, ...entries, ...sheets, ...labels,
      ...createdSymbols,
      ...wires,
      ...localLabels,
      ...globalLabels,
      ...junctions,
      ...noConnects,
      ...texts,
    ];
    const changedObjectIds = {
      created: [] as string[],
      updated: [] as string[],
      deleted: [] as string[],
    };
    if (createdItems.length || updatedSymbols.length || deleteItems.length) {
      const committed = await root.commit("Fabdesk: edit native schematic", async (tx) => {
        if (deleteItems.length) await tx.delete(deleteItems);
        if (updatedSymbols.length) await tx.update([...updatedSymbols,...changedWires]);
        if (createdItems.length) await tx.create(createdItems);
      });
      changedObjectIds.created = committed.created.map((item) => item.id);
      changedObjectIds.updated = committed.updated.map((item) => item.id);
      changedObjectIds.deleted = committed.deleted;
    }
    if (beforeNets !== undefined) {
      try {
        if ((await connectivity()) !== beforeNets)
          throw new ToolError(
            "Edit changed pin membership. Reloading saved schematic.",
            "precondition",
          );
      } catch (error) {
        await deps.sessions.reloadSchematicFromDisk(projectDir, session, schematic);
        throw error;
      }
    }
    const save = edit.save ?? true;
    if (save) await schematic.save();
    if (save && createdSymbols.some((symbol) => symbol.libraryId.startsWith("power:")))
      await normalizePowerSymbolMarkers(
        resolve(projectDir, selectedEntry.filename || "board.kicad_sch"),
      );
    // KiCad's API document retains transient library-mismatch markers after a new symbol is
    // committed even though the saved file is clean. Reload after creation so the next inspect,
    // ERC, and forward annotation all evaluate the persisted representation.
    if (save && createdSymbols.length) await deps.sessions.restart(projectDir);
    const resulting =
      save && createdSymbols.length
        ? (await deps.sessions.ensureProject(projectDir, { registerLibraries: false })).schematic
        : schematic;
    const afterItems = await resulting.sheet(selectedEntry.path, selectedEntry).getAllItems();
    const afterById = new Map(afterItems.map((item) => [item.id, signature(item)]));
    const requestedUpdated = new Set(changedObjectIds.updated);
    const normalizedAwayObjectIds = changedObjectIds.created.filter((id) => !afterById.has(id));
    changedObjectIds.created = afterItems
      .filter((item) => !beforeById.has(item.id))
      .map((item) => item.id);
    changedObjectIds.updated = afterItems
      .filter(
        (item) =>
          beforeById.has(item.id) &&
          (item instanceof SchematicSymbol
            ? requestedUpdated.has(item.id)
            : beforeById.get(item.id) !== afterById.get(item.id)),
      )
      .map((item) => item.id);
    changedObjectIds.deleted = beforeItems
      .filter((item) => !afterById.has(item.id))
      .map((item) => item.id);
    const createdIds = new Set(changedObjectIds.created);
    const updatedIds = new Set(changedObjectIds.updated);
    const actualCreated = afterItems.filter((item) => createdIds.has(item.id));
    const revision = Number((await resulting.revision()) ?? 0n);
    return {
      changedObjectIds,
      normalizedAwayObjectIds,
      gridProblems,
      created: {
        symbols: actualCreated.filter((item) => item instanceof SchematicSymbol).length,
        buses: actualCreated.filter(item=>item instanceof SchematicLine && item.isBus).length,
        busEntries: actualCreated.filter(item=>item instanceof BusEntry).length,
        sheets: actualCreated.filter(item=>item instanceof Sheet).length,
        hierarchicalLabels: actualCreated.filter(item=>item instanceof HierarchicalLabel).length,
        wires: actualCreated.filter((item) => item instanceof SchematicLine && item.isWire).length,
        localLabels: actualCreated.filter((item) => item instanceof LocalLabel).length,
        globalLabels: actualCreated.filter((item) => item instanceof GlobalLabel).length,
        junctions: actualCreated.filter((item) => item instanceof Junction).length,
        noConnects: actualCreated.filter((item) => item instanceof NoConnect).length,
        texts: actualCreated.filter((item) => item instanceof SchematicText).length,
      },
      updated: {
        symbols: afterItems.filter(
          (item) => item instanceof SchematicSymbol && updatedIds.has(item.id),
        ).length,
      },
      deleted: changedObjectIds.deleted.length,
      saved: save,
      revision,
    };
  };

  const syncSchematicToPcb = async (projectDir: string, dryRun: boolean) => {
    const { schematic, board } = await deps.sessions.ensureProject(projectDir);
    if (!dryRun) await schematic.save();
    const erc = await schematic.erc.run();
    const blocked = {
      ok: false,
      dryRun,
      erc: { errors: erc.errorCount, warnings: erc.warningCount },
      update: { errors: 0, warnings: 0, newFootprints: 0, report: "" },
      saved: false,
    };
    if (erc.errorCount) return blocked;
    const options = {
      matchMode: "uuid" as const,
      deleteExtraFootprints: false,
      updateFootprints: true,
      updateFields: true,
      removeExtraFields: false,
    };
    const preview = await schematic.syncToBoard(board, { ...options, dryRun: true });
    const update = {
      errors: preview.errorCount,
      warnings: preview.warningCount,
      newFootprints: preview.newFootprintCount,
      report: preview.report,
    };
    if (preview.errorCount || dryRun)
      return {
        ok: preview.errorCount === 0,
        dryRun: true,
        erc: blocked.erc,
        update,
        saved: false,
      };
    const applied = await schematic.syncToBoard(board, options);
    const appliedUpdate = {
      errors: applied.errorCount,
      warnings: applied.warningCount,
      newFootprints: applied.newFootprintCount,
      report: applied.report,
    };
    if (applied.errorCount) {
      await board.undo().catch(() => undefined);
      await deps.sessions.restart(projectDir).catch(() => undefined);
      return { ok: false, dryRun: false, erc: blocked.erc, update: appliedUpdate, saved: false };
    }
    const parity = await board.drc.run({ testFootprintsAgainstSchematic: true });
    if (parity.parityCount) {
      await board.undo().catch(() => undefined);
      await deps.sessions.restart(projectDir).catch(() => undefined);
      return {
        ok: false,
        dryRun: false,
        erc: blocked.erc,
        update: appliedUpdate,
        parity: parity.parityCount,
        saved: false,
      };
    }
    await board.save();
    await schematic.save();
    // After the last save in this path: either save may rewrite board.kicad_pro.
    await keepNetClass(projectDir);
    return {
      ok: true,
      dryRun: false,
      erc: blocked.erc,
      update: appliedUpdate,
      parity: 0,
      saved: true,
    };
  };

  const defineBoardOutline = async (
    projectDir: string,
    pointsMm: Array<{ x: number; y: number }>,
    replace: boolean,
    options: { expectedSourceSha256?: string } = {},
  ) => {
    const assertExpectedSource = async () => {
      if (!options.expectedSourceSha256) return;
      const bytes = await readFile(join(projectDir, BOARD_PCB)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") throw new NativeRevisionConflict("The saved PCB is missing. Reopen the project before resizing its outline.");
        throw error;
      });
      if (createHash("sha256").update(bytes).digest("hex") !== options.expectedSourceSha256)
        throw new NativeRevisionConflict("The PCB changed since this outline was inspected. Refresh the board before resizing it.");
    };
    await assertExpectedSource();
    const { board } = await deps.sessions.ensureProject(projectDir);
    const property = "fabdesk.generated-outline";
    const value = "native-atomic-edit";
    const points = pointsMm.map((point) => ({ x: toNm(point.x), y: toNm(point.y) }));
    const newEdges = points.map((start, index) => {
      const end = points[(index + 1) % points.length]!;
      const edge = new BoardShape(
        create(BoardGraphicShapeSchema, {
          layer: BoardLayer.BL_Edge_Cuts,
          shape: {
            geometry: { case: "segment", value: { start: toVector2(start), end: toVector2(end) } },
          },
        }),
      );
      edge.setCustomProperty(property, value);
      return edge;
    });
    const existing = (await board.getShapes()).filter(
      (shape) => shape.proto.layer === BoardLayer.BL_Edge_Cuts,
    );
    // Curved boundaries and cutouts cannot be compared or replaced by the segment-only tool.
    if (existing.some((edge) => edge.proto.shape?.geometry.case !== "segment"))
      throw new ToolError("This board has curved or non-segment Edge.Cuts geometry. Review and edit its boundary in KiCad.", "precondition");
    const generated = existing.filter((edge) => edge.customProperties[property] === value || edge.customProperties["fp-pcb.generated-outline"] === "circuit.netlist.json");
    const segmentKey = (a: { x: number; y: number }, b: { x: number; y: number }) => {
      const first = `${a.x},${a.y}`;
      const second = `${b.x},${b.y}`;
      return first < second ? `${first}|${second}` : `${second}|${first}`;
    };
    const keys = (edges: BoardShape[]) =>
      edges
        .flatMap((edge) => {
          const geometry = edge.proto.shape?.geometry;
          return geometry?.case === "segment"
            ? [
                segmentKey(
                  {
                    x: Number(geometry.value.start?.xNm ?? 0n),
                    y: Number(geometry.value.start?.yNm ?? 0n),
                  },
                  {
                    x: Number(geometry.value.end?.xNm ?? 0n),
                    y: Number(geometry.value.end?.yNm ?? 0n),
                  },
                ),
              ]
            : [];
        })
        .sort();
    const matches =
      JSON.stringify(keys(existing)) ===
      JSON.stringify(keys(newEdges));
    if (await boardUnsaved(projectDir, board))
      throw new NativeRevisionConflict("Save the open PCB before resizing its outline.");
    await deps.sessions.assertSchematicSaved(projectDir);
    await assertExpectedSource();
    if (matches) {
      return {
        created: 0,
        replaced: 0,
        revision: Number((await board.revision()) ?? 0n),
        saved: true,
      };
    }
    if (existing.length && (!replace || generated.length !== existing.length && !options.expectedSourceSha256))
      throw new ToolError(
        generated.length === existing.length
          ? "the requested outline differs from the fabPlane-owned outline; review the board and pass replace=true to update it"
          : "the requested outline differs from a human-authored Edge.Cuts boundary; edit it in KiCad or remove it explicitly",
        "precondition",
      );
    if (existing.some((edge) => edge.locked))
      throw new ToolError("The board outline contains locked edges. Unlock them in KiCad before resizing.", "precondition");
    await assertExpectedSource();
    await board.commit("fabPlane: define native PCB outline", async (tx) => {
      if (existing.length) await tx.delete(existing);
      await tx.create(newEdges);
    });
    await board.save();
    await keepNetClass(projectDir);
    return {
      created: newEdges.length,
      replaced: existing.length,
      revision: Number((await board.revision()) ?? 0n),
      saved: true,
    };
  };

  const resizeBoardOutline = async (projectDir: string, request: { edgeIds: string[]; widthMm: number; heightMm: number; expectedSourceSha256: string }) => {
    const ids = new Set(request.edgeIds);
    if (![1, 4].includes(request.edgeIds.length) || ids.size !== request.edgeIds.length)
      throw new ToolError("Inspect and select one rectangle or four unique outline edges.", "invalid_args");
    if (![request.widthMm, request.heightMm].every(Number.isFinite) || request.widthMm < .000001 || request.heightMm < .000001 || request.widthMm > 1000 || request.heightMm > 1000)
      throw new ToolError("Outline dimensions must be between 0.000001 and 1000 mm.", "invalid_args");
    const assertSource = async () => {
      const bytes = await readFile(join(projectDir, BOARD_PCB)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") throw new NativeRevisionConflict("The saved PCB is missing. Reopen the project before resizing its outline.");
        throw error;
      });
      if (createHash("sha256").update(bytes).digest("hex") !== request.expectedSourceSha256)
        throw new NativeRevisionConflict("The PCB changed since this outline was inspected. Reload the outline before resizing.");
    };
    await assertSource();
    const board = await deps.sessions.board(projectDir);
    const edges = (await board.getShapes()).filter(shape => shape.layerId === BoardLayer.BL_Edge_Cuts);
    if (edges.length !== ids.size || edges.some(edge => !ids.has(edge.id)))
      throw new ToolError("The selected IDs do not cover the complete current Edge.Cuts boundary. Reload the outline; complex boundaries and cutouts require KiCad editing.", "precondition");
    if (nativeGroupLocksAny([...ids], await board.getGroups()))
      throw new ToolError("The outline belongs to a locked group. Unlock the group in KiCad before resizing.", "precondition");
    const proposal = resizeNativeOutlineShapes(edges, request.widthMm, request.heightMm);
    if (await boardUnsaved(projectDir, board)) throw new NativeRevisionConflict("Save the open PCB before resizing its outline.");
    await deps.sessions.assertSchematicSaved(projectDir);
    await assertSource();
    if (proposal.changed) {
      await board.commit("fabPlane: resize native PCB outline", async tx => { await tx.update(proposal.updates); });
      await board.save();
      await keepNetClass(projectDir);
    }
    return { saved: true as const, changed: proposal.changed, edgeIds: edges.map(edge => edge.id), revision: Number((await board.revision()) ?? 0n), bounds: proposal.bounds };
  };

  const placeFootprints = async (
    projectDir: string,
    placements: PcbFootprintEdit[],
    options: NonNullable<Parameters<DesignService["placeFootprints"]>[2]> = {},
  ): Promise<PcbPlacementResult> => {
    const assertExpectedSource = async () => {
      if (!options.expectedSourceSha256) return;
      const bytes = await readFile(join(projectDir, BOARD_PCB)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") throw new NativeRevisionConflict("The saved PCB is missing. Reopen the project before placing parts.");
        throw error;
      });
      if (createHash("sha256").update(bytes).digest("hex") !== options.expectedSourceSha256)
        throw new NativeRevisionConflict("The PCB changed since this part was inspected. Refresh the part before applying its position.");
    };
    await assertExpectedSource();
    const board = await deps.sessions.board(projectDir);
    const footprints = await board.getFootprints();
    const byReference = new Map(footprints.map((footprint) => [footprint.reference, footprint]));
    const missing = placements
      .map((placement) => placement.reference)
      .filter((reference) => !byReference.has(reference));
    if (missing.length)
      return { moved: [], missing, revision: Number((await board.revision()) ?? 0n), saved: false };
    // Work on detached snapshots: edits and preflight failures must not mutate cached items.
    const planned = placements.map((placement) => {
      const footprint = byReference.get(placement.reference)!.clone();
      const field = footprint.referenceField;
      if (
        placement.referenceField &&
        (!field?.proto.text?.text ||
          (placement.referenceField.sizeMm !== undefined && !field.proto.text.text.attributes))
      )
        throw new ToolError(
          `footprint ${placement.reference} has no editable reference field`,
          "precondition",
        );
      // Validate ordinary rotations before entering a commit or flipping another footprint.
      if (
        placement.rotation !== undefined &&
        (placement.flip === undefined || footprint.isFlipped === placement.flip)
      )
        footprint.clone().rotate((placement.rotation - footprint.orientation) % 360);
      return { placement, footprint };
    });
    if (new Set(placements.map((p) => p.reference)).size !== placements.length)
      throw new ToolError(
        "each footprint reference must appear only once per placement",
        "invalid_args",
      );

    const geometryReferences = new Set(
      planned.flatMap(({ placement, footprint }) => {
        const moved =
          (placement.position !== undefined &&
            (toNm(placement.position.x) !== footprint.position.x ||
              toNm(placement.position.y) !== footprint.position.y)) ||
          (placement.rotation !== undefined &&
            (placement.rotation - footprint.orientation) % 360 !== 0) ||
          (placement.flip !== undefined && placement.flip !== footprint.isFlipped);
        return moved ? [placement.reference] : [];
      }),
    );
    if (geometryReferences.size) {
      const groups = await board.getGroups();
      for (const { placement, footprint } of planned) {
        if (!geometryReferences.has(placement.reference)) continue;
        if (nativeGroupLocksAny([footprint.id], groups))
          throw new ToolError(`Footprint ${placement.reference} belongs to a locked group. Unlock the group in KiCad before positioning it.`, "precondition");
        if (footprint.locked && placement.lock !== false)
          throw new ToolError(`Footprint ${placement.reference} is locked. Unlock it before positioning it.`, "precondition");
      }
    }
    if (await boardUnsaved(projectDir, board))
      throw new NativeRevisionConflict(
        "save the open PCB before placing footprints; placement recovery may restart KiCad",
      );
    await deps.sessions.assertSchematicSaved(projectDir);
    const [allPadsBefore, routeItems, zoneItems, enabled] = geometryReferences.size
      ? await Promise.all([
          copperPads(board),
          board.getTracks(),
          board.getZones(),
          board.enabledLayers(),
        ])
      : [[], [], [], { copperLayerCount: 0, layers: [] }];
    const beforePads = allPadsBefore.filter((pad) => geometryReferences.has(pad.reference));
    const routes = copperRoutes(routeItems, copperLayersOf(enabled.layers));
    const zones = copperZones(zoneItems);
    const originals = await Promise.all(
      [BOARD_PCB, BOARD_PRO].map(async (file) => ({
        path: join(projectDir, file),
        text: await readText(join(projectDir, file)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        }),
      })),
    );
    const moved: string[] = [];
    const toFlip = planned.filter(
      ({ placement, footprint }) => placement.flip !== undefined && footprint.isFlipped !== placement.flip,
    );
    const transforms = new Map<string, FootprintCopperTransform>();
    const analyzePlacement = async (flippedById: Map<string, Footprint>) => {
      for (const { placement, footprint } of planned) {
        if (!geometryReferences.has(placement.reference)) continue;
        const flipped = flippedById.get(footprint.id);
        const start = flipped ?? footprint;
        transforms.set(placement.reference, {
          anchor: footprint.position,
          flip: Boolean(flipped),
          translation: placement.position
            ? { x: toNm(placement.position.x) - start.position.x, y: toNm(placement.position.y) - start.position.y }
            : { x: 0, y: 0 },
          rotation: placement.rotation === undefined ? 0 : (placement.rotation - start.orientation) % 360,
        });
      }
      const allPadsAfter = transformedCopperPads(allPadsBefore, transforms);
      const analysis = analyzeStaleCopper({
        beforePads,
        afterPads: allPadsAfter.filter((pad) => geometryReferences.has(pad.reference)),
        allPadsBefore,
        allPadsAfter,
        routes,
        zones,
      });
      if (options.staleCopper === "remove" && analysis.staleIds.length) {
        const stale = new Set(analysis.staleIds);
        await assertLockedItemApproval(board, routeItems.filter(item => stale.has(item.id)), options.locksApproved);
      }
      return analysis;
    };
    // Ordinary moves can be checked before BeginCommit. Flips require KiCad's
    // canonical orientation inside the reversible commit, before update/delete.
    let staleAnalysis: ReturnType<typeof analyzeStaleCopper> = geometryReferences.size && !toFlip.length
      ? await analyzePlacement(new Map())
      : { reports: {}, staleIds: [], affectedNets: [] };
    let zoneRefill: { refilled: boolean; error?: string } | undefined;
    let revision = 0;
    // Recheck after asynchronous preflight; the native save guard covers later external writes.
    await assertExpectedSource();
    try {
      await board.commit("fabPlane: place native PCB footprints", async (tx) => {
        const flipped = toFlip.length
          ? await board.flip(toFlip.map(({ footprint }) => footprint.id))
          : [];
        const flippedById = new Map(
          flipped
            .filter((item): item is Footprint => item instanceof Footprint)
            .map((item) => [item.id, item]),
        );
        const updates: Footprint[] = [];
        if (toFlip.length) staleAnalysis = await analyzePlacement(flippedById);
        for (const { placement, footprint: initial } of planned) {
          let footprint = initial;
          let changed = false;
          if (placement.flip !== undefined && footprint.isFlipped !== placement.flip) {
            const canonical = flippedById.get(footprint.id);
            if (!canonical)
              throw new ToolError(`could not flip footprint ${placement.reference}`, "internal");
            footprint = canonical.clone();
            changed = true;
          }
          const transform = transforms.get(placement.reference);
          if (transform && (transform.translation.x || transform.translation.y)) {
            footprint.translate(transform.translation);
            changed = true;
          }
          if (transform?.rotation) {
            footprint.rotate(transform.rotation);
            changed = true;
          }
          if (placement.lock !== undefined && footprint.locked !== placement.lock) {
            footprint.locked = placement.lock;
            changed = true;
          }
          const edit = placement.referenceField;
          if (edit) {
            const field = footprint.referenceField!;
            const text = field.proto.text!.text!;
            if (edit.visible !== undefined && field.visible !== edit.visible) {
              field.visible = edit.visible;
              changed = true;
            }
            if (edit.position) {
              const target = { x: toNm(edit.position.x), y: toNm(edit.position.y) };
              if (field.position.x !== target.x || field.position.y !== target.y) {
                text.position = toVector2(target);
                changed = true;
              }
            }
            if (edit.sizeMm !== undefined) {
              const size = toNm(edit.sizeMm);
              if (
                text.attributes!.size?.xNm !== BigInt(size) ||
                text.attributes!.size?.yNm !== BigInt(size)
              ) {
                text.attributes!.size = toVector2({ x: size, y: size });
                changed = true;
              }
            }
          }
          if (changed) {
            updates.push(footprint);
            moved.push(placement.reference);
          }
        }
        if (updates.length) await tx.update(updates);
        if (options.staleCopper === "remove" && staleAnalysis.staleIds.length)
          await tx.delete(staleAnalysis.staleIds);
      });
      if (options.staleCopper === "remove" && staleAnalysis.staleIds.length)
        zoneRefill = await refillAfterCopperChange(board);
      // KiCad SaveDocument writes the committed state, so save only after EndCommit.
      await board.save();
      await keepNetClass(projectDir);
      revision = Number((await board.revision()) ?? 0n);
    } catch (error) {
      // A stale save did not write anything. Preserve external disk state and unsaved live work;
      // ordinary recovery would overwrite the external restore with our pre-edit originals.
      if (error instanceof NativeRevisionConflict) throw error;
      // A save can fail after writing. Restore the saved files and discard the edited session
      // so a failed transport, commit or save cannot leak into a later successful edit.
      await deps.sessions.release(projectDir).catch((cleanupError) => {
        console.warn("footprint placement session recovery failed:", cleanupError);
      });
      // A rejected flip never reached save. Do not rewrite untouched files.
      if (error instanceof ToolError && error.data?.["lockedItems"]) throw error;
      const cleanup = await Promise.allSettled(
        originals.map(async (original) => {
          if (original.text !== null) await writeText(original.path, original.text);
          else await rm(original.path, { force: true });
        }),
      );
      for (const result of cleanup) {
        if (result.status === "rejected")
          console.warn("footprint placement recovery failed:", result.reason);
      }
      throw error;
    }
    const staleCopper = Object.fromEntries(
      Object.entries(staleAnalysis.reports).map(([reference, report]) => [
        reference,
        { ...report, stale: report.stale.slice(0, 100), shorted: report.shorted.slice(0, 100) },
      ]),
    );
    return {
      moved,
      missing: [],
      ...(Object.keys(staleCopper).length ? { staleCopper } : {}),
      ...(options.staleCopper === "remove" && staleAnalysis.staleIds.length
        ? {
            removedCopper: {
              ids: staleAnalysis.staleIds,
              nets: staleAnalysis.affectedNets,
            },
            ...(zoneRefill ? { zoneRefill } : {}),
          }
        : {}),
      libraryNormalized: 0,
      revision,
      saved: true,
    };
  };

  const editBoardGeometry = async (projectDir: string, edit: PcbGeometryEdit) => {
    const board = await deps.sessions.board(projectDir);
    const nets = new Map((await board.nets()).map((item) => [item.name, item.code?.value ?? 0]));
    const net = (name: string) => {
      const code = nets.get(name);
      if (code === undefined) throw new ToolError(`unknown PCB net ${name}`, "invalid_args");
      return { name, code };
    };
    const point = (value: { x: number; y: number }) => ({ x: toNm(value.x), y: toNm(value.y) });
    const polygons = (
      points: Array<{ x: number; y: number }>,
      holes: Array<Array<{ x: number; y: number }>> | undefined,
    ) => [
      {
        outline: points.map(point),
        ...(holes ? { holes: holes.map((hole) => hole.map(point)) } : {}),
      },
    ];
    const created = [
      ...(edit.tracks ?? []).map((item) =>
        createTrack({
          start: point(item.start),
          end: point(item.end),
          width: toNm(item.width),
          layer: item.layer as BoardLayer,
          ...(item.net ? { net: net(item.net) } : {}),
        }),
      ),
      ...(edit.vias ?? []).map((item) =>
        createVia({
          position: point(item.position),
          diameter: toNm(item.diameter),
          drill: toNm(item.drill),
          layers: item.layers as BoardLayer[],
          ...(item.net ? { net: net(item.net) } : {}),
        }),
      ),
      ...(edit.zones ?? []).map((item) =>
        createZone({
          kind: "copper",
          polygons: polygons(item.points, item.holes),
          layers: item.layers as BoardLayer[],
          ...(item.net ? { net: net(item.net) } : {}),
          ...(item.name !== undefined ? { name: item.name } : {}),
          ...(item.clearance !== undefined ? { clearance: toNm(item.clearance) } : {}),
          ...(item.minThickness !== undefined ? { minThickness: toNm(item.minThickness) } : {}),
          ...(item.priority !== undefined ? { priority: item.priority } : {}),
        }),
      ),
      ...(edit.keepouts ?? []).map((item) =>
        createZone({
          kind: "keepout",
          polygons: polygons(item.points, item.holes),
          layers: item.layers as BoardLayer[],
          ...(item.name !== undefined ? { name: item.name } : {}),
          ...(item.copper !== undefined ? { copper: item.copper } : {}),
          ...(item.vias !== undefined ? { vias: item.vias } : {}),
          ...(item.tracks !== undefined ? { tracks: item.tracks } : {}),
          ...(item.pads !== undefined ? { pads: item.pads } : {}),
          ...(item.footprints !== undefined ? { footprints: item.footprints } : {}),
        }),
      ),
      ...(edit.texts ?? []).map((item) => {
        const text = createBoardText({
          text: item.text,
          position: point(item.position),
          layer: item.layer as BoardLayer,
          ...(item.size ? { size: point(item.size) } : {}),
          ...(item.thickness !== undefined ? { thickness: toNm(item.thickness) } : {}),
          ...(item.angle !== undefined ? { angle: item.angle } : {}),
          ...(item.knockout !== undefined ? { knockout: item.knockout } : {}),
        });
        // createBoardText always centres; otherwise `position` is the left/right end of each line.
        const attributes = text.attributes;
        if (item.align && attributes) attributes.horizontalAlignment = HORIZONTAL_ALIGN[item.align];
        return text;
      }),
      ...(edit.graphics ?? []).map((item) => {
        const geometry =
          item.kind === "segment" && item.start && item.end
            ? { kind: "segment" as const, start: point(item.start), end: point(item.end) }
            : item.kind === "rectangle" && item.start && item.end
              ? {
                  kind: "rectangle" as const,
                  topLeft: point(item.start),
                  bottomRight: point(item.end),
                }
              : item.kind === "arc" && item.start && item.mid && item.end
                ? {
                    kind: "arc" as const,
                    start: point(item.start),
                    mid: point(item.mid),
                    end: point(item.end),
                  }
                : item.kind === "circle" && item.center && item.radiusPoint
                  ? {
                      kind: "circle" as const,
                      center: point(item.center),
                      radiusPoint: point(item.radiusPoint),
                    }
                  : item.kind === "polygon" && item.points
                    ? { kind: "polygon" as const, polygons: polygons(item.points, item.holes) }
                    : null;
        if (!geometry)
          throw new ToolError(`incomplete ${item.kind} board graphic geometry`, "invalid_args");
        return createBoardGraphic({
          geometry,
          layer: item.layer as BoardLayer,
          ...(item.strokeWidth !== undefined ? { strokeWidth: toNm(item.strokeWidth) } : {}),
          ...(item.filled !== undefined ? { filled: item.filled } : {}),
        });
      }),
    ];
    const selected = new Set(edit.deleteItemIds);
    if (edit.removeNets?.length) {
      for (const item of await routedItems(board, edit.removeNets)) selected.add(item.id);
    }
    const deleteIds = [...selected];
    if (deleteIds.length) {
      const existing = await board.getItemsById(deleteIds);
      const found = new Set(existing.map((item) => item.id));
      const missing = deleteIds.filter((id) => !found.has(id));
      if (missing.length)
        throw new ToolError(`unknown PCB item ids: ${missing.join(", ")}`, "invalid_args");
      await assertLockedItemApproval(board, existing, edit.locksApproved);
    }
    const result = await board.commit("Fabdesk: edit native PCB geometry", async (tx) => {
      const made = created.length ? await tx.create(created) : [];
      if (deleteIds.length) await tx.delete(deleteIds);
      return made;
    });
    const zoneRefill = await refillAfterCopperChange(board);
    await board.save();
    await keepNetClass(projectDir);
    return {
      zoneRefill,
      created: {
        tracks: edit.tracks?.length ?? 0,
        vias: edit.vias?.length ?? 0,
        zones: edit.zones?.length ?? 0,
        keepouts: edit.keepouts?.length ?? 0,
        texts: edit.texts?.length ?? 0,
        graphics: edit.graphics?.length ?? 0,
      },
      createdIds: result.created.map((item) => item.id),
      deletedIds: result.deleted,
      revision: Number((await board.revision()) ?? 0n),
      saved: true,
    };
  };

  const inspectBoardGeometry = async (projectDir: string): Promise<PcbGeometrySnapshot> => {
    const board = await deps.sessions.board(projectDir);
    const snapshot = await inspectNativeBoardGeometry(board);
    const point = (value: { x: number; y: number }) => ({ x: mm(value.x), y: mm(value.y) });
    const polygonValue = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(polygonValue);
      if (!value || typeof value !== "object")
        return typeof value === "bigint" ? Number(value) : value;
      const row = value as Record<string, unknown>;
      if (typeof row["xNm"] === "bigint" && typeof row["yNm"] === "bigint")
        return { x: mm(Number(row["xNm"])), y: mm(Number(row["yNm"])) };
      return Object.fromEntries(
        Object.entries(row)
          .filter(([key]) => key !== "$typeName")
          .map(([key, entry]) => [key, polygonValue(entry)]),
      );
    };
    const layerNames = Object.fromEntries(
      await Promise.all(
        snapshot.enabledLayers.layers.map(async (layer) => [
          String(layer),
          await board.layerName(layer),
        ]),
      ),
    );
    return {
      ...(snapshot.revisionStart !== undefined
        ? { revisionStart: Number(snapshot.revisionStart) }
        : {}),
      ...(snapshot.revisionEnd !== undefined ? { revisionEnd: Number(snapshot.revisionEnd) } : {}),
      revisionStable: snapshot.revisionStable,
      enabledLayers: snapshot.enabledLayers,
      layerNames,
      pads: snapshot.pads.map((item) => ({
        ...item,
        position: point(item.position),
        size: point(item.size),
        drillDiameter: point(item.drillDiameter),
        polygons: item.polygons.map((shape) => ({
          layer: shape.layer,
          shape: polygonValue(shape.shape),
        })),
      })),
      tracks: snapshot.tracks.map((item) => ({
        ...item,
        start: point(item.start),
        end: point(item.end),
        width: mm(item.width),
      })),
      arcs: snapshot.arcs.map((item) => ({
        ...item,
        start: point(item.start),
        mid: point(item.mid),
        end: point(item.end),
        width: mm(item.width),
      })),
      vias: snapshot.vias.map((item) => ({
        ...item,
        position: point(item.position),
        diameter: mm(item.diameter),
        drill: mm(item.drill),
      })),
      zones: snapshot.zones.map((item) => ({
        ...item,
        clearance: mm(item.clearance),
        minThickness: mm(item.minThickness),
        outline: item.outline.map(point),
        polygons: polygonValue(item.polygons),
      })),
      texts: snapshot.texts.map((item) => ({
        ...item,
        position: point(item.position),
        size: point(item.size),
        thickness: mm(item.thickness),
      })),
      graphics: snapshot.graphics.map((item) => ({
        ...item,
        start: point(item.start),
        end: point(item.end),
        geometry: polygonValue(item.geometry),
        strokeWidth: mm(item.strokeWidth),
      })),
      nets: snapshot.nets.map((item) => ({
        ...item,
        ...(item.clearance !== undefined ? { clearance: mm(item.clearance) } : {}),
        ...(item.trackWidth !== undefined ? { trackWidth: mm(item.trackWidth) } : {}),
        ...(item.viaDiameter !== undefined ? { viaDiameter: mm(item.viaDiameter) } : {}),
        ...(item.viaDrill !== undefined ? { viaDrill: mm(item.viaDrill) } : {}),
      })),
      rules: {
        ...snapshot.rules,
        minimums: Object.fromEntries(
          Object.entries(snapshot.rules.minimums).map(([key, value]) => [key, mm(value)]),
        ),
        custom: polygonValue(snapshot.rules.custom),
      },
    };
  };

  const query = async (
    projectDir: string,
    select: DesignSelect,
    filter?: string,
  ): Promise<DesignRow[]> => {
    const board = await deps.sessions.board(projectDir);
    const f = filter?.toLowerCase();
    const keep = (...fields: unknown[]) =>
      !f ||
      fields.some((v) =>
        String(v ?? "")
          .toLowerCase()
          .includes(f),
      );
    switch (select) {
      case "outline": {
        // Edge.Cuts bounding box, so placements can be reasoned about in the board's own coordinates
        // (the compile does not put the outline's corner at 0,0).
        const pt = (v: { xNm?: bigint | number; yNm?: bigint | number } | undefined) => ({
          x: Number(v?.xNm ?? 0),
          y: Number(v?.yNm ?? 0),
        });
        const pts: Array<{ x: number; y: number }> = [];
        for (const s of await board.getShapes()) {
          if (s.layerId !== BoardLayer.BL_Edge_Cuts) continue;
          const g = s.shape?.geometry;
          if (g?.case === "segment") pts.push(pt(g.value.start), pt(g.value.end));
          else if (g?.case === "arc") pts.push(pt(g.value.start), pt(g.value.mid), pt(g.value.end));
          else if (g?.case === "rectangle") pts.push(pt(g.value.topLeft), pt(g.value.bottomRight));
          else if (g?.case === "circle") {
            const c = pt(g.value.center);
            const r = pt(g.value.radiusPoint);
            const rad = Math.hypot(r.x - c.x, r.y - c.y);
            pts.push({ x: c.x - rad, y: c.y - rad }, { x: c.x + rad, y: c.y + rad });
          }
        }
        if (!pts.length) return [];
        const xs = pts.map((p) => p.x);
        const ys = pts.map((p) => p.y);
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);
        return [
          {
            minX: mm(minX),
            minY: mm(minY),
            maxX: mm(maxX),
            maxY: mm(maxY),
            widthMm: mm(maxX - minX),
            heightMm: mm(maxY - minY),
          },
        ];
      }
      case "components": {
        const [footprints, groups] = await Promise.all([board.getFootprints(), board.getGroups()]);
        return footprints
          .map((fp) => ({
            ref: fp.reference,
            value: fp.value,
            footprint: fp.libraryId,
            x: mm(fp.position.x),
            y: mm(fp.position.y),
            layer: fp.layerId,
            rotation: fp.orientation,
            flipped: fp.isFlipped,
            locked: fp.locked || nativeGroupLocksAny([fp.id], groups),
            symbolPath: fp.symbolPath,
          }))
          .filter((r) => keep(r.ref, r.value, r.footprint));
      }
      case "nets": {
        const pads = await board.getPads();
        const counts = new Map<string, number>();
        for (const pad of pads) {
          const net = pad.net ?? "";
          if (net) counts.set(net, (counts.get(net) ?? 0) + 1);
        }
        return (await board.nets())
          .map((n) => ({
            name: n.name,
            code: n.code?.value ?? 0,
            pads: counts.get(n.name) ?? 0,
          }))
          .filter((r) => keep(r.name));
      }
      case "pads": {
        const refs = new Map((await board.getFootprints()).map((fp) => [fp.id, fp.reference]));
        const copperIds = copperLayersOf(
          await board.enabledLayers().then((enabled) => enabled.layers),
        );
        return (await board.getPads())
          .map((pad) => {
            const through = pad.padType === PadType.PT_PTH || pad.padType === PadType.PT_NPTH;
            const layers = copperLayersOf(
              pad.layers.length
                ? pad.layers
                : through
                  ? copperIds
                  : pad.layerId !== undefined
                    ? [pad.layerId]
                    : [],
            );
            return {
              component: refs.get(pad.parent ?? "") ?? pad.parent ?? "",
              number: pad.number,
              net: pad.net ?? "",
              x: mm(pad.position.x),
              y: mm(pad.position.y),
              width: mm(pad.size.x),
              height: mm(pad.size.y),
              id: pad.id,
              layer: layers[0] ?? pad.layerId,
              layers,
              layerNames: layers.map(copperLayerUserName),
            };
          })
          .filter((r) => keep(r.component, r.net, r.number));
      }
      case "vias": {
        const copperIds = copperLayersOf(
          await board.enabledLayers().then((enabled) => enabled.layers),
        );
        return (await board.getTracks())
          .filter((t): t is Via => t instanceof Via)
          .map((v) => {
            const layers = copperLayersOf(v.layers.length ? v.layers : copperIds);
            return {
              id: v.id,
              net: v.net ?? "",
              x: mm(v.position.x),
              y: mm(v.position.y),
              diameter: mm(v.diameter),
              drill: mm(v.drillDiameter),
              layer: layers[0],
              layers,
              layerNames: layers.map(copperLayerUserName),
            };
          })
          .filter((r) => keep(r.net, r.id));
      }
      case "tracks": {
        return (await board.getTracks())
          .map((t) => ({
            kind: t.typeName.replace(/^.*\./, ""),
            net: t.net ?? "",
            layer: t.layerId ?? "",
            id: t.id,
            ...(t instanceof Track
              ? {
                  start: { x: mm(t.start.x), y: mm(t.start.y) },
                  end: { x: mm(t.end.x), y: mm(t.end.y) },
                  width: mm(t.width),
                  length: mm(t.length),
                }
              : t instanceof Arc
                ? {
                    start: { x: mm(t.start.x), y: mm(t.start.y) },
                    mid: { x: mm(t.mid.x), y: mm(t.mid.y) },
                    end: { x: mm(t.end.x), y: mm(t.end.y) },
                    width: mm(t.width),
                  }
                : {}),
          }))
          .filter((r) => keep(r.net));
      }
      case "zones":
      case "keepouts": {
        return (await board.getZones())
          .filter((zone) => (select === "keepouts" ? zone.isRuleArea : !zone.isRuleArea))
          .map((zone: Zone) => ({
            id: zone.id,
            name: zone.name,
            net: zone.net ?? "",
            layers: zone.layers,
            clearance: mm(zone.clearance),
            minThickness: mm(zone.minThickness),
            filled: zone.filled,
            points: zone.outlinePoints.map((point) => ({ x: mm(point.x), y: mm(point.y) })),
          }))
          .filter((row) => keep(row.name, row.net));
      }
      case "board_geometry":
      case "footprint_geometry": {
        const shapeRow = (shape: BoardShape, owner: string) => ({
          id: shape.id,
          owner,
          locked: shape.locked,
          toolOwnedOutline: shape.proto.layer === BoardLayer.BL_Edge_Cuts && (shape.customProperties["fabdesk.generated-outline"] === "native-atomic-edit" || shape.customProperties["fp-pcb.generated-outline"] === "circuit.netlist.json"),
          kind: shape.kind,
          layer: shape.layerId,
          start: { x: mm(shape.start.x), y: mm(shape.start.y) },
          end: { x: mm(shape.end.x), y: mm(shape.end.y) },
        });
        if (select === "board_geometry") {
          const [shapes, groups] = await Promise.all([board.getShapes(), board.getGroups()]);
          return shapes.map(shape => ({ ...shapeRow(shape, "board"), locked: shape.locked || nativeGroupLocksAny([shape.id], groups) }));
        }
        const footprints = await board.getFootprints();
        return footprints.flatMap((footprint) =>
          footprint.items
            .filter(
              (item): item is BoardShape =>
                item instanceof BoardShape &&
                [
                  BoardLayer.BL_F_CrtYd,
                  BoardLayer.BL_B_CrtYd,
                  BoardLayer.BL_F_Fab,
                  BoardLayer.BL_B_Fab,
                ].includes(item.layerId),
            )
            .map((shape) => shapeRow(shape, footprint.reference)),
        );
      }
      case "texts": {
        return (await board.getTexts())
          .map((text: BoardText) => ({
            id: text.id,
            text: text.text,
            x: mm(text.position.x),
            y: mm(text.position.y),
            layer: text.layerId,
            rotation: text.angle,
            size: { x: mm(text.size.x), y: mm(text.size.y) },
            thickness: mm(text.thickness),
          }))
          .filter((row) => keep(row.text));
      }
      case "unrouted": {
        // KiCad builds without the GetRatsnest handler answer AS_UNHANDLED; name the tools that report open connections
        const rats = await board.ratsnest().catch((e: unknown) => {
          const msg = e instanceof Error ? e.message : String(e);
          if (!/AS_UNHANDLED/.test(msg)) throw e;
          throw new Error(
            'unrouted edges need KiCad\'s ratsnest (GetRatsnest), which this KiCad build does not serve. Open connections: board_check (A1 connectivity, from KiCad DRC) or, on a last-mile workspace, board_route {"action":"why"} (each open end and what walls it).',
          );
        });
        return rats.edges
          .map((e) => ({
            net: e.net,
            from: { x: mm(e.sourcePosition.x), y: mm(e.sourcePosition.y) },
            to: { x: mm(e.targetPosition.x), y: mm(e.targetPosition.y) },
          }))
          .filter((r) => keep(r.net));
      }
    }
  };

  const route = async (
    projectDir: string,
    opts: RouteJobOptions,
    hooks: { onProgress?: (p: RouteProgress) => void; signal?: AbortSignal },
  ): Promise<RouteSummary> => {
    await deps.sessions.board(projectDir); // fails early with a precondition when nothing is built
    const proPath = join(projectDir, BOARD_PRO);
    const restore = await captureProjectSettings(proPath);
    const job = await deps.sessions.withRetry(projectDir, async (s) => {
      active.set(projectDir, s.id);
      try {
        return await deps.bridge().route(
          s.id,
          {
            router: opts.router === "freerouting" ? "freerouting" : "js",
            ...(opts.freerouting ? { freerouting: opts.freerouting } : {}),
            options: {
              ...(opts.nets ? { nets: opts.nets } : {}),
              ...(opts.maxTimeMs ? { maxTimeMs: opts.maxTimeMs } : {}),
              ...normalizeBridgeRouteSettings(opts.settings),
            },
            ...(opts.refillZones !== undefined ? { refillZones: opts.refillZones } : {}),
          },
          {
            ...(hooks.signal ? { signal: hooks.signal } : {}),
            maxMs: (opts.maxTimeMs ?? 120_000) + 5 * 60_000,
            onProgress: (j) => hooks.onProgress?.(toRouteProgress(j)),
          },
        );
      } finally {
        try {
          await restore?.();
          await deps.sessions.adoptSaved?.(projectDir, BOARD_PCB);
        } finally {
          active.delete(projectDir);
        }
      }
    });
    if (job.state === "cancelled") throw new ToolError("route cancelled", "cancelled");
    if (job.state === "failed" || !job.summary)
      throw new ToolError(
        job.error ?? `route job ${job.id} ended in state ${job.state}`,
        "internal",
      );
    // The route job saves before routing (for the DSN export), not after applying: every tool
    // downstream reads the file, so persist what the job put on the board.
    try {
      await saveBoard(projectDir);
    } finally {
      await restore?.();
    }
    if (restore) await keepNetClass(projectDir);
    const s = job.summary;
    return {
      ...(s.diagnostics ? { diagnostics: s.diagnostics } : {}),
      ...(s.endpointCollisions ? { endpointCollisions: s.endpointCollisions } : {}),
      ...(s.pairRouting ? { pairRouting: s.pairRouting } : {}),
      tracks: s.tracks,
      vias: s.vias,
      claimedVias: s.claimedVias,
      ...(s.preset ? { preset: s.preset } : {}),
      routed: s.routed,
      total: s.total,
      trackLengthNm: s.trackLengthNm,
      elapsedMs: s.elapsedMs,
      wallMs: s.wallMs,
      timedOut: s.timedOut,
      message: s.message,
      unrouted: s.unrouted.map((u) => ({
        net: u.net,
        from: { x: mm(u.from.x), y: mm(u.from.y) },
        to: { x: mm(u.to.x), y: mm(u.to.y) },
      })),
      geometry: s.geometry.map((shape) => ({
        kind: shape.kind,
        id: shape.id,
        layer: shape.layer,
        net: shape.net,
        ...(shape.netName !== undefined ? { netName: shape.netName } : {}),
        points: shape.points.map(mm),
        ...(shape.width !== undefined ? { width: mm(shape.width) } : {}),
      })),
      log: s.log,
    };
  };

  /** `SaveDocument` on the project's board, so kicad-cli tools and the app see what the session holds. */
  const saveBoard = async (projectDir: string): Promise<void> => {
    const board = await deps.sessions.board(projectDir);
    await board.save();
    await keepNetClass(projectDir);
  };

  /**
   * Refill copper pours before saving after copper changed.
   *
   * A new via or track sits inside the existing pours until they are refilled. Saving without a
   * refill writes a board whose zones predate its copper, and KiCad then reports clearance and
   * hole-clearance errors against pour geometry that no longer describes the design. Those are
   * artifacts of the edit, not the design. `route_run` already refills through
   * `rules.refillZones`; every other copper mutation must too, or the saved artifact is not the
   * board the caller built.
   */
  const refillAfterCopperChange = async (
    board: Awaited<ReturnType<typeof deps.sessions.board>>,
  ): Promise<{ refilled: boolean; error?: string }> => {
    try {
      await board.refillZones();
      return { refilled: true };
    } catch (error) {
      // A board with no pours, or a bridge that cannot refill, must not fail the edit: the copper
      // change itself is valid. Report it so the caller knows the pours may be stale.
      return { refilled: false, error: error instanceof Error ? error.message : String(error) };
    }
  };

  const cancelRoute = async (projectDir?: string): Promise<void> => {
    const ids = projectDir
      ? [active.get(projectDir)].filter((v): v is string => !!v)
      : [...active.values()];
    for (const id of ids)
      await deps
        .bridge()
        .cancelJobs("route", id)
        .catch(() => 0);
  };

  /** Compatibility entry point; native placement transforms the existing embedded geometry. */
  const place = async (
    projectDir: string,
    placements: Array<{ ref: string; x: number; y: number; rotation?: number }>,
  ): Promise<{
    moved: Array<{ ref: string; x: number; y: number; rotation: number }>;
    missing: string[];
  }> => {
    const requested = new Map(placements.map((placement) => [placement.ref, placement]));
    const result = await placeFootprints(
      projectDir,
      placements.map((placement) => ({
        reference: placement.ref,
        position: { x: placement.x, y: placement.y },
        ...(placement.rotation !== undefined ? { rotation: placement.rotation } : {}),
      })),
    );
    return {
      moved: result.moved.flatMap((ref) => {
        const placement = requested.get(ref);
        return placement ? [{ ...placement, rotation: placement.rotation ?? 0 }] : [];
      }),
      missing: result.missing,
    };
  };

  const unroute = async (
    projectDir: string,
    nets?: string[],
    locksApproved?: string,
  ): Promise<{
    tracks: number;
    vias: number;
    zoneRefill: { refilled: boolean; error?: string };
  }> => {
    const board = await deps.sessions.board(projectDir);
    const items = await routedItems(board, nets);
    await assertLockedItemApproval(board, items, locksApproved);
    const vias = items.filter(item => item instanceof Via).length;
    let refill: { refilled: boolean; error?: string } = { refilled: false };
    if (items.length) {
      await board.commit(nets?.length ? `Unroute ${nets.join(", ")}` : "Unroute all", (tx) =>
        tx.delete(items),
      );
      // Removing copper leaves the pours as stale as adding it does.
      refill = await refillAfterCopperChange(board);
      await saveBoard(projectDir);
    }
    return { tracks: items.length - vias, vias, zoneRefill: refill };
  };

  const scope = async (
    projectDir: string,
    refs: string[],
    opts: { excludePlaneNets?: boolean; excludeNets?: string[] } = {},
  ): Promise<ComponentScope> => {
    const board = await deps.sessions.board(projectDir);
    const footprints = await board.getFootprints();
    const byRef = new Map(footprints.map((fp) => [fp.reference, fp.id]));
    const components = refs.filter((r) => byRef.has(r));
    const missing = refs.filter((r) => !byRef.has(r));
    const ids = new Set(components.map((r) => byRef.get(r)!));
    const pads: Record<string, number> = {};
    const nets = new Set<string>();
    for (const pad of await board.getPads()) {
      if (!pad.parent || !ids.has(pad.parent)) continue;
      const ref = footprints.find((fp) => fp.id === pad.parent)?.reference ?? pad.parent;
      pads[ref] = (pads[ref] ?? 0) + 1;
      if (pad.net) nets.add(pad.net);
    }
    const excluded: ComponentScope["excluded"] = [];
    const planeNets = new Set(
      (opts.excludePlaneNets ?? true)
        ? (await board.getZones()).map((z) => z.net ?? "").filter(Boolean)
        : [],
    );
    const drop = new Set(opts.excludeNets ?? []);
    const kept: string[] = [];
    for (const net of [...nets].sort()) {
      if (planeNets.has(net)) excluded.push({ net, reason: "owns a copper pour" });
      else if (drop.has(net)) excluded.push({ net, reason: "excluded by request" });
      else kept.push(net);
    }
    return { components, missing, nets: kept, excluded, pads };
  };

  const searchLibrariesOnce = async (
    sessionKicad: KiCad,
    kind: "footprint" | "symbol",
    query: string,
    limit: number,
    projectNicknames?: string[],
  ): Promise<FootprintHit[]> => {
    const kicad = await anyKicad(sessionKicad);
    const tokens = [...new Set(partSearchTokens(query))];
    const nicknames = projectNicknames ?? await kicad.libraries.nicknames(kind);
    const scored = nicknames
      .map((n) => {
        const libraryTokens = new Set(partSearchTokens(n));
        return { n, hit: tokens.filter((token) => libraryTokens.has(token)).length };
      })
      .sort((a, b) => b.hit - a.hit || (a.n < b.n ? -1 : a.n > b.n ? 1 : 0));
    const candidates: Array<{
      libId: string;
      nickname: string;
      name: string;
      description: string;
      keywords?: string;
    }> = [];
    for (let index = 0; index < scored.length; index++) {
      const { n } = scored[index]!;
      const libraryTokens = new Set(partSearchTokens(n));
      const rest = tokens.filter((token) => !libraryTokens.has(token));
      const numeric = rest.find((token) => /^\d/.test(token));
      const primary = !projectNicknames && !/\s/.test(query.trim())
        ? query.trim().toLocaleLowerCase("en-US")
        : (numeric ?? [...rest].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0))[0] ?? "");
      let entries: Awaited<ReturnType<typeof kicad.libraries.entries>>;
      try {
        entries = await kicad.libraries.entries(kind, n, primary);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        // A broken/missing library row in a project's fp-lib-table/sym-lib-table should not
        // abort searching the rest of the project and bundled libraries.
        if (
          /AS_BAD_REQUEST|not found|no such|does not exist|unable to load|cannot open|failed to load|invalid.*librar/i.test(
            msg,
          )
        ) {
          continue;
        }
        throw error;
      }
      for (const e of entries) {
        candidates.push({
          libId: `${n}:${e.name}`,
          nickname: n,
          name: e.name,
          description: e.description ?? "",
          ...(e.keywords ? { keywords: e.keywords } : {}),
        });
      }
      // Searching a floor of libraries prevents an early vendor-library match from hiding a much
      // stronger item name elsewhere. With no candidates, retain the former open-ended scan.
      if (index >= 63 && candidates.length >= Math.max(50, limit * 10)) break;
    }
    return rankPartSearch(query, candidates)
      .slice(0, limit)
      .map(({ libId, nickname, name, description }) => ({
        libId,
        nickname,
        name,
        description: description ?? "",
      }));
  };
  const projectRows = async (projectDir: string, kind: "footprint" | "symbol") =>
    (await captureProjectLibraryRows(projectDir))[kind]?.filter(
      (row) => !deps.catalog?.isBundledRow?.(kind, row),
    ) ?? [];

  const searchLibraries = async (
    kind: "footprint" | "symbol",
    query: string,
    limit: number,
    projectDir?: string,
  ): Promise<FootprintHit[]> => {
    const rows = projectDir ? await projectRows(projectDir, kind) : [];
    const overridden = new Set(rows.map((row) => row.name));
    const enabled = rows.filter(row => !row.disabled);
    // Bundled discovery is project-independent, including before native files exist or while
    // the bridge is unavailable. Only project overrides need the live table refreshed.
    if (projectDir && enabled.length) await deps.sessions.refreshProjectLibraries(projectDir);
    const projectLocal = enabled.filter(row => row.uri.includes("${KIPRJMOD}"));
    const remaining = enabled.filter(row => !projectLocal.includes(row));
    const local = projectDir && enabled.length
      ? await deps.sessions.withRetry(projectDir, async session => {
          const preferred = projectLocal.length ? await searchLibrariesOnce(session.kicad, kind, query, limit, projectLocal.map(row => row.name)) : [];
          const other = preferred.length < limit && remaining.length ? await searchLibrariesOnce(session.kicad, kind, query, limit - preferred.length, remaining.map(row => row.name)) : [];
          return [...preferred, ...other];
        })
      : [];
    const bundled = deps.catalog?.has(kind)
      ? await deps.catalog.search(kind, query, limit + overridden.size)
      : await deps.sessions.withRetry("", (session) =>
          searchLibrariesOnce(session.kicad, kind, query, limit + overridden.size));
    return [...local, ...bundled.filter((hit) => !overridden.has(hit.nickname))].slice(0, limit);
  };
  const searchFootprints = (query: string, limit: number, projectDir?: string) =>
    searchLibraries("footprint", query, limit, projectDir);
  const searchSymbols = (query: string, limit: number, projectDir?: string) =>
    searchLibraries("symbol", query, limit, projectDir);
  /** Bundled names only: this error must stay immediate when the design server is down. */
  const bundledPartNotFound = async (kind: "footprint" | "symbol", libId: string, projectDir?: string) => {
    const name = libId.slice(libId.indexOf(":") + 1);
    const overridden = new Set((projectDir ? await projectRows(projectDir, kind) : []).map((row) => row.name));
    const hits = await deps.catalog!.search(kind, name, 3 + overridden.size, { nameOnly: true }).catch(() => []);
    const closest = hits.filter((hit) => !overridden.has(hit.nickname)).slice(0, 3);
    const hint = closest.length ? `. Closest: ${closest.map((hit) => hit.libId).join(", ")}` : "";
    return new ToolError(`${kind} ${libId} was not found in the bundled KiCad libraries${hint}`, "not_found");
  };
  const describePart = async (
    kind: "footprint" | "symbol",
    libId: string,
    projectDir?: string,
    symbolUri?: string,
  ): Promise<PartDescription> => {
    if (kind === "symbol" && projectDir && symbolUri !== undefined && !/^\$\{(?!KIPRJMOD\})/.test(symbolUri)) {
      const relative = symbolUri.replace(/^\$\{KIPRJMOD\}[\\/]/, "");
      const path = await jailPath(projectDir, relative);
      const item = describeSourceSymbol(libId, await readText(path));
      if (!item) throw new ToolError("Unknown symbol " + libId + " in " + symbolUri, "not_found");
      return item;
    }
    const nickname = libId.split(":")[0];
    const row = projectDir ? (await projectRows(projectDir, kind)).find((row) => row.name === nickname) : undefined;
    if (row?.disabled) throw new ToolError(`${kind} library ${nickname} is disabled in this project`, "not_found");
    if (!row && deps.catalog?.has(kind)) {
      const item = await deps.catalog.describe(kind, libId);
      if (item) return item;
      throw await bundledPartNotFound(kind, libId, projectDir);
    }
    if (row) await deps.sessions.refreshProjectLibraries(projectDir!);
    // Keep lookup and conversion inside the retry boundary, including project overrides.
    return deps.sessions.withRetry(row ? projectDir! : "", async (session) => {
      const kicad = await anyKicad(session.kicad);
      const item = await kicad.libraries.get(kind, libId);
      if (!item) throw new ToolError(`${kind} ${libId} was not found in the design server libraries`, "not_found");
    if (kind === "symbol" && item instanceof LibSymbol) {
      const pins = item.items.filter(
        (child): child is SchematicPin => child instanceof SchematicPin,
      );
      return {
        kind,
        libId,
        description: item.description,
        referencePrefix: item.reference,
        pins: pins.map((pin) => ({
          number: pin.number,
          name: pin.name,
          electricalType: ElectricalPinType[pin.electricalType] ?? String(pin.electricalType),
          position: { x: mm(pin.position.x), y: mm(pin.position.y) },
        })),
        fabrication: {
          courtyard: "unsupported",
          fabOutline: "unsupported",
          threeDModels: "unsupported",
          models: [],
          includedInBom: "unsupported",
          includedInPositionFiles: "unsupported",
        },
      };
    }
    if (kind === "footprint" && item instanceof LibFootprint) {
      return {
        kind,
        libId,
        description: item.description,
        anchor: { x: mm(item.anchor.x), y: mm(item.anchor.y) },
        pads: item.pads.map((pad) => ({
          number: pad.number,
          position: {
            x: mm(pad.position.x - item.anchor.x),
            y: mm(pad.position.y - item.anchor.y),
          },
          size: { x: mm(pad.size.x), y: mm(pad.size.y) },
        })),
        package: { assemblyMethod: "unspecified" },
        fabrication: {
          courtyard: "unsupported",
          fabOutline: "unsupported",
          threeDModels: "unsupported",
          models: [],
          includedInBom: "unsupported",
          includedInPositionFiles: "unsupported",
        },
      };
    }
    throw new ToolError(`${libId} did not resolve as a ${kind}`, "invalid_args");
    });
  };
  const checkPartCompatibility = async (
    symbolLibId: string,
    footprintLibId: string,
    role?: "power-only-usb-c",
    projectDir?: string,
  ): Promise<PartCompatibility> => {
    const [symbol, footprint] = await Promise.all([
      describePart("symbol", symbolLibId, projectDir),
      describePart("footprint", footprintLibId, projectDir),
    ]);
    return evaluatePartCompatibility(symbol, footprint, role);
  };

  const registerLibrary = async (projectDir: string, kind: "footprint" | "symbol", nickname: string, path: string) => {
    if (!/^[A-Za-z0-9_.-]+$/.test(nickname))
      throw new ToolError("library nickname must contain only letters, numbers, underscores, dots or hyphens", "invalid_args");
    const absolute = await jailPath(projectDir, path);
    const info = await stat(absolute).catch(() => null);
    if (!info || (kind === "footprint" ? !info.isDirectory() || !absolute.endsWith(".pretty") : !info.isFile() || !absolute.endsWith(".kicad_sym")))
      throw new ToolError("library must be an existing .pretty directory or .kicad_sym file inside the project", "invalid_args");
    const uri = "${KIPRJMOD}/" + projectRelative(projectDir, absolute);
    await deps.sessions.ensureProject(projectDir);
    await deps.sessions.withRetry(projectDir, (session) =>
      deps.sessions.preservingProjectLibraries(projectDir, session, () =>
        session.kicad.libraries.addTableRow(kind, "project", {
          nickname, uri, type: "KiCad", description: "Project library", enabled: true,
        }, true), { kind, nickname }));
    return { nickname, uri };
  };

  /**
   * Any live KiCad for server-wide questions (libraries). The api-server only registers the
   * footprint-library handlers once a project is open (`GetLibraryTables` answers `AS_UNHANDLED`
   * on a bare session), so the shared session is given a scratch project the first time.
   */
  const anyKicad = async (sessionKicad?: KiCad): Promise<KiCad> => {
    const kicad = sessionKicad ?? (await deps.sessions.session("")).kicad;
    const hasProject = await kicad
      .projectInfo()
      .then(() => true)
      .catch(() => false);
    if (!hasProject) {
      const dir = await mkdtemp(join(tmpdir(), "fabdesk-libs-"));
      await kicad.newProject(join(dir, "libs.kicad_pro"), { skipStubDocuments: true });
    }
    return kicad;
  };

  const status = () => probePcbBridge(deps.bridge());

  const nativeOperations = new Map<string, number>();
  const recovering = new Set<string>();
  const nativeOperation =
    <Args extends unknown[], Result>(operation: (dir: string, ...args: Args) => Promise<Result>) =>
    async (dir: string, ...args: Args): Promise<Result> => {
      await assertNativeBoardOwnership(dir);
      if (recovering.has(dir))
        throw new NativeRevisionConflict(
          "native project recovery is active; retry after it finishes",
        );
      nativeOperations.set(dir, (nativeOperations.get(dir) ?? 0) + 1);
      try {
        return await operation(dir, ...args);
      } catch (error) {
        if (error instanceof CommitRecoveryError) {
          throw new ToolError(
            `${error.message} To resume from saved files only: open or import ` +
              `${join(dir, "board.kicad_pcb")} in a fresh project, then run schematic_inspect on the new project. ` +
              `This retains the original live session; it does not recover unsaved edits.`,
            "internal",
          );
        }
        throw error;
      } finally {
        const remaining = (nativeOperations.get(dir) ?? 1) - 1;
        if (remaining) nativeOperations.set(dir, remaining);
        else nativeOperations.delete(dir);
      }
    };
  const prepareSavedWrite = async (dir: string) => {
    if (!deps.sessions.hasSession?.(dir)) return;
    if (active.has(dir) || nativeOperations.has(dir) || recovering.has(dir))
      throw new NativeRevisionConflict("A native operation is active. Wait for it to finish before writing.");
    await deps.sessions.withSavedFilesRecovery(dir, async () => {});
  };
  return {
    withSavedFilesRecovery: async <T>(dir: string, replace: () => Promise<T>): Promise<T> => {
      if (active.has(dir) || nativeOperations.has(dir) || recovering.has(dir))
        throw new NativeRevisionConflict(
          "checkpoint restore refused: a native operation or routing is active; wait for it to finish",
        );
      recovering.add(dir);
      try {
        return await deps.sessions.withSavedFilesRecovery(dir, replace);
      } finally {
        recovering.delete(dir);
      }
    },
    withBoardInspection: <T>(dir: string, inspect: () => Promise<T>) =>
      deps.sessions.withBoardInspection(dir, inspect, () => prepareSavedWrite(dir)),
    prepareSavedWrite,
    unsavedDocuments: async (dir: string): Promise<string[]> =>
      typeof deps.sessions.unsavedDocuments === "function"
        ? deps.sessions.unsavedDocuments(dir)
        : [],
    build: (opts: BuildOptions) => nativeOperation((_dir: string) => build(opts))(opts.projectDir),
    schematicInspect: nativeOperation(schematicInspect),
    schematicEdit: nativeOperation(schematicEdit),
    syncSchematicToPcb: nativeOperation(syncSchematicToPcb),
    defineBoardOutline: nativeOperation(defineBoardOutline),
    resizeBoardOutline: nativeOperation(resizeBoardOutline),
    placeFootprints: nativeOperation(placeFootprints),
    editBoardGeometry: nativeOperation(editBoardGeometry),
    inspectBoardGeometry: nativeOperation(inspectBoardGeometry),
    query: nativeOperation(query),
    route: nativeOperation(route),
    cancelRoute,
    unroute: nativeOperation(unroute),
    scope: nativeOperation(scope),
    registerLibrary,
    searchFootprints,
    searchSymbols,
    describePart,
    checkPartCompatibility,
    place: nativeOperation(place),
    status,
    release: nativeOperation((dir: string) => deps.sessions.release(dir)),
  };
}

/** Pure compatibility contract used before any placement or project mutation. */
export function evaluatePartCompatibility(
  symbol: PartDescription,
  footprint: PartDescription,
  role?: "power-only-usb-c",
): PartCompatibility {
  const pins = new Set(
    (symbol.pins ?? [])
      .filter((pin) => pin.electricalType !== "PT_NC")
      .map((pin) => pin.number)
      .filter(Boolean),
  );
  const pads = new Set((footprint.pads ?? []).map((pad) => pad.number).filter(Boolean));
  const matched = [...pins].filter((number) => pads.has(number)).sort();
  const missingPadsForPins = [...pins].filter((number) => !pads.has(number)).sort();
  const padsWithoutPins = [...pads].filter((number) => !pins.has(number)).sort();
  const electricalExtras = padsWithoutPins.filter(
    (number) => !/^(sh|shield|mp|mh|mount|ep)$/i.test(number),
  );
  const issues = missingPadsForPins.map((number) => `symbol pin ${number} has no footprint pad`);
  const warnings = [
    ...electricalExtras.map((number) => `footprint pad ${number} has no symbol pin`),
    ...padsWithoutPins
      .filter((number) => !electricalExtras.includes(number))
      .map((number) => `mechanical/shield pad ${number} has no symbol pin`),
  ];
  let roleResult: PartCompatibility["role"];
  if (role) {
    const symbolRole = symbol.roleSuitability?.find((entry) => entry.role === role);
    const footprintRole = footprint.roleSuitability?.find((entry) => entry.role === role);
    const suitable = Boolean(symbolRole?.suitable && footprintRole?.suitable);
    roleResult = {
      role,
      suitable,
      reasons: [
        ...(symbolRole?.reasons ?? ["symbol role metadata unavailable"]),
        ...(footprintRole?.reasons ?? ["footprint role metadata unavailable"]),
      ],
    };
    if (!suitable) issues.push(`${role} suitability could not be established for both parts`);
  }
  return {
    symbolLibId: symbol.libId,
    footprintLibId: footprint.libId,
    symbol,
    footprint,
    compatible: issues.length === 0,
    pinPad: {
      compatible: missingPadsForPins.length === 0,
      matched,
      missingPadsForPins,
      padsWithoutPins,
    },
    ...(roleResult ? { role: roleResult } : {}),
    issues,
    warnings,
  };
}

const KICAD_SHEET_SIZES: ReadonlyArray<{ name: string; width: number; height: number }> = [
  { name: "A4", width: 297, height: 210 },
  { name: "A3", width: 420, height: 297 },
  { name: "A2", width: 594, height: 420 },
  { name: "A1", width: 841, height: 594 },
  { name: "A0", width: 1189, height: 841 },
];

/**
 * Expand `board.kicad_sch`'s `(paper ...)` declaration when placed symbols extend beyond the
 * sheet's drawable area (leaving a 15 mm border margin), preventing `S1_sheet_bounds` overflows
 * on larger `circuit_build` designs without altering symbol coordinates.
 */
export function fitSchematicPaperDeclaration(schText: string): string | null {
  const paperMatch = /\(paper\s+(?:"([^"]+)"(?:\s+([0-9.]+)\s+([0-9.]+))?)\)/.exec(schText);
  if (!paperMatch) return null;
  const currentName = paperMatch[1]!;
  let curW = 297;
  let curH = 210;
  if (currentName === "User" && paperMatch[2] && paperMatch[3]) {
    curW = Number(paperMatch[2]);
    curH = Number(paperMatch[3]);
  } else {
    const known = KICAD_SHEET_SIZES.find((s) => s.name === currentName);
    if (!known) return null;
    curW = known.width;
    curH = known.height;
  }

  let maxX = 0;
  let maxY = 0;
  const symRe = /\(symbol\s+\(lib_id\s+"[^"]+"\)\s+\(at\s+(-?[0-9.]+)\s+(-?[0-9.]+)/g;
  let m: RegExpExecArray | null;
  while ((m = symRe.exec(schText)) !== null) {
    const x = Number(m[1]);
    const y = Number(m[2]);
    if (Number.isFinite(x) && x > maxX) maxX = x;
    if (Number.isFinite(y) && y > maxY) maxY = y;
  }
  const margin = 20;
  const neededW = maxX + margin;
  const neededH = maxY + margin;
  if (neededW <= curW && neededH <= curH) return null;

  const standard = KICAD_SHEET_SIZES.find((s) => s.width >= neededW && s.height >= neededH);
  const replacement = standard
    ? `(paper "${standard.name}")`
    : `(paper "User" ${Math.ceil(Math.max(curW, neededW) / 10) * 10} ${Math.ceil(Math.max(curH, neededH) / 10) * 10})`;
  if (replacement === paperMatch[0]) return null;
  return schText.slice(0, paperMatch.index) + replacement + schText.slice(paperMatch.index + paperMatch[0].length);
}

async function ensureSchematicSheetFits(
  projectDir: string,
  io: { readText: (p: string) => Promise<string>; writeText: (p: string, text: string) => Promise<void> },
): Promise<boolean> {
  const schPath = join(projectDir, "board.kicad_sch");
  const text = await io.readText(schPath).catch(() => null);
  if (!text) return false;
  const updated = fitSchematicPaperDeclaration(text);
  if (!updated) return false;
  await io.writeText(schPath, updated);
  return true;
}

/** Exposed for tests. */
export type { Board };
