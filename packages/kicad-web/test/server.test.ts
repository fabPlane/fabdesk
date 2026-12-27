import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { precompressDir, summarize } from "../src/precompress";
import { createStaticHandler, resolveInside, startStaticServer } from "../src/static-server";
import { parsePsTime } from "../bench/chromium";

/** The smallest valid module plus a large, compressible custom section, so variants are worth keeping. */
function wasmModule(): Uint8Array<ArrayBuffer> {
  const payload = new TextEncoder().encode("kicad ".repeat(20_000));
  const name = new TextEncoder().encode("pad");
  const leb = (n: number) => {
    const out: number[] = [];
    do {
      let b = n & 0x7f;
      n >>>= 7;
      if (n) b |= 0x80;
      out.push(b);
    } while (n);
    return out;
  };
  const body = [name.length, ...name, ...payload];
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x00, ...leb(body.length), ...body]);
}

let root: string;
const wasm = wasmModule();

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "kicad-web-"));
  await mkdir(join(root, "kicad-wasm"), { recursive: true });
  await mkdir(join(root, "assets"), { recursive: true });
  await writeFile(join(root, "index.html"), "<!doctype html><title>t</title>" + "<p>x</p>".repeat(500));
  await writeFile(join(root, "kicad-wasm/kicad_api.wasm"), wasm);
  await writeFile(join(root, "assets/app-abc123.js"), "console.log('hello');\n".repeat(2000));
  await writeFile(join(root, "assets/tiny.js"), "1");
  await writeFile(join(root, "logo.png"), new Uint8Array([137, 80, 78, 71, 1, 2, 3]));
  const entries = await precompressDir(root);
  expect(summarize(entries).br).toBeLessThan(summarize(entries).bytes);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const get = (handler: (r: Request) => Promise<Response>, path: string, headers: Record<string, string> = {}, method = "GET") =>
  handler(new Request(`http://x${path}`, { method, headers }));

describe("precompressDir", () => {
  test("writes br and gz next to compressible files only", async () => {
    expect(await Bun.file(join(root, "kicad-wasm/kicad_api.wasm.br")).exists()).toBe(true);
    expect(await Bun.file(join(root, "kicad-wasm/kicad_api.wasm.gz")).exists()).toBe(true);
    expect(await Bun.file(join(root, "logo.png.br")).exists()).toBe(false);
    // A one-byte file does not get smaller, so no variant is kept.
    expect(await Bun.file(join(root, "assets/tiny.js.br")).exists()).toBe(false);
  });
  test("reuses fresh variants", async () => {
    const again = await precompressDir(root);
    expect(again.find((e) => e.path === "kicad-wasm/kicad_api.wasm")?.br).toBeGreaterThan(0);
  });
});

