#!/usr/bin/env bun
/**
 * KiCad web benchmark: first load with and without precompression, then board loads (small to
 * ~85 MB) in the browser app and, for comparison, in KiCanvas.
 *
 *   bun run --cwd packages/kicad-web build:app      # once (and after the submodule moves)
 *   bun run --cwd packages/kicad-web bench [options]
 *
 * Options:
 *   --suite first-load,boards   which parts to run (default both)
 *   --runs <n>                  first-load runs per (network, serving) pair (default 3)
 *   --board-runs <n>            runs per (board, viewer) (default 1)
 *   --boards <id,...>           subset of bench/boards.ts (default all)
 *   --viewers fabpcb,kicanvas   (default both)
 *   --timeout-ms <n>            per board load (default 600000)
 *   --out <dir>                 results directory (default <cache>/results/<timestamp>)
 *   --screenshot <png>          screenshot of the largest board in the app
 *   --app <dir>                 built app (default the newest under <cache>/app)
 *
 * Writes results.json and summary.md into the results directory and prints its path.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { cacheDir } from "../src/paths";
import type { CompressionMode } from "../src/static-server";
import { newestBuild } from "../scripts/serve";
import { boardLoad, type BoardRun, type Viewer } from "./board-load";
import { hardware, launchChromium, loadPlaywright, webglRenderer } from "./chromium";
import { resolveBoards, resolveKicanvas } from "./fetch-boards";
import { firstLoad, PROFILES } from "./first-load";
import { renderMarkdown, type Results } from "./report";

const argv = process.argv.slice(2);
const arg = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const list = (name: string, dflt: string[]) => (arg(name) ? arg(name)!.split(",").filter(Boolean) : dflt);

const suites = list("--suite", ["first-load", "boards"]);
const viewers = list("--viewers", ["fabpcb", "kicanvas"]) as Viewer[];
const appDir = arg("--app") ? resolve(arg("--app")!) : newestBuild();
if (!appDir) {
  console.error("no built app; run: bun run --cwd packages/kicad-web build:app");
  process.exit(1);
}
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const out = resolve(arg("--out") ?? join(cacheDir(), "results", stamp));
await mkdir(out, { recursive: true });
const logFile = join(out, "run.log");
const lines: string[] = [];
const log = (m: string) => {
  const line = `${new Date().toISOString()} ${m}`;
  console.error(line);
  lines.push(line);
  void writeFile(logFile, lines.join("\n") + "\n");
};

const build = JSON.parse(await readFile(join(appDir, "build.json"), "utf8")) as { fabPcbCommit: string; wasm: { release: string | null } };
const pw = await loadPlaywright();
const probe = await launchChromium(pw);
const probePage = await probe.browser.newPage();
const webgl = await webglRenderer(probePage);
const browserVersion = probe.version;
await probe.close();
log(`Chromium ${browserVersion}; WebGL ${webgl}; app ${appDir}`);

const boards = suites.includes("boards") ? await resolveBoards(arg("--boards")?.split(",")) : [];
const kc = suites.includes("boards") && viewers.includes("kicanvas") ? await resolveKicanvas() : null;

const results: Results = {
  schema: 1,
  startedAt: new Date().toISOString(),
  finishedAt: "",
  browser: browserVersion,
  webgl,
  hardware: hardware(),
  app: { dir: appDir, fabPcbCommit: build.fabPcbCommit, wasmRelease: build.wasm.release },
  kicanvas: kc ? { sha256: kc.sha256, matchesPin: kc.matchesPin } : null,
  boards: boards.map((b) => ({ id: b.id, title: b.title, size: b.size, license: b.license, source: b.source, files: b.files })),
  firstLoad: null,
  boardRuns: [],
};
const save = async () => {
  results.finishedAt = new Date().toISOString();
  await writeFile(join(out, "results.json"), JSON.stringify(results, null, 2) + "\n");
  await writeFile(join(out, "summary.md"), renderMarkdown(results));
};

if (suites.includes("first-load")) {
  results.firstLoad = await firstLoad({
    pw,
    appDir,
    runs: Number(arg("--runs") ?? 3),
    modes: ["identity", "gzip-only", "auto"] satisfies CompressionMode[],
    profiles: PROFILES,
    log,
  });
  await save();
}

if (suites.includes("boards")) {
  const runsPer = Number(arg("--board-runs") ?? 1);
  const largest = [...boards].sort((a, b) => (b.files[0]?.bytes ?? 0) - (a.files[0]?.bytes ?? 0))[0];
  for (const board of boards) {
    for (const viewer of viewers) {
      for (let run = 1; run <= runsPer; run++) {
        const shot = arg("--screenshot") && viewer === "fabpcb" && board === largest && run === 1 ? resolve(arg("--screenshot")!) : undefined;
        const r: BoardRun = await boardLoad({
          pw,
          appDir,
          kicanvasDir: join(cacheDir(), "kicanvas"),
          boardsDir: join(cacheDir(), "boards"),
          board,
          viewer,
          run,
          timeoutMs: Number(arg("--timeout-ms") ?? 600_000),
          ...(shot ? { screenshot: shot } : {}),
          log,
        });
        results.boardRuns.push(r);
        await save();
      }
    }
  }
}

await save();
log(`results: ${out}`);
console.log(out);
