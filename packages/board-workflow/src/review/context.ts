/** What a review run holds while its checks run: the project, its design hash, the kicad-cli and the shared readings. */
import { isAbsolute, join } from "node:path";
import { readdir, readFile } from "node:fs/promises";
import { readBoard, type Board } from "../board";
import { parseSexpr, type SNode } from "../sexpr";
import type { OperationRules, OperationInputs } from "../operation-input-types";
import { boardHome, designHash, exists, readJsonOrNull, type ProjectFiles } from "../files";
import { boardParts, type Part } from "./geometry";
import type { Comp } from "./netlist";
import type { CheckResult, ReviewConfig } from "./types";
import { createHash } from "node:crypto";

export interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface BomRecord {
  line: string;
  refs: string[] | string;
  value?: string;
  status?: string;
  reason?: string;
  risks?: unknown[];
  owner?: unknown[];
  evidence?: string[];
  checks?: { datasheet?: string; description?: string };
  /** Test pad / solder jumper copper with nothing to buy, as the BOM check decided it (no CPL row). */
  copper_only?: boolean;
}

/** The release stage's BOM decisions (bomcheck's `bom-decisions.json`), as the review reads them. */
export interface BomDecisions {
  records: BomRecord[];
  lines?: number;
  placements?: number;
  summary?: unknown;
  /** Set when the decisions are not of the board under review (why): the review does not trust their lines. */
  stale?: string;
}

export interface InterconnectVerdict {
  state: string;
  blocked: Array<{ id: string; body: string }>;
  text: string;
}

/** Everything outside the review's own files: kicad-cli and the optional hooks other stages (or a host) provide. */
export interface ReviewEnv {
  /** Run kicad-cli with these arguments; a non-zero exit is a result, not a throw. */
  kicad(args: string[]): Promise<CliResult>;
  kicadVersion: string;
  /** The BOM decisions for this design (release stage), or null when none exist. */
  bom?(ctx: ReviewCtx): Promise<BomDecisions | null>;
  /** The interconnect release gate. A standalone project has none (contract hook; default: none). */
  interconnect?(ctx: ReviewCtx): Promise<InterconnectVerdict | null>;
  /** Run checks.d / review.custom shell commands. Off by default: a project's data file must not run code unasked. */
  trustCustom?: boolean;
  signal?: AbortSignal;
}

export interface ReviewProject {
  dir: string;
  stem: string;
  name: string;
  pcb: string;
  sch: string;
  cfg: ReviewConfig;
  files: ProjectFiles;
}

export const reviewHome = (dir: string) => join(boardHome(dir), "review");

export class ReviewCtx {
  hash = "";
  files: Record<string, string> = {};
  comps: Map<string, Comp> | null = null;
  /** Path of this run's DRC report, once the drc check has run. */
  drc: string | null = null;
  bom: BomDecisions | null = null;
  oraclePins: Record<string, number> = {};
  cardsMatched: Map<string, Array<[string, string]>> = new Map();
  impedanceRows: Array<[string, string, number | null, number | null]> = [];
  results: CheckResult[] = [];
  pcbText = "";
  root!: SNode;
  board!: Board;
  requirements: OperationInputs | null = null;
  acceptance: OperationRules | null = null;
  ownerInputSource: string | null = null;
  inputNotes: string[] = [];
  private _parts: Part[] | null = null;

  constructor(
    readonly project: ReviewProject,
    readonly out: string,
    readonly offline: boolean,
    readonly env: ReviewEnv,
  ) {}

  async load(): Promise<void> {
    this.acceptance = null;
    this.ownerInputSource = null;
    this.inputNotes = [];
    this.pcbText = await readFile(this.project.pcb, "utf8");
    this.root = parseSexpr(this.pcbText);
    this.board = readBoard(this.root);
    const intentFile = join(boardHome(this.project.dir), "review", "intent.json");
    const intent = await readJsonOrNull<import("./types").Intent>(intentFile);
    const input = intent?.review_inputs;
    if (input?.source?.trim()) {
      this.acceptance = input.data as OperationRules;
      this.ownerInputSource = `${intentFile}#review_inputs: ${input.source}`;
    }
    const legacy = join(boardHome(this.project.dir), "requirements");
    if ((await readdir(legacy).catch(() => [])).some(n => n.endsWith(".json")))
      this.inputNotes.push("legacy requirement file present, not read");

  }

  parts(): Part[] {
    return (this._parts ??= boardParts(this.root));
  }

  findingsSoFar() {
    return this.results.flatMap((r) => r.findings);
  }
}

// Track creation and deletion of review settings even when neither file exists.
export const REVIEW_SETTINGS = [".fabdesk/board/review/intent.json", ".fabdesk/board/review/config.json"];

/** The one design hash: board, schematics, project files, rule files, plus `review.hash_extra` files. */
export async function reviewHash(project: Pick<ReviewProject, "dir" | "cfg">): Promise<{ hash: string; files: Record<string, string> }> {
  const d = await designHash(project.dir);
  const extra = [...new Set([...REVIEW_SETTINGS, ...(project.cfg.hash_extra ?? [])])];
  const files = { ...d.files };
  for (const rel of extra) {
    const p = isAbsolute(rel) ? rel : join(project.dir, rel);
    files[rel] = (await exists(p)) ? createHash("sha256").update(await readFile(p)).digest("hex") : "MISSING";
  }
  if (!extra.length) return { hash: d.design, files: { ...files } };
  return { hash: createHash("sha256").update(d.design + JSON.stringify(Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))))).digest("hex"), files };
}
