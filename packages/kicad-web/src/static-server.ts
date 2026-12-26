/**
 * A static file server for the built browser app that sends the precompressed variant a client
 * accepts: `<file>.br` with `Content-Encoding: br`, else `<file>.gz` with `Content-Encoding: gzip`,
 * else the file itself. The `Content-Type` is always the original file's (`application/wasm` for
 * `.wasm`, which `WebAssembly.instantiateStreaming` requires; the browser decodes the
 * Content-Encoding before the bytes reach the compiler, so streaming compilation keeps working).
 * Every response for a file that has variants carries `Vary: Accept-Encoding`.
 *
 * Optional: a shared bandwidth cap and a first-byte delay (to measure what compression buys on a
 * real link instead of loopback), and COOP/COEP (cross-origin isolation, which
 * `performance.measureUserAgentSpecificMemory()` needs).
 */
import { existsSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { contentType, isCompressible, negotiate, type Encoding } from "./encoding";

export type CompressionMode = "auto" | "gzip-only" | "identity";

export interface Throttle {
  /** Bytes per second shared by every response (one link). */
  bytesPerSecond: number;
  /** Delay before each response's headers, in ms (round-trip latency stand-in). */
  latencyMs?: number;
}

export interface ServedLog {
  method: string;
  path: string;
  status: number;
  encoding: Encoding | null;
  contentType: string | null;
  /** Body bytes put on the wire (0 for HEAD and 304). */
  bytes: number;
  acceptEncoding: string | null;
}

export interface Mount {
  /** URL prefix, with a leading and no trailing slash (e.g. `/__bench/boards`). */
  prefix: string;
  dir: string;
  /** Whether precompressed variants under this mount may be used. Default true. */
  compress?: boolean;
}

export interface StaticServerOptions {
  /** The built app (`index.html` at the top). */
  root: string;
  /** Default `auto`: br, then gzip, then identity. `identity` reproduces serving with no Content-Encoding. */
  compression?: CompressionMode;
  mounts?: Mount[];
  throttle?: Throttle | null;
  /** Send `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. */
  isolate?: boolean;
  /** Routes handled before the file system (bench pages). Return `undefined` to fall through. */
  routes?: (req: Request, url: URL) => Response | Promise<Response> | undefined;
  onServed?: (entry: ServedLog) => void;
}

const CHUNK = 64 * 1024;

/** One link shared by every response, so throttled downloads compete as they would on a real one. */
class Link {
  private nextFree = 0;
  constructor(private readonly bytesPerSecond: number) {}
  /** Resolves when `bytes` more may be sent. */
  async take(bytes: number): Promise<void> {
    const now = performance.now();
    const start = Math.max(now, this.nextFree);
    this.nextFree = start + (bytes / this.bytesPerSecond) * 1000;
    const wait = this.nextFree - now;
    if (wait > 1) await Bun.sleep(wait);
  }
}

function throttledBody(path: string, size: number, link: Link): ReadableStream<Uint8Array> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      handle ??= await open(path, "r");
      if (offset >= size) {
        await handle.close();
        controller.close();
        return;
      }
      const n = Math.min(CHUNK, size - offset);
      const buf = new Uint8Array(n);
      const { bytesRead } = await handle.read(buf, 0, n, offset);
      offset += bytesRead;
      await link.take(bytesRead);
      controller.enqueue(bytesRead === n ? buf : buf.subarray(0, bytesRead));
    },
    async cancel() {
      await handle?.close();
    },
  });
}

