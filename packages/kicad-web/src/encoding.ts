/**
 * Content types and `Accept-Encoding` negotiation for the precompressed static server.
 *
 * Only the server decides which variant goes out; the files themselves are written ahead of time by
 * `precompress.ts` as `<name>.br` and `<name>.gz` next to `<name>`.
 */
import { extname } from "node:path";

export type Encoding = "br" | "gzip" | "identity";

/** The order the server prefers when the client weights several encodings the same. */
const PREFERENCE: readonly Encoding[] = ["br", "gzip", "identity"];

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  // `WebAssembly.instantiateStreaming` refuses any other type, before and after Content-Encoding.
  ".wasm": "application/wasm",
  // Emscripten `--preload-file` bundle (KiCad's share tree and fonts).
  ".data": "application/octet-stream",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".kicad_pcb": "text/plain; charset=utf-8",
  ".kicad_pro": "application/json; charset=utf-8",
  ".kicad_sch": "text/plain; charset=utf-8",
};

export function contentType(path: string): string {
  return TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Files worth precompressing: text, wasm, the Emscripten data bundle and uncompressed fonts.
 * Already-compressed formats (png, jpeg, webp, woff, woff2) are left alone.
 */
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".txt", ".svg", ".wasm", ".data", ".ttf", ".otf", ".ico"]);

export function isCompressible(path: string): boolean {
  return COMPRESSIBLE.has(extname(path).toLowerCase());
}

/** `Accept-Encoding` as `{coding: q}`; a coding listed twice keeps its last weight. */
export function parseAcceptEncoding(header: string | null | undefined): Map<string, number> {
  const out = new Map<string, number>();
  if (!header) return out;
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.trim().split(";");
    const name = rawName?.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const p of params) {
      const m = /^\s*q\s*=(.*)$/i.exec(p);
      if (m?.[1] !== undefined) {
        // A weight that is not a number makes the coding unacceptable rather than preferred.
        const raw = m[1].trim();
        const v = /^[0-9.]+$/.test(raw) ? Number(raw) : NaN;
        q = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
      }
    }
    out.set(name === "x-gzip" ? "gzip" : name, q);
  }
  return out;
}

/**
 * Pick the encoding to send. `available` lists the variants on disk (identity is always there).
 *
 * RFC 9110 §12.5.3: no header means any coding is acceptable, but sending a compressed body to a
 * client that said nothing is how old proxies break, so no header means identity. `*` covers every
 * coding not named; identity stays acceptable unless `identity;q=0` (or `*;q=0` without identity).
 * Returns `null` only when nothing acceptable exists (the caller answers 406).
 */
export function negotiate(header: string | null | undefined, available: ReadonlySet<Encoding>): Encoding | null {
  if (header === null || header === undefined) return "identity";
  const accept = parseAcceptEncoding(header);
  const star = accept.get("*");
  const weight = (enc: Encoding): number => {
    const q = accept.get(enc);
    if (q !== undefined) return q;
    if (star !== undefined) return star;
    return enc === "identity" ? 1 : 0;
  };
  let best: Encoding | null = null;
  let bestQ = 0;
  for (const enc of PREFERENCE) {
    if (enc !== "identity" && !available.has(enc)) continue;
    const q = weight(enc);
    if (q > bestQ) {
      best = enc;
      bestQ = q;
    }
  }
  return best;
}
