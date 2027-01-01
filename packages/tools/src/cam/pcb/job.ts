/**
 * PCB milling job: read Gerber + Excellon inputs, plan, post one Carvera G-code file per step, and write
 * the preview, setup sheet and job record under `cam/pcb/<board>/`. Files only — nothing is sent to a machine.
 */
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { CamMachineProfile } from "@fabdesk/protocol";
import { setupPdf } from "../setup-sheet";
import { safeId, writeBytes } from "../store";
import { CAM_SAFETY_BANNER } from "../types";
import { classifyPcbFile } from "./inputs";
import { checkMakeraDialect, postMakera } from "./makera-post";
import { planPcbJob, type PcbInputs, type PcbPlan } from "./plan";
import { pcbPreviewModel, pcbPreviewSvg, type PcbPreviewModel } from "./preview";
import { pcbSetupMarkdown } from "./setup";
import { PCB_MILL_SCHEMA, type PcbMillSettings, type PcbSeg } from "./types";

export const PCB_JOBS_DIR = "cam/pcb";

export type PcbInputFiles = { top?: string; bottom?: string; outline?: string; drills: string[] };

/** Pick copper, outline and drill files out of a folder (one level; Gerber X2 attributes first, then names). */
export async function findPcbInputs(dirAbs: string): Promise<{ files: PcbInputFiles; names: Record<string, string> }> {
  const files: PcbInputFiles = { drills: [] };
  const names: Record<string, string> = {};
  const entries = (await readdir(dirAbs)).sort();
  for (const name of entries) {
    const abs = join(dirAbs, name);
    const st = await stat(abs);
    if (!st.isFile() || st.size > 64 * 1024 * 1024) continue;
    const text = await readFile(abs, "utf8");
    const role = classifyPcbFile(name, text);
    if (role === "ignore") continue;
    if (role === "drill") {
      files.drills.push(text);
      names[`drill:${files.drills.length}`] = name;
    } else if (!files[role]) {
      files[role] = text;
      names[role] = name;
    }
  }
  return { files, names };
}

export type PcbMillJob = {
  schema: typeof PCB_MILL_SCHEMA;
  name: string;
  machine: string;
  dir: string;
  inputs: Record<string, string>;
  inputHash: string;
  settings: PcbMillSettings;
  files: Array<{ name: string; path: string; title: string; side: "top" | "bottom"; tools: number[]; cycleMin: number; dialectIssues: string[] }>;
  previewRel: Partial<Record<"top" | "bottom", string>>;
  setupMdRel: string;
  setupPdfRel: string;
  toolpathsRel: string;
  sanity: { ok: boolean; issues: string[] };
  warnings: string[];
  generatedAt: string;
  safety: typeof CAM_SAFETY_BANNER;
};

export function pcbCycleMinutes(segs: readonly PcbSeg[], rapidMmMin = 3000): number {
  let t = 0;
  for (let i = 1; i < segs.length; i++) {
    const a = segs[i - 1]!;
    const b = segs[i]!;
    const d = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    t += d / (b.motion === "rapid" ? rapidMmMin : (b.f ?? 300));
  }
  return Math.round(t * 100) / 100;
}

/** Every move inside the blank and the machine, and no deeper than the registration holes. */
export function checkPcbSanity(plan: PcbPlan): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  const p = plan.placement;
  const s = plan.settings;
  const floor = -(s.stock.thicknessMm + Math.max(s.registration.spoilboardDepthMm, s.drill.breakthroughMm, s.cutout.breakthroughMm)) - 1e-6;
  for (const op of plan.ops) {
    let out = 0;
    let deep = 0;
    for (const seg of op.segs) {
      if (seg.x < -1e-6 || seg.y < -1e-6 || seg.x > p.stockW + 1e-6 || seg.y > p.stockH + 1e-6) out++;
      if (seg.z < floor) deep++;
    }
    if (out) issues.push(`${op.id}: ${out} move(s) leave the ${p.stockW} × ${p.stockH} mm blank.`);
    if (deep) issues.push(`${op.id}: ${deep} move(s) go below ${floor.toFixed(2)} mm.`);
    if (op.kind === "isolation" && op.segs.some((x) => x.z < -s.isolation.depthMm - 1e-6)) issues.push(`${op.id}: isolation deeper than ${s.isolation.depthMm} mm.`);
  }
  if (p.stockW > plan.machine.workAreaMm.x || p.stockH > plan.machine.workAreaMm.y) issues.push("Blank is larger than the machine work area.");
  return { ok: issues.length === 0, issues };
}

