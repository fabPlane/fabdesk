import {projectPairFigures, pairLengthChanges, pairLengthLines, PAIR_LENGTH_BASIS, type PairLengthChange} from "./pair-facts";
/**
 * Last-mile search bench: every experiment is retained and measured.
 * Ranking proposes the best improvement; accept can continue any named board.
 * Saving is a separate host transaction.
 */
import { editLedgerFile, EDIT_LEDGER_REFERENCE } from "../edit/ledger";
import { editContractMessage, editReply } from "../edit/measurements";
import { cp, mkdir, readFile, readdir, rm, stat, writeFile, copyFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isInside } from "../files";
import { runsKrtPlan, stepsFor, type Step } from "./actions";
import { compareKeys, figureLine, gate, keyOf, NOT_FEWER, type Figures, type GateSlack, type OpenItem } from "./gate";
import { hostMemory } from "../sysinfo";
import { boardGridShape, routerFootprint, type RouterFootprint } from "../layout/footprint";
import { changedCopperNets, copperItems, newCopperItems } from "../layout/text";
import { AVOID_LAYER_COST } from "../layout/plan";
import { avoidLayersFor, boardPours, pourSplits, splitLine, trackLengthByLayer, tracksOf, type Pour, type PourSplit, type Track } from "./pours";
import { findEditContext } from "../edit/context";
import { revertNets } from "../edit/diff";

export interface Scored {
  figures: Figures;
  opens: OpenItem[];
  parityCount?: number;
  /** The checks' verdicts (A1_connectivity ... A9_heights) and the A8 pair counts, for validate. */
  summary: Record<string, boolean>;
  pairsOverSkewLimit: number | null;
  parityChecked: boolean;
  /** A8 as the loop reads it: pairs to re-route and the nets with an A8 failure. */
  a8: { toReroute: Array<[string, string]>; failing: string[] };
}

const scorerIds = new WeakMap<object, string>();
function scorerKey(scorer: Scorer): string {
  if (scorer.cacheKey) return scorer.cacheKey;
  let key = scorerIds.get(scorer); if (!key) { key = randomUUID(); scorerIds.set(scorer, key); }
  return key;
}

async function scoreContextKey(dir: string, scorer: Scorer): Promise<string> {
  const names = (await readdir(dir)).filter(name => /\.kicad_(pro|dru)$/.test(name)).sort();
  const rules = await Promise.all(names.map(async name => [name, await sha(join(dir,name))]));
  const ledgerFile = await editLedgerFile(dir);
  rules.push(["edit.json", ledgerFile ? await readFile(ledgerFile,"utf8") : ""]);
  for (const name of ["before-native-drc.json"]) rules.push([name, await readFile(join(dir,name), "utf8").catch(() => "")]);
  const baselineDir = join(dir,"before");
  for (const name of (await readdir(baselineDir, {recursive:true}).catch(() => [])).filter(n=>n.endsWith(".kicad_pcb"))) rules.push([`before/${name}`, await sha(join(baselineDir,name))]);
  return createHash("sha256").update(JSON.stringify([scorerKey(scorer),rules])).digest("hex");
}

export interface Scorer {
  /** Rules/model context controlling score reuse; absent means no persistent reuse. */
  cacheKey?: string;
  /** Score the board folder `dir` (its board file `pcb`): A1-A9 on a native DRC with refilled zones. `parity` adds schematic parity. */
  score(dir: string, pcb: string, o: { parity: boolean; signal?: AbortSignal }): Promise<Scored>;
}

export type StepOutcome = { dir: string; info?: Record<string, unknown>; skipped?: boolean } | { error: string };

export interface StepInput {
  /** The board folder the step starts from (accepted step or the previous step of the chain). */
  cur: string;
  /** Where the step writes its board folder (created by the engine). */
  out: string;
  /** The board the whole candidate began from ("{start}" in a repair's rip arguments). */
  start: string;
  pcb: string;
  signal: AbortSignal;
}

export interface StepEngine {
  run(step: Step, input: StepInput): Promise<StepOutcome>;
}

export interface BenchDeps {
  scorer: Scorer;
  pairOverrides?: import("../project-inputs").OperationOverrides;
  engine: StepEngine;
  /** Memory available now, GiB (default: `hostMemory()`, the same reading the resource governor uses). */
  availableGiB?: () => Promise<number>;
  onLine?: (line: string) => void;
  signal?: AbortSignal;
  /**
   * The layers a KRT plan's `@layers` routes on (the requirements' signal layers), when the host knows them: a `~avoid`
   * retry names only those (without it, every copper layer that qualifies, plane layers included, where it is a no-op).
   */
  routingLayers?: readonly string[];
}

export interface HistoryEntry {
  action: string;
  pair_lengths?: PairLengthChange[];
  dir: string;
  figures: Figures;
  wall_s: number;
}

export interface BenchState {
  src: string;
  pcb: string;
  pointer: number;
  tries: number;
  history: HistoryEntry[];
  log?: TryLog[];
  retainedHistory?: HistoryEntry[];
  /** Free-form data the host keeps with the workspace (project, design-file hashes at `new`). */
  meta?: Record<string, unknown>;
}

