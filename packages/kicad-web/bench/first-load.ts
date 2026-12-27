/**
 * First load with a cold cache: a fresh browser (fresh profile, empty HTTP cache) opens
 * `/?wasm=1` and waits for the KiCad module to be up in its Web Worker — downloaded, compiled,
 * instantiated and `kiapi_init`-ed (the app's own "KiCad wasm module loaded" log line).
 *
 * Transfer sizes come from the server's own log (body bytes it wrote per response), which also
 * sees the Worker's fetches of kicad_api.js / .wasm / .data that page-level resource timing misses.
 */
import { startStaticServer, type CompressionMode, type ServedLog, type Throttle } from "../src/static-server";
import { INIT_SCRIPT, launchChromium, type Page } from "./chromium";

export interface NetworkProfile {
  name: string;
  throttle: Throttle | null;
}

export const PROFILES: NetworkProfile[] = [
  { name: "loopback (no throttle)", throttle: null },
  { name: "50 Mbit/s shared, +40 ms per response", throttle: { bytesPerSecond: 50e6 / 8, latencyMs: 40 } },
  { name: "10 Mbit/s shared, +80 ms per response", throttle: { bytesPerSecond: 10e6 / 8, latencyMs: 80 } },
];

export interface FirstLoadRun {
  profile: string;
  mode: CompressionMode;
  run: number;
  ok: boolean;
  error?: string;
  /** Navigation start → the app logs "KiCad wasm module loaded" (page clock). */
  moduleReadyMs: number | null;
  domContentLoadedMs: number | null;
  /** The app's own "KiCad wasm module loaded … in N ms" line: create Worker → module ready. */
  appModuleLoadMs: number | null;
  totalBodyBytes: number;
  requests: number;
  files: { path: string; encoding: string | null; contentType: string | null; bytes: number }[];
  /** Console lines that mean `instantiateStreaming` failed and Emscripten fell back to ArrayBuffer. */
  streamingFallback: string[];
}

export interface StreamingCheck {
  mode: CompressionMode;
  ok: boolean;
  contentType: string | null;
  contentEncoding: string | null;
  ms: number;
  error?: string;
}

/**
 * Wait for the app's "KiCad wasm module loaded … in N ms" log line: the module is downloaded,
 * compiled, instantiated and initialised in its Worker. Session "open" comes much later on a cold
 * start with no project (the app retries `GetTextVariables` while KiCad reports AS_NOT_READY for
 * ~30 s), which has nothing to do with how the module is served, so it is not the clock here.
 */
async function waitModule(page: Page, timeoutMs: number): Promise<{ ok: boolean; t?: number; moduleMs?: number; error?: string }> {
  return page.evaluate(async (timeoutMs: number) => {
    const start = performance.now();
    for (;;) {
      const f = (window as any).__fpPcb;
      const lines = (f?.stores.log.getState().lines ?? []) as { at: number; text: string; level: string }[];
      for (const l of lines) {
        const m = /KiCad wasm module loaded .* in (\d+) ms/.exec(l.text);
        if (m) return { ok: true, t: l.at - performance.timeOrigin, moduleMs: Number(m[1]) };
      }
      const s = f?.stores.app.getState().session;
      if (s?.state === "error") return { ok: false, error: String(s.error ?? "session error") };
      if (performance.now() - start > timeoutMs) return { ok: false, error: "timeout" };
      await new Promise((r) => setTimeout(r, 10));
    }
  }, timeoutMs);
}

export async function firstLoad(opts: {
  pw: any;
  appDir: string;
  runs: number;
  modes: CompressionMode[];
  profiles: NetworkProfile[];
  log: (m: string) => void;
}): Promise<{ runs: FirstLoadRun[]; streaming: StreamingCheck[] }> {
  const runs: FirstLoadRun[] = [];
  const streaming: StreamingCheck[] = [];
  for (const profile of opts.profiles) {
    for (const mode of opts.modes) {
      let served: ServedLog[] = [];
      const server = startStaticServer({ root: opts.appDir, compression: mode, throttle: profile.throttle, onServed: (e) => served.push(e) });
      try {
        for (let run = 1; run <= opts.runs; run++) {
          served = [];
          const chrome = await launchChromium(opts.pw);
          const fallback: string[] = [];
          try {
            const page = await chrome.browser.newPage({ viewport: { width: 1440, height: 900 } });
            await page.addInitScript(INIT_SCRIPT);
            const onConsole = (m: any) => {
              const t = String(m.text());
              if (/streaming compile failed|falling back to ArrayBuffer/i.test(t)) fallback.push(t);
            };
            page.on("console", onConsole);
            page.on("worker", (w: any) => w.on?.("console", onConsole));
            await page.goto(`${server.url}/?wasm=1`, { waitUntil: "domcontentloaded" });
            const ready = await waitModule(page, 300_000);
            const extra = await page.evaluate(() => {
              const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
              return { dcl: nav ? nav.domContentLoadedEventEnd : null };
            });
            // Streaming compile of the served wasm, the same way the Emscripten glue does it.
            if (run === 1 && profile.throttle === null) {
              const s = await page.evaluate(async () => {
                const t0 = performance.now();
                try {
                  const res = await fetch("/kicad-wasm/kicad_api.wasm", { cache: "no-store" });
                  const ct = res.headers.get("content-type");
                  const ce = res.headers.get("content-encoding");
                  await WebAssembly.compileStreaming(res);
                  return { ok: true, contentType: ct, contentEncoding: ce, ms: Math.round(performance.now() - t0) };
                } catch (e) {
                  return { ok: false, contentType: null, contentEncoding: null, ms: Math.round(performance.now() - t0), error: String(e) };
                }
              });
              streaming.push({ mode, ...s });
            }
            // Only what the first load fetched, not the streaming check above.
            const files = served
              .filter((e) => e.status === 200 && e.method === "GET")
              .map((e) => ({ path: e.path, encoding: e.encoding, contentType: e.contentType, bytes: e.bytes }));
            const firstWasm = files.findIndex((f) => f.path === "/kicad-wasm/kicad_api.wasm");
            const own = files.filter((f, i) => f.path !== "/kicad-wasm/kicad_api.wasm" || i === firstWasm);
            const entry: FirstLoadRun = {
              profile: profile.name,
              mode,
              run,
              ok: ready.ok,
              moduleReadyMs: ready.t !== undefined ? Math.round(ready.t) : null,
              domContentLoadedMs: extra.dcl !== null ? Math.round(extra.dcl) : null,
              appModuleLoadMs: ready.moduleMs ?? null,
              totalBodyBytes: own.reduce((a, f) => a + f.bytes, 0),
              requests: own.length,
              files: own,
              streamingFallback: fallback,
              ...(ready.error ? { error: ready.error } : {}),
            };
            runs.push(entry);
            opts.log(
              `first-load ${profile.name} ${mode} #${run}: ${entry.ok ? `module ready ${entry.moduleReadyMs} ms (worker ${entry.appModuleLoadMs} ms)` : `FAILED ${entry.error}`}, ${(entry.totalBodyBytes / 1e6).toFixed(2)} MB over ${entry.requests} requests`,
            );
          } finally {
            await chrome.close();
          }
        }
      } finally {
        await server.stop();
      }
    }
  }
  return { runs, streaming };
}