export type PcbMillResult = { job: PcbMillJob; plan: PcbPlan; model: PcbPreviewModel; nc: Record<string, string>; setupMd: string };

export async function writePcbMillJob(
  projectDir: string,
  inputs: PcbInputFiles,
  inputNames: Record<string, string>,
  settings: PcbMillSettings,
  machine: CamMachineProfile,
  name: string,
): Promise<PcbMillResult> {
  if (!inputs.outline) throw new Error("No board outline (Edge.Cuts / Profile) Gerber in the inputs.");
  const pin: PcbInputs = {
    name,
    outline: inputs.outline,
    drills: inputs.drills,
    ...(inputs.top ? { top: inputs.top } : {}),
    ...(inputs.bottom ? { bottom: inputs.bottom } : {}),
  };
  const plan = await planPcbJob(pin, settings, machine);
  const dir = `${PCB_JOBS_DIR}/${safeId(name)}`;
  const generatedAt = new Date().toISOString();
  const flipLine =
    plan.placement.flipAxis === "x"
      ? `flipped left-to-right about X ${plan.placement.stockW / 2}`
      : `flipped front-to-back about Y ${plan.placement.stockH / 2}`;
  const nc: Record<string, string> = {};
  const cycle: Record<string, number> = {};
  const jobFiles: PcbMillJob["files"] = [];
  for (const f of plan.files) {
    const ops = f.opIds.map((id) => plan.ops.find((o) => o.id === id)!);
    const text = postMakera({
      machine,
      boardName: name,
      file: f,
      ops,
      tools: plan.tools,
      settings,
      flipLine,
      autoLevel: f.opIds.some((id) => id.startsWith("iso-")) ? plan.autoLevel[f.side] : undefined,
    });
    nc[f.name] = text;
    cycle[f.name] = Math.round(ops.reduce((t, o) => t + pcbCycleMinutes(o.segs), 0) * 100) / 100;
    jobFiles.push({ name: f.name, path: `${dir}/${f.name}`, title: f.title, side: f.side, tools: f.toolNumbers, cycleMin: cycle[f.name]!, dialectIssues: checkMakeraDialect(text) });
  }
  const model = pcbPreviewModel(plan);
  const setupMd = pcbSetupMarkdown(plan, { inputs: Object.values(inputNames), generatedAt, cycleMin: cycle });
  const sanity = checkPcbSanity(plan);
  for (const f of jobFiles) for (const issue of f.dialectIssues) sanity.issues.push(`${f.name}: ${issue}`);
  sanity.ok = sanity.issues.length === 0;
  const previewRel: PcbMillJob["previewRel"] = {};
  for (const side of plan.sides) {
    const rel = `${dir}/preview-${side}.svg`;
    await writeBytes(projectDir, rel, pcbPreviewSvg(model, side));
    previewRel[side] = rel;
  }
  for (const [file, text] of Object.entries(nc)) await writeBytes(projectDir, `${dir}/${file}`, text);
  await writeBytes(projectDir, `${dir}/setup.md`, setupMd);
  await writeBytes(projectDir, `${dir}/setup.pdf`, setupPdf(setupMd, `PCB milling setup — ${name}`));
  await writeBytes(projectDir, `${dir}/toolpaths.json`, JSON.stringify({ schema: PCB_MILL_SCHEMA, model }));
  const inputHash = createHash("sha256")
    .update(JSON.stringify([inputs.top ?? "", inputs.bottom ?? "", inputs.outline, ...inputs.drills]))
    .digest("hex");
  const job: PcbMillJob = {
    schema: PCB_MILL_SCHEMA,
    name,
    machine: machine.id,
    dir,
    inputs: inputNames,
    inputHash,
    settings,
    files: jobFiles,
    previewRel,
    setupMdRel: `${dir}/setup.md`,
    setupPdfRel: `${dir}/setup.pdf`,
    toolpathsRel: `${dir}/toolpaths.json`,
    sanity,
    warnings: plan.warnings,
    generatedAt,
    safety: CAM_SAFETY_BANNER,
  };
  await writeBytes(projectDir, `${dir}/job.json`, JSON.stringify(job, null, 2));
  return { job, plan, model, nc, setupMd };
}
