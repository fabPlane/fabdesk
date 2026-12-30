/**
 * 3-axis milling types. Units are millimetres, minutes, and spindle rpm unless noted.
 * G-code this package writes is for operator review — never streamed to a machine.
 */
import { z } from "zod/v4";

export const CAM_SCHEMA = 1 as const;
export const CAM_SAFETY_BANNER =
  "VERIFY THIS PROGRAM ON THE MACHINE BEFORE RUNNING. fabPlane does not stream G-code to a controller.";

export const CamController = z.enum(["grbl", "linuxcnc", "fanuc", "makera"]);
export type CamController = z.infer<typeof CamController>;

export const CamMaterialId = z.enum(["6061", "mild_steel", "acrylic", "wood", "pom"]);
export type CamMaterialId = z.infer<typeof CamMaterialId>;

export const CamWorkZero = z.enum([
  "stock_top_min_xy",
  "stock_top_center",
  "part_origin_top",
]);
export type CamWorkZero = z.infer<typeof CamWorkZero>;

export const CamToolKind = z.enum(["flat_endmill", "ball_endmill", "drill"]);
export type CamToolKind = z.infer<typeof CamToolKind>;

export const CamTool = z.object({
  number: z.number().int().positive(),
  name: z.string().min(1),
  kind: CamToolKind,
  diameterMm: z.number().positive(),
  flutes: z.number().int().positive(),
  stickoutMm: z.number().positive(),
  substrate: z.enum(["carbide", "hss"]).default("carbide"),
});
export type CamTool = z.infer<typeof CamTool>;

export const CamBox = z.object({
  xmin: z.number(),
  xmax: z.number(),
  ymin: z.number(),
  ymax: z.number(),
  zmin: z.number(),
  zmax: z.number(),
});
export type CamBox = z.infer<typeof CamBox>;

export const CamHole = z.object({
  id: z.string(),
  x: z.number(),
  y: z.number(),
  zTop: z.number(),
  diameterMm: z.number().positive(),
  depthMm: z.number().positive(),
  through: z.boolean(),
});
export type CamHole = z.infer<typeof CamHole>;

export const CamPocket = z.object({
  id: z.string(),
  xmin: z.number(),
  xmax: z.number(),
  ymin: z.number(),
  ymax: z.number(),
  zTop: z.number(),
  depthMm: z.number().positive(),
});
export type CamPocket = z.infer<typeof CamPocket>;

export const CamSlot = z.object({
  id: z.string(),
  x0: z.number(),
  y0: z.number(),
  x1: z.number(),
  y1: z.number(),
  widthMm: z.number().positive(),
  zTop: z.number(),
  depthMm: z.number().positive(),
});
export type CamSlot = z.infer<typeof CamSlot>;

export const CamPolyline = z.object({
  points: z.array(z.tuple([z.number(), z.number()])).min(3),
  closed: z.boolean().default(true),
});
export type CamPolyline = z.infer<typeof CamPolyline>;

export const CamSolid = z.object({
  id: z.string(),
  name: z.string(),
  source: z.string(),
  envelope: CamBox,
  topZ: z.number(),
  holes: z.array(CamHole),
  pockets: z.array(CamPocket),
  slots: z.array(CamSlot),
  outerProfile: CamPolyline,
  /** What recognition left out and why (for example a cylinder that is not clearly a hole). */
  notes: z.array(z.string()).optional(),
});
export type CamSolid = z.infer<typeof CamSolid>;

export const CamStock = z.object({
  material: CamMaterialId,
  xmin: z.number(),
  xmax: z.number(),
  ymin: z.number(),
  ymax: z.number(),
  zmin: z.number(),
  zmax: z.number(),
});
export type CamStock = z.infer<typeof CamStock>;

export const CamWorkholding = z.object({
  kind: z.enum(["vise", "fixture", "tape", "screws"]),
  note: z.string().optional(),
  viseWidthMm: z.number().positive().optional(),
  parallelsMm: z.number().nonnegative().optional(),
});
export type CamWorkholding = z.infer<typeof CamWorkholding>;

export const CamTabs = z.object({
  enabled: z.boolean(),
  widthMm: z.number().positive().default(3),
  thicknessMm: z.number().positive().default(1),
  count: z.number().int().positive().default(4),
});
export type CamTabs = z.infer<typeof CamTabs>;

