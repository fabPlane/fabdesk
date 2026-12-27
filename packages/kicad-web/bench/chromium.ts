/**
 * Headless Chromium plumbing for the benchmarks: Playwright (taken from the exported fab_pcb copy,
 * so fabdesk gains no dependency), a process-tree sampler for memory and CPU, and the in-page
 * instrumentation (long tasks, long animation frames, a requestAnimationFrame heartbeat).
 */
import { existsSync, readdirSync } from "node:fs";
import { arch, cpus, release, totalmem, type as osType } from "node:os";
import { join } from "node:path";
import { cacheDir } from "../src/paths";

/* Playwright is loaded at run time from a path outside this workspace, so its types are not
   available to tsc here; these are the few members the harness uses. */
/* eslint-disable @typescript-eslint/no-explicit-any */
export type Page = any;
export type Browser = any;

export interface Chromium {
  browser: Browser;
  pid: number;
  version: string;
  close(): Promise<void>;
}

export async function loadPlaywright(): Promise<any> {
  const src = join(cacheDir(), "src");
  const dirs = existsSync(src) ? readdirSync(src).filter((d) => !d.includes(".tmp-")) : [];
  for (const d of dirs) {
    const entry = join(src, d, "e2e/node_modules/@playwright/test/index.mjs");
    if (existsSync(entry)) return import(entry);
  }
  throw new Error(`no Playwright under ${src}/*/e2e/node_modules; run: bun run --cwd packages/kicad-web build:app`);
}

/**
 * `channel: "chromium"` is Playwright's full Chromium in new headless mode: unlike the headless
 * shell it gets a hardware GPU (ANGLE on Metal on macOS) instead of SwiftShader.
 */
export async function launchChromium(pw: any, extraArgs: string[] = []): Promise<Chromium> {
  const server = await pw.chromium.launchServer({
    channel: "chromium",
    args: [
      // Lets performance.measureUserAgentSpecificMemory() resolve now instead of at the next GC.
      "--enable-blink-features=ForceEagerMeasureMemory",
      ...extraArgs,
    ],
  });
  const pid = server.process().pid as number;
  const browser = await pw.chromium.connect(server.wsEndpoint());
  return {
    browser,
    pid,
    version: browser.version(),
    close: async () => {
      await browser.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    },
  };
}

// ------------------------------------------------------------------------------- process sampler

interface Proc {
  pid: number;
  ppid: number;
  rssKiB: number;
  cpuSeconds: number;
  comm: string;
}

/** `ps` TIME: `[[dd-]hh:]mm:ss[.cc]`. */
export function parsePsTime(t: string): number {
  let days = 0;
  let rest = t.trim();
  const dash = rest.indexOf("-");
  if (dash >= 0) {
    days = Number(rest.slice(0, dash));
    rest = rest.slice(dash + 1);
  }
  const parts = rest.split(":").map(Number);
  let s = 0;
  for (const p of parts) s = s * 60 + p;
  return days * 86400 + s;
}

export function psTable(): Proc[] {
  const p = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,rss=,time=,comm="], { stdout: "pipe" });
  const out: Proc[] = [];
  for (const line of p.stdout.toString().split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), rssKiB: Number(m[3]), cpuSeconds: parsePsTime(m[4]!), comm: m[5]! });
  }
  return out;
}

export function tree(all: Proc[], root: number): Proc[] {
  const kids = new Map<number, Proc[]>();
  for (const p of all) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  const out: Proc[] = [];
  const stack = all.filter((p) => p.pid === root);
  while (stack.length) {
    const p = stack.pop()!;
    out.push(p);
    stack.push(...(kids.get(p.pid) ?? []));
  }
  return out;
}

export interface SamplerResult {
  samples: number;
  intervalMs: number;
  /** Max over samples of the summed RSS of the browser and all its child processes. */
  peakTreeRssBytes: number;
  /** Max RSS of any single renderer process (the tab, its Web Worker and the wasm heap live there). */
  peakRendererRssBytes: number;
  /** Max RSS of the GPU process. */
  peakGpuRssBytes: number;
  /** Summed RSS when sampling started. */
  startTreeRssBytes: number;
  /** CPU seconds (user + system) the process tree used between start and stop, from `ps` TIME. */
  treeCpuSeconds: number;
}

/**
 * Samples `ps` every `intervalMs` for the browser's process tree. RSS on macOS counts shared pages
 * in every process that maps them, so the tree sum over-states the unique footprint; it is what
 * the OS has resident for the browser, which is the number a "peak RAM" comparison needs.
 */
