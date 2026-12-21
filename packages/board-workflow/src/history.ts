/**
 * Legacy records: old A1-A9 results remain under `.fabdesk/board/accept/`, keyed by the
 * design hash, and compared with the board as onboarded (the baseline) and with the previous result.
 */
import { basename, join, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { CHECK_KEYS, CHECK_NAMES, type AcceptCode, type AcceptResult, type AcceptanceResult, type CheckCode, type CheckKey, type DrcInput } from "./accept";
import { legacyNetRefs, parseBoard } from "./board";
import { boardHome, designHash, locateProject, readJsonOrNull, writeJsonFile } from "./files";
import { readOnboardRecord, type OnboardRecord } from "./onboard";
import type { OperationInputs } from "./operation-input-types";

export interface AcceptIndexEntry {
  id: string;
  at: string;
  /** Board, schematics and project settings when the check ran. */
  boardHash: string;
  /** `boardHash` plus the requirements. */
  designHash: string;
  /** The board file's sha256: what `readAcceptanceState` in the tools package matches to the saved board. */
  sha256: string;
  /** Keyed by code ("A1".."A9"), as the board state readers expect. */
  summary: Record<AcceptCode, boolean>;
  figures: Record<AcceptCode, number>;
  /** The same verdicts in the protocol's `AcceptResult` shape. */
  results: AcceptResult[];
  /** False when schematic parity was skipped for this run (its A3 then never counts as passed). */
  parityChecked: boolean;
  /** The board measured, project-relative with "/". */
  pcb?: string;
  /** Result file, relative to the project. */
  file: string;
}

export type Change = "same" | "fixed" | "regressed" | "improved" | "worse";

export interface CheckDelta {
  code: AcceptCode;
  key: CheckKey;
  name: string;
  before: { pass: boolean; figure: number };
  now: { pass: boolean; figure: number };
  change: Change;
}

export interface Comparison {
  against: "baseline" | "previous";
  /** The result compared with. */
  record: AcceptIndexEntry;
  deltas: CheckDelta[];
  /** Checks failing now that passed before. */
  newFailures: AcceptCode[];
  /** DRC error types whose count changed: rule -> [before, now]. */
  drcChange: Record<string, [number, number]>;
}

export function acceptDir(projectDir: string): string {
  return join(boardHome(projectDir), "accept");
}

export async function readIndex(projectDir: string): Promise<AcceptIndexEntry[]> {
  const idx = await readJsonOrNull<AcceptIndexEntry[]>(join(acceptDir(projectDir), "index.json"));
  return Array.isArray(idx) ? idx : [];
}

export function compare(
  against: Comparison["against"],
  before: { entry: AcceptIndexEntry; result?: AcceptanceResult | null },
  now: { summary: Record<AcceptCode, boolean>; figures: Record<AcceptCode, number>; result: AcceptanceResult },
): Comparison {
  const deltas = CHECK_KEYS.map((key): CheckDelta => {
    const code = key.slice(0, 2) as AcceptCode;
    const b = { pass: before.entry.summary[code] ?? true, figure: before.entry.figures[code] ?? 0 };
    const n = { pass: now.summary[code], figure: now.figures[code] };
    const change: Change =
      b.pass && !n.pass ? "regressed" : !b.pass && n.pass ? "fixed" : n.pass ? "same" : n.figure < b.figure ? "improved" : n.figure > b.figure ? "worse" : "same";
    return { code, key, name: CHECK_NAMES[code as CheckCode], before: b, now: n, change };
  });
  const drcChange: Record<string, [number, number]> = {};
  const was = (before.result?.results.A2_drc["errors"] ?? {}) as Record<string, number>;
  const is = (now.result.results.A2_drc["errors"] ?? {}) as Record<string, number>;
  for (const rule of new Set([...Object.keys(was), ...Object.keys(is)]))
    if ((was[rule] ?? 0) !== (is[rule] ?? 0)) drcChange[rule] = [was[rule] ?? 0, is[rule] ?? 0];
  return {
    against,
    record: before.entry,
    deltas,
    newFailures: deltas.filter((d) => d.change === "regressed").map((d) => d.code),
    drcChange,
  };
}

/** Only a measurement of the onboarded design and board can serve as its baseline. */
export function pickBaseline(index: readonly AcceptIndexEntry[], onboarded: Pick<OnboardRecord, "boardHash" | "pcb"> | null, pcb?: string | null): AcceptIndexEntry | null {
  if (onboarded?.pcb && pcb && onboarded.pcb !== pcb) return null;
  return onboarded?.boardHash ? index.find((e) => e.boardHash === onboarded.boardHash && (!onboarded.pcb || !e.pcb || e.pcb === onboarded.pcb)) ?? null : null;
}

/** Measure an unmeasured board before editing; this never substitutes for a lost onboarding baseline. */
export async function baselineMissing(projectDir: string, pcb?: string): Promise<boolean> {
  const onboarded = await readOnboardRecord(projectDir);
  if (!onboarded) return true;
  const files = await locateProject(projectDir, pcb);
  const board = relative(projectDir, files.pcb).split(sep).join("/");
  const was = onboarded.pcb ?? basename(onboarded.source.replaceAll("\\", "/"));
  if (board !== was) return false;
  return !(await readIndex(projectDir)).some((e) => !e.pcb || e.pcb === board);
}

export function baselineRecovery(hasOnboarding: boolean): string {
  return "Run board_check to record a native KiCad measurement of the saved board.";
}
export const MISSING_BASELINE = `There is no record of the board as onboarded; ${baselineRecovery(true)}`;

export type DrcProvider = (opts: { board: string; parity: boolean; outFile: string }) => Promise<DrcInput>;

export interface AcceptRun {
  entry: AcceptIndexEntry;
  result: AcceptanceResult;
  /** Against the board as onboarded; null when this run is that baseline. */
  baseline: Comparison | null;
  /** Missing historical evidence, with an explicit recovery choice. */
  baselineUnavailable?: string;
  /** Against the run before this one; null for the first run. */
  previous: Comparison | null;
  /** True when the design files changed while the check ran (the result is for an older state). */
  changedDuringRun: boolean;
  recordPath: string;
}

async function loadResult(projectDir: string, e: AcceptIndexEntry): Promise<AcceptanceResult | null> {
  return readJsonOrNull<AcceptanceResult>(join(projectDir, e.file));
}

export interface AcceptanceState {
  kicad?: { errors:number; warnings:number; unconnected:number; parity:number };
  beforeKicad?: { errors:number; warnings:number; unconnected:number; parity:number };
  newItems?: { errors:number; unconnected:number; parity:number };
  state: "none" | "current" | "stale";
  failing: string[];
  pass: boolean;
  baseline: "known" | "unknown";
  baselineFailing: string[];
  baselineRecovery?: string;
  /** Proven regressions only; empty when baseline is unknown. */
  regressions: string[];
  at?: string;
  parityChecked?: false;
}

/** What a saved acceptance result is matched against: the board file measured and the full design hash now. */
export interface SavedBoard {
  /** The board file's sha256 (null when it cannot be read). */
  sha256: string | null;
  /** The board, project-relative with "/". */
  pcb: string | null;
  /** `designHash(...).design`: board, schematics, project and rule files. */
  design: string | null;
}

export async function savedBoard(projectDir: string, pcb?: string): Promise<SavedBoard> {
  const files = await locateProject(projectDir, pcb).catch(() => null);
  const bytes = files ? await readFile(files.pcb).catch(() => null) : null;
  const design = await designHash(projectDir).then((d) => d.design, () => null);
  return { sha256: bytes ? createHash("sha256").update(bytes).digest("hex") : null, pcb: files ? relative(projectDir, files.pcb).split(sep).join("/") : null, design };
}

/**
 * A saved result is of the board as it is now: the same board file (content and, when recorded, name) and the same
 * design hash (so a schematic, native rule change makes it stale). Records written before the design hash was
 * kept fall back to the board file alone.
 */
export function matchesSavedBoard(e: { sha256?: string | null; designHash?: string; pcb?: string }, now: SavedBoard): boolean {
  if (!now.sha256 || e.sha256 !== now.sha256) return false;
  if (e.pcb && e.pcb !== now.pcb) return false;
  return !e.designHash || e.designHash === now.design;
}

/** A result's verdicts as they count for done: a run that skipped schematic parity never passes A3. */
export function countedSummary<T extends Record<string, boolean>>(e: { summary?: T; parityChecked?: boolean }): Record<string, boolean> {
  const sum: Record<string, boolean> = { ...(e.summary ?? {}) };
  if (e.parityChecked === false) {
    const keys = Object.keys(sum).filter((k) => k.startsWith("A3"));
    for (const k of keys.length ? keys : ["A3"]) sum[k] = false;
  }
  return sum;
}

/** The newest result of the saved board and design (else the newest result, stale). */
export async function readAcceptanceState(projectDir: string, pcb?: string): Promise<AcceptanceState> {
  const index = await readIndex(projectDir);
  const last = index[index.length - 1];
  if (!last) return { state: "none", baseline: "unknown", failing: [], pass: false, baselineFailing: [], regressions: [] };
  const now = await savedBoard(projectDir, pcb);
  const hit = [...index].reverse().find((e) => matchesSavedBoard(e, now));
  const entry = hit ?? last;
  const onboarding = await readOnboardRecord(projectDir);
  const base = pickBaseline(index, onboarding, now.pcb);
  const failing = Object.entries(countedSummary(entry)).filter(([, ok]) => !ok).map(([k]) => k);
  const baselineFailing = Object.entries(base ? countedSummary(base) : {}).filter(([, ok]) => !ok).map(([k]) => k);
  return {
    state: hit ? "current" : "stale",
    failing,
    pass: !!hit && failing.length === 0,
    baseline: base ? "known" : "unknown",
    baselineFailing,
    regressions: base ? failing.filter((k) => !baselineFailing.includes(k)) : [],
    ...(!base ? { baselineRecovery: baselineRecovery(!!onboarding?.boardHash) } : {}),
    ...(entry.at ? { at: entry.at } : {}),
    ...(entry.parityChecked === false ? { parityChecked: false as const } : {}),
  };
}