export const CamProfile = z.object({
  schema: z.literal(CAM_SCHEMA),
  machineName: z.string().min(1).optional(),
  /** Machine profile id from `CAM_MACHINES` (`@fabdesk/protocol`), e.g. `carvera_air`. */
  machineId: z.string().min(1).optional(),
  controller: CamController.optional(),
  stock: CamStock.optional(),
  workholding: CamWorkholding.optional(),
  workZero: CamWorkZero.default("stock_top_min_xy"),
  tabs: CamTabs.default({ enabled: true, widthMm: 3, thicknessMm: 1, count: 4 }),
  tools: z.array(CamTool).optional(),
  safeZMm: z.number().positive().default(8),
  rapidFeedMmMin: z.number().positive().default(3000),
  updatedAt: z.string(),
});
export type CamProfile = z.infer<typeof CamProfile>;

export const CamOpKind = z.enum(["face", "drill", "helical", "pocket", "slot", "contour"]);
export type CamOpKind = z.infer<typeof CamOpKind>;

export const CamSpeeds = z.object({
  surfaceMMin: z.number().positive(),
  chipLoadMm: z.number().positive(),
  rpm: z.number().positive(),
  feedMmMin: z.number().positive(),
  plungeMmMin: z.number().positive(),
  docMm: z.number().positive(),
  wocMm: z.number().positive(),
});
export type CamSpeeds = z.infer<typeof CamSpeeds>;

export const CamOperation = z.object({
  id: z.string(),
  kind: CamOpKind,
  title: z.string(),
  toolNumber: z.number().int().positive(),
  speeds: CamSpeeds,
  featureIds: z.array(z.string()),
  notes: z.array(z.string()),
  estimatedMin: z.number().nonnegative(),
});
export type CamOperation = z.infer<typeof CamOperation>;

export const CamMotion = z.enum(["rapid", "feed", "plunge", "arc"]);
export type CamMotion = z.infer<typeof CamMotion>;

export const CamSeg = z.object({
  motion: CamMotion,
  x: z.number(),
  y: z.number(),
  z: z.number(),
  feedMmMin: z.number().optional(),
});
export type CamSeg = z.infer<typeof CamSeg>;

export const CamToolpath = z.object({
  operationId: z.string(),
  toolNumber: z.number().int().positive(),
  toolDiameterMm: z.number().positive(),
  segs: z.array(CamSeg),
});
export type CamToolpath = z.infer<typeof CamToolpath>;

export const CamSanity = z.object({
  ok: z.boolean(),
  insideStock: z.boolean(),
  noGouge: z.boolean(),
  /** No rapid (G0) move passes below the stock surface still standing at that point. */
  rapidsClear: z.boolean().default(true),
  issues: z.array(z.string()),
  sampled: z.number().int().nonnegative(),
});
export type CamSanity = z.infer<typeof CamSanity>;

export const CamMissing = z.enum(["controller", "stock", "workholding", "tools"]);
export type CamMissing = z.infer<typeof CamMissing>;

export const CamJob = z.object({
  schema: z.literal(CAM_SCHEMA),
  partId: z.string(),
  partName: z.string(),
  partHash: z.string(),
  profileHash: z.string(),
  engine: z.enum(["builtin", "freecad_path"]),
  controller: CamController,
  stale: z.boolean(),
  gcodeRel: z.string(),
  previewSvgRel: z.string(),
  previewPngRel: z.string(),
  setupMdRel: z.string(),
  setupPdfRel: z.string(),
  planRel: z.string(),
  toolpathsRel: z.string(),
  cycleMin: z.number().nonnegative(),
  sanity: CamSanity,
  generatedAt: z.string(),
  safety: z.literal(CAM_SAFETY_BANNER),
});
export type CamJob = z.infer<typeof CamJob>;

export const CamPlanResult = z.object({
  part: CamSolid,
  stock: CamStock,
  operations: z.array(CamOperation),
  toolsUsed: z.array(CamTool),
  missing: z.array(CamMissing),
  questions: z.array(z.string()),
  stale: z.boolean(),
  partHash: z.string(),
});
export type CamPlanResult = z.infer<typeof CamPlanResult>;

export function boxSize(b: CamBox): { x: number; y: number; z: number } {
  return { x: b.xmax - b.xmin, y: b.ymax - b.ymin, z: b.zmax - b.zmin };
}

export function boxContains(b: CamBox, x: number, y: number, z: number, pad = 0): boolean {
  return (
    x >= b.xmin - pad &&
    x <= b.xmax + pad &&
    y >= b.ymin - pad &&
    y <= b.ymax + pad &&
    z >= b.zmin - pad &&
    z <= b.zmax + pad
  );
}

export function expandBox(b: CamBox, dx: number, dy: number, dz: number): CamBox {
  return {
    xmin: b.xmin - dx,
    xmax: b.xmax + dx,
    ymin: b.ymin - dy,
    ymax: b.ymax + dy,
    zmin: b.zmin - dz,
    zmax: b.zmax + dz,
  };
}
