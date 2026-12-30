/** Project CAM files: reusable machine/stock profile, editable tool library, per-part jobs. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureDir, exists, readJsonOrNull, writeAtomic, writeJson } from "../fs";
import { DEFAULT_TOOLS, parseToolLibrary } from "./library";
import { CAM_SCHEMA, CamJob, CamProfile, type CamJob as CamJobT, type CamProfile as CamProfileT, type CamTool } from "./types";

export const CAM_DIR = "cam";
export const CAM_PROFILE = "cam/profile.json";
export const CAM_TOOLS = "cam/tools.json";

export function jobDir(partId: string): string {
  return `cam/jobs/${safeId(partId)}`;
}

export function jobFiles(partId: string) {
  const dir = jobDir(partId);
  return {
    dir,
    job: `${dir}/job.json`,
    plan: `${dir}/plan.json`,
    toolpaths: `${dir}/toolpaths.json`,
    nc: `${dir}/${safeId(partId)}.nc`,
    previewSvg: `${dir}/preview.svg`,
    previewPng: `${dir}/preview.png`,
    setupMd: `${dir}/setup.md`,
    setupPdf: `${dir}/setup.pdf`,
  };
}

export function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-|-$/g, "") || "part";
}

export function emptyProfile(): CamProfileT {
  return CamProfile.parse({
    schema: CAM_SCHEMA,
    workZero: "stock_top_min_xy",
    tabs: { enabled: true, widthMm: 3, thicknessMm: 1, count: 4 },
    safeZMm: 8,
    rapidFeedMmMin: 3000,
    updatedAt: new Date().toISOString(),
  });
}

export async function loadProfile(projectDir: string): Promise<CamProfileT> {
  const raw = await readJsonOrNull<unknown>(join(projectDir, CAM_PROFILE));
  if (raw === null) return emptyProfile();
  const parsed = CamProfile.safeParse(raw);
  return parsed.success ? parsed.data : emptyProfile();
}

export async function saveProfile(projectDir: string, profile: CamProfileT): Promise<void> {
  await ensureDir(join(projectDir, CAM_DIR));
  await writeJson(join(projectDir, CAM_PROFILE), profile);
}

export async function loadTools(projectDir: string): Promise<CamTool[]> {
  const path = join(projectDir, CAM_TOOLS);
  if (!(await exists(path))) {
    await ensureDir(join(projectDir, CAM_DIR));
    await writeJson(path, { schema: CAM_SCHEMA, tools: DEFAULT_TOOLS });
    return DEFAULT_TOOLS.map((t) => ({ ...t }));
  }
  const raw = await readJsonOrNull<unknown>(path);
  return parseToolLibrary(raw);
}

export async function loadJob(projectDir: string, partId: string): Promise<CamJobT | null> {
  const raw = await readJsonOrNull<unknown>(join(projectDir, jobFiles(partId).job));
  if (raw === null) return null;
  const parsed = CamJob.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function saveJob(projectDir: string, job: CamJobT): Promise<void> {
  const files = jobFiles(job.partId);
  await ensureDir(join(projectDir, files.dir));
  await writeJson(join(projectDir, files.job), job);
}

export async function writeBytes(projectDir: string, rel: string, data: string | Uint8Array): Promise<void> {
  await writeAtomic(join(projectDir, rel), data);
}

export async function readText(projectDir: string, rel: string): Promise<string | null> {
  try {
    return await readFile(join(projectDir, rel), "utf8");
  } catch {
    return null;
  }
}

export function profileHash(profile: CamProfileT, tools: CamTool[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        controller: profile.controller ?? null,
        stock: profile.stock ?? null,
        workholding: profile.workholding ?? null,
        workZero: profile.workZero,
        tabs: profile.tabs,
        safeZMm: profile.safeZMm,
        tools: tools.map((t) => ({
          n: t.number,
          k: t.kind,
          d: t.diameterMm,
          f: t.flutes,
          s: t.stickoutMm,
        })),
      }),
    )
    .digest("hex");
}

export function mergeProfile(base: CamProfileT, patch: Partial<CamProfileT>): CamProfileT {
  return CamProfile.parse({
    ...base,
    ...patch,
    ...(patch.stock ? { stock: patch.stock } : {}),
    ...(patch.workholding ? { workholding: { ...base.workholding, ...patch.workholding } } : {}),
    ...(patch.tabs ? { tabs: { ...base.tabs, ...patch.tabs } } : {}),
    updatedAt: new Date().toISOString(),
  });
}