/** Resolve a URL path inside `dir`, or `null` if it escapes it or is not a file. */
export function resolveInside(dir: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const base = resolve(dir);
  const full = resolve(base, "." + normalize("/" + decoded));
  if (full !== base && !full.startsWith(base + sep)) return null;
  return full;
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

export function createStaticHandler(opts: StaticServerOptions): (req: Request) => Promise<Response> {
  const mode = opts.compression ?? "auto";
  const link = opts.throttle ? new Link(opts.throttle.bytesPerSecond) : null;
  const mounts = [...(opts.mounts ?? [])].sort((a, b) => b.prefix.length - a.prefix.length);

  const baseHeaders = (h: Headers) => {
    if (opts.isolate) {
      h.set("cross-origin-opener-policy", "same-origin");
      h.set("cross-origin-embedder-policy", "require-corp");
      h.set("cross-origin-resource-policy", "same-origin");
    }
  };

  const locate = (pathname: string): { file: string; compress: boolean } | null => {
    for (const m of mounts) {
      if (pathname === m.prefix || pathname.startsWith(m.prefix + "/")) {
        const file = resolveInside(m.dir, pathname.slice(m.prefix.length) || "/");
        return file && isFile(file) ? { file, compress: m.compress ?? true } : null;
      }
    }
    const file = resolveInside(opts.root, pathname === "/" ? "/index.html" : pathname);
    if (file && isFile(file)) return { file, compress: true };
    // Client-side routes: no extension means the app shell.
    if (!extname(pathname)) {
      const index = join(opts.root, "index.html");
      if (isFile(index)) return { file: index, compress: true };
    }
    return null;
  };

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const accept = req.headers.get("accept-encoding");
    const log = (status: number, encoding: Encoding | null, type: string | null, bytes: number) =>
      opts.onServed?.({ method: req.method, path: url.pathname, status, encoding, contentType: type, bytes, acceptEncoding: accept });

    const routed = await opts.routes?.(req, url);
    if (routed) {
      baseHeaders(routed.headers);
      log(routed.status, null, routed.headers.get("content-type"), Number(routed.headers.get("content-length") ?? 0));
      return routed;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      log(405, null, null, 0);
      return new Response("method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    }
    const hit = locate(url.pathname);
    if (!hit) {
      log(404, null, null, 0);
      const h = new Headers({ "content-type": "text/plain; charset=utf-8" });
      baseHeaders(h);
      return new Response("not found", { status: 404, headers: h });
    }

    const { file } = hit;
    const variants = new Set<Encoding>();
    const compressible = hit.compress && mode !== "identity" && isCompressible(file);
    if (compressible) {
      if (mode === "auto" && existsSync(file + ".br")) variants.add("br");
      if (existsSync(file + ".gz")) variants.add("gzip");
    }
    const encoding = negotiate(accept, variants);
    const type = contentType(file);
    const headers = new Headers({ "content-type": type });
    baseHeaders(headers);
    // Vary whenever another client could have been sent a different body for this URL.
    if (variants.size > 0) headers.set("vary", "Accept-Encoding");
    if (encoding === null) {
      log(406, null, null, 0);
      return new Response("no acceptable encoding", { status: 406, headers });
    }
    const sent = encoding === "br" ? file + ".br" : encoding === "gzip" ? file + ".gz" : file;
    if (encoding !== "identity") headers.set("content-encoding", encoding);
    const st = statSync(sent);
    headers.set("content-length", String(st.size));
    // Vite names everything under assets/ by content hash; the rest (index.html, the wasm
    // module, which has a fixed name) must be revalidated.
    headers.set("cache-control", url.pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}-${encoding}"`;
    headers.set("etag", etag);
    if (req.headers.get("if-none-match") === etag) {
      headers.delete("content-length");
      log(304, encoding, type, 0);
      return new Response(null, { status: 304, headers });
    }
    if (opts.throttle?.latencyMs) await Bun.sleep(opts.throttle.latencyMs);
    if (req.method === "HEAD") {
      log(200, encoding, type, 0);
      return new Response(null, { status: 200, headers });
    }
    log(200, encoding, type, st.size);
    return new Response(link ? throttledBody(sent, st.size, link) : Bun.file(sent), { status: 200, headers });
  };
}

export interface RunningServer {
  url: string;
  port: number;
  stop(): Promise<void>;
}

export function startStaticServer(opts: StaticServerOptions & { port?: number; hostname?: string }): RunningServer {
  const handler = createStaticHandler(opts);
  const server = Bun.serve({ port: opts.port ?? 0, hostname: opts.hostname ?? "127.0.0.1", fetch: handler, idleTimeout: 255 });
  const port = server.port ?? 0;
  return { url: `http://${opts.hostname ?? "127.0.0.1"}:${port}`, port, stop: async () => void (await server.stop(true)) };
}
