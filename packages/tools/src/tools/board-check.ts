import {
  runMeasurement,
  readMeasurements,
  legacyNetRefs,
  locateProject,
  type Measurement,
  type MeasurementProvider,
} from "@fabdesk/board-workflow";
/** KiCad project facts and native measurements, retained with before/after identities. */
import { mkdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { jailPath } from "../fs";
import { ToolError, type ToolContext } from "../registry";
import type { KicadCli } from "../services";
import { runLiveDrc } from "./common";

/**
 * A `workspace` argument as an absolute folder: project-relative, and (by real path, so a symlink cannot lead out) inside
 * `<project>/.fabdesk/board/`, where every board stage writes until a candidate is adopted.
 */
export async function boardWorkspace(projectDir: string, rel: string): Promise<string> {
  const inProject = await jailPath(projectDir, rel);
  const root = await jailPath(projectDir, join(".fabdesk", "board"));
  await mkdir(root, { recursive: true });
  try {
    return await jailPath(root, inProject);
  } catch {
    throw new ToolError(`workspace must be a folder under .fabdesk/board/ in the project: ${rel}`, "invalid_args");
  }
}

async function rejectLegacyBoard(projectDir: string, pcb: string | undefined): Promise<void> {
  const files = await locateProject(projectDir, pcb);
  const legacy = legacyNetRefs(await readFile(files.pcb, "utf8"));
  if (legacy)
    throw new ToolError(
      `${relative(projectDir, files.pcb)} is in the pre-10 KiCad file format (${legacy} copper items name their net by number), so every copper check would pass on nothing. board_check {"upgrade": true} upgrades a copy (KiCad, every item's net checked), writes it over the board (the previous one is kept) and says what changed; or open and save it in KiCad 10.`,
      "precondition",
    );
}

const liveMeasurementDrc =
  (ctx: ToolContext, cli: KicadCli): MeasurementProvider =>
  async ({ board, parity, outFile }) => {
    await runLiveDrc(ctx, cli, { board, outFile, parity, refill: true, signal: ctx.signal });
    return JSON.parse(await readFile(outFile, "utf8"));
  };

export interface EditSetup {
  run: { entry: Measurement; changedDuringRun: boolean; baselineUnavailable?: string };
}

/** Measure a saved board before a writing edit; impact stays read-only. */
export async function editSetupNeeded(
  projectDir: string,
  mode: "impact" | "apply" | "proof" | "full",
  pcb: string | undefined,
  adopt: boolean,
): Promise<boolean> {
  // A proof only reads, unless it adopts: then it is the step that changes the board.
  if (mode === "proof" && !adopt) return false;
  if (mode === "impact") return false;
  const files = await locateProject(projectDir, pcb);
  return !(await readMeasurements(projectDir)).some(
    (m) => m.pcb === relative(projectDir, files.pcb),
  );
}

/** Measure the saved board before an edit. */
export async function prepareBoardForEdit(
  ctx: ToolContext,
  cli: KicadCli,
  projectDir: string,
  pcb: string | undefined,
  locks_approved?: string,
): Promise<EditSetup> {
  try {
    await rejectLegacyBoard(projectDir, pcb);
    ctx.progress(0.02, "measuring the unedited board");
    const entry = await runMeasurement(projectDir, {
      ...(pcb ? { pcb } : {}),
      drc: liveMeasurementDrc(ctx, cli),
    });
    return { run: { entry, changedDuringRun: entry.changedDuringRun } };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const code =
      e instanceof ToolError ? e.code : ctx.signal?.aborted ? "cancelled" : "precondition";
    throw new ToolError(
      message,
      code,
    );
  }
}

export function describeEditSetup({ run }: EditSetup): string[] {
  return [
    // a measurement, not a judgement: the proof shows KiCad's report of the candidate against this board
    `The unedited board was measured first; KiCad's report of it is the "before" in each proof.`,
    ...(run.baselineUnavailable ? [run.baselineUnavailable] : []),
    ...(run.changedDuringRun
      ? ["WARNING: the design files changed while the check ran; run board_check again."]
      : []),
  ];
}
