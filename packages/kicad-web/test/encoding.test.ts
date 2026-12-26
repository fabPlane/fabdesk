import { describe, expect, test } from "bun:test";
import { contentType, isCompressible, negotiate, parseAcceptEncoding, type Encoding } from "../src/encoding";

const both = new Set<Encoding>(["br", "gzip"]);
const gzOnly = new Set<Encoding>(["gzip"]);
const none = new Set<Encoding>();

describe("parseAcceptEncoding", () => {
  test("reads codings and weights", () => {
    const m = parseAcceptEncoding("gzip;q=0.8, br, identity;q=0, x-gzip ; q = 0.5");
    expect(m.get("br")).toBe(1);
    expect(m.get("identity")).toBe(0);
    // x-gzip is gzip; the later entry wins.
    expect(m.get("gzip")).toBe(0.5);
  });
  test("clamps and rejects junk weights", () => {
    const m = parseAcceptEncoding("br;q=7, gzip;q=abc");
    expect(m.get("br")).toBe(1);
    expect(m.get("gzip")).toBe(0);
  });
});

describe("negotiate", () => {
  test("prefers br, then gzip", () => {
    expect(negotiate("gzip, deflate, br, zstd", both)).toBe("br");
    expect(negotiate("gzip, deflate", both)).toBe("gzip");
    expect(negotiate("gzip, deflate, br", gzOnly)).toBe("gzip");
  });
  test("honours weights over server preference", () => {
    expect(negotiate("br;q=0.5, gzip", both)).toBe("gzip");
    expect(negotiate("br;q=0, gzip;q=0", both)).toBe("identity");
  });
  test("no header or an empty one means identity", () => {
    expect(negotiate(null, both)).toBe("identity");
    expect(negotiate("", both)).toBe("identity");
    expect(negotiate("identity", both)).toBe("identity");
  });
  test("star covers unnamed codings", () => {
    expect(negotiate("*", both)).toBe("br");
    expect(negotiate("*;q=0, gzip", both)).toBe("gzip");
  });
  test("null when nothing is acceptable", () => {
    expect(negotiate("identity;q=0", none)).toBeNull();
    expect(negotiate("*;q=0", none)).toBeNull();
    expect(negotiate("br, identity;q=0", gzOnly)).toBeNull();
  });
});

describe("types", () => {
  test("wasm is application/wasm", () => {
    expect(contentType("/kicad-wasm/kicad_api.wasm")).toBe("application/wasm");
    expect(contentType("a/b.JS")).toBe("text/javascript; charset=utf-8");
    expect(contentType("kicad_api.data")).toBe("application/octet-stream");
    expect(contentType("x.unknown")).toBe("application/octet-stream");
  });
  test("compressible set", () => {
    for (const f of ["a.wasm", "a.data", "a.js", "a.css", "a.html", "a.svg", "a.ttf", "a.json"]) expect(isCompressible(f)).toBe(true);
    for (const f of ["a.png", "a.woff2", "a.br", "a.gz", "a.jpg"]) expect(isCompressible(f)).toBe(false);
  });
});
