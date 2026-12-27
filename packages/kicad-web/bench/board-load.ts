/**
 * Open one board in a fresh headless Chromium and measure it.
 *
 *   fabpcb    the vendored browser app in wasm mode: wait for the in-tab KiCad to be up, then pick
 *             the board's files in the "Open a project" file input (as a person would). Load time
 *             is that input's `change` event → the board is in the canvas (session open on the
 *             project, board document present, canvas host has content) + two animation frames.
 *   kicanvas  KiCanvas (MIT) on a bare harness page: `<kicanvas-embed src=…>` is appended at t0;
 *             loaded is its `kicanvas:load` event + two animation frames. Its time includes
 *             fetching the board over loopback; ours includes reading the picked file.
 *
 * After "loaded" the page is left to settle (no long task for 5 s, capped at 120 s); freezes, CPU
 * and memory are measured over t0 → settled.
 */
import { join } from "node:path";
import { startStaticServer } from "../src/static-server";
import {
  cdpMetrics,
  cpuDelta,
  INIT_SCRIPT,
  launchChromium,
  processCpu,
  ProcessSampler,
  responsiveness,
  settle,
  uaMemory,
  webglRenderer,
  type CdpMetrics,
  type Page,
  type Responsiveness,
  type SamplerResult,
} from "./chromium";
import type { ResolvedBoard } from "./fetch-boards";

export type Viewer = "fabpcb" | "kicanvas";

export interface BoardRun {
  viewer: Viewer;
  board: string;
  boardBytes: number;
  run: number;
  ok: boolean;
  error?: string;
  /** fabpcb only: navigation → KiCad session open before the board is picked (cold, br; includes the app's ~30 s AS_NOT_READY retry loop when no project is open). */
  sessionOpenMs: number | null;
  /** t0 → board drawn. */
  loadMs: number | null;
  /** t0 → end of the last long task once none has run for 5 s (or the 120 s cap). */
  settledMs: number | null;
  items: number | null;
  responsiveness: Responsiveness | null;
  memory: (SamplerResult & { uaSpecificBytes: number | null; uaBreakdown: { bytes: number; types: string[] }[] | null }) | null;
  /** CPU seconds per Chromium process type over t0 → settled (`SystemInfo.getProcessInfo`). */
  cpuByProcess: Record<string, number> | null;
  /** Main-thread `Performance.getMetrics` deltas over t0 → settled (seconds) and JS heap after. */
  mainThread: { taskSeconds: number; scriptSeconds: number; layoutSeconds: number; jsHeapUsedBytes: number } | null;
  webgl: string | null;
  screenshot?: string;
}

