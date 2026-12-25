/**
 * The last-mile actions of `board_route`: a workspace (`.fabdesk/board/lastmile/<name>`) holds the accepted steps of one
 * board. `try` runs alternatives in parallel from the current board, scores every whole board (native DRC with
 * refilled zones) and keeps the best one that passes the gate; a step that does not improve the whole board is undone.
 * `accept` hands the bench's current board to `adoptCandidate` (one KiCad commit over IPC, `origin.json` beside the candidate).
 *
 * Steps run in the library's step engine (`lastmile/engine.ts`): KiCadRoutingTools plans for the router steps, rip-up
 * and nudge before their re-route, pair operations natively, and `fill:ROUTER` on the host's routers (TraceMaker from
 * the router registry, the bridge's fab_router / Freerouting) under the resource governor. Without KRT only `finish`
 * runs (on the host router); other KRT steps fail by name. Boards of any file name work.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { edit, lastmile as L, layout, locateProject, parseBoard, profile, readOperationInputs, type OperationInputs } from "@fabdesk/board-workflow";
import { adoptCandidate, designFileHashes, type CanonicalAdoptionDrc } from "../board-adopt";
import { jailPath } from "../fs";
import { runTraceMaker } from "../routers";
import { ToolError, type ToolContext, type ToolOutput } from "../registry";
import { reconnectRouters, lastmileOutput, saveEditResult } from "./edit-output";
import { ok, requireKicad, runLiveDrc } from "./common";
import { layoutHost } from "./board-host";
import { editSetupNeeded, prepareBoardForEdit, describeEditSetup } from "./board-check";

export const LASTMILE_ACTIONS = ["new", "try", "loop", "sweep", "why", "crossings", "fit", "pairs", "validate", "revalidate", "accept", "undo", "view", "info", "prune"] as const;

export const LASTMILE_DEFAULT_WORKSPACE = ".fabdesk/board/lastmile/main";

async function requirementsFor(ctx: ToolContext): Promise<OperationInputs> {
  const project = ctx.requireProject();
  const req = await readOperationInputs(project.dir);

  return req;
}

/** The host's routers for `fill` steps (and `finish` when KiCadRoutingTools is missing), on `dir/board.kicad_pcb` in place. */
export function hostFill(ctx: ToolContext, host: layout.LayoutHost): L.FillFn {
  return async (router, dir, { signal, timeoutMs, perNet }) => {
    if (router === "tracemaker") {
      // installed on first use when it is missing (one TraceMaker install even when parallel candidates ask)
      const tm = await layout.engineReady(host, "tracemaker");
      const binary = tm.path;
      if (!binary)
        throw new Error(
          tm.why ??
            "TraceMaker is not installed (board_engines install tracemaker, or TRACEMAKER_BIN)",
        );
      const s = await runTraceMaker({
        binary,
        snapshotDir: dir,
        timeoutMs,
        signal,
        ...(perNet ? { perNet } : {}),
      });
      return { message: s.message, report: s };
    }
    if (router !== "fab_router" && router !== "freerouting")
      throw new Error(
        `router ${router} is not available here (fab_router, freerouting, tracemaker)`,
      );
    const s = await ctx.services.design.route(
      dir,
      { router, maxTimeMs: timeoutMs, ...(perNet ? { settings: { perNet } } : {}) },
      {
        signal,
        onProgress: (p) => {
          const detail = [
            p.phase,
            p.pass !== undefined ? `pass ${p.pass}` : null,
            p.routed !== undefined && p.total !== undefined ? `${p.routed}/${p.total} routed` : null,
            p.violations !== undefined ? `${p.violations} violations` : null,
            p.message,
          ]
            .filter(Boolean)
            .join(", ");
          ctx.progress(
            p.percent !== undefined ? Math.max(0.05, Math.min(0.95, p.percent / 100)) : 0.5,
            `${router}: ${detail || p.state}`,
          );
        },
      },
    );
    return { message: s.message, report: s };
  };
}

