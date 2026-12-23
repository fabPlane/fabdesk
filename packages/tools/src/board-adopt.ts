/**
 * Save a board candidate (made by an edit, last-mile or review stage in a scratch folder) into the project.
 * Checkpoint, then the schematic sheets and project libraries the candidate changed, then the PCB delta as one KiCad commit
 * over IPC, read back, then the candidate's DRC exclusions (an edit re-keys the ones it made stale) into the project file;
 * then KiCad's DRC of the saved board. Project files changed since the candidate was made stop the save unless the caller
 * asks to replace them (history keeps the replaced version).
 * A board saved by a newer KiCad than the PCB bridge's and the selected kicad-cli's is written as a file instead (see
 * `formatTooNew`), with the same checkpoint, copy-aside and restore.
 */
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { jailPath, writeAtomic, writeJson } from "./fs";
import { tmpdir } from "node:os";
import { compatibleBoardBytes } from "./board-format";
import { runLiveDrc } from "./tools/common";
import type { KicadCli, DrcReport } from "./services";
import { kicadReportLines } from "./kicad-report";
import { saveBoardPoint } from "./board-history";
import { governor } from "./resources";
import { ToolError, type ToolContext } from "./registry";
import type { BoardAdoptResult } from "./services";
import { retainTaskCheckpoint } from "./task-checkpoints";
import { assertNoExternalKicadLocks } from "./kicad-locks";
import { withProjectWriterLock } from "./mutation-kernel";
import { layout, childLists, edit, listSpanAt, parseSexpr } from "@fabdesk/board-workflow";

const sha256File = async (path: string) => {
  const b = await readFile(path).catch(() => null);
  return b ? createHash("sha256").update(b).digest("hex") : null;
};
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

/** Source revision plus the design and requirement files a candidate may carry. */
export const designFileHashes = edit.designFileHashes;

/**
 * Where a stage recorded the project's design files when it computed the candidate: `origin.json`
 * (`{ project, files: {name: sha256} }`) beside or one folder above the candidate board. Absent = PCB only.
 */
type CandidateOrigin = {
  /** Project-relative source board for retained route variants. */
  sourcePcb?: string;
  project: string;
  files: Record<string, string>;
  extra?: Record<string, string | null>;
  /** The project's DRC exclusions when the candidate was computed (`file` project-relative, sha256 of `edit.exclusionsText`). */
  exclusions?: { file: string; sha256: string };
};

async function candidateOriginRecord(candidatePcb: string): Promise<{ path: string; origin: CandidateOrigin } | null> {
  for (const dir of [dirname(candidatePcb), dirname(dirname(candidatePcb))]) {
    const o = JSON.parse((await readFile(join(dir, "origin.json"), "utf8").catch(() => "")) || "null");
    if (o?.files) return { path: join(dir, "origin.json"), origin: o };
  }
  return null;
}

export async function candidateOrigin(candidatePcb: string): Promise<CandidateOrigin | null> {
  return (await candidateOriginRecord(candidatePcb))?.origin ?? null;
}

/** Locate optional edit metadata (the candidate folder, the declared board setup). */
async function candidateEdit(candidate: string, project: string) {
  try { return await edit.findEditContext(candidate, project); }
  catch(e) { throw new ToolError(e instanceof Error ? e.message : String(e), "precondition"); }
}

/**
 * Put every file `before` lists back as it was (a file that did not exist is removed) and say so: the error to throw
 * after a failed adopt. When a restore fails, the message names each file that still differs and where its copy is.
 */
async function rolledBack(e: unknown, before: Array<{ name: string; dst: string; sha: string | null }>, keep: string, projectDir: string,
): Promise<ToolError> {
  const why = (e instanceof Error ? e.message : String(e))
    .replace(" Nothing was written to the project.", "")
    .replace(/\.+$/, "");
  const differs: string[] = [];
  for (const b of before) {
    if ((await sha256File(b.dst)) === b.sha) continue;
    try {
      if (b.sha) await writeAtomic(b.dst, await readFile(join(keep, b.name)));
      else await rm(b.dst, { force: true });
    } catch {
      /* checked below */
    }
    if ((await sha256File(b.dst)) !== b.sha) differs.push(b.sha ? `${b.name} (previous copy: ${relative(projectDir, join(keep, b.name))})` : `${b.name} (did not exist before; remove it)`);
  }
  const code = e instanceof ToolError ? e.code : "internal";
  if (!differs.length)
    return new ToolError(`save failed: ${why}. The project was restored: the board and design files are as they were before the adopt (copies kept in ${relative(projectDir, keep)}).`, code, {...(e instanceof ToolError ? e.data : {}),rollback:{restored:true,backup:relative(projectDir,keep),files:before.map(b=>({path:b.name,sha256:b.sha}))}});
  return new ToolError(`save failed: ${why}. Restoring the project also failed; these files differ from before the adopt: ${differs.join("; ")}. Copy them back before continuing.`, code, e instanceof ToolError ? e.data : undefined);
}

/**
 * KiCad's refusal to load a board saved by a newer KiCad ("created with a more recent version than the one you are
 * running ... file format dated 20261025 or later"), from the PCB bridge or a kicad-cli: the reason in a few words, or
 * null for any other error (which adopt never works around).
 */
