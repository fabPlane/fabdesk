import {
  runMeasurement,
  measurementLines,
  readMeasurements,
  edit,
  type Measurement,
  type MeasurementProvider,
} from "@fabdesk/board-workflow";
/** KiCad project facts and native measurements, retained with before/after identities. */
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { z } from "zod/v4";
import { runKicadCli } from "@fabdesk/kicad";
import {
  requirementsForSetup,
  setupBoard,
  legacyNetRefs,
  locateProject,
  upgradeCopy,
  type OnboardResult,
} from "@fabdesk/board-workflow";
import { replaceBoardFile } from "../board-adopt";
import { durable } from "../durable";
import { ToolError, defineTool, type ToolContext } from "../registry";
import type { KicadCli } from "../services";
import { requireKicad, runLiveDrc } from "./common";
import { boardWorkspace } from "./board-route";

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
  /** Set when this call derived the requirements. */
  onboarded: OnboardResult | null;
  run: { entry: Measurement; changedDuringRun: boolean; baselineUnavailable?: string };
}

/**
 * What board_edit must do before a plan. Without requirements there is nothing to edit against. Without a kept result of the
 * unedited board, the edit would lose that measurement,
 * so a change that writes measures it first; impact writes no board and stays free of KiCad once requirements exist.
 */
export async function editSetupNeeded(
  projectDir: string,
  mode: "impact" | "apply" | "proof" | "full",
  pcb: string | undefined,
  adopt: boolean,
): Promise<boolean> {
  // A proof only reads, unless it adopts: then it is the step that changes the board.
  if (mode === "proof" && !adopt) return false;
  try {
    if (!(await requirementsForSetup(projectDir))) return mode !== "proof";
  } catch (e) {
    throw new ToolError(e instanceof Error ? e.message : String(e), "precondition");
  }
  if (mode === "impact") return false;
  const files = await locateProject(projectDir, pcb);
  return !(await readMeasurements(projectDir)).some(
    (m) => m.pcb === relative(projectDir, files.pcb),
  );
}

/** The same onboarding and measurement as board_check, without onboarding review prompts in edit replies. */
export async function prepareBoardForEdit(
  ctx: ToolContext,
  cli: KicadCli,
  projectDir: string,
  pcb: string | undefined,
): Promise<EditSetup> {
  let onboarded: OnboardResult | null = null;
  try {
    await rejectLegacyBoard(projectDir, pcb);
    onboarded = await setupBoard(projectDir, {
      ...(pcb ? { pcb } : {}),
      name: ctx.requireProject().name,
    });
    ctx.progress(0.02, "measuring the unedited board");
    const entry = await runMeasurement(projectDir, {
      ...(pcb ? { pcb } : {}),
      drc: liveMeasurementDrc(ctx, cli),
    });
    return { onboarded, run: { entry, changedDuringRun: entry.changedDuringRun } };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const code =
      e instanceof ToolError ? e.code : ctx.signal?.aborted ? "cancelled" : "precondition";
    throw new ToolError(
      [...(onboarded ? ["Prepared board edit records."] : []), message].join("\n"),
      code,
    );
  }
}

export function describeEditSetup({ run }: EditSetup): string[] {
  return [
    // a measurement, not a judgement: the proof shows KiCad's report of the candidate against this board
    `The unedited board was measured first (record ${run.entry.id}); KiCad's report of it is the "before" in each proof.`,
    ...(run.baselineUnavailable ? [run.baselineUnavailable] : []),
    ...(run.changedDuringRun
      ? ["WARNING: the design files changed while the check ran; run board_check again."]
      : []),
  ];
}

/**
 * The toolkit's `pcb upgrade` on the onboarding path: a pre-10 board (copper names its net by number) is upgraded on a copy
 * in `.fabdesk/board/upgrade/<stamp>/` (KiCad, checked item by item; text rewrite when KiCad would change a net), then
 * written over the project board with the previous one kept. Only when asked (`upgrade: true`); the result says what changed.
 */
