#!/usr/bin/env bun
/**
 * Serve a built app (scripts/build-app.ts) with its precompressed variants.
 *
 *   bun run --cwd packages/kicad-web serve [--dir <app>] [--port 4173] [--compression auto|gzip-only|identity]
 *                                          [--mbps <n>] [--latency-ms <n>] [--isolate] [--log]
 *
 * Then open http://127.0.0.1:4173/?wasm=1. `--dir` defaults to the newest build in the cache.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { cacheDir } from "../src/paths";
import { startStaticServer, type CompressionMode } from "../src/static-server";

const argv = process.argv.slice(2);
const arg = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

export function newestBuild(): string | null {
  const root = join(cacheDir(), "app");
  if (!existsSync(root)) return null;
  const dirs = readdirSync(root)
    .map((d) => join(root, d))
    .filter((d) => existsSync(join(d, "build.json")))
    .sort((a, b) => statSync(join(b, "build.json")).mtimeMs - statSync(join(a, "build.json")).mtimeMs);
  return dirs[0] ?? null;
}

if (import.meta.main) {
  const dir = arg("--dir") ? resolve(arg("--dir")!) : newestBuild();
  if (!dir) {
    console.error("no built app; run: bun run --cwd packages/kicad-web build:app");
    process.exit(1);
  }
  const compression = (arg("--compression") ?? "auto") as CompressionMode;
  if (!["auto", "gzip-only", "identity"].includes(compression)) throw new Error(`--compression ${compression}?`);
  const mbps = arg("--mbps") ? Number(arg("--mbps")) : null;
  const server = startStaticServer({
    root: dir,
    port: Number(arg("--port") ?? 4173),
    compression,
    isolate: argv.includes("--isolate"),
    throttle: mbps ? { bytesPerSecond: (mbps * 1e6) / 8, latencyMs: Number(arg("--latency-ms") ?? 0) } : null,
    ...(argv.includes("--log")
      ? { onServed: (e) => console.error(`${e.status} ${e.method} ${e.path} ${e.encoding ?? "-"} ${e.bytes} [${e.acceptEncoding ?? ""}]`) }
      : {}),
  });
  console.error(`serving ${dir} (${compression}) at ${server.url}/?wasm=1`);
}