export async function openBench(ctx: ToolContext, ws: string, req: OperationInputs, inputOverrides?: import("@fabdesk/board-workflow").OperationOverrides) {
  const cli = await requireKicad(ctx);
  const drc: L.DrcFn = async ({ board, parity, outFile, signal }) => {
    const r = await runLiveDrc(ctx, cli, { board, outFile, parity, refill: true, signal });
    // Keep evidence promotes only ignored dangling rules in a disposable project, preserving KiCad's report.
    const editBaseline = await readFile(join(dirname(board), "before-native-drc.json"), "utf8").catch(() => null);
    let nativeEvidence: edit.NativeDrc | undefined;
    if (editBaseline !== null) {
      const pro = await readFile(board.replace(/\.kicad_pcb$/, ".kicad_pro"),"utf8").then(t=>JSON.parse(t),()=>null);
      const levels = pro?.board?.design_settings?.rule_severities;
      const ignored = ["track_dangling","via_dangling"].some(k => levels?.[k] === "ignore");
      const evidenceFile = ignored ? outFile.replace(/\.json$/, ".keep.json") : outFile;
      const evidence = ignored ? await runLiveDrc(ctx, cli, { board, outFile: evidenceFile, parity: false, refill: true, includeDangling: true, signal }) : r;
      nativeEvidence = await readFile(evidenceFile,"utf8").then(t => JSON.parse(t) as edit.NativeDrc, () => ({
        violations: evidence.violations.map(v => ({...v,type:v.rule})), unconnected_items: evidence.unconnected,
      }));
    }
    return { violations: r.violations, unconnected: r.unconnected, parity: r.schematicParity.length, ...(nativeEvidence ? {nativeEvidence} : {}) };
  };
  const host = layoutHost(ctx, cli.path);
  return {
    ws,
    host,
    deps: (router: string, onLine?: (l: string) => void) => {
      const scorer = L.createScorer(req, drc, inputOverrides);
      return {
        scorer,
        ...(inputOverrides ? {pairOverrides:inputOverrides} : {}),
        // plan:FILE is project-relative, like every board_route path
        engine: L.createStepEngine({ req, ...(inputOverrides ? {inputOverrides} : {}), drc, scorer, layout: host, fill: hostFill(ctx, host), fallbackRouter: router, planRoot: ctx.requireProject().dir }),
        // what `@layers` routes on: a `~avoid` retry names only these
        routingLayers: layout.signalLayers(req.acceptance),
        signal: ctx.signal,
        ...(onLine ? { onLine } : {}),
      };
    },
  };
}

export async function runLastmile(a: LastmileArgs, ctx: ToolContext, wsPath: string): Promise<ToolOutput> {
  const project = ctx.requireProject();
  // Keep the imported board's evidence before any workspace can change and adopt it.
  const setup = await editSetupNeeded(project.dir, "apply", a.pcb, false)
    ? await prepareBoardForEdit(ctx, await requireKicad(ctx), project.dir, a.pcb)
    : null;
  const result = await runPreparedLastmile(a, ctx, wsPath);
  return setup ? { ...result, text: [...describeEditSetup(setup), result.text].join("\n") } : result;
}

