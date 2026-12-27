/** Markdown summary of a benchmark run (results.json is the source of truth). */
import type { BoardRun } from "./board-load";
import type { FirstLoadRun, StreamingCheck } from "./first-load";

export interface Results {
  schema: 1;
  startedAt: string;
  finishedAt: string;
  browser: string;
  webgl: string | null;
  hardware: { model: string; chip: string; cores: string; memoryGiB: number; os: string };
  app: { dir: string; fabPcbCommit: string; wasmRelease: string | null };
  kicanvas: { sha256: string; matchesPin: boolean } | null;
  boards: { id: string; title: string; size: string; license: string; source: string; files: { name: string; bytes: number; sha256: string }[] }[];
  firstLoad: { runs: FirstLoadRun[]; streaming: StreamingCheck[] } | null;
  boardRuns: BoardRun[];
}

const MB = (b: number) => (b / 1e6).toFixed(2);
const MiB = (b: number) => (b / 2 ** 20).toFixed(0);
const s = (ms: number | null | undefined) => (ms === null || ms === undefined ? "–" : (ms / 1000).toFixed(2));

function median(xs: number[]): number {
  const a = [...xs].sort((x, y) => x - y);
  if (!a.length) return NaN;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m]! : (a[m - 1]! + a[m]!) / 2;
}

function firstLoadTable(r: NonNullable<Results["firstLoad"]>): string {
  const rows: string[] = [
    "| Network | Serving | Body bytes transferred | of which kicad_api.wasm | Module ready, median (min–max) | Runs ok |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
  ];
  const keys = [...new Set(r.runs.map((x) => `${x.profile}\u0000${x.mode}`))];
  for (const k of keys) {
    const [profile, mode] = k.split("\u0000") as [string, string];
    const runs = r.runs.filter((x) => x.profile === profile && x.mode === mode);
    const ok = runs.filter((x) => x.ok && x.moduleReadyMs !== null);
    const t = ok.map((x) => x.moduleReadyMs!);
    const bytes = median(runs.map((x) => x.totalBodyBytes));
    const wasm = median(runs.map((x) => x.files.find((f) => f.path.endsWith("kicad_api.wasm"))?.bytes ?? 0));
    const enc = runs[0]?.files.find((f) => f.path.endsWith("kicad_api.wasm"))?.encoding ?? "?";
    const label = mode === "identity" ? "no Content-Encoding (before)" : mode === "gzip-only" ? "gzip fallback" : "brotli (after)";
    rows.push(
      `| ${profile} | ${label} | ${MB(bytes)} MB | ${MB(wasm)} MB (${enc}) | ${t.length ? `${s(median(t))} s (${s(Math.min(...t))}–${s(Math.max(...t))})` : "failed"} | ${ok.length}/${runs.length} |`,
    );
  }
  return rows.join("\n");
}

function boardTable(r: Results): string {
  const rows = [
    "| Board | .kicad_pcb | Viewer | Load time | Longest main-thread freeze (long task / rAF gap) | Peak RAM: browser tree RSS (+ over pre-load) / largest renderer RSS | CPU time (all Chromium processes) | Notes |",
    "| --- | ---: | --- | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const b of r.boards) {
    for (const viewer of ["fabpcb", "kicanvas"] as const) {
      const runs = r.boardRuns.filter((x) => x.board === b.id && x.viewer === viewer);
      if (!runs.length) continue;
      const ok = runs.filter((x) => x.ok);
      const name = viewer === "fabpcb" ? "FabPlane PCB (wasm)" : "KiCanvas";
      const size = `${MB(b.files[0]?.bytes ?? 0)} MB`;
      if (!ok.length) {
        rows.push(`| ${b.id} | ${size} | ${name} | failed | – | – | – | ${(runs[0]?.error ?? "").replaceAll("|", "/").slice(0, 160)} |`);
        continue;
      }
      const med = (f: (x: BoardRun) => number) => median(ok.map(f));
      const notes = [
        ok.length < runs.length ? `${runs.length - ok.length}/${runs.length} runs failed` : "",
        `settled ${s(med((x) => x.settledMs!))} s`,
        ok[0]?.items ? `${ok[0].items} items` : "",
        ok.length > 1 ? `median of ${ok.length}` : "",
      ]
        .filter(Boolean)
        .join("; ");
      rows.push(
        `| ${b.id} | ${size} | ${name} | ${s(med((x) => x.loadMs!))} s | ${s(med((x) => x.responsiveness!.longestTaskMs))} s / ${s(med((x) => x.responsiveness!.longestRafGapMs))} s | ${MiB(med((x) => x.memory!.peakTreeRssBytes))} MiB (+${MiB(med((x) => x.memory!.peakTreeRssBytes - x.memory!.startTreeRssBytes))}) / ${MiB(med((x) => x.memory!.peakRendererRssBytes))} MiB | ${med((x) => x.memory!.treeCpuSeconds).toFixed(2)} s | ${notes} |`,
      );
    }
  }
  return rows.join("\n");
}

export function renderMarkdown(r: Results): string {
  const out: string[] = [];
  out.push(`# KiCad web benchmark — ${r.startedAt.slice(0, 10)}`, "");
  out.push(`- Browser: Chromium ${r.browser} (Playwright, new headless, \`channel: "chromium"\`), WebGL: ${r.webgl ?? "?"}`);
  out.push(`- Machine: ${r.hardware.model}, ${r.hardware.chip} (${r.hardware.cores}), ${r.hardware.memoryGiB} GiB, ${r.hardware.os}`);
  out.push(`- App: vendor/fab_pcb ${r.app.fabPcbCommit.slice(0, 12)}, KiCad wasm release ${r.app.wasmRelease ?? "(local build)"}`);
  if (r.kicanvas) out.push(`- KiCanvas: kicanvas.js sha256 ${r.kicanvas.sha256.slice(0, 16)}… (${r.kicanvas.matchesPin ? "matches the pin" : "differs from the pin"})`);
  out.push("");
  if (r.firstLoad) {
    out.push("## First load, cold cache", "", firstLoadTable(r.firstLoad), "");
    if (r.firstLoad.streaming.length) {
      out.push("WebAssembly.compileStreaming on the served module:", "");
      for (const c of r.firstLoad.streaming)
        out.push(`- ${c.mode}: ${c.ok ? "ok" : `FAILED (${c.error})`}, content-type ${c.contentType}, content-encoding ${c.contentEncoding ?? "none"}, ${c.ms} ms`);
      out.push("");
    }
    const fallbacks = r.firstLoad.runs.filter((x) => x.streamingFallback.length);
    out.push(fallbacks.length ? `Streaming fallback seen in ${fallbacks.length} runs.` : "No run logged a streaming-compile fallback.", "");
  }
  if (r.boardRuns.length) {
    out.push("## Board load", "", boardTable(r), "");
    out.push("Boards:", "");
    for (const b of r.boards) out.push(`- **${b.id}** — ${b.title}; ${MB(b.files[0]?.bytes ?? 0)} MB; ${b.license}; ${b.source}; sha256 ${b.files[0]?.sha256}`);
    out.push("");
  }
  return out.join("\n");
}
