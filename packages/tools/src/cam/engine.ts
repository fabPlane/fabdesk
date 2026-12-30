/**
 * Plan and generate a 3-axis CAM job for a project part.
 * Built-in engine always; FreeCAD Path is used for feature extract when available.
 */
import { CAM_MACHINES, camMachine } from "@fabdesk/protocol";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { exists, readJsonOrNull } from "../fs";
import { loadCadKernelStore } from "../cad-kernel/store";
import type { CadService } from "../services";
import { hashSolid, recognizeEnclosureLid, recognizeFromCadFeatures, recognizeFromStep, recognizeNamed } from "./features";
import { fixturePlate } from "./fixtures";
import { extractSolidViaCad } from "./freecad-path";
import { postGcode } from "./gcode";
import { parseMaterial } from "./materials";
import { cycleMinutes, buildToolpaths } from "./path";
import { defaultStockFor, planOperations } from "./plan";
import { previewModel, previewPng, previewSvg } from "./preview";
import { checkSanity } from "./sanity";
import { setupMarkdown, setupPdf } from "./setup-sheet";
import {
  jobFiles,
  loadJob,
  loadProfile,
  loadTools,
  mergeProfile,
  profileHash,
  saveJob,
  saveProfile,
  writeBytes,
} from "./store";
import {
  CAM_SAFETY_BANNER,
  CAM_SCHEMA,
  CamController,
  CamProfile,
  CamSolid,
  CamStock,
  CamWorkholding,
  type CamController as CamControllerT,
  type CamJob,
  type CamMaterialId,
  type CamPlanResult,
  type CamProfile as CamProfileT,
  type CamSolid as CamSolidT,
} from "./types";

export type CamPlanInput = {
  part?: string;
  controller?: CamControllerT;
  material?: string;
  stockMm?: { length: number; width: number; height: number };
  viseWidthMm?: number;
  parallelsMm?: number;
  workholdingNote?: string;
  tabs?: boolean;
  machineName?: string;
  /** Machine profile id (`carvera_air`): sets the post-processor and spindle limits. */
  machine?: string;
  workZero?: CamProfileT["workZero"];
};

export async function resolveSolid(
  projectDir: string,
  partRef: string | undefined,
  cad?: CadService,
): Promise<CamSolidT> {
  const store = await loadCadKernelStore(projectDir);
  const wanted = partRef ? store.parts.find((p) => p.id === partRef || p.name === partRef) : store.parts[0];
  if (wanted) {
    const fromFeat = recognizeFromCadFeatures(wanted.id, wanted.name, wanted.features);
    if (fromFeat) return fromFeat;
    const stepPath = join(projectDir, wanted.step);
    if (await exists(stepPath)) {
      const step = await readFile(stepPath, "utf8");
      const fromStep = recognizeFromStep(wanted.id, wanted.name, step);
      if (fromStep) return fromStep;
    }
  }
  if (partRef === "enclosure-lid" || partRef === "lid" || partRef === "enclosure" || !partRef) {
    const enc = await readJsonOrNull<unknown>(join(projectDir, "enclosure.json"));
    const lid = enc ? recognizeEnclosureLid(enc as never, "lid") : null;
    if (lid) return lid;
  }
  if (partRef === "enclosure-base" || partRef === "base") {
    const enc = await readJsonOrNull<unknown>(join(projectDir, "enclosure.json"));
    const base = enc ? recognizeEnclosureLid(enc as never, "base") : null;
    if (base) return base;
  }
  if (partRef) {
    const named = recognizeNamed(partRef);
    if (named) return named;
  }
  if (cad) {
    const extracted = await extractSolidViaCad(cad, projectDir, partRef);
    if (extracted) return extracted;
  }
  if (partRef) {
    const stepCandidate = partRef.endsWith(".step") || partRef.endsWith(".stp") ? partRef : `cad/parts/${partRef}.step`;
    const abs = join(projectDir, stepCandidate);
    if (await exists(abs)) {
      const fromStep = recognizeFromStep(partRef, partRef, await readFile(abs, "utf8"));
      if (fromStep) return fromStep;
    }
  }
  throw new Error(
    partRef
      ? `No millable solid for "${partRef}". Pass a CAD part id, enclosure-lid, or fixture-plate, or build the part first.`
      : "No millable solid in this project. Build a CAD part, generate an enclosure, or pass part: fixture-plate.",
  );
}