async function runPreparedLastmile(a: LastmileArgs, ctx: ToolContext, wsPath: string): Promise<ToolOutput> {
    const project = ctx.requireProject();
    const inputOverrides = {...(a.nets !== undefined ? {nets:a.nets} : {}),...(a.pair_specs ? {pairs:a.pair_specs} : {}),...(a.width !== undefined ? {width:a.width,nets:a.nets ?? []} : {}),...(a.min_thickness !== undefined ? {min_thickness:a.min_thickness} : {}),...(a.target_mm !== undefined ? {target_mm:a.target_mm} : {}),...(a.layers ? {layers:a.layers} : {}),...(a.fixed_refs ? {fixed:a.fixed_refs} : {})};
    let req = await readOperationInputs(project.dir,a.pcb,inputOverrides);
    const lines: string[] = [];
    const log = (l: string) => {
      lines.push(l);
      ctx.progress(0.5, l);
    };
    const { ws, deps, host } = await openBench(ctx, wsPath, req, inputOverrides);
    const mk = () => deps(a.router, log);
    try {
      if (a.action === "new") {
        const files = await locateProject(project.dir, a.pcb);
        const origin = await designFileHashes(project.dir, { pcb: files.pcb });
        const own = (await locateProject(project.dir)).pcb;
        const from = a.pcb && resolve(files.pcb) !== resolve(own) ? files.pcb : undefined;
        const { bench, line } = await L.Bench.create(ws, project.dir, basename(own), mk(), { project: project.dir, originFiles: origin, ...(from ? { from: relative(project.dir, from).split("\\").join("/") } : {}) }, from);
        const endpoints = await hasEditLedger(ws,project.dir) ? await benchEndpoints(bench.dir,bench.state.pcb) : null;
        if (endpoints) return lastmileOutput(project.dir,a.action,bench.ws,bench.dir,bench.figures,line,{ws:bench.ws,figures:bench.figures,opens:endpoints.opens},[endpoints],await reconnectRouters(ctx));
        return ok([line,`workspace ${bench.ws}`,...(endpoints ? endpointPreview(endpoints) : [])].join("\n"), { ws: bench.ws, figures: bench.figures, });
      }
      const bench = await L.Bench.open(ws, mk());
      req = await readOperationInputs(bench.dir,bench.state.pcb,inputOverrides);
      const respond = async (text: string, data?: Record<string, unknown>) => {
        let basisShown = false;
        text = text.split("\n").filter(line => {if(line.trim() !== L.PAIR_LENGTH_BASIS)return true; if(basisShown)return false; basisShown=true;return true;}).join("\n");
        const result = ok(text, data);
        if (!await hasEditLedger(ws, project.dir)) return result;
        const dirs = [bench.dir, ...((data?.candidates && Array.isArray(data.candidates)) ? data.candidates.flatMap((c: {dir?:string}) => c.dir ? [c.dir] : []) : [])];
        const endpoints = await Promise.all([...new Set(dirs)].map(dir => benchEndpoints(dir, bench.state.pcb)));
        return lastmileOutput(project.dir,a.action,bench.ws,bench.dir,bench.figures,text,data,endpoints,await reconnectRouters(ctx));
      };

      /**
       * An earlier try's folder: relative to the workspace (`t3/c1`) or to the project (the `dir` a try reports,
       * `.fabdesk/board/lastmile/main/t3/c1`), and by real path inside the workspace.
       */
      const candidateDir = async (candidate: string) => {
        const fromProject = relative(bench.ws, isAbsolute(candidate) ? candidate : join(project.dir, candidate));
        const rel = fromProject && !fromProject.startsWith("..") && !isAbsolute(fromProject) ? fromProject : candidate;
        return jailPath(bench.ws, rel).catch(() => {
          throw new ToolError(`candidate must be a try folder inside the workspace (e.g. t3/c1): ${candidate}`, "invalid_args");
        });
      };
      switch (a.action) {
        case "try": {
          if (!a.actions?.length) throw new ToolError("try needs actions, e.g. ['leg', 'blockers:1.0']", "invalid_args");
          const r = await bench.try(a.actions, { noAccept: a.noAccept, slackA8: a.slackA8, ...(a.jobs ? { jobs: a.jobs } : {}), ...(a.budget ? { budget: a.budget } : {}) });
          const next_calls = r.candidates.filter(c => c.dir && c.figures).flatMap(c =>
            [false, true].map(adopt => ({
              tool: "board_route",
              arguments: {
                action: "accept", workspace: relative(project.dir, ws).split("\\").join("/"),
                candidate: relative(project.dir, c.dir!).split("\\").join("/"),
                ...(adopt ? { adopt: true } : {}),
              },
            })),
          );
          return respond(r.lines.join("\n"), { next_calls, accepted: r.accepted, step: r.pointer, figures: r.figures, candidates: r.candidates.map((c) => ({ name: c.name, wall_s: c.wall_s, pair_lengths: c.pair_lengths, figures: c.figures, rejected: c.rejected, dir: c.dir, ...(c.otherNetsChanged ? { otherNetsChanged: c.otherNetsChanged } : {}), ...(c.pourSplits?.length ? { pourSplits: c.pourSplits } : {}), ...(c.avoidFrom ? { avoidFrom: c.avoidFrom } : {}) })) });
        }
        case "loop": {
          const firstTry = bench.state.log?.length ?? 0;
          if (!a.template?.includes("{pair}")) throw new ToolError("loop needs a template with {pair}, e.g. 'tighten:{pair}'", "invalid_args");
          const out = await bench.loop(a.template, { ...(a.pairs ? { pairs: a.pairs } : {}), maxRounds: a.maxRounds, padBoxes: async (dir, nets) => {
              const ps = parseBoard(await readFile(join(dir, bench.state.pcb), "utf8")).pads.filter((q) => nets.includes(q.net));
              return ps.length ? [Math.min(...ps.map((q) => q.x)) - 1, Math.min(...ps.map((q) => q.y)) - 1, Math.max(...ps.map((q) => q.x)) + 1, Math.max(...ps.map((q) => q.y)) + 1] : null;
            }, ...(a.jobs ? { jobs: a.jobs } : {}), ...(a.budget ? { budget: a.budget } : {}) });
          return respond(out.join("\n"), { step: bench.pointer, figures: bench.figures, tries: bench.state.log?.slice(firstTry) });
        }
        case "why": {
          const sc = await bench.scoreDir(bench.dir);
          const nets = a.nets?.length ? a.nets : bench.openNets(sc);
          if (!nets.length) return respond("no open nets; name nets to inspect");
          // KRT's net_forensics names what walls each stuck end; without KRT, the board model's reading
          const stem = bench.state.pcb.replace(/\.kicad_pcb$/, "");
          const rb = await L.routerBoard(bench.board, join(bench.ws, "why"), stem);
          const krt = await L.krtForensics(host, rb, nets);
          const out = krt ?? L.whyLines(L.whyOpen(parseBoard(await readFile(bench.board, "utf8")), sc.opens, nets)).slice(0, -1);
          if (!krt) out.unshift("(KiCadRoutingTools not configured: walls from the board model, not KRT's net_forensics)");
          if (!a.nets?.length) {
            await layout.engineReady(host, "tracemaker"); // installs it on first use unless automatic installs are off
            const causes = await L.tmCauses(host, rb);
            out.push(...(causes ? ["TraceMaker causes:", ...causes.map((l) => "  " + l)] : ["(TraceMaker not available: no cause classes)"]));
          }
          out.push("hint: walls within about 1 mm of a stuck end -> blockers:1.0 or leg; a pad caged by parts or a keepout -> nudge:REF@X,Y");
          return respond(out.join("\n"));
        }
        case "crossings": {
          const board = parseBoard(await readFile(bench.board, "utf8"));

          const rows = L.findCrossings(board, {
            ground: profile(req.acceptance).ground,
            fixed: (r) => board.footprints.get(r)?.locked === true || (a.fixed_refs ?? []).includes(r),
            ...(a.refs ? { refs: new Set(a.refs.split(",")) } : {}),
          });
          return respond(L.crossingLines(rows).join("\n"), { rows });
        }
        case "pairs": {
          const boardText = await readFile(bench.board, "utf8");
          const board = parseBoard(boardText);
          const specs = L.classesAndPairs(req, a.pairs);
          const stack = profile(req.acceptance).copper;
          const m = L.measurePairs(board, specs, stack, a.why);
          const explicit = Boolean(a.pairs || a.pair_specs?.length);
          let baselineError: string | null = null;
          const context = explicit ? null : await edit.findEditContext(bench.board, project.dir).catch(e => {
            baselineError = e instanceof Error ? e.message : String(e); return null;
          });
          const startBoard = join(bench.state.history[0]!.dir, bench.state.pcb);
          const before = explicit || baselineError ? null : context?.before ?? await readFile(startBoard, "utf8").catch(() => null);
          const scope = explicit ? Object.keys(m) : before === null ? [] : L.changedPairKeys(before, boardText, specs);
          const basis = explicit ? "explicitly named pairs" : context ? "pairs whose copper differs from before the edit" : "pairs whose copper differs from workspace start";
          const next = L.pairsNext(m, scope, basis);
          const scopeLine = `Action scope: ${basis}: ${scope.join(", ") || "none"}${!explicit && before === null ? ` (baseline unavailable; no action suggestions${baselineError ? ": " + baselineError : ""})` : ""}.`;
          // P / N above are segment sums; the connected path (net_path_measure) is the length the signal runs, tails left out
          const paths = L.measurePairPaths(board, specs, stack);
          const pathLines = paths.length ? ["connected path pad to pad, mm (terminal path selected by topology; other pads reported as branches; P / N above are segment sums):", ...L.pairPathLines(paths), L.NETPATH_NOTE] : [];
          return respond([...L.measureLines(m, a.why), ...pathLines, scopeLine, ...next].join("\n") || "no pairs on this board", { pairs: m, paths, ...(next.length ? { next } : {}) });
        }
        case "fit": {
          const steps = a.actions?.length === 1 ? L.stepsFor(a.actions[0]!) : [];
          const st = steps[0];
          if (steps.length !== 1 || st?.type !== "nudge" || !st.moves) throw new ToolError("fit takes one nudge:/turn: action in actions, e.g. ['nudge:U3@41.2,18@90']", "invalid_args");
          const fixed = await L.fixedParts(req, bench.board);
          for (const ref of a.fixed_refs ?? []) fixed.add(ref);
          const r = await L.fitStep({
            cur: bench.dir,
            out: join(bench.ws, "fit"),
            pcb: bench.state.pcb,
            moves: st.moves,
            req,
            courtyardDrc: host.courtyardDrc,
            fixed: (ref) => fixed.has(ref),
            ...(a.side !== "both" ? { side: a.side } : {}),
            ...(a.box ? { box: a.box } : {}),
            render: async (svg) => (await ctx.services.kicad.rasterizeSvg(svg, { maxWidth: 1400 })).png,
          });
          return respond(r.lines.join("\n"), r as unknown as Record<string, unknown>);
        }
        case "sweep": {
          if (!a.refs) throw new ToolError("sweep needs refs: the parts to sweep, comma separated", "invalid_args");
          const acts = L.sweepActions(await readFile(bench.board, "utf8"), a.refs.split(","), { ...(a.span ? { span: a.span } : {}), ...(a.step ? { step: a.step } : {}), rotations: a.rotations, ...(a.then ? { then: a.then } : {}) });
          log(`sweep: ${acts.length} candidates`);
          const r = await bench.try(acts, { noAccept: a.noAccept, slackA8: 0, jobs: a.jobs ?? 6, budget: a.budget ?? 900 });
          return respond([...lines, ...r.lines].join("\n"), { accepted: r.accepted, step: r.pointer, figures: r.figures, candidates: r.candidates, candidate_count: r.candidates.length });
        }
        case "revalidate": {
          const original = bench.state.meta?.["originFiles"] as Record<string, string> | undefined;
          if (!original) throw new ToolError("Workspace has no source receipt; start a new workspace", "precondition");
          const current = await designFileHashes(project.dir, { pcb: (await locateProject(project.dir, a.pcb)).pcb });
          const requirements = (path: string) => path.replaceAll("\\", "/").startsWith(".fabdesk/board/requirements/");
          for (const path of new Set([...Object.keys(original), ...Object.keys(current)]))
            if (!requirements(path) && original[path] !== current[path]) throw new ToolError(`Revalidation refused: native design input changed: ${path}. Start a new workspace.`, "precondition");
          const proof = await bench.revalidate({ originFiles: current, revalidatedAt: new Date().toISOString() });
          return respond("Candidate revalidated with native KiCad rules and schematic parity; see revalidate.json.", proof);
        }
        case "validate": {
          const rec = await bench.validate();
          const v = join(bench.ws, "validate");
          await layout.engineReady(host, "tracemaker");
          const audit = await L.tmPairAudit(host, await L.routerBoard(join(v, bench.state.pcb), join(v, "tm"), bench.state.pcb.replace(/\.kicad_pcb$/, "")), v, L.declaredPairNets(req.acceptance));
          const full = { ...rec, ...(audit ? { return_path_warnings: audit.returnPathWarnings, tm_pairs: join(v, "tm-pairs.json") } : { tracemaker: "not installed: no pair or return-path audit" }) };
          await writeFile(join(v, "validate.json"), JSON.stringify(full, null, 1) + "\n");
          return respond(JSON.stringify(full, null, 1), full);
        }
        case "accept": {
          if (a.candidate && !a.adopt) {
            const dir = await candidateDir(a.candidate);
            const r = await bench.acceptDir(dir, { slackA8: a.slackA8 });
            lines.push(...r.lines);
            if (!r.ok) throw new ToolError(lines.join("\n"), "precondition");
          }
          if (!a.adopt) { const pair_lengths = await bench.pairChanges(); return respond(lines.concat(`step ${bench.pointer}: ${L.figureLine(bench.figures)}`, ...L.pairLengthLines(pair_lengths)).join("\n"), { step: bench.pointer, pair_lengths }); }
          const origin = (bench.state.meta?.["originFiles"] ?? {}) as Record<string, string>;
          const saveDir = a.candidate ? await candidateDir(a.candidate) : bench.dir;
          const editLedger = await edit.readEditLedger(saveDir);
          // Preserve an edit's source/requirements hashes and extra files through later workspaces.
          if (!editLedger) await writeFile(join(saveDir, "origin.json"), JSON.stringify({ project: project.dir, files: origin }, null, 1) + "\n");
          // onto the board the bench started from (`new` records its file name in the project folder as state.pcb), never a default
          const lockedCopper = await Promise.all([
            readFile(join(bench.state.history[0]!.dir, bench.state.pcb), "utf8"),
            readFile(a.candidate ? join(saveDir,bench.state.pcb) : bench.candidateBoard(), "utf8"),
          ]).then(([before,after])=>edit.lockedCopperChanges(before,after)).catch(()=>null);
          const r = await adoptCandidate(ctx, { candidate: a.candidate ? join(saveDir,bench.state.pcb) : bench.candidateBoard(), board: bench.state.pcb, reason: a.reason ?? `last mile: ${bench.state.history.slice(1, bench.pointer + 1).map((h) => h.action).join(", ")}`.slice(0, 190), locks_approved:a.locks_approved, replaceNewer: !!a.replaceNewer, replaceNewerArg: "replaceNewer" });
          const standing = await adoptedStanding(bench, r.data.canonicalDrc, a.candidate ? join(saveDir,bench.state.pcb) : undefined).catch(() => null);
          return respond([r.text, ...(lockedCopper ? edit.lockedCopperLines(lockedCopper) : ["Proof locked-copper details unavailable: could not read or parse the workspace boards."]), ...(standing?.lines ?? [])].join("\n"), { ...(r.data as object), adopted:true, locked_copper_changes:lockedCopper, ...(standing ? { standing: standing.json } : {}) });
        }
        case "undo":
          return respond(await bench.undo(), { step: bench.pointer });
        case "view": {
          // the current step, or a try candidate (toolkit bench.py view --board): its board and its own DRC run
          const dir = a.candidate ? await candidateDir(a.candidate) : bench.dir;
          const tag = a.candidate ? `b-${relative(bench.ws, dir).replace(/[^A-Za-z0-9]+/g, "_").slice(-60)}` : `s${bench.pointer}`;
          const board = parseBoard(await readFile(join(dir, bench.state.pcb), "utf8").catch(() => {
            throw new ToolError(`no board ${bench.state.pcb} in ${relative(project.dir, dir)}`, "not_found");
          }));
          let drc: L.ViewDrc | null = null;
          if (a.drc !== false) {
            const runFile = join(dir, ".lastmile", "drc-run.json");
            const readRun = () => readFile(runFile, "utf8").then((t) => JSON.parse(t) as L.DrcRun, () => null);
            const sc = (await readRun()) ? null : await bench.scoreDir(dir);
            drc = (await readRun()) ?? { unconnected: (sc?.opens ?? []).map((u) => ({ items: [{ description: `[${u.net}]`, pos: { x: u.a[0], y: u.a[1] } }, { description: `[${u.net}]`, pos: { x: u.b[0], y: u.b[1] } }] })) };
          }
          const svg = L.renderBoardSvg(board, {
            ...(a.box ? { window: a.box } : {}),
            side: a.side,
            ...(a.nets ? { nets: a.nets } : {}),
            ...(a.layers?.length ? { layers: a.layers } : {}),
            ...(drc ? { drc } : {}),
            labels: true,
            title: `${basename(ws)} ${a.candidate ? tag : `step ${bench.pointer}`}`,
          });
          const out = join(bench.ws, "views", `${tag}-${a.box ? a.box.join("-") : "board"}-${a.side}.svg`);
          await mkdir(dirname(out), { recursive: true });
          await writeFile(out, svg);
          let png: string | null = null;
          try {
            const r = await ctx.services.kicad.rasterizeSvg(svg, { maxWidth: 1400 });
            png = out.replace(/\.svg$/, ".png");
            await writeFile(png, r.png);
          } catch {
            /* the SVG is the view */
          }
          return respond(png ?? out, { svg: out, png });
        }
        case "info": {
          if (!a.items?.length) throw new ToolError("info needs items: part references or net regexes", "invalid_args");
          return respond(L.infoLines(parseBoard(await readFile(bench.board, "utf8")), a.items).join("\n"));
        }
        case "prune":
          return respond(await bench.prune());
      }
      return respond(L.actionHelp().join("\n"));
    } catch (e) {
      if (e instanceof ToolError) {
        if (e.data?.edit_contract) {
          const saved = await saveEditResult(project.dir,{message:e.message,code:e.code,...e.data});
          const contract = e.data.edit_contract as edit.EditMeasurements;
          throw new ToolError([e.message,saved.error].filter(Boolean).join("\n"),e.code,{pass:false,findings:contract.violations.map(v=>({kind:v.kind,subject:v.subject,measurement:v.summary ?? v.detail})),files:{result:saved.file,proof:e.data.proof}});
        }
        throw e;
      }
      throw new ToolError(e instanceof Error ? e.message : String(e), "precondition");
    }
}