export class ProcessSampler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private peakTree = 0;
  private peakRenderer = 0;
  private peakGpu = 0;
  private startRss = 0;
  private n = 0;
  private cpuStart = new Map<number, number>();
  private cpuLast = new Map<number, number>();

  constructor(
    private readonly root: number,
    private readonly intervalMs = 200,
  ) {}

  protected sample(): void {
    const procs = tree(psTable(), this.root);
    let sum = 0;
    for (const p of procs) {
      sum += p.rssKiB * 1024;
      if (/Renderer/i.test(p.comm)) this.peakRenderer = Math.max(this.peakRenderer, p.rssKiB * 1024);
      if (/GPU/i.test(p.comm)) this.peakGpu = Math.max(this.peakGpu, p.rssKiB * 1024);
      if (!this.cpuStart.has(p.pid)) this.cpuStart.set(p.pid, this.n === 0 ? p.cpuSeconds : 0);
      this.cpuLast.set(p.pid, p.cpuSeconds);
    }
    if (this.n === 0) this.startRss = sum;
    this.peakTree = Math.max(this.peakTree, sum);
    this.n++;
  }

  start(): void {
    this.sample();
    this.timer = setInterval(() => this.sample(), this.intervalMs);
  }

  /** Stop the timer without a result. Safe to call at any point, including after `stop()`. */
  cancel(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  stop(): SamplerResult {
    this.cancel();
    this.sample();
    let cpu = 0;
    for (const [pid, last] of this.cpuLast) cpu += last - (this.cpuStart.get(pid) ?? 0);
    return {
      samples: this.n,
      intervalMs: this.intervalMs,
      peakTreeRssBytes: this.peakTree,
      peakRendererRssBytes: this.peakRenderer,
      peakGpuRssBytes: this.peakGpu,
      startTreeRssBytes: this.startRss,
      treeCpuSeconds: Math.round(cpu * 1000) / 1000,
    };
  }
}

// ------------------------------------------------------------------------------- in-page probes

/**
 * Installed before any page script. `__bench.t0` is set when a file input changes (the moment
 * the person picked the board), which is where the app's board-load clock starts.
 */
export const INIT_SCRIPT = `(() => {
  const B = (window.__bench = { t0: null, longTasks: [], loafs: [], gaps: [] });
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) B.longTasks.push([e.startTime, e.duration]); })
      .observe({ type: "longtask", buffered: true });
  } catch {}
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) B.loafs.push([e.startTime, e.duration, e.blockingDuration]); })
      .observe({ type: "long-animation-frame", buffered: true });
  } catch {}
  let last = performance.now();
  const tick = () => {
    const now = performance.now();
    if (now - last > 50) B.gaps.push([last, now - last]);
    last = now;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  document.addEventListener("change", (e) => {
    const t = e.target;
    if (t && t.type === "file") B.t0 = performance.now();
  }, true);
})();`;

export interface Responsiveness {
  longTasks: number;
  longestTaskMs: number;
  /** Sum over long tasks of (duration - 50 ms), the Total Blocking Time definition. */
  totalBlockingMs: number;
  longestAnimationFrameMs: number;
  longestRafGapMs: number;
}

/** Long tasks / LoAF / rAF gaps that overlap the window [from, to] (page clock, ms). */
export async function responsiveness(page: Page, from: number, to: number): Promise<Responsiveness> {
  return page.evaluate(
    ({ from, to }: { from: number; to: number }) => {
      const B = (window as any).__bench;
      const inWin = ([s, d]: [number, number]) => s + d >= from && s <= to;
      const lt = (B.longTasks as [number, number][]).filter(inWin);
      const lf = (B.loafs as [number, number, number][]).filter((e) => inWin([e[0], e[1]]));
      const gaps = (B.gaps as [number, number][]).filter(inWin);
      return {
        longTasks: lt.length,
        longestTaskMs: Math.round(Math.max(0, ...lt.map((e) => e[1]))),
        totalBlockingMs: Math.round(lt.reduce((a, e) => a + Math.max(0, e[1] - 50), 0)),
        longestAnimationFrameMs: Math.round(Math.max(0, ...lf.map((e) => e[1]))),
        longestRafGapMs: Math.round(Math.max(0, ...gaps.map((e) => e[1]))),
      };
    },
    { from, to },
  );
}

