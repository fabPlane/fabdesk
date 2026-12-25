import { assertNoExternalKicadLocks } from "../kicad-locks";
import { isOwnedStagingDir } from "../mutation-kernel";
/** SHARED-003: revision-guarded, previewable native edit transactions with disk rollback. */
import { readCopper, recordRemoval, copperChangeText } from "../routing-quality";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod/v4";
import { PROJECT_FILES, exists, jailPath, projectRelative, readJson, writeJson } from "../fs";
import {
  ToolError,
  NativeRevisionConflict,
  defineTool,
  mutationInputObject,
  type ProjectHandle,
  type ToolContext,
  type ToolHandler,
} from "../registry";
import type { NativeSchematicEdit, PcbFootprintEdit, PcbGeometryEdit } from "../services";
import { inspectSavedHierarchy, ok, p, requireKicad, runLiveDrc } from "./common";

const Point = mutationInputObject({ x: z.number().finite(), y: z.number().finite() });
const PadEndpoint = mutationInputObject({ reference: z.string().min(1), pad: z.string().min(1) });
const CopperEndpoint = z
  .union([Point, PadEndpoint])
  .describe("Exact millimetre point or a footprint pad resolved to its exact saved-board position");
const FILES = [PROJECT_FILES.boardPro, PROJECT_FILES.boardSch, PROJECT_FILES.boardPcb] as const;

type BackupFile = {
  path: string;
  existed: boolean;
  bytes: number | null;
  sha256: string | null;
};

type TransactionMetadata = {
  transactionId: string;
  createdAt: string;
  before: Awaited<ReturnType<typeof revisions>>;
  plan: unknown;
  files: BackupFile[];
};