/** What `runLastmile` reads from the tool's input. */
export interface LastmileArgs {
  pair_specs?: import("@fabdesk/board-workflow").OperationOverrides["pairs"];
  width?: number;
  min_thickness?: number;
  target_mm?: number;
  fixed_refs?: string[];
  action: (typeof LASTMILE_ACTIONS)[number];
  actions?: string[] | undefined;
  template?: string | undefined;
  pairs?: string | undefined;
  why: boolean;
  nets?: string[] | undefined;
  refs?: string | undefined;
  items?: string[] | undefined;
  box?: [number, number, number, number] | undefined;
  side: "F" | "B" | "both";
  drc?: boolean | undefined;
  layers?: string[] | undefined;
  candidate?: string | undefined;
  adopt: boolean;
  locks_approved?: string | undefined;
  /** Accept with adopt: save even though project files changed since the workspace started. */
  replaceNewer?: boolean | undefined;
  reason?: string | undefined;
  router: string;
  span?: number | undefined;
  step?: number | undefined;
  rotations: "keep" | "flip" | "all";
  then?: string | undefined;
  noAccept: boolean;
  slackA8: number;
  jobs?: number | undefined;
  budget?: number | undefined;
  maxRounds: number;
  pcb?: string | undefined;
}

/** The bench's status lines and figures, for `status` on a last-mile workspace. */
export async function lastmileStatus(ctx: ToolContext, wsPath: string): Promise<{ text: string; json: Record<string, unknown> }> {
  const req = await requirementsFor(ctx);
  const { ws, deps } = await openBench(ctx, wsPath, req);
  const bench = await L.Bench.open(ws, deps("fab_router"));
  const sc = await bench.scoreDir(bench.dir);
  const endpoints = await hasEditLedger(ws,ctx.requireProject().dir) ? await benchEndpoints(bench.dir, bench.state.pcb) : null;
  const pair_lengths = await bench.pairChanges();
  const left = [...(endpoints ? endpointPreview(endpoints) : []), `open nets: ${bench.openNets(sc).join(", ") || "none"}`, `DRC: ${JSON.stringify(sc.figures.drc)}`];
  if (endpoints) return lastmileOutput(ctx.requireProject().dir,"status",ws,bench.dir,bench.figures,bench.statusLines(pair_lengths).join("\n"),{step:bench.pointer,figures:bench.figures,pair_lengths,history:bench.state.history},[endpoints],await reconnectRouters(ctx));
  return {
    text: [...bench.statusLines(pair_lengths), ...left].join("\n"),
    json: { step: bench.pointer, figures: bench.figures, pair_lengths, history: bench.state.history.map((h) => ({ action: h.action, figures: h.figures })) },
  };
}