/** Wait until no long task has started or ended for `quietMs`, up to `capMs`. Returns the page clock. */
export async function settle(page: Page, quietMs = 5000, capMs = 120_000): Promise<number> {
  return page.evaluate(
    async ({ quietMs, capMs }: { quietMs: number; capMs: number }) => {
      const B = (window as any).__bench;
      const start = performance.now();
      for (;;) {
        const now = performance.now();
        const lastEnd = Math.max(0, ...(B.longTasks as [number, number][]).map((e) => e[0] + e[1]));
        if (now - Math.max(lastEnd, start) >= quietMs || now - start >= capMs) return Math.max(lastEnd, start);
        await new Promise((r) => setTimeout(r, 100));
      }
    },
    { quietMs, capMs },
  );
}

export interface CdpMetrics {
  TaskDuration: number;
  ScriptDuration: number;
  LayoutDuration: number;
  JSHeapUsedSize: number;
  JSHeapTotalSize: number;
}

export async function cdpMetrics(cdp: any): Promise<CdpMetrics> {
  const { metrics } = (await cdp.send("Performance.getMetrics")) as { metrics: { name: string; value: number }[] };
  const get = (n: string) => metrics.find((m) => m.name === n)?.value ?? 0;
  return {
    TaskDuration: get("TaskDuration"),
    ScriptDuration: get("ScriptDuration"),
    LayoutDuration: get("LayoutDuration"),
    JSHeapUsedSize: get("JSHeapUsedSize"),
    JSHeapTotalSize: get("JSHeapTotalSize"),
  };
}

/** Per-process-type CPU seconds from the browser (`SystemInfo.getProcessInfo`). */
export async function processCpu(browserCdp: any): Promise<Record<string, number>> {
  const { processInfo } = (await browserCdp.send("SystemInfo.getProcessInfo")) as { processInfo: { type: string; cpuTime: number }[] };
  const out: Record<string, number> = {};
  for (const p of processInfo) out[p.type] = (out[p.type] ?? 0) + p.cpuTime;
  return out;
}

export function cpuDelta(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) out[k] = Math.round(((b[k] ?? 0) - (a[k] ?? 0)) * 1000) / 1000;
  return out;
}

/** `performance.measureUserAgentSpecificMemory()` (needs cross-origin isolation); null when unavailable. */
export async function uaMemory(page: Page): Promise<{ bytes: number; breakdown: { bytes: number; types: string[] }[] } | null> {
  return page.evaluate(async () => {
    const p = performance as any;
    if (!(window as any).crossOriginIsolated || typeof p.measureUserAgentSpecificMemory !== "function") return null;
    try {
      const r = await p.measureUserAgentSpecificMemory();
      const by = new Map<string, number>();
      for (const b of r.breakdown as { bytes: number; types: string[]; attribution: { scope?: string }[] }[]) {
        const key = [...b.types, ...b.attribution.map((a) => a.scope ?? "")].filter(Boolean).join("/") || "other";
        by.set(key, (by.get(key) ?? 0) + b.bytes);
      }
      return { bytes: r.bytes as number, breakdown: [...by].map(([k, bytes]) => ({ bytes, types: [k] })) };
    } catch {
      return null;
    }
  });
}

export interface Hardware {
  model: string;
  chip: string;
  cores: string;
  memoryGiB: number;
  os: string;
}

/** The machine, for the report. `sysctl` and `sw_vers` add detail on macOS; elsewhere `node:os` is enough. */
export function hardware(platform: NodeJS.Platform = process.platform): Hardware {
  const generic: Hardware = {
    model: arch(),
    chip: cpus()[0]?.model.trim() || "unknown",
    cores: String(cpus().length),
    memoryGiB: Math.round(totalmem() / 2 ** 30),
    os: `${osType()} ${release()}`,
  };
  if (platform !== "darwin") return generic;
  const sh = (cmd: string[]) => {
    try {
      return Bun.spawnSync(cmd, { stdout: "pipe", stderr: "ignore" }).stdout.toString().trim();
    } catch {
      return "";
    }
  };
  const perf = sh(["sysctl", "-n", "hw.perflevel0.physicalcpu"]);
  const eff = sh(["sysctl", "-n", "hw.perflevel1.physicalcpu"]);
  const version = sh(["sw_vers", "-productVersion"]);
  return {
    ...generic,
    model: sh(["sysctl", "-n", "hw.model"]) || generic.model,
    chip: sh(["sysctl", "-n", "machdep.cpu.brand_string"]) || generic.chip,
    cores: perf && eff ? `${perf}P+${eff}E` : generic.cores,
    os: version ? `${sh(["sw_vers", "-productName"])} ${version} (${sh(["sw_vers", "-buildVersion"])})` : generic.os,
  };
}

export async function webglRenderer(page: Page): Promise<string> {
  return page.evaluate(() => {
    const gl = document.createElement("canvas").getContext("webgl2");
    if (!gl) return "no webgl2";
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    return String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  });
}
