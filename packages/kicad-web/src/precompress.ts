/**
 * Write `<file>.br` (brotli, quality 11 by default) and `<file>.gz` (gzip -9) next to every
 * compressible file in a built app, so the server never compresses at request time.
 *
 * A variant is only kept when it is smaller than the original. Existing variants whose source is
 * unchanged (same size and older mtime) are reused, so a rebuild only pays for files that changed.
 */
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { isCompressible } from "./encoding";

const brotli = promisify(brotliCompress);
const gz = promisify(gzip);

export interface PrecompressOptions {
  /** Brotli quality, 0–11. Default 11. */
  brotliQuality?: number;
  /** Gzip level, 1–9. Default 9. */
  gzipLevel?: number;
  /** Files compressed at once. Default 4: quality 11 on a 35 MB wasm is CPU- and memory-heavy. */
  concurrency?: number;
  /** Called after each file. */
  onFile?: (entry: PrecompressEntry) => void;
}

export interface PrecompressEntry {
  /** Path relative to the root, with `/` separators. */
  path: string;
  bytes: number;
  br: number | null;
  gzip: number | null;
  /** Milliseconds spent compressing this file (0 when both variants were reused). */
  ms: number;
}

async function* walk(dir: string): AsyncGenerator<string> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

async function fresh(src: string, variant: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([stat(src), stat(variant)]);
    return b.mtimeMs >= a.mtimeMs && b.size > 0;
  } catch {
    return false;
  }
}

async function one(root: string, file: string, opts: PrecompressOptions): Promise<PrecompressEntry> {
  const t0 = performance.now();
  const data = await readFile(file);
  const path = relative(root, file).split("\\").join("/");
  const make = async (suffix: ".br" | ".gz"): Promise<number | null> => {
    const out = file + suffix;
    if (await fresh(file, out)) return (await stat(out)).size;
    const body =
      suffix === ".br"
        ? await brotli(data, {
            params: {
              [constants.BROTLI_PARAM_QUALITY]: opts.brotliQuality ?? 11,
              [constants.BROTLI_PARAM_SIZE_HINT]: data.byteLength,
              [constants.BROTLI_PARAM_LGWIN]: 24,
            },
          })
        : await gz(data, { level: opts.gzipLevel ?? 9 });
    if (body.byteLength >= data.byteLength) {
      await rm(out, { force: true });
      return null;
    }
    await writeFile(out, body);
    return body.byteLength;
  };
  const [br, gzip] = await Promise.all([make(".br"), make(".gz")]);
  return { path, bytes: data.byteLength, br, gzip, ms: Math.round(performance.now() - t0) };
}

/** Precompress every compressible file under `root`. Returns one entry per file, sorted by path. */
export async function precompressDir(root: string, opts: PrecompressOptions = {}): Promise<PrecompressEntry[]> {
  const files: string[] = [];
  for await (const f of walk(root)) if (isCompressible(f)) files.push(f);
  // Largest first, so the wasm does not start last and leave the other workers idle.
  const sized = await Promise.all(files.map(async (f) => ({ f, size: (await stat(f)).size })));
  sized.sort((a, b) => b.size - a.size);
  const queue = sized.map((s) => s.f);
  const out: PrecompressEntry[] = [];
  const worker = async () => {
    for (let f = queue.shift(); f !== undefined; f = queue.shift()) {
      const entry = await one(root, f, opts);
      out.push(entry);
      opts.onFile?.(entry);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 4) }, worker));
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** Totals for a report. */
export function summarize(entries: readonly PrecompressEntry[]): { bytes: number; br: number; gzip: number } {
  let bytes = 0;
  let br = 0;
  let gzip = 0;
  for (const e of entries) {
    bytes += e.bytes;
    br += e.br ?? e.bytes;
    gzip += e.gzip ?? e.bytes;
  }
  return { bytes, br, gzip };
}