/** `board_edit`'s repair hook: the last-mile bench's `finish` step on the edit candidate (the route stage's job). */
export async function repairEditCandidate(
  ctx: ToolContext,
  input: { candidateDir: string; pcb: string; routeAgain: string[] },
  router = "fab_router",
): Promise<Awaited<ReturnType<typeof L.repairCandidate>>> {
  const req = await requirementsFor(ctx);
  const { deps } = await openBench(ctx, join(input.candidateDir, ".lastmile"), req);
  return L.repairCandidate(deps(router, (l) => ctx.progress(0.6, l)), { ...input, projectDir: ctx.requireProject().dir });
}

/**
 * What an adopted last-mile board is, against the board the workspace started from: the figures before and now, the
 * nets whose copper changed (split into the ones that were open and the others) and parts moved, so the agent does not
 * have to re-derive it with its own DRC run and diff.
 */
async function adoptedStanding(bench: L.Bench, canonical: CanonicalAdoptionDrc, selected?: string): Promise<{ lines: string[]; json: Record<string, unknown> }> {
  const s0 = bench.state.history[0]!;
  const startText = await readFile(join(s0.dir, bench.state.pcb), "utf8");
  const nowText = await readFile(selected ?? bench.candidateBoard(), "utf8");
  const candidateFigures = selected ? (await bench.scoreDir(dirname(selected))).figures : bench.figures;
  const wasOpen = new Set((await bench.scoreDir(s0.dir)).opens.map((o) => o.net));
  const changed = layout.changedCopperNets(startText, nowText);
  const routed = changed.filter((n) => wasOpen.has(n));
  const others = changed.filter((n) => !wasOpen.has(n));
  const pair_lengths = await bench.pairChanges(selected);
  const moved = edit.diffBoards(startText, nowText).moved;
  const list = (xs: string[]) => (xs.length ? `${xs.length} (${xs.slice(0, 8).join(", ")}${xs.length > 8 ? ", ..." : ""})` : "none");
  return {
    lines: [
      `Saved board now: ${canonical.counts ? `open ${canonical.counts.unconnected} drc ${canonical.counts.errors}` : `DRC ${canonical.status}`}. Candidate score before saving: ${L.figureLine(candidateFigures)} (start: ${L.figureLine(s0.figures)}).`,
      ...L.pairLengthLines(pair_lengths),
      `Copper changed on nets that were open: ${list(routed)}; on other nets: ${list(others)}; parts moved: ${list(moved)}.`,
    ],
    json: { pair_lengths, canonicalDrc: canonical, candidateFigures, start: s0.figures, routedNets: routed, otherNetsChanged: others, partsMoved: moved },
  };
}

