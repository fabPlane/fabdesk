/**
 * Outside evidence (JLC/EasyEDA symbols by LCSC code), fetched once and cached with its URL and time.
 * The record format is the toolkit's (`{url, post, fetched, body}`), so a cache from either side serves both.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { hostKey, isNetworkError } from "../release/lookup";

export const EDA_URL = (code: string) => `https://easyeda.com/api/products/${code}/components?version=6.4.19.5`;
const UA = { "User-Agent": "fabdesk-board-review/1.0 (+pin-name cross-check)" };

export interface FetchRecord {
  url: string;
  post?: unknown;
  fetched: string;
  body: unknown;
}

export const fetchCacheDir = () => process.env["FABDESK_FETCH_CACHE"] || join(homedir(), ".cache", "fabdesk", "lcsc");

const isError = (rec: FetchRecord | null) => !!rec && typeof rec.body === "object" && rec.body !== null && "_error" in (rec.body as object);

export interface ReviewFetchOptions {
  /** Per-request network timeout in ms (default 10_000). */
  timeoutMs?: number;
  /** Pause between live requests in ms (default 300; EasyEDA 1200). Tests pass 0. */
  paceMs?: number;
}

export class Fetch {
  calls = 0;
  readonly offline: boolean;
  private readonly failedHosts = new Set<string>();
  constructor(
    readonly cache: string,
    offline = false,
    private readonly signal?: AbortSignal,
    private readonly opts: ReviewFetchOptions = {},
  ) {
    this.offline = offline || process.env["FABDESK_OFFLINE"] === "1";
  }

  private file(key: string) {
    return join(this.cache, key.replace(/[^A-Za-z0-9_.-]+/g, "_") + ".json");
  }

  async get(key: string, url: string): Promise<FetchRecord | null> {
    await mkdir(this.cache, { recursive: true });
    const f = this.file(key);
    const host = hostKey(url);
    const hostDown = this.failedHosts.has(host);
    const text = await readFile(f, "utf8").catch(() => "");
    if (text) {
      const rec = JSON.parse(text) as FetchRecord;
      if (!isError(rec) || this.offline || hostDown) return rec; // failed fetches are retried, not trusted
    }
    if (this.offline || hostDown) return null;
    let body: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 10_000);
        const r = await fetch(url, {
          headers: UA,
          signal: this.signal ? AbortSignal.any([this.signal, timeout]) : timeout,
        });
        if (!r.ok) throw new Error(`HTTP Error ${r.status}`);
        body = await r.json();
        break;
      } catch (e) {
        if (this.signal?.aborted) throw e;
        const msg = e instanceof Error ? e.message : String(e);
        body = { _error: msg };
        if (isNetworkError(e)) {
          this.failedHosts.add(host);
          break;
        }
        await new Promise((z) =>
          setTimeout(z, (this.opts.paceMs === 0 ? 0 : /403|429/.test(msg) ? 12 : 1.5) * (attempt + 1) * 1000),
        );
      }
    }
    this.calls++;
    if (!this.failedHosts.has(host)) {
      await new Promise((z) => setTimeout(z, this.opts.paceMs ?? (url.includes("easyeda") ? 1200 : 300))); // the source's rate limit
    }
    const rec: FetchRecord = { url, post: null, fetched: new Date().toISOString(), body };
    await writeFile(f, JSON.stringify(rec) + "\n");
    return rec;
  }
}

/** JLC/EasyEDA symbol: pin number -> name (upper case), from the components record. */
export function edaPinNames(rec: FetchRecord | null): Record<string, string> {
  const shapes = (rec as { body?: { result?: { dataStr?: { shape?: unknown } } } } | null)?.body?.result?.dataStr?.shape;
  if (!Array.isArray(shapes)) return {};
  const out: Record<string, string> = {};
  for (const s of shapes as unknown[]) {
    if (typeof s !== "string" || !s.startsWith("P~")) continue;
    const num = s.split("~")[3] ?? "";
    for (const seg of s.split("^^")) {
      const f = seg.split("~");
      if (f.length > 4 && (f[0] === "0" || f[0] === "1") && f[4] && f[4] !== num) {
        out[num] = f[4].trim().toUpperCase();
        break;
      }
    }
  }
  return out;
}