export function applyPlanPatch(profile: CamProfileT, input: CamPlanInput): CamProfileT {
  const patch: Partial<CamProfileT> = {};
  if (input.controller) patch.controller = input.controller;
  if (input.machineName) patch.machineName = input.machineName;
  if (input.machine) {
    const m = camMachine(input.machine);
    if (!m) throw new Error(`Unknown machine "${input.machine}". Known: ${CAM_MACHINES.map((x) => x.id).join(", ")}.`);
    patch.machineId = m.id;
    patch.machineName = input.machineName ?? m.label;
    if (!input.controller) patch.controller = m.controller;
  }
  if (input.workZero) patch.workZero = input.workZero;
  if (input.tabs !== undefined) patch.tabs = { ...profile.tabs, enabled: input.tabs };
  if (input.material || input.stockMm) {
    const material: CamMaterialId =
      (input.material ? parseMaterial(input.material) : undefined) ??
      profile.stock?.material ??
      "6061";
    const stock = input.stockMm
      ? CamStock.parse({
          material,
          xmin: 0,
          xmax: input.stockMm.length,
          ymin: 0,
          ymax: input.stockMm.width,
          zmin: 0,
          zmax: input.stockMm.height,
        })
      : profile.stock
        ? { ...profile.stock, material }
        : undefined;
    if (stock) patch.stock = stock;
  }
  if (input.viseWidthMm !== undefined || input.parallelsMm !== undefined || input.workholdingNote) {
    patch.workholding = CamWorkholding.parse({
      kind: "vise",
      ...(input.viseWidthMm !== undefined ? { viseWidthMm: input.viseWidthMm } : {}),
      ...(input.parallelsMm !== undefined ? { parallelsMm: input.parallelsMm } : {}),
      ...(input.workholdingNote ? { note: input.workholdingNote } : {}),
    });
  }
  return mergeProfile(profile, patch);
}

export async function planJob(
  projectDir: string,
  input: CamPlanInput,
  cad?: CadService,
): Promise<{ plan: CamPlanResult; profile: CamProfileT; solid: CamSolidT }> {
  const solid = await resolveSolid(projectDir, input.part, cad);
  let profile = applyPlanPatch(await loadProfile(projectDir), input);
  if (!profile.stock && input.material) {
    profile = mergeProfile(profile, {
      stock: defaultStockFor(solid, parseMaterial(input.material) ?? "6061"),
    });
  }
  const tools = await loadTools(projectDir);
  const plan = planOperations(solid, profile, tools);
  plan.partHash = hashSolid(solid);
  const existing = await loadJob(projectDir, solid.id);
  plan.stale = Boolean(existing && existing.partHash !== plan.partHash);
  await saveProfile(projectDir, profile);
  const files = jobFiles(solid.id);
  await writeBytes(projectDir, files.plan, JSON.stringify({ schema: CAM_SCHEMA, ...plan }, null, 2));
  return { plan, profile, solid };
}