async function benchEndpoints(dir: string, pcb: string) {
  const run = await readFile(join(dir,".lastmile","drc-run.json"),"utf8").then(JSON.parse,()=>null) as L.DrcRun | null;
  const raw: edit.NativeDrc | null = run ? {unconnected_items:run.unconnected} : null;
  const text = await readFile(join(dir,pcb),"utf8").catch(()=>"");
  const opens = raw && text ? edit.openConnections(text,raw) : [];
  return {dir, opens, lines:opens.map(o=>`Open ${o.net}: ${o.endpoints.map(e=>`(${e.x ?? "?"},${e.y ?? "?"} ${e.layers.join("/") || e.layer || "layer unknown"})`).join(" → ")}`)};
}

function endpointPreview(e: Awaited<ReturnType<typeof benchEndpoints>>): string[] {
  return [...e.lines.slice(0, 8), ...(e.lines.length > 8 ? [`${e.dir}: ${e.lines.length - 8} more open connections; full endpoints: ${join(e.dir, ".lastmile", "drc-run.json")}.`] : [])];
}

async function hasEditLedger(ws: string, project: string) {
  let dir = resolve(ws);
  while (dir !== resolve(project) && !relative(project,dir).startsWith("..")) {
    if (await edit.editLedgerFile(dir)) return true;
    const parent = resolve(dir,"..");
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}