export function formatTooNew(e: unknown): string | null {
  const msg = e instanceof Error ? e.message : String(e);
  if (!/created with a more recent version than the one you are running|file format dated \d{8} or later/i.test(msg)) return null;
  const v = /version ([\d.]+) or later \(file format dated (\d{8}) or later\)/i.exec(msg);
  return v ? `it needs KiCad ${v[1]} or later, file format ${v[2]}` : "it was saved by a newer KiCad";
}

const TYPE_OF: Record<string, string> = { footprint: "KOT_PCB_FOOTPRINT", segment: "KOT_PCB_TRACE", arc: "KOT_PCB_ARC", via: "KOT_PCB_VIA", zone: "KOT_PCB_ZONE", gr_text: "KOT_PCB_TEXT", group: "KOT_PCB_GROUP", dimension: "KOT_PCB_DIMENSION" };
/** Top-level items by uuid (type, whitespace-collapsed block): what a file write changed, counted as the IPC delta is. */
function itemsByUuid(text: string): Map<string, { type: string; block: string }> {
  const out = new Map<string, { type: string; block: string }>();
  const open = text.indexOf("(");
  if (open < 0) return out;
  for (const s of childLists(text, listSpanAt(text, open))) {
    const block = text.slice(s.start, s.end);
    const head = /^\(([A-Za-z_0-9]+)/.exec(block)?.[1] ?? "";
    const uuid = /\(uuid\s+"?([0-9a-fA-F-]{36})"?\)/.exec(block)?.[1];
    if (!uuid) continue;
    out.set(uuid, { type: TYPE_OF[head] ?? (head.startsWith("gr_") ? "KOT_PCB_SHAPE" : `KOT_PCB_${head.toUpperCase()}`), block: block.replace(/\s+/g, " ") });
  }
  return out;
}
function itemDelta(a: string, b: string): BoardAdoptResult["delta"] {
  const ia = itemsByUuid(a), ib = itemsByUuid(b);
  const d: BoardAdoptResult["delta"] = { removed: {}, added: {}, changed: {} };
  const bump = (m: Record<string, number>, t: string) => void (m[t] = (m[t] ?? 0) + 1);
  for (const [u, x] of ia) if (!ib.has(u)) bump(d.removed, x.type);
  for (const [u, x] of ib) {
    const old = ia.get(u);
    if (!old) bump(d.added, x.type);
    else if (old.block !== x.block) bump(d.changed, x.type);
  }
  return d;
}

/**
 * The candidate board written over the target as text, for a board no available KiCad can open (so no KiCad commit is
 * possible and no KiCad session can be holding it). Read back: sha256 equal to the candidate's, and it parses as a
 * `kicad_pcb`. A kicad-cli load check is not possible: the selected kicad-cli has just refused this file format.
 */
async function writeBoardFile(target: string, candidate: string, cli: KicadCli, verify: () => Promise<void>): Promise<BoardAdoptResult> {
  const t0 = performance.now();
  const was = await readFile(target, "utf8");
  const text = (await compatibleBoardBytes(Buffer.from(was), await readFile(candidate), async () => cli)).toString();
  if (childLists(text, listSpanAt(text, text.indexOf("("))).some(span => /^\(zone\b/.test(text.slice(span.start, span.end))))
    throw new ToolError("This board has zones but no available KiCad can refill and save this format. Configure a compatible KiCad before adoption; the target was kept.", "precondition");
  await writeAtomic(target, text, verify);
  const back = await readFile(target);
  const want = createHash("sha256").update(text).digest("hex");
  const got = createHash("sha256").update(back).digest("hex");
  if (got !== want) throw new ToolError(`the written board does not read back as the candidate (sha256 ${got.slice(0, 12)}, expected ${want.slice(0, 12)})`, "internal");
  let head: unknown;
  try {
    head = parseSexpr(back.toString("utf8"))[0];
  } catch (e) {
    throw new ToolError(`the written board does not parse: ${e instanceof Error ? e.message : String(e)}`, "internal");
  }
  if (head !== "kicad_pcb") throw new ToolError(`the written board is not a kicad_pcb (root ${String(head)})`, "internal");
  return {
    zoneRefill: { refilled: false },
    delta: itemDelta(was, text),
    residual: { removed: {}, added: {}, changed: {} },
    targetSha256Before: createHash("sha256").update(was).digest("hex"),
    targetSha256After: got,
    timingsMs: { write: Math.round(performance.now() - t0) },
    kicadCli: cli.path,
  };
}

export type CanonicalAdoptionDrc = {
  status: "measured" | "unavailable" | "stale";
  pcbSha256: string;
  pass: boolean;
  counts?: DrcReport["counts"];
  /** KiCad's findings on the saved board (project severities, excluded items dropped), when measured. */
  report?: Pick<DrcReport, "violations" | "unconnected" | "schematicParity" | "counts">;
  /** Project-relative path of the full report written for the saved board. */
  file?: string;
  reason?: string;
};

/** KiCad DRC of the saved board as it is on disk (no refill), written to reports/. */
export async function checkCanonicalAdoption(ctx: ToolContext, target: string, cli: KicadCli): Promise<CanonicalAdoptionDrc> {
  const before = (await sha256File(target))!;
  const scratch = await mkdtemp(join(tmpdir(), "fabdesk-adopt-drc-"));
  try {
    const report = await runLiveDrc(ctx, cli, { board: target, outFile: join(scratch, "drc.json"), parity: true, refill: false, signal: ctx.signal,
    });
    if ((await sha256File(target)) !== before) return { status: "stale", pcbSha256: before, pass: false, reason: "the board changed during the check",
      };
    const path = basename(target) === "board.kicad_pcb" ? "reports/drc.json" : `reports/${basename(target, ".kicad_pcb")}-drc.json`;
    await writeJson(await jailPath(ctx.requireProject().dir, path), { ...report, schematicParityChecked: true, pcbRevision: { sha256: before }, checkBasis: "saved board after save; no refill" });
    return { status: "measured", pcbSha256: before, pass: report.counts.errors === 0 && report.counts.unconnected === 0, counts: report.counts,
      report: { violations: report.violations, unconnected: report.unconnected, schematicParity: report.schematicParity, counts: report.counts }, file: path };
  } catch (error) {
    return { status: "unavailable", pcbSha256: before, pass: false, reason: ctx.signal?.aborted ? "stopped by the user after the board was saved" : error instanceof Error ? error.message : String(error) };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

export type AdoptOutcome = {
  text: string;
  data: BoardAdoptResult & {
    approvalReceipt: string;
    ownerApproval: {words:string|null; locks:ReturnType<typeof edit.boardLockFacts>};
    locks: ReturnType<typeof edit.boardLockFacts> | null;
    /** Vias the save added in solder pads and vias newly marked filled/capped (null when the readback failed). */
    vias: { inPad: string[]; newFillCap: number; lines: string[] } | null;
    canonicalDrc: CanonicalAdoptionDrc;
    checkpointId: string;
    target: string;
    clean: boolean;
    designFiles: string[];
    /** Project files that had changed since the candidate was made and were replaced (`replaceNewer`). */
    replacedNewer: string[];
    timelinePoint: string | null;
    /** "ipc": one KiCad commit; "file": the candidate's text written (the board's format is newer than any KiCad here). */
    via: "ipc" | "file";
    /** Why adopt did not take the usual path (bridge or kicad-cli could not open the board), when it did not. */
    viaNote: string | null;
    /** DRC exclusions written into the project file from the candidate (count), or null when they were left alone. */
    drcExclusions: number | null;
  };
  clean: boolean;
};

const projectSaves = new Map<string, Promise<void>>();
async function lockSave(key: string) {
  const previous = projectSaves.get(key) ?? Promise.resolve();
  let release!: () => void;
  const pending = new Promise<void>(r => { release = r; });
  projectSaves.set(key, pending);
  await previous;
  return () => { release(); if (projectSaves.get(key) === pending) projectSaves.delete(key); };
}

/**
 * `board` is the project-relative board the stage worked on (the located `pcb`, the bench's board): required, so a
 * candidate computed from `panel.kicad_pcb` can never be applied onto `board.kicad_pcb`. `replaceNewer`: save even when
 * project files changed since the candidate was made (the replaced versions stay in history).
 */
export const locksApprovalDescription = "Quote the owner's approval for these locked changes.";
export async function checkOwnerLocks(target: string, candidate: string, words?: string) {
  const locks = edit.boardLockFacts(layout.convertTransforms(await readFile(target,"utf8")).text,layout.convertTransforms(await readFile(candidate,"utf8")).text);
  if ((locks.removed.length || locks.deleted.length || locks.changed.length) && !words?.trim())
    throw new ToolError([...edit.boardLockLines(locks), "These items are locked in KiCad by the owner. Ask the user; if they agree, repeat this call with `locksApproved` set to their words."].join("\n"),"precondition",{locks,repeat:{locksApproved:"<the user’s words>"}});
  return {words:words?.trim() || null,locks};
}
export type AdoptInput = { routeCandidate?: boolean; locks_approved?: string | undefined; candidate: string; board: string; reason: string; replaceNewer?: boolean;
  /** How the calling tool spells the override in its own arguments (default `replace_newer`). */
  replaceNewerArg?: string };

/**
 * Save a candidate into the project. The tool does the exact work (lock, checkpoint, write through KiCad, read back,
 * restore on a failed write, history) and reports KiCad's DRC of the saved board; it does not judge the board. It stops
 * for owner-locked changes without approval, when the save cannot run as asked, or when it would overwrite newer work (then `replaceNewer` saves anyway).
 */
export async function adoptCandidate(ctx: ToolContext, input: AdoptInput): Promise<AdoptOutcome> {
  const project = ctx.requireProject();
  const adopter = ctx.services.boardAdopt;
  if (!adopter) throw new ToolError("saving a candidate board is unavailable in this runtime", "unavailable");
  const { candidate } = input;
  if (!candidate.endsWith(".kicad_pcb")) throw new ToolError("candidate must be a .kicad_pcb", "invalid_args");
  if (!(await stat(candidate).catch(() => null))?.isFile()) throw new ToolError(`candidate not found: ${candidate}`, "not_found");
  const target = await jailPath(project.dir, input.board);
  if (!target.endsWith(".kicad_pcb") || !(await stat(target).catch(() => null))?.isFile())
    throw new ToolError(`target board not found in the project: ${input.board}`, "not_found");
  if (resolve(candidate) === resolve(target)) throw new ToolError("candidate is the target board", "invalid_args");
  const cli = await ctx.services.kicad.resolveCli(ctx.signal);
  if (!cli) throw new ToolError("No kicad-cli found. Configure a compatible kicad-cli in Settings → KiCad CLI, then retry saving", "unavailable");
  const editContext = await candidateEdit(candidate, project.dir);
  const pcbRel = relative(project.dir, target);
  const boardDirRel = dirname(pcbRel);
  const candAbs = resolve(candidate);
  const mirrored = boardDirRel !== "." && candAbs.endsWith(`${sep}${pcbRel}`);
  const candidateRoot = mirrored ? candAbs.slice(0, -(pcbRel.length + 1)) : editContext?.dir ?? dirname(candidate);
  const candPath = (rel: string) => mirrored || boardDirRel === "."
    ? join(candidateRoot, rel) : join(candidateRoot, relative(boardDirRel, rel));
  const candidateHashes = async (): Promise<Record<string, string>> => {
    const hashes = await designFileHashes(candidateRoot, mirrored || boardDirRel === "." ? { pcb: pcbRel } : {});
    return mirrored || boardDirRel === "." ? hashes
      : Object.fromEntries(Object.entries(hashes).map(([k, v]) => [join(boardDirRel, k), v]));
  };
  const candidateSha = await sha256File(candidate);
  const route = ctx.services.routeRuns.latest(project.id);
  if (route && ["queued", "running", "cancel_requested", "cancelling"].includes(route.state))
    throw new ToolError("save waits: routing is active on this project; wait for it to finish, then save again", "precondition");
  const originRecord = (await candidateOriginRecord(candidate)) ?? (await candidateOriginRecord(join(candidateRoot, basename(candidate))));
  const origin = originRecord?.origin;
  if (input.routeCandidate || origin?.sourcePcb !== undefined) {
    // Older routes recorded every design hash but no source board. Only a single
    // PCB in the original snapshot is unambiguous, even when basenames match.
    const boards = Object.keys(origin?.files ?? {}).filter(name => name.endsWith(".kicad_pcb"));
    const source = origin?.sourcePcb ?? (boards.length === 1 ? boards[0] : undefined);
    if (!origin || resolve(origin.project) !== resolve(project.dir) || !source || !origin.files[source]) {
      throw new ToolError("Cannot identify this route candidate's source board. Re-run board_route for the selected PCB.", "precondition");
    }
    if (source !== pcbRel) {
      throw new ToolError(`Route candidate belongs to ${source}, not ${pcbRel}. Pass pcb=${JSON.stringify(source)} to adopt it.`, "precondition");
    }
  }
  // What the candidate was made from; a candidate without that record is held to the project as it was when this save started.
  const recorded = origin && resolve(origin.project) === resolve(project.dir) ? origin : null;
  const madeFrom = recorded?.files ?? { [relative(project.dir, target)]: (await sha256File(target))! };
  const since = recorded ? "since this candidate was made" : "while the save was waiting";
  // Files to write besides the board, and project files that changed since the candidate was made (newer work).
  const sheets: string[] = [];
  const newer: string[] = [];
  type Exclusions = { path: string; rel: string; from: edit.Exclusion[]; entries: edit.Exclusion[] };
  let exclusions = null as Exclusions | null;
  let exclusionsSource: string | null = null;
  let targetSha: string | null = null;
  const conflict = () => new ToolError(`${newer.join(", ")} changed in the project ${since} (newer work, e.g. an edit in KiCad); saving would replace it. Nothing was written. To save anyway, repeat the same call with ${input.replaceNewerArg ?? "replace_newer"}: true (the replaced version stays in history).`, "precondition", { newer: [...newer], candidate });
  const legacyOmitted = new Set<string>();
  const survey = async () => {
    sheets.length = 0;
    newer.length = 0;
    exclusions = null;
    exclusionsSource = null;
    targetSha = await sha256File(target);
    if (!madeFrom[pcbRel] || targetSha !== madeFrom[pcbRel]) newer.push(pcbRel);
    const now = await designFileHashes(project.dir, { pcb: pcbRel });
    // Only a candidate that records what it was made from carries design files (sheets, libraries) into the project.
    const cand = recorded ? await candidateHashes() : {};
    const names = Object.keys(cand).filter((n) => !n.endsWith(".kicad_pcb") && !n.endsWith(".kicad_pro"));
    // A candidate without that record carries no design files; its board (and the project file KiCad may re-save beside
    // it, always copied aside first) is what the save replaces.
    if (recorded) for (const n of new Set([...Object.keys(madeFrom), ...names]))
      if (!n.endsWith(".kicad_pcb") && now[n] !== madeFrom[n] && cand[n] !== now[n]) newer.push(n);
    for (const n of names) if (now[n] !== cand[n]) sheets.push(n);
    // other project files the candidate changed (an edit's library footprint)
    for (const [rel, h] of Object.entries(recorded?.extra ?? {})) {
      // Legacy receipts must never re-publish retired generated artifacts; native/library extras retain their checks.
      const normalized = relative(project.dir, resolve(project.dir, rel.replaceAll("\\", "/"))).replaceAll("\\", "/");
      if (normalized === ".fabdesk/board/requirements" || normalized.startsWith(".fabdesk/board/requirements/") ||
          [".fabdesk/board/onboard.json", ".fabdesk/board/onboard-confirmed.json"].includes(normalized)) {
        legacyOmitted.add(rel);
        continue;
      }
      const p = await jailPath(project.dir, rel);
      const candHash = await sha256File(candPath(rel));
      if ((await sha256File(p)) !== h && candHash !== (await sha256File(p))) newer.push(rel);
      if (candHash !== h && candHash !== null && !sheets.some((n) => join(n) === join(rel))) sheets.push(rel);
    }
    // the candidate's DRC exclusions (an edit re-keys the ones it made stale): only that key of the project file
    if (recorded?.exclusions) {
      const name = basename(recorded.exclusions.file);
      const projPro = join(dirname(target), name);
      exclusionsSource = join(dirname(candidate), name);
      const want = edit.readDrcExclusions((await readFile(exclusionsSource, "utf8").catch(() => "")) || "null");
      const haveText = await readFile(projPro, "utf8").catch(() => null);
      const have = haveText !== null ? edit.readDrcExclusions(haveText) : null;
      if (want && haveText !== null && edit.exclusionsText(want) !== edit.exclusionsText(have)) {
        if (createHash("sha256").update(edit.exclusionsText(have)).digest("hex") !== recorded.exclusions.sha256) newer.push(`${relative(project.dir, projPro)} (DRC exclusions)`);
        exclusions = { path: projPro, rel: relative(project.dir, projPro), from: have ?? [], entries: want };
      }
    }
    if (newer.length && !input.replaceNewer) throw conflict();
  };
  // Everything the save writes from the candidate, by hash: frozen once, so a candidate file changed while the save waits
  // (lock, admission, saved-file recovery) stops the save instead of mixing two candidate versions.
  const snapshot = async () => JSON.stringify([[candidate, await sha256File(candidate)], ...await Promise.all(sheets.map(async (n) => [n, await sha256File(candPath(n))])),
    ...(exclusionsSource ? [[exclusionsSource, await sha256File(exclusionsSource)]] : [])]);
  await survey();
  const reviewedTarget = targetSha;
  const frozenDir = await mkdtemp(join(tmpdir(), "fabplane-adopt-"));
  const frozenBoard = join(frozenDir, input.board);
  await mkdir(dirname(frozenBoard), { recursive: true });
  await copyFile(candidate, frozenBoard);
  for (const n of sheets) {
    await mkdir(dirname(join(frozenDir, n)), { recursive: true });
    await copyFile(candPath(n), join(frozenDir, n));
  }
  const frozen = await snapshot();
  if ((await sha256File(frozenBoard)) !== candidateSha || JSON.parse(frozen)[0][1] !== candidateSha)
    throw new ToolError(`the candidate changed while waiting to save; nothing was written. Save again: ${candidate}`, "precondition");
  const unlock = await lockSave(resolve(project.dir));
  try {
  return await withProjectWriterLock(
    project.dir,
    {
      operation: input.routeCandidate ? "board_route:adopt" : "board_adopt",
      projectId: project.id,
      board: pcbRel,
      sessionId: ctx.session?.id ?? null,
      runtimeId: ctx.services.runtimeId ?? null,
      runtimeMode: ctx.services.runtimeMode ?? null,
    },
    async () => {
      await ctx.services.design.prepareSavedWrite?.(project.dir);
      await assertNoExternalKicadLocks(project.dir, input.routeCandidate ? "board_route:adopt" : "board_adopt", { pcb: pcbRel });
      let ownerApproval = await checkOwnerLocks(target,frozenBoard,input.locks_approved);
      ctx.progress(0.05, "retaining checkpoint");
      // the board timeline (board history in the app) gets the step: the board before, then the saved one
      await saveBoardPoint(project, pcbRel, "Before save").catch(() => null);
      const checkpoint = await retainTaskCheckpoint(
        project,
        { name: `before-save-${Date.now()}`, reason: `before saving ${candidate}: ${input.reason}`, role: "checkpoint" },
        ctx.services.runtimeId,
      );
      ctx.progress(0.2, sheets.length ? `writing ${sheets.length} design file(s), then the board as one KiCad commit` : "writing the candidate as one KiCad commit");
      const job = await governor().admit({ cls: "light", label: "save", paths: [project.dir], signal: ctx.signal, onWait: (w) => ctx.progress(0.2, w) });
      try {
        const keep = join(project.dir, ".fabdesk", "board", "adopt", stamp(), "before");
        let stackupWritten = false;
        let fileWhy: string | null = null;
        let savedOrigin: CandidateOrigin | null = null;
        // all or nothing: the board and every design file are copied aside first; any failure after the first write puts
        // them back, so the project never keeps new sheets beside the old board (or the reverse)
        const apply = async () => {
          // Recheck after admission and saved-file recovery, which can both wait: external KiCad locks,
          // newer work in the project, and the frozen candidate.
          await assertNoExternalKicadLocks(project.dir, input.routeCandidate ? "board_route:adopt" : "board_adopt", { pcb: pcbRel });
          await survey();
          if (targetSha !== reviewedTarget) throw conflict();
          if ((await snapshot()) !== frozen) throw new ToolError(`the candidate changed while waiting to save; nothing was written. Save again: ${candidate}`, "precondition");
          ownerApproval = await checkOwnerLocks(target,frozenBoard,input.locks_approved);
          await mkdir(keep, { recursive: true });
          const before: Array<{ name: string; dst: string; sha: string | null }> = [{ name: pcbRel, dst: target, sha: await sha256File(target) }];
          for (const n of sheets) before.push({ name: n, dst: join(project.dir, n), sha: await sha256File(join(project.dir, n)) });
          if (exclusions) before.push({ name: exclusions.rel, dst: exclusions.path, sha: await sha256File(exclusions.path) });
          const pro = target.replace(/\.kicad_pcb$/, ".kicad_pro");
          if (!before.some(b=>b.dst === pro)) before.push({name: relative(project.dir,pro),dst:pro,sha:await sha256File(pro)});
          for (const b of before) if (b.sha) {
            await mkdir(dirname(join(keep, b.name)), { recursive: true });
            await copyFile(b.dst, join(keep, b.name));
          }
          let boardStarted = false;
          try {
            ctx.signal?.throwIfAborted();
            for (const n of sheets) {
              await mkdir(dirname(join(project.dir, n)), { recursive: true });
              const bytes = await readFile(join(frozenDir, n));
              await assertNoExternalKicadLocks(project.dir, "board_adopt", { pcb: pcbRel });
              if (await sha256File(join(project.dir, n)) !== before.find(b => b.name === n)?.sha)
                throw new ToolError(`External change during adoption: ${n}`, "precondition", { code: "stale_revision" });
              await writeAtomic(join(project.dir, n), bytes);
            }
            ctx.signal?.throwIfAborted();
            // last look before the board is replaced: a board saved meanwhile (e.g. in KiCad while the sheets were written) is
            // newer work too; the sheets just written are put back with the rest
            if ((await sha256File(target)) !== targetSha) {
              if (!newer.includes(pcbRel)) newer.push(pcbRel);
              throw conflict();
            }
            await assertNoExternalKicadLocks(project.dir, "board_adopt", { pcb: pcbRel });
            const beforePublish = async () => {
              if (await sha256File(target) !== reviewedTarget ||
                  await sha256File(pro) !== before.find(b => b.dst === pro)?.sha)
                throw new ToolError("Board or project changed during adoption. Review the retained candidate.", "precondition",
                  { code: "stale_revision", candidate });
              await assertNoExternalKicadLocks(project.dir, "board_adopt", { pcb: pcbRel });
            };
            boardStarted = true;
            let res: BoardAdoptResult;
            try {
              res = await adopter.adopt({ target, candidate: frozenBoard, cli, beforePublish, signal: ctx.signal });
            } catch (e) {
              // the selected kicad-cli cannot open the board either: no KiCad here can, so none can hold it open, and the
              // candidate's text goes in as a file (any other failure is not worked around)
              const why = formatTooNew(e);
              if (!why) throw e;
              fileWhy = `kicad-cli ${cli.path} (${cli.version || "version unknown"}) cannot open this board: ${why}`;
              res = await writeBoardFile(target, frozenBoard, cli, beforePublish);
            }
            // the stackup (dielectrics) is board setup, not an item: the IPC delta cannot carry it, so it is written as text
            // (a file write carried the whole candidate, stackup included)
            const want = fileWhy ? null : edit.stackupText(await readFile(frozenBoard, "utf8"));
            const have = await readFile(target, "utf8");
            const cur = edit.stackupText(have);
            if (want !== null && cur !== null && want.replace(/\s+/g, " ") !== cur.replace(/\s+/g, " ")) {
              await writeAtomic(target, edit.withStackup(have, want));
              stackupWritten = true;
            }
            const declared = editContext?.ledger.plan.stack;
            if (!fileWhy && declared?.board_setup) {
              const current=await readFile(target,"utf8");
              const carried=edit.withDeclaredSetup(current,await readFile(frozenBoard,"utf8"),declared);
              if (current!==carried) {await writeAtomic(target,carried);stackupWritten=true;}
            }
            // after the commit and save: KiCad's save may write the project file too (KiCad 10.99 re-stores every exclusion in
            // its v3 form), so the edit's change is applied to the file as it is now, in the form it now uses
            if (exclusions) await writeAtomic(exclusions.path, edit.withExclusionChanges(await readFile(exclusions.path, "utf8"), exclusions.from, exclusions.entries));
            // Advance only this candidate's base, using the files as KiCad actually saved them. Keep bases for
            // files this save did not write, so unrelated project changes still trigger the newer-work guard.
            if (recorded) {
              const files = { ...recorded.files, [pcbRel]: (await sha256File(target))! };
              const extra = { ...recorded.extra };
              const written = new Set([...sheets, relative(project.dir, pro), ...(exclusions ? [exclusions.rel] : [])]);
              for (const rel of written) {
                const hash = await sha256File(await jailPath(project.dir, rel));
                if (hash !== null) files[rel] = hash;
                if (Object.hasOwn(extra, rel)) extra[rel] = hash;
              }
              const savedExclusions = recorded.exclusions && written.has(recorded.exclusions.file)
                ? { ...recorded.exclusions, sha256: createHash("sha256").update(edit.exclusionsText(edit.readDrcExclusions(
                  await readFile(await jailPath(project.dir, recorded.exclusions.file), "utf8"),
                ))).digest("hex") }
                : recorded.exclusions;
              savedOrigin = { ...recorded, files, ...(recorded.extra ? { extra } : {}),
                ...(savedExclusions ? { exclusions: savedExclusions } : {}) };
            }
            return res;
          } catch (e) {
            if (e instanceof ToolError && ["stale_revision", "kicad_lock_active", "kicad_lock_unreadable"].includes(String(e.data?.["code"]))) throw e;
            await assertNoExternalKicadLocks(project.dir, "board_adopt:rollback");
            throw await rolledBack(e, boardStarted ? before : before.filter((b) => b.dst !== target), keep, project.dir);
          }
        };
        // the PCB bridge first closes any live session on the project (refusing over unsaved work); a bridge whose KiCad cannot
        // load the board (saved by a newer KiCad) has none on it, so the save goes on with the selected kicad-cli
        const recovery = ctx.services.design.withSavedFilesRecovery;
        let started = false;
        const run = () => ((started = true), apply());
        let bridgeWhy: string | null = null;
        let result: BoardAdoptResult;
        try {
          result = recovery ? await recovery(project.dir, run) : await run();
        } catch (e) {
          const why = formatTooNew(e);
          if (!recovery || started || !why) throw e;
          bridgeWhy = `the PCB bridge's KiCad cannot open this board (${why}), so no live KiCad session holds it`;
          result = await run();
        }
        result.targetSha256After = (await sha256File(target))!;
        // Recovery must also finish successfully before the candidate's receipt moves forward.
        // The board is saved by now; a failed receipt write must not read as a failed save.
        let receiptWhy: string | null = null;
        if (savedOrigin && originRecord) await writeJson(originRecord.path, savedOrigin).catch((e) => { receiptWhy = e instanceof Error ? e.message : String(e); });
        const viaNote = [bridgeWhy, fileWhy].filter(Boolean).join("; ") || null;
        const clean = !Object.values(result.residual).some((m) => Object.keys(m).length);
        const canonicalDrc = await checkCanonicalAdoption(ctx, target, cli);
        const point = await saveBoardPoint(project, pcbRel, `Saved: ${input.reason}`.slice(0, 120), canonicalDrc.counts).catch(() => null);
        const fmt = (m: Record<string, number>) =>
          Object.entries(m).map(([k, n]) => `${k.replace("KOT_PCB_", "").toLowerCase()} ${n}`).join(", ") || "none";
        const replyFacts = await (await import("./board-save-facts")).readSavedBoardFacts(async () => [
          await readFile(join(keep,pcbRel),"utf8"), await readFile(frozenBoard,"utf8"), await readFile(target,"utf8"),
        ]);
        const approvalReceipt = join(keep,"..","save-receipt.json");
        await writeJson(approvalReceipt,{ownerApproval, target:pcbRel}).catch(e=>{receiptWhy = String(e);});
        const replaced = [...newer];
        const drcLines = canonicalDrc.report
          ? kicadReportLines("KiCad DRC of the saved board", canonicalDrc.report, canonicalDrc.file ? { file: canonicalDrc.file } : {})
          : [`KiCad DRC of the saved board did not run: ${canonicalDrc.reason}.`];
        const text = [
          `Saved ${pcbRel} from ${relative(project.dir, candidate)} (checkpoint ${checkpoint.id}${point ? `, history point ${point.ref.slice(0, 12)}` : ""}).`,
          ...(replaced.length ? [`Replaced newer work: ${replaced.join(", ")} (previous copies: ${relative(project.dir, keep)})`] : []),
          ...(receiptWhy ? [`The candidate's record of what it was made from was not updated (${receiptWhy}); a later save from this candidate will report this save as newer work.`] : []),
          drcLines[0]!,
          ...replyFacts.lockLines,
          ...replyFacts.viaLines,
          ...(ownerApproval.words ? [`Owner approval: ${JSON.stringify(ownerApproval.words)}`] : []),
          ...drcLines.slice(1),
          `${replyFacts.changed} Copper/items: removed ${fmt(Object.fromEntries(Object.entries(result.delta.removed).filter(([k])=>!replyFacts.available || k!=="KOT_PCB_FOOTPRINT")))}; added ${fmt(Object.fromEntries(Object.entries(result.delta.added).filter(([k])=>!replyFacts.available || k!=="KOT_PCB_FOOTPRINT")))}; changed ${fmt(Object.fromEntries(Object.entries(result.delta.changed).filter(([k])=>!replyFacts.available || k!=="KOT_PCB_FOOTPRINT")))}.`,
          ...(clean ? [] : [replyFacts.residual ?? "", ...(!replyFacts.residual || [result.residual.removed,result.residual.added,result.residual.changed].some(m=>Object.keys(m).some(k=>k!=="KOT_PCB_FOOTPRINT")) ? [`After KiCad's save, remaining item differences: removed ${fmt(result.residual.removed)}; added ${fmt(result.residual.added)}; changed ${fmt(result.residual.changed)}.`] : [])].filter(Boolean)),
          ...(legacyOmitted.size ? [`Legacy files left out: ${[...legacyOmitted].join(", ")}.`] : []),
          ...(sheets.length ? [`Design files written: ${sheets.join(", ")} (previous copies: ${relative(project.dir, keep)}).`] : [`Previous board kept: ${relative(project.dir, keep)}.`]),
          ...(fileWhy
            ? [`Written as a file, not as a KiCad commit: ${viaNote}. Read back: sha256 equal to the candidate's and it parses as a kicad_pcb; no KiCad load check is possible here (configure a kicad-cli that opens this format in Settings → KiCad CLI for one).`]
            : bridgeWhy
              ? [`${bridgeWhy}; written as one KiCad commit with kicad-cli ${cli.path}.`]
              : []),
          ...(stackupWritten ? ["Stackup written from the candidate (board setup; the KiCad commit carries items only)."] : []),
          ...(exclusions ? [`DRC exclusions written to ${exclusions.rel} from the candidate (that key only; ${exclusions.entries.length} entries).`] : []),
          `Undo: board_revision ${JSON.stringify({ action: "compare", checkpointId: checkpoint.id })}, then board_revision ${JSON.stringify({ action: "restore", checkpointId: checkpoint.id, expectedRevision: "<currentRevision from compare>", reason: "undo this save" })}.`,
        ].join("\n");
        return {
          text,
          data: { ...result, approvalReceipt:relative(project.dir,approvalReceipt), ownerApproval, locks:replyFacts.locks, vias:replyFacts.vias, canonicalDrc, checkpointId: checkpoint.id, target, clean, designFiles: sheets, replacedNewer: replaced, timelinePoint: point?.ref ?? null, via: fileWhy ? "file" : "ipc", viaNote, drcExclusions: exclusions ? exclusions.entries.length : null },
          clean,
        };
      } finally {
        job.release();
      }
    },
  );
  } finally { unlock(); await rm(frozenDir,{recursive:true,force:true}); }
}

/**
 * Replace the project's board file with `candidate` as a file write, for a change KiCad's item delta cannot carry (a file
 * format upgrade: the items are the same, so an IPC adopt would save nothing). Same safeguards as `adoptCandidate`:
 * routing must be idle, a checkpoint and a board timeline point first, the previous board copied to
 * `.fabdesk/board/adopt/<stamp>/before/`, restored if the write fails.
 */
export async function replaceBoardFile(ctx: ToolContext, input: { candidate: string; board: string; reason: string; locks_approved?: string | undefined }): Promise<{ text: string; keep: string; checkpointId: string; timelinePoint: string | null }> {
  const project = ctx.requireProject();
  const target = await jailPath(project.dir, input.board);
  if (!target.endsWith(".kicad_pcb") || !(await stat(target).catch(() => null))?.isFile()) throw new ToolError(`target board not found in the project: ${input.board}`, "not_found");
  if (!(await stat(input.candidate).catch(() => null))?.isFile()) throw new ToolError(`candidate not found: ${input.candidate}`, "not_found");
  const route = ctx.services.routeRuns.latest(project.id);
  if (route && ["queued", "running", "cancel_requested", "cancelling"].includes(route.state)) throw new ToolError("refused: routing is active; wait for it to finish", "precondition");
  const pcbRel = relative(project.dir, target);
  return withProjectWriterLock(
    project.dir,
    {
      operation: "board_replace",
      projectId: project.id,
      board: pcbRel,
      sessionId: ctx.session?.id ?? null,
      runtimeId: ctx.services.runtimeId ?? null,
      runtimeMode: ctx.services.runtimeMode ?? null,
    },
    async () => {
      await ctx.services.design.prepareSavedWrite?.(project.dir);
      await assertNoExternalKicadLocks(project.dir, "board_replace");
      const originalHash = await sha256File(target);
      const candidateHash = await sha256File(input.candidate);
      let approval = await checkOwnerLocks(target,input.candidate,input.locks_approved);
      await saveBoardPoint(project, pcbRel, "Before board file replace").catch(() => null);
      const checkpoint = await retainTaskCheckpoint(project, { name: `before-replace-${Date.now()}`, reason: `before replacing ${pcbRel}: ${input.reason}`, role: "checkpoint" }, ctx.services.runtimeId);
      const job = await governor().admit({ cls: "light", label: "board file replace", paths: [project.dir], signal: ctx.signal, onWait: (w) => ctx.progress(0.2, w) });
      try {
        const keep = join(project.dir, ".fabdesk", "board", "adopt", stamp(), "before");
        const apply = async () => {
          approval = await checkOwnerLocks(target,input.candidate,input.locks_approved);
          await mkdir(dirname(join(keep, pcbRel)), { recursive: true });
          await copyFile(target, join(keep, pcbRel));
          const bytes = await readFile(input.candidate);
          if (createHash("sha256").update(bytes).digest("hex") !== candidateHash ||
              await sha256File(target) !== originalHash)
            throw new ToolError("Board or candidate changed before replacement. Review both before retrying.", "precondition");
          await assertNoExternalKicadLocks(project.dir, "board_replace");
          const ready = await compatibleBoardBytes(await readFile(target), bytes, () => ctx.services.kicad.resolveCli(ctx.signal), ctx.signal);
          await writeAtomic(target, ready, async () => {
            if (await sha256File(target) !== originalHash) throw new ToolError("Board changed during replacement.", "precondition");
            await assertNoExternalKicadLocks(project.dir, "board_replace");
          });
        };
        const recovery = ctx.services.design.withSavedFilesRecovery;
        if (recovery) await recovery(project.dir, apply);
        else await apply();
        const point = await saveBoardPoint(project, pcbRel, `Replaced: ${input.reason}`.slice(0, 120)).catch(() => null);
        await writeJson(join(keep,"..","save-receipt.json"),{ownerApproval:approval,target:pcbRel});
        const text = [...edit.boardLockLines(approval.locks), ...(approval.words ? [`Owner approval: ${JSON.stringify(approval.words)}`] : []), `Wrote ${pcbRel} (${input.reason}); previous board: ${relative(project.dir, join(keep, pcbRel))}; checkpoint ${checkpoint.id}${point ? `; board timeline point ${point.ref.slice(0, 12)}` : ""}`].join("\n");
        return { text, keep: join(keep, pcbRel), checkpointId: checkpoint.id, timelinePoint: point?.ref ?? null };
      } finally {
        job.release();
      }
    },
  );
}