export interface CandidateRecord {
  name: string;
  pair_lengths?: PairLengthChange[];
  /** Nets whose copper this candidate changed that were not open on the board it started from (set by `try`). */
  otherNetsChanged?: string[];
  /** For a `~scoped` record: the candidate it was made from, with these nets' copper put back as they were. */
  scopedFrom?: { name: string; reverted: string[] };
  /** Nets this candidate left open that were connected on the start board, whose pour its new tracks cross (set by `try`). */
  pourSplits?: PourSplit[];
  /** For a `~avoid` record: the candidate it retries, with these layers kept out of reach of its KRT plans. */
  avoidFrom?: { name: string; layers: string[] };
  wall_s: number;
  figures?: Figures;
  rejected: string[];
  dir?: string;
  steps: Array<Record<string, unknown>>;
  error?: string;
}

export interface TryLog {
  try: number;
  from: number;
  wall_s: number;
  results: Array<Pick<CandidateRecord, "name" | "wall_s" | "figures" | "rejected" | "dir"> & Record<string, unknown>>;
}

export interface TryResult {
  lines: string[];
  from: Figures;
  candidates: CandidateRecord[];
  accepted: string | null;
  pointer: number;
  figures: Figures;
}

const COPY_SKIP = /^(tm|tm-.*|acceptance.*\.json|score\.json|import\.json|\.fabdesk|\.git|_autosave.*|.*\.lock|lastmile\.score\.json|\.lastmile|round\d+\.drc\.json|base\.drc\.json|3d_lib|.*\.3dshapes|.*\.(step|stp|wrl|pdf|png))$/;

export async function copyBoardFolder(src: string, dst: string): Promise<void> {
  // entry by entry: a workspace may live inside the project it was started from (`.fabdesk` is skipped)
  await mkdir(dst, { recursive: true });
  for (const e of await readdir(src, { withFileTypes: true }))
    if (e.name !== "edit.json" && e.name !== EDIT_LEDGER_REFERENCE && !COPY_SKIP.test(e.name)) await cp(join(src, e.name), join(dst, e.name), { recursive: true, filter: (p) => !COPY_SKIP.test(basename(p)) });
  const receipt = await editLedgerFile(src);
  // Never copy a receipt or reference verbatim: the relative path is rebased at every hop.
  await rm(join(dst,"edit.json"), {force:true});
  await rm(join(dst,EDIT_LEDGER_REFERENCE), {force:true});
  if (receipt) await writeJson(join(dst,EDIT_LEDGER_REFERENCE), {ledger:relative(dst,receipt).split("\\").join("/")});

}

/**
 * Parallel candidates and per-action time scaled to the board (toolkit size_limits). `footprint` is one router run's
 * memory and time on this board (layout/footprint.ts, from outline area x copper layers); without it a candidate is
 * taken as 0.06 GiB per MB of board file, which badly undercounts large-area boards.
 */
export function sizeLimits(o: { pcbBytes: number; availableGiB: number; jobs: number; budget?: number | undefined; opens: number; footprint?: { memGiB: number; budgetS: number } | undefined }) {
  const mb = o.pcbBytes / 1e6;
  const per = o.footprint?.memGiB ?? Math.max(0.5, 0.06 * mb);
  const fit = Math.max(1, Math.trunc((o.availableGiB - 2) / per));
  const jobs = Math.max(1, Math.min(o.jobs, fit));
  const budget = o.budget ?? Math.max(180, Math.min(1800, 6 * o.opens), o.footprint?.budgetS ?? 0);
  const notes: string[] = [];
  if (jobs < o.jobs) notes.push(`${jobs} candidate(s) at a time (board ${mb.toFixed(0)} MB, ~${per.toFixed(1)} GiB per router run, ${o.availableGiB.toFixed(1)} GiB available)`);
  if (o.budget === undefined && budget > 180) notes.push(`budget ${budget.toFixed(0)} s per action (${o.opens} opens)`);
  return { jobs, budget, note: notes.length ? "limits: " + notes.join("; ") : "" };
}

/** One router run's footprint on the board file (null when it cannot be read: the file-size rule applies). */
async function boardFootprint(file: string, bytes: number): Promise<RouterFootprint | undefined> {
  const text = await readFile(file, "utf8").catch(() => null);
  if (!text) return undefined;
  try {
    return routerFootprint(boardGridShape(text), bytes);
  } catch {
    return undefined;
  }
}

/** The host's available memory (Linux MemAvailable, macOS vm_stat, Windows os.freemem), the number the governor admits on. */
const memAvailableGiB = async (): Promise<number> => (await hostMemory()).availableGiB;

const slug = (s: string) => s.replace(/[^\w.+-]+/g, "_");
/** Stack order of a copper layer name: F.Cu, In1.Cu ... InN.Cu, B.Cu. */
const layerRank = (l: string) => (l === "F.Cu" ? 0 : l === "B.Cu" ? 1e6 : Number(/^In(\d+)\.Cu$/.exec(l)?.[1] ?? 5e5));

/**
 * One folder name per candidate of a try: actions that slug alike (`finish` twice, two regexes) or differ only in case
 * (one folder on a case-insensitive file system) get `-2`, `-3` ... so no two candidates write one folder.
 */