async function sha(path: string): Promise<string | null> {
  if (!(await exists(path))) return null;
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

async function revisions(projectDir: string) {
  return {
    schematic: await sha(join(projectDir, PROJECT_FILES.boardSch)),
    pcb: await sha(join(projectDir, PROJECT_FILES.boardPcb)),
  };
}

async function boundRevisions(ctx: ToolContext, project: ProjectHandle) {
  const files = await revisions(project.dir);
  if (files.schematic === null) return files;
  const hierarchy = await inspectSavedHierarchy(ctx, project);
  return { ...files, schematic: hierarchy.aggregateRevision };
}

async function backup(
  projectDir: string,
  directory: string,
  paths: readonly string[],
): Promise<BackupFile[]> {
  await mkdir(directory, { recursive: true });
  const files: BackupFile[] = [];
  for (const requestedPath of paths) {
    const source = await jailPath(projectDir, requestedPath);
    const path = projectRelative(projectDir, source);
    const saved = await jailPath(directory, path);
    const data = await readFile(source).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (data) {
      await mkdir(dirname(saved), { recursive: true });
      await copyFile(source, saved);
    }
    files.push({
      path,
      existed: data !== null,
      bytes: data?.byteLength ?? null,
      sha256: data ? createHash("sha256").update(data).digest("hex") : null,
    });
  }
  return files;
}

type RestorePlanEntry = { path: string; target: string; data: Buffer | null };

const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

async function readOptional(path: string): Promise<Buffer | null> {
  return readFile(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

/**
 * Validates the complete manifest and every backup before restore() touches a canonical file.
 * Nothing here writes, renames, or deletes; the returned plan holds the exact validated bytes.
 */
async function preflightRestore(
  projectDir: string,
  directory: string,
  files: unknown,
): Promise<RestorePlanEntry[]> {
  if (!Array.isArray(files) || files.length === 0)
    throw new ToolError("native transaction backup manifest is missing or empty", "precondition");
  // Backups must stay inside the project as well as the transaction directory, so a redirected
  // transaction directory cannot make restoration read files from outside the project.
  const backupRoot = await jailPath(projectDir, projectRelative(projectDir, directory)).catch(
    () => {
      throw new ToolError(
        "native transaction backup directory escapes the project",
        "precondition",
      );
    },
  );
  const plan: RestorePlanEntry[] = [];
  const seen = new Set<string>();
  for (const [index, file] of (files as unknown[]).entries()) {
    const entry = file as Partial<BackupFile> | null;
    const invalid = (reason: string, code: ToolError["code"] = "precondition") =>
      new ToolError(`backup manifest entry ${index} ${reason}`, code);
    if (typeof entry !== "object" || entry === null || typeof entry.path !== "string")
      throw invalid("is malformed");
    // Only paths written by backup() are accepted: normalized, project-relative, and jailed.
    const target = await jailPath(projectDir, entry.path).catch(() => {
      throw invalid("has an unsafe path", "invalid_args");
    });
    if (projectRelative(projectDir, target) !== entry.path)
      throw invalid("has an unsafe path", "invalid_args");
    const saved = await jailPath(backupRoot, entry.path)
      .then((path) => jailPath(projectDir, projectRelative(projectDir, path)))
      .catch(() => {
        throw invalid("has an unsafe path", "invalid_args");
      });
    const label = `${index} (${entry.path})`;
    if (seen.has(entry.path))
      throw new ToolError(`backup manifest entry ${label} duplicates a path`, "precondition");
    seen.add(entry.path);
    const consistent =
      typeof entry.existed === "boolean" &&
      (entry.existed
        ? Number.isSafeInteger(entry.bytes) &&
          (entry.bytes as number) >= 0 &&
          typeof entry.sha256 === "string" &&
          /^[0-9a-f]{64}$/.test(entry.sha256)
        : entry.bytes === null && entry.sha256 === null);
    if (!consistent)
      throw new ToolError(`backup manifest entry ${label} has inconsistent fields`, "precondition");
    const current = await lstat(target).catch(() => null);
    if (current?.isDirectory())
      throw new ToolError(`backup manifest entry ${label} targets a directory`, "precondition");
    let data: Buffer | null = null;
    if (entry.existed) {
      data = await readOptional(saved).catch(() => null);
      if (!data || data.byteLength !== entry.bytes || digest(data) !== entry.sha256)
        throw new ToolError(
          `backup integrity check failed for manifest entry ${label}`,
          "internal",
        );
    }
    plan.push({ path: entry.path, target, data });
  }
  return plan;
}

async function restore(projectDir: string, directory: string, files: unknown): Promise<number> {
  const plan = await preflightRestore(projectDir, directory, files);
  // Stage every replacement from the validated bytes and verify it before the first canonical
  // rename. This makes manifest, path, and backup failures leave canonical files untouched; it
  // does not make multi-file replacement atomic across arbitrary filesystem or process failures.
  const staged = new Map<RestorePlanEntry, string>();
  const createdDirectories: string[] = [];
  let committed = false;
  try {
    for (const entry of plan) {
      if (!entry.data) continue;
      const created = await mkdir(dirname(entry.target), { recursive: true });
      if (created) createdDirectories.push(created);
      const temporary = `${entry.target}.restore-${randomUUID()}`;
      await writeFile(temporary, entry.data, { flag: "wx" }).catch(
        async (error: NodeJS.ErrnoException) => {
          // "wx" never opens an existing file, so only a file this call created is removed.
          if (error.code !== "EEXIST") await rm(temporary, { force: true });
          throw error;
        },
      );
      staged.set(entry, temporary);
      const check = await readFile(temporary);
      if (!check.equals(entry.data))
        throw new ToolError(`restoration staging failed for ${entry.path}`, "internal");
    }
    let restored = 0;
    for (const entry of plan) {
      if (!isOwnedStagingDir(projectDir)) await assertNoExternalKicadLocks(projectDir, "native_edit_rollback");
      const temporary = staged.get(entry);
      if (temporary) {
        await rename(temporary, entry.target);
        staged.delete(entry);
      } else await rm(entry.target, { force: true });
      const restoredData = await readOptional(entry.target);
      if (entry.data ? !restoredData || !restoredData.equals(entry.data) : restoredData !== null)
        throw new ToolError(`restoration integrity check failed for ${entry.path}`, "internal");
      restored++;
    }
    committed = true;
    return restored;
  } finally {
    for (const temporary of staged.values()) await rm(temporary, { force: true });
    // rmdir removes only empty directories, so restored files are never removed with them.
    if (!committed)
      for (const created of createdDirectories.reverse())
        await rmdir(created).catch(() => undefined);
  }
}

async function transactionPaths(
  ctx: ToolContext,
  project: ProjectHandle,
  schematicAffecting: boolean,
  captureReference = false,
): Promise<string[]> {
  const paths = new Set<string>(FILES);
  if (captureReference || (await exists(p(project, ".fabdesk/removed-copper.json"))))
    paths.add(".fabdesk/removed-copper.json");
  if (schematicAffecting) {
    const hierarchy = await inspectSavedHierarchy(ctx, project);
    if (!hierarchy.complete)
      throw new ToolError(
        "cannot safely edit an incomplete saved schematic hierarchy",
        "precondition",
      );
    for (const referenced of hierarchy.referencedFiles) {
      const source = await jailPath(project.dir, referenced);
      paths.add(projectRelative(project.dir, source));
    }
  }
  return [...paths].sort();
}

async function transactionMetadata(directory: string): Promise<TransactionMetadata> {
  const path = await jailPath(directory, "metadata.json");
  const metadata = await readJson<Omit<TransactionMetadata, "files"> & { files?: BackupFile[] }>(
    path,
  ).catch(() => null);
  if (!metadata || typeof metadata !== "object" || typeof metadata.transactionId !== "string")
    throw new ToolError("native transaction backup metadata is missing or invalid", "precondition");
  // A present manifest is validated in full by restore(); it never falls back to the H6 default.
  if (metadata.files !== undefined) return { ...metadata, files: metadata.files };
  // H6 metadata predates manifests. Preserve its three-root-file rollback behavior for existing
  // accepted transactions; every new transaction records and restores its explicit file manifest.
  const files = await Promise.all(
    FILES.map(async (file): Promise<BackupFile> => {
      const saved = await jailPath(directory, file);
      const data = await readFile(saved).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      return {
        path: file,
        existed: data !== null,
        bytes: data?.byteLength ?? null,
        sha256: data ? createHash("sha256").update(data).digest("hex") : null,
      };
    }),
  );
  return { ...metadata, files };
}

const SchematicEdit = mutationInputObject({
  symbols: z
    .array(
      mutationInputObject({
        libId: z.string().min(3),
        reference: z.string().min(1),
        value: z.string(),
        footprint: z.string().optional(),
        position: Point,
        unit: z.number().int().positive().optional(),
        bodyStyle: z.number().int().positive().optional(),
        fields: z.record(z.string(), z.string()).optional(),
      }),
    )
    .max(200)
    .optional(),
  symbolUpdates: z
    .array(
      mutationInputObject({
        reference: z.string().min(1),
        newReference: z.string().min(1).optional(),
        position: Point.optional(),
        value: z.string().optional(),
        footprint: z.string().optional(),
        fields: z.record(z.string(), z.string()).optional(),
      }),
    )
    .max(200)
    .optional(),
  connections: z
    .array(
      mutationInputObject({
        name: z.string().min(1),
        nodes: z.array(mutationInputObject({ reference: z.string(), pin: z.string() })).min(1),
        label: z.enum(["local", "global", "none"]).optional(),
      }).refine((connection) => connection.label !== "none" || connection.nodes.length >= 2, {
        message: "direct wire connections require at least two nodes",
        path: ["nodes"],
      }),
    )
    .max(500)
    .optional(),
  wires: z
    .array(mutationInputObject({ start: Point, end: Point }))
    .max(1000)
    .optional(),
  localLabels: z
    .array(mutationInputObject({ text: z.string(), position: Point }))
    .max(500)
    .optional(),
  globalLabels: z
    .array(mutationInputObject({ text: z.string(), position: Point }))
    .max(500)
    .optional(),
  junctions: z.array(Point).max(1000).optional(),
  noConnects: z.array(Point).max(1000).optional(),
  texts: z
    .array(mutationInputObject({ text: z.string(), position: Point }))
    .max(200)
    .optional(),
  deleteItemIds: z.array(z.string()).max(1000).optional(),
});

const FootprintEdit = mutationInputObject({
  reference: z.string().min(1),
  position: Point.optional(),
  rotation: z.number().finite().optional(),
  flip: z.boolean().optional(),
  lock: z.boolean().optional(),
});

const Polygon = mutationInputObject({
  points: z.array(Point).min(3).max(5000),
  holes: z.array(z.array(Point).min(3).max(5000)).max(100).optional(),
});
const Layer = z
  .union([z.number().int(), z.string().min(3)])
  .describe(
    "KiCad layer (F.Cu, B.Cu, Edge.Cuts) or ID",
  );

const LAYERS: Record<string, number> = {
  "F.Cu": 3,
  "B.Cu": 34,
  "B.Adhes": 35,
  "F.Adhes": 36,
  "B.Paste": 37,
  "F.Paste": 38,
  "B.SilkS": 39,
  "F.SilkS": 40,
  "B.Mask": 41,
  "F.Mask": 42,
  "User.Drawings": 43,
  "User.Comments": 44,
  "Eco1.User": 45,
  "Eco2.User": 46,
  "Edge.Cuts": 47,
  Margin: 48,
  "B.CrtYd": 49,
  "F.CrtYd": 50,
  "B.Fab": 51,
  "F.Fab": 52,
};

export function layerId(layer: string | number): number {
  if (typeof layer === "number") return layer;
  const inner = /^In([1-9]|[12]\d|30)\.Cu$/.exec(layer);
  if (inner) return 3 + Number(inner[1]);
  const value = LAYERS[layer];
  if (value === undefined) throw new ToolError(`unknown KiCad PCB layer ${layer}`, "invalid_args");
  return value;
}
export const PcbGeometry = mutationInputObject({
  tracks: z
    .array(
      mutationInputObject({
        start: CopperEndpoint,
        end: CopperEndpoint,
        width: z.number().positive(),
        layer: Layer,
        net: z.string().min(1).optional(),
      }),
    )
    .max(5000)
    .optional(),
  vias: z
    .array(
      mutationInputObject({
        position: Point,
        diameter: z.number().positive(),
        drill: z.number().positive(),
        layers: z.array(Layer).min(2),
        net: z.string().min(1).optional(),
      }),
    )
    .max(2000)
    .optional(),
  zones: z
    .array(
      Polygon.extend({
        layers: z.array(Layer).min(1),
        net: z.string().min(1).optional(),
        name: z.string().optional(),
        clearance: z.number().nonnegative().optional(),
        minThickness: z.number().positive().optional(),
        priority: z.number().int().optional(),
      }),
    )
    .max(200)
    .optional(),
  keepouts: z
    .array(
      Polygon.extend({
        layers: z.array(Layer).min(1),
        name: z.string().optional(),
        copper: z.boolean().optional(),
        vias: z.boolean().optional(),
        tracks: z.boolean().optional(),
        pads: z.boolean().optional(),
        footprints: z.boolean().optional(),
      }),
    )
    .max(200)
    .optional(),
  mountingHoleKeepouts: z
    .array(
      mutationInputObject({
        reference: z.string().min(1).describe("Mounting-hole footprint reference, e.g. H1"),
        clearance: z
          .number()
          .nonnegative()
          .describe("Millimetres of keepout beyond the outermost edge of the footprint's own pads"),
        layers: z
          .array(Layer)
          .min(1)
          .optional()
          .describe("Defaults to the copper layers of the footprint's pads (F.Cu and B.Cu when unknown)"),
        name: z.string().optional(),
        tracks: z.boolean().default(true),
        vias: z.boolean().default(true),
        copper: z
          .boolean()
          .default(true)
          .describe("Block copper pours; set false for a plated hole that must join a pour"),
        segments: z.number().int().min(8).max(128).default(32),
      }),
    )
    .max(100)
    .optional()
    .describe(
      "Preset keepout for a mounting hole: a circle around the footprint (its own pads plus clearance) blocking tracks, vias and copper pours, but never its own pads or footprint, so the hole's NPTH pad does not violate its own keepout",
    ),
  texts: z
    .array(
      mutationInputObject({
        text: z
          .string()
          .describe(
            "Board note text. A newline character (or the two characters \\n) starts a new line",
          ),
        position: Point,
        layer: Layer,
        size: z.union([Point, z.number().positive()]).optional(),
        thickness: z.number().positive().optional(),
        angle: z.number().finite().optional(),
        knockout: z.boolean().optional(),
        align: z
          .enum(["left", "center", "right"])
          .optional()
          .describe(
            "Horizontal justification: position is the left end, centre (default) or right end of each line; lines are stacked vertically centred on position",
          ),
      }),
    )
    .max(1000)
    .optional(),
  graphics: z
    .array(
      mutationInputObject({
        kind: z.enum(["segment", "rectangle", "arc", "circle", "polygon"]),
        layer: Layer,
        start: Point.optional(),
        end: Point.optional(),
        mid: Point.optional(),
        center: Point.optional(),
        radiusPoint: Point.optional(),
        points: z.array(Point).min(3).max(5000).optional(),
        holes: z.array(z.array(Point).min(3).max(5000)).max(100).optional(),
        strokeWidth: z.number().nonnegative().optional(),
        filled: z.boolean().optional(),
      }),
    )
    .max(2000)
    .optional(),
  deleteItemIds: z.array(z.string().min(1)).max(5000).optional(),
});

type GeometryInput = z.infer<typeof PcbGeometry>;
type TextInput = NonNullable<GeometryInput["texts"]>[number];
type KeepoutInput = NonNullable<GeometryInput["keepouts"]>[number];
type HoleKeepoutInput = NonNullable<GeometryInput["mountingHoleKeepouts"]>[number];
type Box = { minX: number; minY: number; maxX: number; maxY: number };

/** Agents often send the two characters `\n` meaning a line break; KiCad wants a real newline. */
export function normalizeNoteText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\\n/g, "\n");
}

/** KiCad stroke font interline pitch, as a multiple of the glyph height. */
const INTERLINE_PITCH = 1.62;
/** Generous average stroke-font advance, as a multiple of the glyph width. */
const CHAR_ADVANCE = 0.9;

/**
 * Estimated extent of a board note in millimetres, from KiCad's stroke-font proportions: `align` picks
 * which end of each line sits on `position`, lines are centred vertically on it, and the box is
 * rotated by `angle` (degrees, counter-clockwise as KiCad shows it). An estimate, not KiCad's metric.
 */
export function estimateNoteBox(note: Pick<TextInput, "text" | "position" | "size" | "thickness" | "angle" | "align">): Box {
  const lines = note.text.split("\n");
  const size = typeof note.size === "number" ? { x: note.size, y: note.size } : note.size ?? { x: 1, y: 1 };
  const stroke = note.thickness ?? Math.min(size.x, size.y) * 0.15;
  const width = Math.max(...lines.map((line) => line.length)) * size.x * CHAR_ADVANCE + stroke;
  const height = size.y + (lines.length - 1) * size.y * INTERLINE_PITCH + stroke;
  const left = note.align === "left" ? -stroke / 2 : note.align === "right" ? -width + stroke / 2 : -width / 2;
  const theta = ((note.angle ?? 0) * Math.PI) / 180;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  const corners = [
    [left, -height / 2],
    [left + width, -height / 2],
    [left, height / 2],
    [left + width, height / 2],
  ].map(([x = 0, y = 0]) => ({
    // KiCad's Y axis points down, so a counter-clockwise rotation on screen is this one.
    x: note.position.x + x * cos + y * sin,
    y: note.position.y - x * sin + y * cos,
  }));
  return {
    minX: Math.min(...corners.map((c) => c.x)),
    minY: Math.min(...corners.map((c) => c.y)),
    maxX: Math.max(...corners.map((c) => c.x)),
    maxY: Math.max(...corners.map((c) => c.y)),
  };
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;

/** One warning per note whose estimated box leaves the board outline's bounding box. */
async function noteBoundsWarnings(
  ctx: ToolContext,
  project: ProjectHandle,
  texts: TextInput[],
): Promise<string[]> {
  if (!texts.length) return [];
  const rows = await ctx.services.design.query(project.dir, "outline").catch(() => []);
  const row = rows[0];
  if (!row) return ["Board notes were not bounds-checked: the board has no Edge.Cuts outline."];
  const outline = {
    minX: Number(row["minX"]),
    minY: Number(row["minY"]),
    maxX: Number(row["maxX"]),
    maxY: Number(row["maxY"]),
  };
  if (![outline.minX, outline.minY, outline.maxX, outline.maxY].every(Number.isFinite)) return [];
  return notesOutside(texts, outline);
}

/** The same check against an outline replaced in this transaction. */
function noteWarningsAgainst(texts: TextInput[], points: Array<{ x: number; y: number }>): string[] {
  if (!texts.length) return [];
  return notesOutside(texts, {
    minX: Math.min(...points.map((point) => point.x)),
    minY: Math.min(...points.map((point) => point.y)),
    maxX: Math.max(...points.map((point) => point.x)),
    maxY: Math.max(...points.map((point) => point.y)),
  });
}

function notesOutside(texts: TextInput[], outline: Box): string[] {
  const warnings: string[] = [];
  texts.forEach((note, index) => {
    const box = estimateNoteBox(note);
    const outside =
      box.minX < outline.minX || box.minY < outline.minY || box.maxX > outline.maxX || box.maxY > outline.maxY;
    if (!outside) return;
    const label = JSON.stringify(note.text.length > 24 ? `${note.text.slice(0, 24)}…` : note.text);
    warnings.push(
      `Board note ${index + 1} ${label} extends outside the board outline: estimated box ` +
        `(${round3(box.minX)}, ${round3(box.minY)})–(${round3(box.maxX)}, ${round3(box.maxY)}) mm vs outline ` +
        `(${round3(outline.minX)}, ${round3(outline.minY)})–(${round3(outline.maxX)}, ${round3(outline.maxY)}) mm; ` +
        "move it, shrink it, change align, or break it into lines.",
    );
  });
  return warnings;
}

/**
 * A mounting-hole keepout as a plain keepout polygon: a circle about the footprint origin that covers its
 * own pads plus `clearance` (the polygon circumscribes the circle), blocking tracks, vias and pours. Pads
 * and footprints are never kept out, so the hole's own NPTH pad cannot violate it.
 */
export function mountingHoleKeepout(
  hole: HoleKeepoutInput,
  footprint: { x: number; y: number },
  pads: Array<{ x: number; y: number; width: number; height: number; layerNames?: string[] }>,
): KeepoutInput {
  if (!pads.length)
    throw new ToolError(
      `mounting hole ${hole.reference} has no pads to size its keepout from; give an explicit keepout polygon`,
      "invalid_args",
    );
  const reach = Math.max(
    ...pads.map((pad) => Math.hypot(pad.x - footprint.x, pad.y - footprint.y) + Math.hypot(pad.width, pad.height) / 2),
  );
  const radius = (reach + hole.clearance) / Math.cos(Math.PI / hole.segments);
  const points = Array.from({ length: hole.segments }, (_, index) => {
    const theta = (2 * Math.PI * index) / hole.segments;
    return {
      x: Math.round((footprint.x + radius * Math.cos(theta)) * 1e6) / 1e6,
      y: Math.round((footprint.y + radius * Math.sin(theta)) * 1e6) / 1e6,
    };
  });
  const padLayers = [...new Set(pads.flatMap((pad) => pad.layerNames ?? []))].filter((name) => name.endsWith(".Cu"));
  return {
    points,
    layers: hole.layers ?? (padLayers.length ? padLayers : ["F.Cu", "B.Cu"]),
    name: hole.name ?? `${hole.reference} mounting-hole keepout`,
    tracks: hole.tracks,
    vias: hole.vias,
    copper: hole.copper,
    pads: false,
    footprints: false,
  };
}

async function resolveMountingHoleKeepouts(
  ctx: ToolContext,
  project: ProjectHandle,
  holes: HoleKeepoutInput[],
): Promise<KeepoutInput[]> {
  if (!holes.length) return [];
  const [components, pads] = await Promise.all([
    ctx.services.design.query(project.dir, "components"),
    ctx.services.design.query(project.dir, "pads"),
  ]);
  return holes.map((hole) => {
    const footprint = components.find((row) => String(row["ref"]) === hole.reference);
    if (!footprint) throw new ToolError(`unknown PCB footprint ${hole.reference}`, "invalid_args");
    const own = pads
      .filter((row) => String(row["component"]) === hole.reference)
      .map((row) => ({
        x: Number(row["x"]),
        y: Number(row["y"]),
        width: Number(row["width"] ?? 0),
        height: Number(row["height"] ?? 0),
        ...(Array.isArray(row["layerNames"]) ? { layerNames: (row["layerNames"] as unknown[]).map(String) } : {}),
      }));
    return mountingHoleKeepout(hole, { x: Number(footprint["x"]), y: Number(footprint["y"]) }, own);
  });
}

const NativeEditInput = {
    locksApproved: z.string().trim().min(1).optional(),
    mode: z.enum(["preview", "apply"]).default("preview"),
    expectedSchematicRevision: z.string().length(64).nullable().optional(),
    expectedPcbRevision: z.string().length(64).nullable().optional(),
    schematic: SchematicEdit.optional(),
    outline: mutationInputObject({
      points: z.array(Point).min(3).max(100),
      replace: z.boolean().default(false),
    }).optional(),
    footprints: z.array(FootprintEdit).max(500).optional(),
    geometry: PcbGeometry.optional(),
    removeCopperNets: z.array(z.string().min(1)).max(500).optional(),
  };
export const applyNativeEdit: ToolHandler<typeof NativeEditInput> = async (
    {
      mode,
      expectedSchematicRevision,
      expectedPcbRevision,
      schematic,
      outline,
      footprints,
      geometry: geometryInput,
      locksApproved,
      removeCopperNets,
    },
    ctx,
  ) => {
    const project = ctx.requireProject();
    const before = await boundRevisions(ctx, project);
    if (expectedSchematicRevision !== undefined && before.schematic !== expectedSchematicRevision)
      throw new ToolError(
        `stale schematic revision: expected ${expectedSchematicRevision}, actual ${before.schematic}`,
        "precondition",
      );
    if (expectedPcbRevision !== undefined && before.pcb !== expectedPcbRevision)
      throw new ToolError(
        `stale PCB revision: expected ${expectedPcbRevision}, actual ${before.pcb}`,
        "precondition",
      );
    const holes = geometryInput?.mountingHoleKeepouts ?? [];
    const moved = holes.filter((hole) => footprints?.some((edit) => edit.reference === hole.reference));
    if (moved.length)
      throw new ToolError(
        `mounting-hole keepouts for ${moved.map((hole) => hole.reference).join(", ")} cannot be combined with moving the same footprint; place it first, then add the keepout`,
        "invalid_args",
      );
    const holeKeepouts = await resolveMountingHoleKeepouts(ctx, project, holes);
    let geometry: Omit<GeometryInput, "mountingHoleKeepouts"> | undefined;
    if (geometryInput) {
      const { mountingHoleKeepouts: _presets, ...rest } = geometryInput;
      geometry = {
        ...rest,
        ...(rest.keepouts || holeKeepouts.length ? { keepouts: [...(rest.keepouts ?? []), ...holeKeepouts] } : {}),
        ...(rest.texts ? { texts: rest.texts.map((note) => ({ ...note, text: normalizeNoteText(note.text) })) } : {}),
      };
    }
    const warnings = outline
      ? noteWarningsAgainst(geometry?.texts ?? [], outline.points)
      : await noteBoundsWarnings(ctx, project, geometry?.texts ?? []);
    const warningText = warnings.length ? `\n${warnings.map((line) => `Warning: ${line}`).join("\n")}` : "";
    const plan = {
      schematic: schematic ? "edit native schematic" : null,
      outline: outline ? `${outline.points.length}-segment outline` : null,
      footprints: footprints?.map((edit) => edit.reference) ?? [],
      geometry: geometry
        ? {
            tracks: geometry.tracks?.length ?? 0,
            vias: geometry.vias?.length ?? 0,
            zones: geometry.zones?.length ?? 0,
            keepouts: geometry.keepouts?.length ?? 0,
            texts: geometry.texts?.length ?? 0,
            graphics: geometry.graphics?.length ?? 0,
            deleteItemIds: geometry.deleteItemIds ?? [],
            ...(holeKeepouts.length ? { mountingHoleKeepouts: holeKeepouts } : {}),
          }
        : null,
      removeCopperNets: removeCopperNets ?? [],
    };
    if (mode === "preview") {
      // Validate KiCad layer names in preview mode so callers get honest feedback before apply.
      const validLayer = (layer: string | number) =>
        typeof layer === "number"
          ? Number.isInteger(layer) && layer >= 0
          : /^(?:F|B|In\d+)\.Cu$|^(?:F|B)\.(?:SilkS|Silkscreen|Paste|Mask|CrtYd|Courtyard|Fab|Adhes|Adhesive)$|^Edge\.Cuts$|^Margin$|^(?:Dwgs|Cmts|Eco1|Eco2)\.User$|^User\.(?:Drawings|Comments|Eco1|Eco2|[1-9])$/.test(
              layer,
            );
      const invalidLayers: string[] = [];
      for (const tr of geometry?.tracks ?? []) if (!validLayer(tr.layer)) invalidLayers.push(`track.layer="${tr.layer}"`);
      for (const z of geometry?.zones ?? []) for (const l of z.layers) if (!validLayer(l)) invalidLayers.push(`zone.layer="${l}"`);
      for (const k of geometry?.keepouts ?? []) for (const l of k.layers) if (!validLayer(l)) invalidLayers.push(`keepout.layer="${l}"`);
      for (const t of geometry?.texts ?? []) if (!validLayer(t.layer)) invalidLayers.push(`text.layer="${t.layer}"`);
      for (const g of geometry?.graphics ?? []) if (!validLayer(g.layer)) invalidLayers.push(`graphic.layer="${g.layer}"`);
      if (invalidLayers.length)
        throw new ToolError(`invalid KiCad layer name(s): ${invalidLayers.slice(0, 8).join(", ")}`, "invalid_args");
      return ok(
        `Native edit is structurally valid; canonical files were not changed. ERC, DRC, connectivity, and presentation were not evaluated.${warningText}`,
        {
          status: "preview",
          before,
          after: before,
          plan,
          ...(warnings.length ? { warnings } : {}),
          validation: { structural: true, layersChecked: true, designChecksRun: false },
        },
      );
    }

    const copperBefore =
      geometry?.deleteItemIds?.length || removeCopperNets?.length
        ? await readCopper(project.dir)
        : null;
    const transactionId = `native-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const root = p(project, ".fabdesk/native-revisions");
    const directory = join(root, transactionId);
    const files = await backup(
      project.dir,
      directory,
      await transactionPaths(ctx, project, schematic !== undefined, copperBefore !== null),
    );
    await writeJson(join(directory, "metadata.json"), {
      transactionId,
      createdAt: new Date().toISOString(),
      before,
      plan,
      files,
    } satisfies TransactionMetadata);
    const changes: Record<string, unknown> = {};
    try {
      if (schematic)
        changes["schematic"] = await ctx.services.design.schematicEdit(project.dir, {
          ...(schematic as NativeSchematicEdit),
          save: true,
        });
      if (outline)
        changes["outline"] = await ctx.services.design.defineBoardOutline(
          project.dir,
          outline.points,
          outline.replace,
          expectedPcbRevision ? { expectedSourceSha256: expectedPcbRevision } : {},
        );
      if (footprints?.length) {
        const placed = await ctx.services.design.placeFootprints(
          project.dir,
          footprints as PcbFootprintEdit[],
        );
        if (placed.missing.length)
          throw new ToolError(`unknown footprints: ${placed.missing.join(", ")}`, "invalid_args");
        changes["footprints"] = placed;
      }
      // Resolve endpoints before removing any existing copper.
      let resolvedGeometry: PcbGeometryEdit | undefined;
      if (geometry) {
        const pads = geometry.tracks?.some(
          (track) => "reference" in track.start || "reference" in track.end,
        )
          ? await ctx.services.design.query(project.dir, "pads")
          : [];
        const resolveTrack = (track: NonNullable<typeof geometry.tracks>[number]) => {
          const layer = layerId(track.layer);
          let net = track.net;
          const position = (endpoint: z.infer<typeof CopperEndpoint>) => {
            if (!("reference" in endpoint)) return endpoint;
            const name = endpoint.reference + "." + endpoint.pad;
            const matches = pads.filter(row =>
              row["component"] === endpoint.reference && String(row["number"]) === endpoint.pad);
            if (matches.length !== 1)
              throw new ToolError(`${name}: ${matches.length} matching pads. Use an exact point for a duplicated pad number.`, "invalid_args");
            const pad = matches[0]!;
            const assigned = pad["net"];
            if (typeof assigned === "string") {
              if (!assigned || (net && assigned !== net))
                throw new ToolError(`${name}: pad net ${assigned || "(unassigned)"} conflicts with track ${net ?? "(unspecified)"}.`, "invalid_args");
              net = assigned;
            }
            const layers = pad["layers"];
            if (Array.isArray(layers) && layers.length && layers.every(Number.isInteger) && !layers.includes(layer))
              throw new ToolError(`${name}: no pad copper on ${track.layer}.`, "invalid_args");
            const x = pad["x"], y = pad["y"];
            if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y))
              throw new ToolError(`${name}: missing pad coordinates.`, "invalid_args");
            return { x, y };
          };
          const start = position(track.start), end = position(track.end);
          if (Math.round(start.x * 1e6) === Math.round(end.x * 1e6) && Math.round(start.y * 1e6) === Math.round(end.y * 1e6))
            throw new ToolError(`Zero-length track on ${net ?? track.layer} at (${start.x}, ${start.y}).`, "invalid_args");
          return { ...track, start, end, layer, ...(net ? { net } : {}) };
        };
        resolvedGeometry = {
          ...geometry,
          ...(locksApproved ? { locksApproved } : {}),
          ...(geometry.tracks ? { tracks: geometry.tracks.map(resolveTrack) } : {}),
          ...(geometry.vias
            ? { vias: geometry.vias.map((via) => ({ ...via, layers: via.layers.map(layerId) })) }
            : {}),
          ...(geometry.zones
            ? {
                zones: geometry.zones.map((zone) => ({
                  ...zone,
                  layers: zone.layers.map(layerId),
                })),
              }
            : {}),
          ...(geometry.keepouts
            ? {
                keepouts: geometry.keepouts.map((keepout) => ({
                  ...keepout,
                  layers: keepout.layers.map(layerId),
                })),
              }
            : {}),
          ...(geometry.texts
            ? {
                texts: geometry.texts.map((item) => ({
                  ...item,
                  layer: layerId(item.layer),
                  ...(item.size !== undefined
                    ? { size: typeof item.size === "number" ? { x: item.size, y: item.size } : item.size }
                    : {}),
                })),
              }
            : {}),
          ...(geometry.graphics
            ? {
                graphics: geometry.graphics.map((item) => ({
                  ...item,
                  layer: layerId(item.layer),
                })),
              }
            : {}),
        } as PcbGeometryEdit;
      }
      if (removeCopperNets?.length) {
        // A single preflight must cover both selectors before either can delete copper.
        if (resolvedGeometry?.deleteItemIds?.length) resolvedGeometry.removeNets = removeCopperNets;
        else changes["removedCopper"] = await ctx.services.design.unroute(project.dir, removeCopperNets, locksApproved);
      }
      if (resolvedGeometry)
        changes["geometry"] = await ctx.services.design.editBoardGeometry(project.dir, resolvedGeometry);
      const removedCopperFacts = copperBefore
        ? await recordRemoval(project.dir, copperBefore, await readCopper(project.dir))
        : null;
      const after = await boundRevisions(ctx, project);
      await writeJson(join(root, "last-accepted.json"), { transactionId, before, after });
      return ok(
        `Atomic native edit ${transactionId} accepted (structural validation passed).${removedCopperFacts ? `\n${copperChangeText(removedCopperFacts)}` : ""}${warningText}`,
        {
          ...(removedCopperFacts ? { removedCopperFacts } : {}),
          status: "accepted",
          transactionId,
          before,
          after,
          plan,
          changes,
          ...(warnings.length ? { warnings } : {}),
          validation: { structural: true, designChecksRun: false },
        },
      );
    } catch (error) {
      // Conflict refusal preserves external saved bytes and unsaved live edits. Rollback must
      // not overwrite the former or release the latter.
      if (error instanceof NativeRevisionConflict) {
        throw new NativeRevisionConflict(
          `native edit ${transactionId} refused; session and current files preserved; ` +
            `completed operations: ${Object.keys(changes).join(", ") || "none"}; ` +
            `earlier operations may remain applied; pre-edit backup: .fabdesk/native-revisions/${transactionId}/metadata.json; ` +
            `save live work before explicit recovery: ${error.message}`,
        );
      }
      // A lock refusal precedes the native commit. Preserve any open session and
      // avoid rewriting unchanged files when this was the first operation.
      if (error instanceof ToolError && error.data?.["lockedItems"] && !Object.keys(changes).length) throw error;
      if (!isOwnedStagingDir(project.dir)) await ctx.services.design.release(project.dir).catch(() => undefined);
      const restoredFiles = await restore(project.dir, directory, files);
      throw new ToolError(
        `native edit ${transactionId} rejected; canonical files restored: ${error instanceof Error ? error.message : String(error)} (${restoredFiles} file(s))`,
        error instanceof ToolError ? error.code : "internal",
        error instanceof ToolError ? error.data : undefined,
      );
    }
  };

export const native_edit_transaction = defineTool({
  name: "native_edit_transaction",
  toolset: "circuit",
  title: "Preview or apply an atomic native edit",
  description:
    "Preview or atomically apply explicit native KiCad schematic, footprint, outline, copper, zone, keepout, text, and graphic changes. Revision mismatches reject the transaction; ordinary failures restore the prior files. Saved-revision or unsaved-work conflicts preserve the live session and may leave earlier operations applied; the error identifies the backup record.",
  inputSchema: NativeEditInput,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
    idempotentHint: false,
  },
  handler: applyNativeEdit,
});

export const native_edit_rollback = defineTool({
  name: "native_edit_rollback",
  toolset: "circuit",
  title: "Rollback the last accepted native edit",
  description:
    "Restore the exact native KiCad files saved before an accepted native_edit_transaction. The current revisions must still match that transaction's after revisions, preventing rollback over newer work.",
  inputSchema: { transactionId: z.string().optional() },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
    idempotentHint: true,
  },
  handler: async ({ transactionId }, ctx) => {
    const project = ctx.requireProject();
    const root = p(project, ".fabdesk/native-revisions");
    const accepted = await readJson<{
      transactionId: string;
      before: Awaited<ReturnType<typeof revisions>>;
      after: Awaited<ReturnType<typeof revisions>>;
    }>(join(root, "last-accepted.json")).catch(() => null);
    if (!accepted)
      throw new ToolError("no accepted native edit is available to roll back", "precondition");
    if (transactionId && transactionId !== accepted.transactionId)
      throw new ToolError(
        `last accepted transaction is ${accepted.transactionId}, not ${transactionId}`,
        "precondition",
      );
    const current = await boundRevisions(ctx, project);
    if (JSON.stringify(current) !== JSON.stringify(accepted.after))
      throw new ToolError(
        "native files changed after the accepted transaction; refusing stale rollback",
        "precondition",
      );
    const directory = await jailPath(root, accepted.transactionId)
      .then((path) => jailPath(project.dir, projectRelative(project.dir, path)))
      .catch(() => {
        throw new ToolError("native transaction backup directory is invalid", "precondition");
      });
    const metadata = await transactionMetadata(directory);
    if (metadata.transactionId !== accepted.transactionId)
      throw new ToolError("native transaction backup identity mismatch", "precondition");
    await preflightRestore(project.dir, directory, metadata.files);
    if (!ctx.services.design.withSavedFilesRecovery)
      throw new ToolError(
        "native saved-file recovery is unavailable in this runtime",
        "unavailable",
      );
    const restoredFiles = await ctx.services.design.withSavedFilesRecovery(
      project.dir,
      async () => {
        const immediatelyBefore = await boundRevisions(ctx, project);
        if (JSON.stringify(immediatelyBefore) !== JSON.stringify(accepted.after))
          throw new ToolError(
            "native files changed before rollback; refusing stale rollback",
            "precondition",
          );
        return restore(project.dir, directory, metadata.files);
      },
    );
    return ok(`Rolled back ${accepted.transactionId}.`, {
      status: "rolled-back",
      transactionId: accepted.transactionId,
      restoredFiles,
      before: current,
      after: await boundRevisions(ctx, project),
    });
  },
});

export const pcb_edit_copper = defineTool({
  name: "pcb_edit_copper",
  toolset: "circuit",
  title: "Atomically edit PCB copper",
  description:
    "Atomically validate and apply native tracks, vias, copper deletion by inspected ID, or removal of named routed nets in one recoverable transaction. The normal mode=apply path validates before saving and restores prior files if rejected; use mode=preview only when a non-mutating forecast is specifically needed. For reroutes, write a project-local JSON candidate and pass candidateFile with removeNets so old copper is replaced in one recoverable transaction. Applying named-net removal without replacement requires an explicit commitRemovalOnly acknowledgement. Track endpoints accept exact millimetre points or semantic {reference,pad} endpoints resolved from the saved board. Rejects stale PCB revisions. To re-route what an edit or a measurement opened, use board_route last-mile actions or hand-route a board copy with project_read_file/project_write_file and prove it with board_edit stack.copper_source before adoption.",
  inputSchema: {
    mode: z.enum(["preview", "apply"]).default("apply"),
    expectedPcbRevision: z.string().length(64).optional(),
    checkDrc: z
      .boolean()
      .default(false)
      .describe(
        "After applying, run a saved-board PCB-only DRC at the project's own rule severities (owner-excluded items dropped) and report errors, warnings and unconnected items separately. Findings do not undo the saved edit or mark the tool call as failed.",
      ),
    tracks: PcbGeometry.shape.tracks,
    vias: PcbGeometry.shape.vias,
    candidateFile: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Project-relative JSON file containing {tracks:[...], vias:[...]}; keeps large generated routes durable and out of the tool-call payload",
      ),
    deleteItemIds: PcbGeometry.shape.deleteItemIds,
    removeNets: z.array(z.string().min(1)).max(500).optional(),
    commitRemovalOnly: z
      .boolean()
      .default(false)
      .describe(
        "Explicitly acknowledge that named-net copper removal should persist without replacement geometry",
      ),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
    idempotentHint: false,
  },
  handler: async (
    {
      mode,
      checkDrc,
      expectedPcbRevision,
      tracks,
      vias,
      candidateFile,
      deleteItemIds,
      removeNets,
      commitRemovalOnly,
    },
    ctx,
  ) => {
    if (checkDrc && mode === "preview") throw new ToolError("checkDrc requires mode=apply", "invalid_args");
    if (candidateFile && (tracks?.length || vias?.length))
      throw new ToolError(
        "candidateFile cannot be combined with inline tracks or vias",
        "invalid_args",
      );
    let candidate: {
      tracks?: z.infer<typeof PcbGeometry>["tracks"];
      vias?: z.infer<typeof PcbGeometry>["vias"];
    } = {};
    if (candidateFile) {
      const project = ctx.requireProject();
      const path = await jailPath(project.dir, candidateFile);
      const metadata = await stat(path).catch(() => null);
      if (!metadata?.isFile())
        throw new ToolError(`copper candidate not found: ${candidateFile}`, "not_found");
      if (metadata.size > 5_000_000)
        throw new ToolError(`copper candidate exceeds 5 MB: ${candidateFile}`, "invalid_args");
      let raw: unknown;
      try {
        raw = JSON.parse(await readFile(path, "utf8"));
      } catch (error) {
        throw new ToolError(
          `copper candidate is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
          "invalid_args",
        );
      }
      const parsed = PcbGeometry.pick({ tracks: true, vias: true }).strict().safeParse(raw);
      if (!parsed.success)
        throw new ToolError(
          `invalid copper candidate: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
          "invalid_args",
        );
      candidate = parsed.data;
    }
    const replacementTracks = candidate.tracks ?? tracks;
    const replacementVias = candidate.vias ?? vias;
    const replacementCount = (replacementTracks?.length ?? 0) + (replacementVias?.length ?? 0);
    if (
      mode === "apply" &&
      (removeNets?.length ?? 0) > 0 &&
      replacementCount === 0 &&
      !commitRemovalOnly
    )
      throw new ToolError(
        "named-net copper removal has no replacement; supply candidateFile or inline replacement geometry for an atomic reroute, or set commitRemovalOnly=true to explicitly persist removal alone",
        "precondition",
      );
    const result = await native_edit_transaction.handler(
      {
        mode,
        ...(expectedPcbRevision ? { expectedPcbRevision } : {}),
        ...(replacementTracks || replacementVias || deleteItemIds
          ? {
              geometry: {
                ...(replacementTracks ? { tracks: replacementTracks } : {}),
                ...(replacementVias ? { vias: replacementVias } : {}),
                ...(deleteItemIds ? { deleteItemIds } : {}),
              },
            }
          : {}),
        ...(removeNets ? { removeCopperNets: removeNets } : {}),
      },
      ctx,
    );
    if (checkDrc && !result.isError) {
      const project = ctx.requireProject();
      const cli = await requireKicad(ctx);
      const board = p(project, PROJECT_FILES.boardPcb);
      const revision = await sha(board);
      const temporary = await jailPath(project.dir, `.fabdesk/native-checks/${randomUUID()}.json`);
      await mkdir(dirname(temporary), { recursive: true });
      try {
        const report = await runLiveDrc(ctx, cli, { board, outFile: temporary, refill: true, parity: false, signal: ctx.signal });
        if (await sha(board) !== revision) throw new ToolError("Saved PCB changed during the post-edit DRC; inspect the current board before checking again", "precondition");
        const { raw: _raw, ...facts } = report;
        const receipt = { ...facts, pcbRevision: { sha256: revision }, schematicParityChecked: false };
        const path = await jailPath(project.dir, "reports/copper-drc.json"); await writeJson(path, receipt);
        return {
          ...result,
          text: `${result.text}\nSaved-board PCB-only DRC: ${report.counts.errors} errors, ${report.counts.warnings} warnings, ${report.counts.unconnected} opens. Report: reports/copper-drc.json`,
          json: {
            ...(result.json as Record<string, unknown>),
            ...(candidateFile ? { candidateFile } : {}),
            ...(result.json && typeof result.json === "object" && "validation" in result.json
              ? { validation: { structural: true, designChecksRun: true, schematicParity: false } }
              : {}),
            drc: { severity: "project", counts: report.counts, pcbRevision: receipt.pcbRevision, schematicParityChecked: false, path },
          },
          isError: false,
        };
      } finally { await rm(temporary, { force: true }); }
    }
    if (candidateFile && result.json && typeof result.json === "object")
      return { ...result, json: { ...(result.json as Record<string, unknown>), candidateFile } };
    return result;
  },
});

export const pcb_edit_graphics = defineTool({
  name: "pcb_edit_graphics",
  toolset: "circuit",
  title: "Atomically edit PCB outline and graphics",
  description:
    "Atomically validate and apply a native board outline, zones, keepouts, text, graphics, or deletion by inspected ID in one recoverable transaction. The normal mode=apply path validates before saving and restores prior files if rejected; use mode=preview only when a non-mutating forecast is specifically needed. Uses millimetres and rejects stale PCB revisions. For a mounting hole use mountingHoleKeepouts ({reference, clearance}): a circular keepout around the footprint that blocks tracks, vias and pours but never its own pads or footprint, so the hole's NPTH pad does not violate it (a hand-drawn keepout with pads or footprints set would). Board notes (texts): align left|center|right picks which end of each line sits on position (default center); a newline (or the characters \\n) starts a new line, stacked vertically centred on position; a note whose estimated box leaves the board outline's bounding box is applied with a warning.",
  inputSchema: {
    mode: z.enum(["preview", "apply"]).default("apply"),
    expectedPcbRevision: z.string().length(64).optional(),
    outline: mutationInputObject({
      points: z.array(Point).min(3).max(100),
      replace: z.boolean().default(false),
    }).optional(),
    zones: PcbGeometry.shape.zones,
    keepouts: PcbGeometry.shape.keepouts,
    mountingHoleKeepouts: PcbGeometry.shape.mountingHoleKeepouts,
    texts: PcbGeometry.shape.texts,
    graphics: PcbGeometry.shape.graphics,
    deleteItemIds: PcbGeometry.shape.deleteItemIds,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
    idempotentHint: false,
  },
  handler: (
    {
      mode,
      expectedPcbRevision,
      outline,
      zones,
      keepouts,
      mountingHoleKeepouts,
      texts,
      graphics,
      deleteItemIds,
    },
    ctx,
  ) =>
    native_edit_transaction.handler(
      {
        mode,
        ...(expectedPcbRevision ? { expectedPcbRevision } : {}),
        ...(outline ? { outline } : {}),
        ...(zones || keepouts || mountingHoleKeepouts || texts || graphics || deleteItemIds
          ? {
              geometry: {
                ...(zones ? { zones } : {}),
                ...(keepouts ? { keepouts } : {}),
                ...(mountingHoleKeepouts ? { mountingHoleKeepouts } : {}),
                ...(texts ? { texts } : {}),
                ...(graphics ? { graphics } : {}),
                ...(deleteItemIds ? { deleteItemIds } : {}),
              },
            }
          : {}),
      },
      ctx,
    ),
});

export const nativeEditTools = [
  native_edit_transaction,
  native_edit_rollback,
  pcb_edit_copper,
  pcb_edit_graphics,
];