describe("static handler", () => {
  const handler = () => createStaticHandler({ root });

  test("br for a client that accepts it, with the wasm type kept", async () => {
    const res = await get(handler(), "/kicad-wasm/kicad_api.wasm", { "accept-encoding": "gzip, deflate, br, zstd" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/wasm");
    expect(res.headers.get("content-encoding")).toBe("br");
    expect(res.headers.get("vary")).toBe("Accept-Encoding");
    const body = new Uint8Array(await res.arrayBuffer());
    expect(Number(res.headers.get("content-length"))).toBe(body.byteLength);
    const decoded = Uint8Array.from(brotliDecompressSync(body));
    expect(decoded).toEqual(wasm);
    expect(WebAssembly.validate(decoded)).toBe(true);
  });

  test("gzip fallback without br", async () => {
    const res = await get(handler(), "/kicad-wasm/kicad_api.wasm", { "accept-encoding": "gzip" });
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("content-type")).toBe("application/wasm");
    expect(Uint8Array.from(gunzipSync(new Uint8Array(await res.arrayBuffer())))).toEqual(wasm);
  });

  test("identity without Accept-Encoding, still Vary", async () => {
    const res = await get(handler(), "/kicad-wasm/kicad_api.wasm");
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("vary")).toBe("Accept-Encoding");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(wasm);
  });

  test("406 when identity is refused and nothing else exists", async () => {
    const res = await get(handler(), "/logo.png", { "accept-encoding": "br, identity;q=0" });
    expect(res.status).toBe(406);
  });

  test("no Vary on files without variants", async () => {
    const res = await get(handler(), "/logo.png", { "accept-encoding": "br" });
    expect(res.status).toBe(200);
    expect(res.headers.get("vary")).toBeNull();
    expect(res.headers.get("content-type")).toBe("image/png");
  });

  test("modes: identity never encodes, gzip-only never sends br", async () => {
    const id = await get(createStaticHandler({ root, compression: "identity" }), "/index.html", { "accept-encoding": "br, gzip" });
    expect(id.headers.get("content-encoding")).toBeNull();
    const gz = await get(createStaticHandler({ root, compression: "gzip-only" }), "/index.html", { "accept-encoding": "br, gzip" });
    expect(gz.headers.get("content-encoding")).toBe("gzip");
  });

  test("hashed assets are immutable, the rest revalidates", async () => {
    const a = await get(handler(), "/assets/app-abc123.js", { "accept-encoding": "br" });
    expect(a.headers.get("cache-control")).toContain("immutable");
    const w = await get(handler(), "/kicad-wasm/kicad_api.wasm", { "accept-encoding": "br" });
    expect(w.headers.get("cache-control")).toBe("no-cache");
  });

  test("ETag differs per encoding and answers 304", async () => {
    const br = await get(handler(), "/index.html", { "accept-encoding": "br" });
    const gz = await get(handler(), "/index.html", { "accept-encoding": "gzip" });
    expect(br.headers.get("etag")).not.toBe(gz.headers.get("etag"));
    const again = await get(handler(), "/index.html", { "accept-encoding": "br", "if-none-match": br.headers.get("etag")! });
    expect(again.status).toBe(304);
  });

  test("HEAD sends headers only", async () => {
    const res = await get(handler(), "/index.html", { "accept-encoding": "br" }, "HEAD");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("br");
    expect((await res.arrayBuffer()).byteLength).toBe(0);
  });

  test("SPA fallback, 404 for missing files, 405 for POST", async () => {
    expect((await get(handler(), "/some/route")).headers.get("content-type")).toContain("text/html");
    expect((await get(handler(), "/missing.js")).status).toBe(404);
    expect((await get(handler(), "/index.html", {}, "POST")).status).toBe(405);
  });

  test("cross-origin isolation headers on request", async () => {
    const res = await get(createStaticHandler({ root, isolate: true }), "/index.html");
    expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(res.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
  });

  test("paths cannot leave the root", () => {
    expect(resolveInside(root, "/../../etc/passwd")).toBe(join(root, "etc/passwd"));
    expect(resolveInside(root, "/%2e%2e/%2e%2e/etc/passwd")).toBe(join(root, "etc/passwd"));
    expect(resolveInside(root, "/a\0b")).toBeNull();
    expect(resolveInside(root, "/%E0%A4%A")).toBeNull();
  });

  test("throttled responses arrive intact and take about size / rate", async () => {
    const server = startStaticServer({ root, throttle: { bytesPerSecond: 400_000, latencyMs: 20 } });
    try {
      const t0 = performance.now();
      const res = await fetch(`${server.url}/kicad-wasm/kicad_api.wasm`, { headers: { "accept-encoding": "identity" } });
      const body = new Uint8Array(await res.arrayBuffer());
      const ms = performance.now() - t0;
      expect(body).toEqual(wasm);
      // 120 kB at 400 kB/s is ~300 ms, plus the 20 ms first-byte delay.
      expect(ms).toBeGreaterThan(200);
    } finally {
      await server.stop();
    }
  });
});

describe("parsePsTime", () => {
  test("ps TIME formats", () => {
    expect(parsePsTime("0:01.50")).toBeCloseTo(1.5);
    expect(parsePsTime("12:03.25")).toBeCloseTo(723.25);
    expect(parsePsTime("1:02:03")).toBe(3723);
    expect(parsePsTime("2-00:00:01")).toBe(172801);
  });
});