const KICANVAS_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>KiCanvas harness</title>
<style>html,body{margin:0;height:100%;background:#111}kicanvas-embed{display:block;width:100vw;height:100vh}</style>
<script type="module" src="/__bench/kicanvas/kicanvas.js"></script>
</head><body>
<script type="module">
  window.__benchLoaded = null;
  window.addEventListener("kicanvas:load", () => {
    requestAnimationFrame(() => requestAnimationFrame(() => { window.__benchLoaded ??= performance.now(); }));
  }, true);
  window.__benchStart = (src) => {
    window.__bench.t0 = performance.now();
    const el = document.createElement("kicanvas-embed");
    el.setAttribute("controls", "basic");
    el.setAttribute("src", src);
    document.body.appendChild(el);
  };
  customElements.whenDefined("kicanvas-embed").then(() => { window.__benchReady = true; });
</script>
</body></html>`;

async function waitFabpcbBoard(page: Page, timeoutMs: number): Promise<{ ok: boolean; t?: number; error?: string; items?: number }> {
  return page.evaluate(async (timeoutMs: number) => {
    const f = (window as any).__fpPcb;
    const start = performance.now();
    let openNoBoardSince: number | null = null;
    for (;;) {
      const s = f.stores.app.getState().session;
      if (s?.state === "error") return { ok: false, error: String(s.error ?? "session error") };
      if (s?.state === "open" && s.projectPath) {
        const board = f.services.documents.board?.();
        const canvas = document.querySelector('canvas[aria-label="board canvas"]');
        const host = f.host("board");
        if (board && canvas && host) {
          const b = host.contentBox();
          if (b.w > 0 && b.h > 0) {
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const t = performance.now();
            let items = 0;
            for (const _ of board.all()) items++;
            return { ok: true, t, items };
          }
        }
        if (!board) {
          openNoBoardSince ??= performance.now();
          if (performance.now() - openNoBoardSince > 10_000) return { ok: false, error: "session open but no board document" };
        }
      }
      if (performance.now() - start > timeoutMs) return { ok: false, error: `timeout after ${timeoutMs} ms` };
      await new Promise((r) => setTimeout(r, 50));
    }
  }, timeoutMs);
}

async function waitKicanvas(page: Page, timeoutMs: number): Promise<{ ok: boolean; t?: number; error?: string }> {
  return page.evaluate(async (timeoutMs: number) => {
    const start = performance.now();
    for (;;) {
      const t = (window as any).__benchLoaded;
      if (typeof t === "number") return { ok: true, t };
      if (performance.now() - start > timeoutMs) return { ok: false, error: `timeout after ${timeoutMs} ms` };
      await new Promise((r) => setTimeout(r, 50));
    }
  }, timeoutMs);
}

export async function boardLoad(opts: {
  pw: any;
  appDir: string;
  kicanvasDir: string;
  boardsDir: string;
  board: ResolvedBoard;
  viewer: Viewer;
  run: number;
  timeoutMs: number;
  screenshot?: string;
  log: (m: string) => void;
}): Promise<BoardRun> {
  const { board, viewer } = opts;
  const pcb = board.files[0]!;
  const server = startStaticServer({
    root: opts.appDir,
    compression: "auto",
    // measureUserAgentSpecificMemory() needs crossOriginIsolated; everything is same-origin.
    isolate: true,
    mounts: [
      { prefix: "/__bench/boards", dir: opts.boardsDir, compress: false },
      { prefix: "/__bench/kicanvas", dir: opts.kicanvasDir, compress: false },
    ],
    routes: (_req, url) =>
      url.pathname === "/__bench/kicanvas.html" ? new Response(KICANVAS_PAGE, { headers: { "content-type": "text/html; charset=utf-8" } }) : undefined,
  });
  const chrome = await launchChromium(opts.pw);
  const result: BoardRun = {
    viewer,
    board: board.id,
    boardBytes: pcb.bytes,
    run: opts.run,
    ok: false,
    sessionOpenMs: null,
    loadMs: null,
    settledMs: null,
    items: null,
    responsiveness: null,
    memory: null,
    cpuByProcess: null,
    mainThread: null,
    webgl: null,
  };
  const consoleErrors: string[] = [];
  let sampler: ProcessSampler | null = null;
  try {
    const page = await chrome.browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(opts.timeoutMs + 120_000);
    await page.addInitScript(INIT_SCRIPT);
    page.on("console", (m: any) => {
      if (m.type() === "error") consoleErrors.push(String(m.text()).slice(0, 300));
    });
    page.on("pageerror", (e: any) => consoleErrors.push(`pageerror: ${String(e?.message ?? e).slice(0, 300)}`));
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    const bcdp = await chrome.browser.newBrowserCDPSession();

    if (viewer === "fabpcb") {
      await page.goto(`${server.url}/?wasm=1`, { waitUntil: "domcontentloaded" });
      const ready = await page.evaluate(async () => {
        const start = performance.now();
        for (;;) {
          const s = (window as any).__fpPcb?.stores.app.getState().session;
          if (s?.state === "open") return performance.now();
          if (s?.state === "error" || performance.now() - start > 300_000) return null;
          await new Promise((r) => setTimeout(r, 20));
        }
      });
      if (ready === null) throw new Error("the KiCad wasm session did not open");
      result.sessionOpenMs = Math.round(ready);
      await page.waitForSelector('input[type="file"]', { state: "attached" });
    } else {
      await page.goto(`${server.url}/__bench/kicanvas.html`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => (window as any).__benchReady === true);
    }
    result.webgl = await webglRenderer(page);
    // Let start-up work finish so the window below is the board load only.
    await page.waitForTimeout(1500);

    sampler = new ProcessSampler(chrome.pid);
    const cpu0 = await processCpu(bcdp);
    const m0: CdpMetrics = await cdpMetrics(cdp);
    sampler.start();

    let wait: { ok: boolean; t?: number; error?: string; items?: number };
    if (viewer === "fabpcb") {
      const pending = waitFabpcbBoard(page, opts.timeoutMs);
      await page.setInputFiles(
        'input[type="file"]',
        board.files.map((f) => join(board.dir, f.name)),
      );
      wait = await pending;
    } else {
      const pending = waitKicanvas(page, opts.timeoutMs);
      await page.evaluate((src: string) => (window as any).__benchStart(src), `/__bench/boards/${board.id}/${encodeURIComponent(pcb.name)}`);
      wait = await pending;
    }
    const t0 = (await page.evaluate(() => (window as any).__bench.t0)) as number | null;
    if (!wait.ok || wait.t === undefined || t0 === null) {
      const lines = await page
        .evaluate(() => ((window as any).__fpPcb?.stores.log.getState().lines ?? []).slice(-8).map((l: { text: string }) => l.text))
        .catch(() => []);
      throw new Error(`${wait.error ?? "no t0"}${lines.length ? ` | app log: ${lines.join(" / ")}` : ""}${consoleErrors.length ? ` | console: ${consoleErrors.slice(-3).join(" / ")}` : ""}`);
    }
    const settledAt = await settle(page);
    const end = Math.max(settledAt, wait.t);
    const mem = sampler.stop();
    const cpu1 = await processCpu(bcdp);
    const m1 = await cdpMetrics(cdp);
    const ua = await uaMemory(page);
    result.ok = true;
    result.loadMs = Math.round(wait.t - t0);
    result.settledMs = Math.round(end - t0);
    result.items = wait.items ?? null;
    result.responsiveness = await responsiveness(page, t0, end);
    result.memory = { ...mem, uaSpecificBytes: ua?.bytes ?? null, uaBreakdown: ua?.breakdown ?? null };
    result.cpuByProcess = cpuDelta(cpu0, cpu1);
    result.mainThread = {
      taskSeconds: Math.round((m1.TaskDuration - m0.TaskDuration) * 1000) / 1000,
      scriptSeconds: Math.round((m1.ScriptDuration - m0.ScriptDuration) * 1000) / 1000,
      layoutSeconds: Math.round((m1.LayoutDuration - m0.LayoutDuration) * 1000) / 1000,
      jsHeapUsedBytes: m1.JSHeapUsedSize,
    };
    if (opts.screenshot) {
      await page.screenshot({ path: opts.screenshot });
      result.screenshot = opts.screenshot;
    }
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
  } finally {
    // Any exit, including a renderer crash mid-load, must stop the `ps` timer or the run never ends.
    sampler?.cancel();
    await chrome.close();
    await server.stop();
  }
  opts.log(
    `${viewer} ${board.id} #${opts.run}: ${
      result.ok
        ? `load ${result.loadMs} ms, settled ${result.settledMs} ms, longest task ${result.responsiveness?.longestTaskMs} ms, peak tree RSS ${((result.memory?.peakTreeRssBytes ?? 0) / 2 ** 20).toFixed(0)} MiB, CPU ${result.memory?.treeCpuSeconds} s`
        : `FAILED: ${result.error}`
    }`,
  );
  return result;
}
