# KiCad in the browser: brotli serving and the board benchmark

`packages/kicad-web` builds the vendored FabPlane PCB browser app (`vendor/fab_pcb/apps/web`, KiCad's
API core compiled to WebAssembly and run in a Web Worker) **outside `vendor/`**, serves it with
precompressed brotli and gzip, and benchmarks first load and board loads in headless Chromium,
next to KiCanvas (the MIT-licensed open-source viewer) as a reference.

Nothing in `vendor/fab_pcb` is edited or installed into: the pinned commit is exported with
`git archive` into the cache and built there.

## Commands

```sh
bun run kicad-web:build     # export fab_pcb, bun install in the copy, fetch + verify the wasm release,
                            # vite build (no source maps), precompress (brotli q11 + gzip -9)
bun run kicad-web:serve     # http://127.0.0.1:4173/?wasm=1  (--compression auto|gzip-only|identity,
                            #  --mbps N --latency-ms N to throttle, --isolate for COOP/COEP, --log)
bun run kicad-web:boards    # download + sha256-check the benchmark boards and kicanvas.js
bun run kicad-web:bench     # both suites; results.json + summary.md under the cache
```

`bench` options: `--suite first-load,boards`, `--runs N` (first load, per network × serving pair),
`--board-runs N`, `--boards id,…`, `--viewers fabpcb,kicanvas`, `--timeout-ms N`, `--out DIR`,
`--screenshot PNG` (the largest board in the app). The cache is `~/.cache/fabdesk-kicad-web`
(`FABDESK_KICAD_WEB_CACHE` overrides it): `src/<commit>` (exported fab_pcb), `wasm/<tag>` (release
tarball, re-verified against `SHA256SUMS` on every build), `app/<commit>-<tag>` (the built app and
`build.json`), `boards/`, `kicanvas/`, `results/`. Nothing there is committed.

The wasm comes from the KiCad fork's release `fp-pcb/2026-09-11-events-queue`
(`KICAD_WASM_RELEASE`, `KICAD_WASM_REPO`), or a local build with `KICAD_WASM_DIR`.

## Serving (`src/static-server.ts`)

- `<file>.br` / `<file>.gz` are written at build time next to every compressible file (html, js,
  css, json, svg, wasm, the Emscripten `.data` bundle, ttf/otf). A variant is kept only if smaller.
- The server picks br, then gzip, then identity by `Accept-Encoding` weights (`src/encoding.ts`);
  no header means identity; nothing acceptable is a 406.
- `Content-Type` is always the original file's: `application/wasm` for `.wasm`, which
  `WebAssembly.instantiateStreaming` requires. The browser decodes `Content-Encoding` before the
  compiler sees the bytes, so streaming compilation keeps working (the benchmark checks this with
  `WebAssembly.compileStreaming` and watches for Emscripten's "falling back to ArrayBuffer" line).
- `Vary: Accept-Encoding` on every response for a file that has variants; `Content-Length` of the
  variant sent; per-encoding `ETag` and 304; `assets/*` (content-hashed) are `immutable`, the rest
  (`index.html`, the fixed-name wasm files) `no-cache`.
- Chromium advertises `br` over plain `http://127.0.0.1`, so no TLS is needed locally. Behind a CDN
  or reverse proxy, serve the `.br`/`.gz` files the same way (for nginx: `brotli_static on;
  gzip_static on;` plus `types { application/wasm wasm; }`), or let the CDN compress.

Over loopback, brotli is slightly *slower* than no compression (decoding 35 MB costs more than
moving it); it pays off as soon as there is a real link (see the numbers in the latest report).

## Benchmark (`bench/`)

- **First load** (`first-load.ts`): a fresh browser per run (empty HTTP cache) opens `/?wasm=1`; the
  clock stops at the app's own "KiCad wasm module loaded" log line (module downloaded, compiled,
  instantiated and initialised in its Worker). Transfer sizes come from the server's log of body
  bytes per response, which also sees the Worker's fetches. Network profiles: loopback, and a
  server-side shared bandwidth cap (50 and 10 Mbit/s) with a fixed per-response delay.
- **Board load** (`board-load.ts`): a fresh browser per (board, viewer, run). The app waits for its
  KiCad session, then the board's `.kicad_pcb` + `.kicad_pro` are picked in the file input; the clock
  runs from that input's `change` event until the board is in the canvas plus two animation frames.
  KiCanvas runs on a bare harness page: `<kicanvas-embed src=…>` is appended at t0 and the clock
  stops at `kicanvas:load` plus two frames (its time includes fetching the board over loopback).
  After that the page settles (no long task for 5 s, capped at 120 s). Over t0 → settled:
  - longest freeze: the longest `longtask` entry (PerformanceObserver), and the longest gap in a
    requestAnimationFrame heartbeat; long animation frames and Total Blocking Time are in the JSON;
  - peak memory: `ps` RSS of the browser process and all its children, sampled every 200 ms (the
    tree sum counts shared pages more than once), plus the largest renderer process alone, plus
    `performance.measureUserAgentSpecificMemory()` after settling (the page is cross-origin
    isolated; this includes the Worker's heap);
  - CPU: user + system CPU seconds of the whole Chromium process tree from `ps`, per process type
    from CDP `SystemInfo.getProcessInfo`, and main-thread `Performance.getMetrics` deltas.
- Chromium is Playwright's full build in new headless mode (`channel: "chromium"`), which gets a
  hardware GPU (ANGLE on Metal on a Mac) rather than SwiftShader. Playwright is imported from the
  exported fab_pcb copy, so fabdesk adds no dependency.
- Boards (`boards.ts`): three KiCad demo boards read from `vendor/fab_pcb/e2e/fixtures/boards`, the
  Jetson Orin baseboard (36 MB) and the Kintex-7 410T devboard (88.5 MB), both Apache-2.0 open
  hardware downloaded from pinned commits and checked against recorded sha256s.

## Known limits

- With no project open at start-up the app retries `GetTextVariables` for ~30 s while KiCad
  answers `AS_NOT_READY` before the session counts as open; a file picked during that time waits
  for it. The board benchmark waits for the session before picking the board, so its load times do
  not include this; the first-load suite stops at "module loaded" for the same reason.
- RSS sums over-count shared memory; compare viewers with the same measure, not with other tools.