export async function generateJob(
  projectDir: string,
  input: CamPlanInput,
  cad?: CadService,
): Promise<{ job: CamJob; plan: CamPlanResult; nc: string }> {
  const { plan, profile, solid } = await planJob(projectDir, input, cad);
  if (!profile.controller) {
    throw new Error("controller is required before generating G-code (grbl, linuxcnc, fanuc, or makera; or pass machine: carvera_air).");
  }
  const controller = CamController.parse(profile.controller);
  const tools = await loadTools(projectDir);
  const stock = plan.stock;
  const paths = buildToolpaths(solid, stock, profile, plan.operations, tools);
  const cycleMin = cycleMinutes(paths, profile.rapidFeedMmMin);
  for (const op of plan.operations) {
    const share = paths.filter((p) => p.operationId === op.id);
    op.estimatedMin = cycleMinutes(share, profile.rapidFeedMmMin);
  }
  const machine = camMachine(profile.machineId);
  if (machine) {
    for (const op of plan.operations) {
      const rpm = Math.min(machine.spindleRpm.max, Math.max(machine.spindleRpm.min, op.speeds.rpm));
      if (rpm !== op.speeds.rpm) {
        op.notes.push(`Spindle clamped from ${op.speeds.rpm} to ${rpm} rpm for the ${machine.label}.`);
        op.speeds = { ...op.speeds, rpm };
      }
    }
  }
  const sanity = checkSanity(solid, stock, profile, paths);
  if (machine) {
    const size = { x: stock.xmax - stock.xmin, y: stock.ymax - stock.ymin, z: stock.zmax - stock.zmin };
    if (size.x > machine.workAreaMm.x || size.y > machine.workAreaMm.y || size.z > machine.workAreaMm.z) {
      sanity.ok = false;
      sanity.issues.push(`Stock ${size.x} × ${size.y} × ${size.z} mm exceeds the ${machine.label} work area ${machine.workAreaMm.x} × ${machine.workAreaMm.y} × ${machine.workAreaMm.z} mm.`);
    }
  }
  const nc = postGcode({
    controller,
    partName: solid.name,
    workZero: profile.workZero,
    operations: plan.operations,
    paths,
    tools: plan.toolsUsed,
    safeZMm: profile.safeZMm,
  });
  const files = jobFiles(solid.id);
  const model = previewModel(solid, stock, plan.operations, paths);
  const svg = previewSvg(model);
  const png = previewPng(model);
  const job: CamJob = {
    schema: CAM_SCHEMA,
    partId: solid.id,
    partName: solid.name,
    partHash: hashSolid(solid),
    profileHash: profileHash(profile, tools),
    engine: "builtin",
    controller,
    stale: false,
    gcodeRel: files.nc,
    previewSvgRel: files.previewSvg,
    previewPngRel: files.previewPng,
    setupMdRel: files.setupMd,
    setupPdfRel: files.setupPdf,
    planRel: files.plan,
    toolpathsRel: files.toolpaths,
    cycleMin,
    sanity,
    generatedAt: new Date().toISOString(),
    safety: CAM_SAFETY_BANNER,
  };
  const md = setupMarkdown({ solid, stock, profile, operations: plan.operations, tools: plan.toolsUsed, job });
  const pdf = setupPdf(md, `CAM setup — ${solid.name}`);
  await writeBytes(projectDir, files.nc, nc);
  await writeBytes(projectDir, files.previewSvg, svg);
  await writeBytes(projectDir, files.previewPng, png);
  await writeBytes(projectDir, files.setupMd, md);
  await writeBytes(projectDir, files.setupPdf, pdf);
  await writeBytes(projectDir, files.toolpaths, JSON.stringify({ schema: CAM_SCHEMA, paths, model }, null, 2));
  await writeBytes(projectDir, files.plan, JSON.stringify({ schema: CAM_SCHEMA, ...plan }, null, 2));
  await saveJob(projectDir, job);
  return { job, plan, nc };
}

export async function markStaleIfPartChanged(projectDir: string, partId: string, cad?: CadService): Promise<CamJob | null> {
  const job = await loadJob(projectDir, partId);
  if (!job) return null;
  try {
    const solid = await resolveSolid(projectDir, partId, cad);
    const hash = hashSolid(solid);
    if (hash !== job.partHash) {
      const next = { ...job, stale: true };
      await saveJob(projectDir, next);
      return next;
    }
  } catch {
    /* keep existing job */
  }
  return job;
}

export function hashText(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export { fixturePlate, CamSolid, CamProfile };
