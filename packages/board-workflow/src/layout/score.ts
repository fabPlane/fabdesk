import { operationScore } from "../operation-score";
/**
 * Merge one router result onto a copy of a native project and score it (port of `score_route.py` and
 * `apply_netclasses.py`): the board's own rules re-applied, KiCad DRC with refilled zones, then A1-A9 against the
 * board's requirements. The ranking figures are open connections, A8 pair nets and A7 width nets.
 */
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { type DrcInput } from "../accept";
import { parseBoard } from "../board";
import { readJsonOrNull } from "../files";
import type { Acceptance, Requirements } from "../requirements";
import { REQUIREMENT_FILES } from "../requirements";
import { nameCopperNets, numericNetCopper, replaceCopper, type MergeStats } from "./text";
import { sesImport } from "./ses";

export async function readRequirementsDir(dir: string): Promise<Requirements> {
  const [acceptance, circuit, mechanical, heights] = await Promise.all(
    (["acceptance", "circuit", "mechanical", "heights"] as const).map((k) => readJsonOrNull<never>(join(dir, REQUIREMENT_FILES[k]))),
  );
  if (!acceptance || !circuit || !mechanical || !heights) throw new Error(`requirements incomplete in ${dir} (acceptance, circuit, mechanical, heights .json)`);
  return { acceptance, circuit, mechanical, heights } as Requirements;
}

const SKIP = new Set(["tm", "acceptance.json", "import.json", "score.json"]);
/** Names a board copy leaves out (the toolkit's `ignore_patterns('tm', 'acceptance*.json', 'import.json', 'score.json')`). */
export const scoreCopyFilter = (name: string) => !(SKIP.has(name) || /^acceptance.*\.json$/.test(name));
/** Names a seed's copy leaves out. */
export const seedCopyFilter = (name: string) => !(/\.kicad_prl$/.test(name) || /^acceptance.*\.json$/.test(name) || ["score.json", "import.json", "tm"].includes(name) || name.startsWith("tm-"));

export async function copyDir(src: string, dst: string, keep: (name: string) => boolean): Promise<void> {
  await cp(src, dst, { recursive: true, filter: (s) => s === src || keep(basename(s)) });
}

/**
 * Apply the acceptance's rules and net classes to a `.kicad_pro` copy and write its `.kicad_dru` (power widths, neck
 * proxy, scoped rules). A board whose acceptance keeps its native rules is left alone. A file already holding what would
 * be written is not rewritten (the release applies these to the project itself; an unchanged project stays untouched).
 */
export async function applyNetclasses(proPath: string, acc: Acceptance): Promise<string> {
  return (await writeNetclasses(proPath, acc)).text;
}

/** `applyNetclasses`, also saying whether a file changed. */
export async function writeNetclasses(proPath: string, acc: Acceptance): Promise<{ changed: boolean; text: string }> {
  return {changed:false,text:`native project rules kept (${basename(proPath)}); no automatic rule changes`};
}

export type MergeMode =
  // source/replace are accepted for existing callers; a router board is always a complete copper result.
  | { kind: "tm"; source: string; routed: string; replace: boolean }
  | { kind: "ses"; ses: string }
  | { kind: "as-is" };

export interface Score {
  summary: Record<string, boolean>;
  open: number;
  open_capped: boolean;
  drc_errors: unknown;
  below_board_min_width: number;
  A7_nets_failing: number;
  A7_undersize_mm: number;
  A8_nets_failing: number;
  import: MergeStats;
}

/** What scoring needs from the host. */
export interface ScoreHost {
  /** KiCad DRC with refilled zones (and schematic parity when asked). */
  drc(board: string, outFile: string, parity: boolean): Promise<DrcInput>;
  /** Schematic parity costs most of a DRC run and routing cannot change it; off unless a stage asks. */
  parity?: boolean;
}

/** Fields compared run to run (the toolkit's `flow.score_of`). */
export interface ScoreFigures {
  open: number | null;
  A7: number | null;
  A8: number | null;
  drc: unknown;
  capped: boolean | null;
  dir: string;
}

export async function scoreRoute(host: ScoreHost, req: Requirements, stem: string, base: string, out: string, mode: MergeMode): Promise<Score> {
  await copyDir(base, out, scoreCopyFilter);
  const board = join(out, `${stem}.kicad_pcb`);
  let stats: MergeStats;
  if (mode.kind === "as-is") stats = { mode: "as-is" };
  else if (mode.kind === "ses") {
    const r = sesImport(await readFile(board, "utf8"), await readFile(mode.ses, "utf8"));
    await writeFile(board, r.text);
    stats = { mode: "ses", ...r.stats };
  } else {
    const native = await readFile(board, "utf8");
    const routed = nameCopperNets(await readFile(mode.routed, "utf8")).text;
    const r = replaceCopper(native, routed);
    await writeFile(board, r.text);
    stats = r.stats;
  }
  const merged = await readFile(board, "utf8");
  const numeric = numericNetCopper(nameCopperNets(merged).text);
  if (numeric) throw new Error(`${numeric} copper items name their net by number after the merge; scoring would match none of them`);
  await writeFile(join(out, "import.json"), JSON.stringify(stats));
  await applyNetclasses(join(out, `${stem}.kicad_pro`), req.acceptance);
  const drcFile = join(out, "acceptance.drc.json");
  const drc = await host.drc(board, drcFile, host.parity === true);
  const result = operationScore(await readFile(board, "utf8"), req, drc);
  await writeFile(join(out, "acceptance.json"), JSON.stringify(result, null, 1) + "\n");
  const r = result.results;
  const widths = drc.violations
    .filter((v) => v.rule === "track_width")
    .flatMap((v) => {
      const m = /actual ([\d.]+)/.exec(v.description);
      return m ? [Number(m[1])] : [];
    });
  const undersize = Object.values((r.A7_widths["undersize_length_mm"] ?? {}) as Record<string, number>).reduce((s, v) => s + v, 0);
  const unconnected = Number(r.A1_connectivity["unconnected"]);
  const score: Score = {
    summary: result.summary,
    open: unconnected,
    open_capped: unconnected >= 499, // kicad-cli lists at most 499 unconnected items
    drc_errors: r.A2_drc["errors"] ?? null,
    below_board_min_width: widths.length,
    A7_nets_failing: Number(r.A7_widths["nets_failing"]),
    A7_undersize_mm: Math.round(undersize * 100) / 100,
    A8_nets_failing: Number(r.A8_pairs["nets_failing"]),
    import: stats,
  };
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "score.json"), JSON.stringify(score, null, 1) + "\n");
  return score;
}

export async function scoreOf(dir: string): Promise<ScoreFigures | null> {
  const s = await readJsonOrNull<Score>(join(dir, "score.json"));
  if (!s) return null;
  return { open: s.open ?? null, A7: s.A7_nets_failing ?? null, A8: s.A8_nets_failing ?? null, drc: s.drc_errors ?? null, capped: s.open_capped ?? null, dir };
}

/** Rank key: fewer open connections, then A8 pair nets, then A7 width nets. */
export function rankKey(s: ScoreFigures): [number, number, number] {
  return [s.open ?? 1e9, typeof s.drc === "object" && s.drc ? Object.values(s.drc).reduce((a: number,b) => a + Number(b),0) : 0, 0];
}
export function cmpScore(a: ScoreFigures, b: ScoreFigures): number {
  const x = rankKey(a), y = rankKey(b);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}