async function upgradeBoard(
  ctx: ToolContext,
  cli: KicadCli,
  projectDir: string,
  pcb: string | undefined,
): Promise<string[] | null> {
  const files = await locateProject(projectDir, pcb);
  if (!legacyNetRefs(await readFile(files.pcb, "utf8"))) return null;
  ctx.progress(0.05, "upgrading a copy of the board to the current KiCad format");
  const out = join(
    projectDir,
    ".fabdesk",
    "board",
    "upgrade",
    new Date().toISOString().replace(/[:.]/g, "-"),
  );
  const r = await upgradeCopy(files.pcb, out, {
    kicad: async (file) => {
      await runKicadCli(cli, ["pcb", "upgrade", "--force", file], {
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    },
  });
  const w = await replaceBoardFile(ctx, {
    candidate: r.board,
    board: relative(projectDir, files.pcb),
    reason: `file format upgrade (${r.method === "kicad" ? "KiCad" : "net names"})`,
  });
  return [
    `UPGRADED ${relative(projectDir, files.pcb)} from the pre-10 KiCad format (${r.legacyBefore} copper items named their net by number):`,
    ...r.changed.map((c) => `- ${c}`),
    `- ${w.text}`,
  ];
}

export const board_check = defineTool({
  name: "board_check",
  toolset: "board",
  title: "Measure KiCad DRC, connectivity and schematic parity",
  description:
    "Refills zones and reports KiCad DRC, every error and unconnected item, and schematic parity against the saved board's history point or the first measurement. Keeps evidence by design hash. The agent judges whether the user's request is met with KiCad's report in front of it. Pre-10 boards require upgrade: true. Legacy onboard, currents, fixed, confirm, by and note fields are accepted and ignored.",
  inputSchema: {
    pcb: z.string().optional(),
    candidate: z.string().max(300).optional(),
    parity: z
      .boolean()
      .default(true)
      .describe("Include schematic parity; skipped parity cannot verify a board."),
    onboard: z.enum(["auto", "keep", "refresh"]).default("auto").describe("Legacy field; ignored."),
    currents: z
      .record(z.string(), z.number().positive())
      .optional()
      .describe("Legacy field; ignored."),
    fixed: z.array(z.string()).optional().describe("Legacy field; ignored."),
    confirm: z.boolean().default(false).describe("Legacy field; ignored."),
    by: z.enum(["agent", "owner"]).default("agent").describe("Legacy field; ignored."),
    note: z.string().max(2000).optional().describe("Legacy field; ignored."),
    upgrade: z
      .boolean()
      .default(false)
      .describe("Upgrade a checked copy of a pre-10 board, keeping the previous board."),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  longRunning: true,
  // onboarding plus a DRC with refilled zones and parity can outlast a client's tool timeout: a board job past the wait
  handler: durable("board_check", async ({ pcb, candidate, parity, upgrade }, ctx) => {
    const project = ctx.requireProject(),
      cli = await requireKicad(ctx);
    try {
      const upgraded =
        upgrade && !candidate ? await upgradeBoard(ctx, cli, project.dir, pcb) : null;
      const dir = candidate ? await boardWorkspace(project.dir, candidate) : project.dir;
      await rejectLegacyBoard(dir, pcb);
      const drc = liveMeasurementDrc(ctx, cli);
      const before = candidate
        ? (await runMeasurement(project.dir, { drc, ...(pcb ? { pcb } : {}) })).report
        : undefined;
      ctx.progress(0.2, "KiCad DRC with refilled zones");
      const run = await runMeasurement(dir, {
        drc,
        parity,
        ...(pcb ? { pcb } : {}),
        ...(before ? { before } : {}),
      });
      const facts = await edit.readEditProjectFacts(dir, pcb);
      ctx.progress(1, "done");
      return {
        text: [
          ...(upgraded ?? []),
          ...edit.projectFactsLines(facts),
          ...measurementLines(run),
        ].join("\n"),
        json: run,
      };
    } catch (e) {
      if (e instanceof ToolError) throw e;
      throw new ToolError(e instanceof Error ? e.message : String(e), "precondition");
    }
  }),
});
export const boardCheckTools = [board_check];