export function candidateSlugs(actions: readonly string[]): string[] {
  const used = new Set<string>();
  return actions.map((a) => {
    const base = slug(a);
    let s = base;
    for (let k = 2; used.has(s.toLowerCase()); k++) s = `${base}-${k}`;
    used.add(s.toLowerCase());
    return s;
  });
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

const sha = async (p: string) => createHash("sha256").update(await readFile(p)).digest("hex");

/** A folder's cached score: the scored board's sha256 with it, so a cache never answers for another board. */
type ScoreCache = Scored & { board_sha256: string; scorer_key: string };
const SCORE_CACHE = "lastmile.score.json";

export class Bench {
  private constructor(
    readonly ws: string,
    private st: BenchState,
    private readonly deps: BenchDeps,
  ) {}

  /**
   * `board`: start from this board file instead of srcDir's own `pcb` (the layout route stage's result, an edit
   * candidate): the folder copy brings the project's design files, then the named board is written over its board.
   * Without it a `new` given a routed board elsewhere scored the project's unrouted board (an s7-whole run: open 209
   * instead of the route stage's 18).
   */
  static async create(ws: string, srcDir: string, pcb: string, deps: BenchDeps, meta: Record<string, unknown> = {}, board?: string): Promise<{ bench: Bench; line: string }> {
    ws = resolve(ws);
    if (await stat(ws).catch(() => null)) throw new Error(`${ws} exists`);
    await mkdir(ws, { recursive: true });
    const s0 = join(ws, "s0");
    await copyBoardFolder(srcDir, s0);
    if (board && resolve(board) !== resolve(srcDir, pcb)) {
      // A new workspace from an edit must carry its original baseline and receipt, not mint a clean history.
      const context = await findEditContext(board, srcDir);
      const candidateDir = context?.dir;
      if (context && candidateDir) {
        await copyBoardFolder(candidateDir, s0);
        const baseline = join(candidateDir, "before", relative(candidateDir, resolve(board)));
        await mkdir(dirname(join(s0,"before",pcb)),{recursive:true});
        await copyFile(baseline, join(s0, "before", pcb));
      }
      await copyFile(resolve(board), join(s0, pcb));
    }
    const baseline = join(s0,"before",pcb);
    await copyFile(await stat(baseline).then(() => baseline, () => join(srcDir,pcb)), join(ws,"start-board.kicad_pcb"));
    const sc = await deps.scorer.score(s0, pcb, { parity: false, ...(deps.signal ? { signal: deps.signal } : {}) });
    await writeJson(join(s0, SCORE_CACHE), { ...sc, board_sha256: await sha(join(s0, pcb)), scorer_key: await scoreContextKey(s0,deps.scorer) } satisfies ScoreCache);
    const st: BenchState = {
      src: resolve(srcDir),
      pcb,
      pointer: 0,
      tries: 0,
      history: [{ action: "start", dir: s0, figures: sc.figures, wall_s: 0 }],
      meta,
    };
    const bench = new Bench(ws, st, deps);
    await bench.save();
    return { bench, line: `${basename(ws)}: ${figureLine(sc.figures)}` };
  }

  static async open(ws: string, deps: BenchDeps): Promise<Bench> {
    ws = resolve(ws);
    const text = await readFile(join(ws, "state.json"), "utf8").catch(() => null);
    if (!text) throw new Error(`${ws}: no workspace (board_route {action: "new"})`);
    const bench = new Bench(ws, JSON.parse(text) as BenchState, deps);
    if (await editLedgerFile(bench.dir)) {
      bench.st.history[bench.st.pointer]!.figures = (await bench.scoreDir(bench.dir)).figures;
    }
    return bench;
  }

  get state(): BenchState {
    return this.st;
  }
  get pointer() {
    return this.st.pointer;
  }
  get dir(): string {
    return this.st.history[this.st.pointer]!.dir;
  }
  get figures(): Figures {
    return this.st.history[this.st.pointer]!.figures;
  }
  get board(): string {
    return join(this.dir, this.st.pcb);
  }
  private say(l: string, lines?: string[]) {
    lines?.push(l);
    this.deps.onLine?.(l);
  }
  private async save() {
    this.st.history[this.st.pointer]!.pair_lengths = await this.pairChanges();
    await writeJson(join(this.ws, "state.json"), this.st);
  }

  async pairChanges(board = this.board, baseline?: string): Promise<PairLengthChange[]> {
    const snapshot = join(this.ws,"start-board.kicad_pcb");
    const start = baseline ?? await stat(snapshot).then(() => snapshot, () => join(this.st.history[0]!.dir, "before", this.st.pcb));
    const original = baseline ? start : await stat(start).then(() => start, () => join(this.st.history[0]!.dir, this.st.pcb));
    const [b,a] = await Promise.all([readFile(original,"utf8"),readFile(board,"utf8")]);
    const [bf,af] = await Promise.all([projectPairFigures(dirname(original),basename(original),b,this.deps.pairOverrides),projectPairFigures(dirname(board),basename(board),a,this.deps.pairOverrides)]);
    return pairLengthChanges(b,a,bf,af);
  }

  /**
   * Score a folder, caching the result beside it (the toolkit recomputed figures on every call; the figures are a pure
   * function of the board). The cache holds the board's sha256 and is used only while the board is that board.
   */
  async scoreDir(dir: string, parity = false): Promise<Scored> {
    const f = join(dir, SCORE_CACHE);
    const boardSha = await sha(join(dir, this.st.pcb));
    const contextKey = await scoreContextKey(dir,this.deps.scorer);
    if (!parity) {
      const cached = await readFile(f, "utf8").then((t) => JSON.parse(t) as Partial<ScoreCache>, () => null);
      if (cached?.board_sha256 === boardSha && (cached as ScoreCache & { scorer_key?: string }).scorer_key === contextKey) {
        const { board_sha256: _h, scorer_key: _key, ...sc } = cached as ScoreCache & { scorer_key?: string };
        return sc;
      }
    }
    const sc = await this.deps.scorer.score(dir, this.st.pcb, { parity, ...(this.deps.signal ? { signal: this.deps.signal } : {}) });
    if (!parity) await writeJson(f, { ...sc, board_sha256: await sha(join(dir,this.st.pcb)), scorer_key: await scoreContextKey(dir,this.deps.scorer) });
    return sc;
  }

  openNets(sc: Scored): string[] {
    return [...new Set(sc.opens.map((o) => o.net))].sort();
  }

  private async runCandidate(c: { name: string; steps: Step[]; slug: string }, cur: string, out: string, budget: number): Promise<CandidateRecord> {
    const t0 = Date.now();
    const rec: CandidateRecord = { name: c.name, wall_s: 0, rejected: [], steps: [] };
    const signal = AbortSignal.any([...(this.deps.signal ? [this.deps.signal] : []), AbortSignal.timeout(budget * 1000)]);
    let dir = cur;
    let i = 0;
    let partial: string | undefined;
    for (const st of c.steps) {
      i++;
      const stepOut = c.steps.length > 1 ? join(out, `s${i}`) : out;
      let r;
      try {
        signal.throwIfAborted(); // no next step once the budget is spent or the job is cancelled
        r = await this.deps.engine.run(st, { cur: dir, out: stepOut, start: cur, pcb: this.st.pcb, signal });
      } catch (e) {
        r = { error: signal.aborted && !this.deps.signal?.aborted ? "over the time budget" : e instanceof Error ? e.message : String(e) };
      }
      if (await stat(join(stepOut, this.st.pcb)).catch(() => null)) partial = stepOut;
      if ("error" in r) {
        rec.steps.push({ type: st.type, error: r.error });
        rec.error = r.error;
        break;
      }
      rec.steps.push({ type: st.type, ...(r.skipped ? { skipped: true } : {}), ...(r.info ?? {}) });
      dir = r.dir;
      partial = dir;
    }
    rec.wall_s = Math.round((Date.now() - t0) / 100) / 10;
    if (!rec.error && signal.aborted && !this.deps.signal?.aborted) rec.error = "over the time budget";
    // Keep loadable partial output, including an engine error after writing a board.
    const measured = partial ?? (!rec.error ? dir : undefined);
    if (measured) {
      rec.dir = measured;
      if (!this.deps.signal?.aborted) {
        try { const score=await this.scoreDir(measured); rec.figures=score.figures; }
        catch (e) { rec.error ??= e instanceof Error ? e.message : String(e); }
      }
    }
    return rec;
  }

  /**
   * Run alternatives under resource limits, retain scores and labels, and propose the best improvement.
   */
  async try(actions: string[], o: { noAccept?: boolean; jobs?: number; slackA8?: number; budget?: number; noScoped?: boolean; noAvoid?: boolean } = {}): Promise<TryResult> {
    const lines: string[] = [];
    const start = this.dir;
    const f0 = this.figures;
    this.st.tries++;
    // a try folder left by a run that never saved its state is not reused (its candidates belong to other boards)
    while (await stat(join(this.ws, `t${this.st.tries}`)).catch(() => null)) this.st.tries++;
    const tdir = join(this.ws, `t${this.st.tries}`);
    const slugs = candidateSlugs(actions);
    const cands = actions.map((name, k) => ({ name, steps: stepsFor(name), slug: slugs[k]! }));
    const t0 = Date.now();
    const pcbBytes = (await stat(join(start, this.st.pcb)).catch(() => null))?.size ?? 0;
    const footprint = await boardFootprint(join(start, this.st.pcb), pcbBytes);
    const lim = sizeLimits({ pcbBytes, availableGiB: await (this.deps.availableGiB ?? memAvailableGiB)(), jobs: o.jobs ?? 6, budget: o.budget, opens: f0.open, footprint });
    if (lim.note) this.say(lim.note, lines);
    const ran = await pool(cands, lim.jobs, (c) => this.runCandidate(c, start, join(tdir, c.slug), lim.budget));
    const stepsOf = new Map<CandidateRecord, Step[]>(ran.map((r, k) => [r, cands[k]!.steps]));
    const slack: GateSlack = { a8_slack: o.slackA8 ?? 0 };
    const before = new Set(this.openNets(await this.scoreDir(start)));
    const startText = await readFile(join(start, this.st.pcb), "utf8").catch(() => "");

    // Pour splits (fabdesk): a candidate whose new tracks cross the pour of a net it left open, a net that was connected,
    // split that pour when KiCad refilled it (jetson: `opens` closed the 4 TPM nets and islanded a /Power/USBPD2_HV pad).
    // Each one whose steps run KRT plans is retried once with the layers in question kept out of reach (`~avoid`).
    let startPours: { pours: Pour[]; copper: string[]; trackLength: Map<string, number> } | null = null;
    const startInfo = () => {
      if (!startPours) {
        const copper = boardGridShape(startText).copperLayers.sort((a, b) => layerRank(a) - layerRank(b));
        const tracks = tracksOf(copperItems(startText, ["segment", "arc"]).map(({ span }) => startText.slice(...span)));
        startPours = { copper, pours: boardPours(startText, copper), trackLength: trackLengthByLayer(tracks) };
      }
      return startPours;
    };
    /** Sets `pourSplits`; returns the candidate's new tracks when it left a connected net open (null otherwise). */
    const detect = async (r: CandidateRecord): Promise<Track[] | null> => {
      if (!r.figures || !r.dir || !startText) return null;
      const after = this.openNets(await this.scoreDir(r.dir));
      const fresh = after.filter((n) => !before.has(n));
      r.pourSplits = [];
      if (!fresh.length) return null;
      const candText = await readFile(join(r.dir, this.st.pcb), "utf8").catch(() => "");
      if (!candText) return null;
      const tracks = tracksOf(newCopperItems(startText, candText, ["segment", "arc"]));
      r.pourSplits = pourSplits(startInfo().pours, tracks, fresh);
      return tracks;
    };
    const retries: Array<{ from: CandidateRecord; cand: { name: string; steps: Step[]; slug: string }; layers: string[] }> = [];
    for (const [k, r] of ran.entries()) {
      const tracks = await detect(r);
      const steps = cands[k]!.steps;
      if (o.noAvoid || !tracks || !r.pourSplits?.length || !steps.some(runsKrtPlan)) continue;
      const info = startInfo();
      const layers = avoidLayersFor({ splits: r.pourSplits, pours: info.pours, newTracks: tracks, trackLength: info.trackLength, openBefore: before, copperLayers: info.copper, routingLayers: this.deps.routingLayers });
      if (!layers.length) continue;
      const name = `${r.name}~avoid:${layers.join(",")}`;
      retries.push({ from: r, layers, cand: { name, slug: `${cands[k]!.slug}~avoid`, steps: steps.map((st) => (runsKrtPlan(st) ? { ...st, avoidLayers: layers } : st)) } });
    }
    const retried = new Map<CandidateRecord, CandidateRecord>();
    if (retries.length) {
      const out = await pool(retries, lim.jobs, (x) => this.runCandidate(x.cand, start, join(tdir, x.cand.slug), lim.budget));
      for (const [i, rec] of out.entries()) {
        const x = retries[i]!;
        rec.avoidFrom = { name: x.from.name, layers: x.layers };
        stepsOf.set(rec, x.cand.steps);
        await detect(rec);
        retried.set(x.from, rec);
      }
    }

    // nets whose copper a candidate changed beyond the ones that were open: what a "change only this" task must see.
    // Each such candidate that closed opens also gets a scoped sibling with those nets' copper put back as it was (what agents did by hand
    // on held-out reroutes: the router closed the opens but rewrote other nets, or crossed them), scored like any other;
    // it goes first so that on equal figures the smaller change wins (a `~avoid` retry goes before the candidate it retries).
    const recs: CandidateRecord[] = [];
    for (const r of ran.flatMap((x) => [...(retried.has(x) ? [retried.get(x)!] : []), x])) {
      if (r.figures && r.dir && startText) {
        const candText = await readFile(join(r.dir, this.st.pcb), "utf8").catch(() => "");
        r.otherNetsChanged = candText ? changedCopperNets(startText, candText).filter((n) => !before.has(n)) : [];
        // only for a router or repair step (KRT, repair, fill) that closed opens or otherwise improved the board (a
        // shorts pass that cleared a crossing but rewrote 17 power nets, jetson): a step meant to change other nets
        // (tighten, pair ops, nudge) would just be undone, at the cost of another whole-board score
        // a step whose plan routes pairs (route_diff: pairs, bundle, reroute ...) is meant to rewrite those pair nets, which
        // were not open: its scoped sibling would only put them back (a wasted whole-board score, DRC-dirty)
        const pairStage = (st: Step) => ((st.plan as { stages?: Array<{ tool?: string }> } | undefined)?.stages ?? []).some((g) => g.tool === "route_diff");
        const routerish = (stepsOf.get(r) ?? []).every((st) => (st.type === "krt" || st.type === "repair" || st.type === "fill") && !pairStage(st));
        const improved = r.figures.open < f0.open || compareKeys(keyOf(r.figures), keyOf(f0)) < 0;
        if (r.otherNetsChanged.length && routerish && improved && !o.noScoped) {
          const sdir = `${r.dir}~scoped`;
          const sc: CandidateRecord = { name: `${r.name}~scoped`, wall_s: r.wall_s, rejected: [], steps: [], scopedFrom: { name: r.name, reverted: r.otherNetsChanged } };
          try {
            await rm(sdir, { recursive: true, force: true });
            await copyBoardFolder(r.dir, sdir);
            await writeFile(join(sdir, this.st.pcb), revertNets(startText, candText, r.otherNetsChanged));
            const t1 = Date.now();
            sc.figures = (await this.scoreDir(sdir)).figures;
            sc.dir = sdir;
            sc.wall_s = Math.round((r.wall_s + (Date.now() - t1) / 1000) * 10) / 10;
            sc.otherNetsChanged = [];
            await detect(sc);
          } catch (e) {
            sc.error = e instanceof Error ? e.message : String(e);
          }
          recs.push(sc);
        }
      }
      recs.push(r);
    }
    this.say(`from  ${figureLine(f0)}`, lines);
    for (const r of recs) r.rejected = [...(r.error ? [r.error.slice(-160).replaceAll("\n", " ")] : []), ...(r.figures ? gate(r.figures, f0, slack) : [])];
    // Pour splits and regression labels affect rank only; every scored result remains selectable.
    const splitRank = (r: CandidateRecord) => (r.pourSplits?.length ? 1 : 0);
    const nativeLabel = (r:CandidateRecord) => !!r.error || r.rejected.some(label=>label.startsWith("new DRC class"));
    const cost = (r:CandidateRecord) => r.rejected.filter(label=>/^(A7 worse|A8 worse|pair worse)/.test(label)).length;
    const ok = recs.filter((r) => r.figures).sort((a, b) => Number(nativeLabel(a))-Number(nativeLabel(b)) || splitRank(a) - splitRank(b) || compareKeys(keyOf(a.figures!), keyOf(b.figures!)) || cost(a)-cost(b));
    let pairBasisShown = false;
    for (const r of recs) {
      if (!r.figures) {
        this.say(`  ${r.name.padEnd(28)} ${r.wall_s.toFixed(0).padStart(5)}s  FAILED: ${r.rejected[0]}`, lines);
        lines.push(r.dir ? `    folder ${relative(typeof this.st.meta?.project === "string" ? this.st.meta.project : this.st.src,r.dir).split(sep).join("/")}` : "    folder unavailable (no candidate board produced)");
        continue;
      }
      r.pair_lengths = await this.pairChanges(join(r.dir!,this.st.pcb), join(start,this.st.pcb));
      const after = new Set(this.openNets(await this.scoreDir(r.dir!)));
      const closed = [...before].filter((n) => !after.has(n)).sort();
      const fresh = [...after].filter((n) => !before.has(n)).sort();
      r.otherNetsChanged ??= [];
      const others = r.avoidFrom
        ? `retry of ${r.avoidFrom.name} with ${r.avoidFrom.layers.join(", ")} kept out of reach (inner layers left out, outer at cost ${AVOID_LAYER_COST})${r.otherNetsChanged.length ? `; also changed ${r.otherNetsChanged.length} other net(s): ${r.otherNetsChanged.slice(0, 6).join(", ")}${r.otherNetsChanged.length > 6 ? ", ..." : ""}` : ""}`
        : r.scopedFrom
        ? `${r.scopedFrom.name} with ${r.scopedFrom.reverted.length} other net(s) put back: ${r.scopedFrom.reverted.slice(0, 6).join(", ")}${r.scopedFrom.reverted.length > 6 ? ", ..." : ""}`
        : r.otherNetsChanged.length
        ? `also changed ${r.otherNetsChanged.length} other net(s): ${r.otherNetsChanged.slice(0, 6).join(", ")}${r.otherNetsChanged.length > 6 ? ", ..." : ""}`
        : "";
      const delta = [closed.length ? `closed ${closed.join(", ")}` : "", fresh.length ? `NEW open ${fresh.join(", ")}` : "", splitLine(r.pourSplits ?? []), others].filter(Boolean).join("; ");
      const verdict = [ok[0] === r && !o.noAccept && !nativeLabel(r) && compareKeys(keyOf(r.figures),keyOf(f0))<0 ? "applied" : "not applied", ...r.rejected].join("; ");
      this.say(`  ${r.name.padEnd(28)} ${r.wall_s.toFixed(0).padStart(5)}s  ${figureLine(r.figures)}  -> ${verdict}${delta ? `  [${delta}]` : ""}`, lines);
      if(r.pair_lengths.length && !pairBasisShown) {this.say(PAIR_LENGTH_BASIS,lines);pairBasisShown=true;}
      for (const line of pairLengthLines(r.pair_lengths,false)) this.say(`    ${line}`, lines);
      // Invocation details belong to the final reply, never the progress callback.
      lines.push(`    folder ${relative(typeof this.st.meta?.project === "string" ? this.st.meta.project : this.st.src,r.dir!).split(sep).join("/")}`);
    }
    (this.st.log ??= []).push({
      try: this.st.tries,
      from: this.st.pointer,
      wall_s: Math.round((Date.now() - t0) / 100) / 10,
      results: recs.map((r) => ({ name: r.name, wall_s: r.wall_s, pair_lengths: r.pair_lengths, ...(r.figures ? { figures: r.figures } : {}), rejected: r.rejected, ...(r.dir ? { dir: r.dir } : {}), ...(r.otherNetsChanged ? { other_nets_changed: r.otherNetsChanged } : {}), ...(r.pourSplits?.length ? { pour_splits: r.pourSplits } : {}), ...(r.avoidFrom ? { avoid_from: r.avoidFrom } : {}) })),
    });
    const best = ok[0];
    if (best && !o.noAccept && !nativeLabel(best) && !this.deps.signal?.aborted && compareKeys(keyOf(best.figures!), keyOf(f0)) < 0) {
      this.st.retainedHistory = [...(this.st.retainedHistory ?? []), ...this.st.history.slice(this.st.pointer + 1)];
      this.st.history = [...this.st.history.slice(0, this.st.pointer + 1), { action: best.name, dir: best.dir!, figures: best.figures!, wall_s: best.wall_s }];
      this.st.pointer++;
      this.say(`now   step ${this.st.pointer}: ${figureLine(best.figures!)}   (${Math.round((Date.now() - t0) / 1000)}s)`, lines);
    } else this.say(`now   unchanged (step ${this.st.pointer})   (${Math.round((Date.now() - t0) / 1000)}s)`, lines);
    await this.save();
    if ((this.figures.keep && (this.figures.keep.violations.length || this.figures.keep.advice?.length))) this.say(editReply(editContractMessage(this.figures.keep, this.ws, { ...(this.figures.keepContext?.scopeNets ? {scopeNets:this.figures.keepContext.scopeNets} : {}), candidate: this.dir, planId: this.figures.keepContext?.planId ?? "", record: join(this.dir, ".lastmile", "keep.json") }), this.dir, this.figures.keepContext?.planId ?? "", this.ws), lines);
    let adviceShown = !!(this.figures.keep && (this.figures.keep.violations.length || this.figures.keep.advice?.length));
    for (const r of recs) if (r.dir && (r.figures?.keep && (r.figures.keep.violations.length || r.figures.keep.advice?.length)) && r.dir !== this.dir) { this.say(editReply(editContractMessage(r.figures.keep, this.ws, { ...(r.figures.keepContext?.scopeNets ? {scopeNets:r.figures.keepContext.scopeNets} : {}), candidate: r.dir, planId: r.figures.keepContext?.planId ?? "", includeNextSteps: !adviceShown, record: join(r.dir!, ".lastmile", "keep.json") }), r.dir, r.figures.keepContext?.planId ?? "", this.ws), lines); adviceShown = true; }
    lines.push('Accept/continue: board_route {"action":"accept","workspace":"<ws>","candidate":"<folder>"}; add "adopt":true to save.');
    return { lines, from: f0, candidates: recs, accepted: best && !o.noAccept && this.dir === best.dir ? best.name : null, pointer: this.st.pointer, figures: this.figures };
  }

  /**
   * Per-pair loop: each round, one candidate per pair still failing A8 (`template` with `{pair}` = a regex for that pair),
   * plus clusters of pairs whose pad areas lie within 1 mm and all of them together, all from the current board in
   * parallel; the gate accepts the best; repeat until a round accepts nothing.
   */
  async loop(
    template: string,
    o: { pairs?: string; maxRounds?: number; jobs?: number; budget?: number; padBoxes?: (dir: string, nets: string[]) => Promise<[number, number, number, number] | null> } = {},
  ): Promise<string[]> {
    const lines: string[] = [];
    const t0 = Date.now();
    for (let rnd = 1; rnd <= (o.maxRounds ?? 6); rnd++) {
      const a8 = await this.a8Failing();
      let failing = a8;
      if (o.pairs) failing = failing.filter((p) => p.some((n) => new RegExp(o.pairs!).test(n)));
      if (!failing.length) {
        this.say("loop: no failing pairs left", lines);
        break;
      }
      const esc = (n: string) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("\\+", ".");
      let groups: Array<Array<[string, string]>> = failing.map((p) => [p]);
      if (failing.length > 1) {
        // pairs whose pad areas lie within 1 mm interact: also as one candidate per cluster, and all together
        const cl = new Map<string, Array<[string, string]>>();
        if (o.padBoxes) {
          const box = new Map<string, [number, number, number, number]>();
          for (const p of failing) {
            const b = await o.padBoxes(this.dir, [...p]);
            if (b) box.set(p.join("|"), b);
          }
          const par = new Map(failing.map((p) => [p.join("|"), p.join("|")]));
          const find = (x: string): string => (par.get(x) === x ? x : find(par.get(x)!));
          for (let i = 0; i < failing.length; i++)
            for (const q of failing.slice(i + 1)) {
              const A = box.get(failing[i]!.join("|"));
              const B = box.get(q.join("|"));
              if (A && B && A[0] <= B[2] && B[0] <= A[2] && A[1] <= B[3] && B[1] <= A[3]) par.set(find(failing[i]!.join("|")), find(q.join("|")));
            }
          for (const p of failing) (cl.get(find(p.join("|"))) ?? cl.set(find(p.join("|")), []).get(find(p.join("|")))!).push(p);
        }
        groups = [...groups, ...[...cl.values()].filter((g) => g.length > 1 && g.length < failing.length), failing];
      }
      const acts = groups.map((g) => template.replace("{pair}", "^(" + g.map((p) => esc(p[0])).join("|") + ")$"));
      this.say(`loop round ${rnd}: ${acts.length} candidates`, lines);
      const before = this.st.pointer;
      const r = await this.try(acts, { jobs: o.jobs ?? 5, budget: o.budget ?? 900 });
      lines.push(...r.lines);
      if (this.st.pointer === before) break;
    }
    this.say(`loop: ${Math.round((Date.now() - t0) / 1000)}s`, lines);
    return lines;
  }

  /** Pairs still failing A8 on the current board: those to re-route that have a failing net (sorted, unique). */
  async a8Failing(): Promise<Array<[string, string]>> {
    const { toReroute, failing } = (await this.scoreDir(this.dir)).a8;
    const bad = new Set(failing);
    const uniq = new Map(toReroute.filter((p) => p.some((n) => bad.has(n))).map((p) => [p.join("\u0000"), p] as [string, [string, string]]));
    return [...uniq.values()].sort((x, y) => (x.join("\u0000") < y.join("\u0000") ? -1 : 1));
  }

  /** Go back one accepted step. */
  async undo(): Promise<string> {
    if (this.st.pointer === 0) throw new Error("at the start board");
    this.st.pointer--;
    await this.save();
    return `step ${this.st.pointer}: ${figureLine(this.figures)}`;
  }

  /** Select any named scored board. Search labels never veto selection. */
  async acceptDir(dir: string, o: { slackA8?: number } = {}): Promise<{ ok: boolean; lines: string[] }> {
    const d = resolve(dir);
    const lines: string[] = [];
    const f0 = this.figures;
    const f1 = (await this.scoreDir(d)).figures;
    const why = gate(f1, f0, { a8_slack: o.slackA8 ?? 0 });
    this.say(`from  ${figureLine(f0)}\nthis  ${figureLine(f1)}  -> ${why.length ? why.join("; ") : "ACCEPT"}`, lines);

    const rel = relative(this.ws, d);
    this.st.retainedHistory = [...(this.st.retainedHistory ?? []), ...this.st.history.slice(this.st.pointer + 1)];
      this.st.history = [...this.st.history.slice(0, this.st.pointer + 1), { action: `accept ${rel.startsWith("..") ? d : rel}`, dir: d, figures: f1, wall_s: 0 }];
    this.st.pointer++;
    await this.save();
    this.say(`now   step ${this.st.pointer}: ${figureLine(f1)}`, lines);
    if (f1.keep && (f1.keep.violations.length || f1.keep.advice?.length)) this.say(editReply(editContractMessage(f1.keep, this.ws, { ...(f1.keepContext?.scopeNets ? {scopeNets:f1.keepContext.scopeNets} : {}), candidate: this.dir, planId: f1.keepContext?.planId ?? "", record: join(this.dir, ".lastmile", "keep.json") }), this.dir, f1.keepContext?.planId ?? "", this.ws), lines);
    lines.push(...pairLengthLines(await this.pairChanges()));
    return { ok: true, lines };
  }

  /** Delete try candidates no accepted step uses (each try copies the whole project). */
  async prune(): Promise<string> {
    const best = (this.st.log ?? []).flatMap(l=>l.results).filter(r=>r.dir && r.figures).sort((a,b)=>Number(Array.isArray(a["pour_splits"]) && a["pour_splits"].length>0)-Number(Array.isArray(b["pour_splits"]) && b["pour_splits"].length>0) || a.rejected.filter(l=>!l.startsWith(NOT_FEWER)).length-b.rejected.filter(l=>!l.startsWith(NOT_FEWER)).length || compareKeys(keyOf(a.figures!),keyOf(b.figures!)))[0];
    const keep = [...this.st.history, ...(this.st.retainedHistory ?? []), ...(best?.dir ? [{dir:best.dir}] : [])].map(h=>resolve(h.dir));
    let gone = 0;
    for (const t of await readdir(this.ws)) {
      if (!/^t\d+$/.test(t)) continue;
      for (const c of await readdir(join(this.ws, t)).catch(() => [] as string[])) {
        const r = resolve(this.ws, t, c);
        if (!keep.some((k) => isInside(r, k))) {
          await rm(r, { recursive: true, force: true });
          gone++;
        }
      }
    }
    for (const x of ["cache", "views"]) await rm(join(this.ws, x), { recursive: true, force: true });
    return `pruned ${gone} candidate dirs; kept ${this.st.history.length + (this.st.retainedHistory?.length ?? 0)} accepted steps`;
  }

  /** Explicit requalification under new requirements; never borrows an earlier score. */
  async revalidate(meta: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sc = await this.deps.scorer.score(this.dir, this.st.pcb, { parity: true, ...(this.deps.signal ? { signal: this.deps.signal } : {}) });
    const allPass = sc.parityChecked && sc.figures.open === 0 && !Object.values(sc.figures.drc).some(Boolean) && (sc.parityCount ?? 0) === 0;
    const record = { all_pass: allPass, parity_checked: sc.parityChecked, summary: sc.summary, figures: sc.figures };
    await writeJson(join(this.ws, "revalidate.json"), record);
    if (!allPass) return record;
    this.st.meta = { ...this.st.meta, ...meta };
    this.st.history[this.st.pointer]!.figures = sc.figures;
    await rm(join(this.dir, SCORE_CACHE), { force: true });
    await this.save();
    return record;
  }

  /** Full proof of the current board: A1-A9 with schematic parity, written to validate.json. */
  async validate(): Promise<Record<string, unknown>> {
    const v = join(this.ws, "validate");
    await rm(v, { recursive: true, force: true });
    await copyBoardFolder(this.dir, v);
    await rm(join(v, "lastmile.score.json"), { force: true });
    const sc = await this.deps.scorer.score(v, this.st.pcb, { parity: true, ...(this.deps.signal ? { signal: this.deps.signal } : {}) });
    const rec = {
      board: join(v, this.st.pcb),
      sha256: await sha(join(v, this.st.pcb)),
      summary: sc.summary,
      all_pass: sc.figures.open === 0 && !Object.values(sc.figures.drc).some(Boolean) && (sc.parityCount ?? 0) === 0,
      parity_checked: sc.parityChecked,
      pairs_over_length_limit: sc.pairsOverSkewLimit,
      figures: sc.figures,
      steps: this.st.history.slice(0, this.st.pointer + 1).map((h) => h.action),
    };
    await writeJson(join(v, "validate.json"), rec);
    return rec;
  }

  /** The text of `status`: steps so far with their figures. */
  statusLines(pairChanges: PairLengthChange[] = this.st.history[this.st.pointer]?.pair_lengths ?? []): string[] {
    const st = this.st;
    return [
      `${basename(this.ws)}  step ${st.pointer} of ${st.history.length - 1}  tries ${st.tries}  board ${this.dir}`,
      ...((this.figures.keep && (this.figures.keep.violations.length || this.figures.keep.advice?.length)) ? [editReply(editContractMessage(this.figures.keep, this.ws, { ...(this.figures.keepContext?.scopeNets ? {scopeNets:this.figures.keepContext.scopeNets} : {}), candidate: this.dir, planId: this.figures.keepContext?.planId ?? "", record: join(this.dir, ".lastmile", "keep.json") }), this.dir, this.figures.keepContext?.planId ?? "", this.ws)] : []),
      ...pairLengthLines(pairChanges),
      ...st.history.map((h, i) => `  ${i === st.pointer ? ">" : " "} ${String(i).padStart(2)} ${h.action.padEnd(26)} ${h.wall_s.toFixed(0).padStart(5)}s  ${figureLine(h.figures)}`),
    ];
  }

  /** Where the accepted board lives, for a host that hands it to adoption. */
  candidateBoard(): string {
    return join(this.dir, this.st.pcb);
  }

  async setMeta(patch: Record<string, unknown>) {
    this.st.meta = { ...this.st.meta, ...patch };
    await this.save();
  }
}

async function writeJson(path: string, v: unknown) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(v, null, 1) + "\n");
}
