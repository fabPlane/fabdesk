# @fabdesk/kicad-web

Builds the vendored FabPlane PCB browser app (KiCad as WebAssembly) outside `vendor/`, serves it with
precompressed brotli/gzip, and benchmarks first load and board loads in headless Chromium.
See [docs/kicad-web.md](../../docs/kicad-web.md).

```sh
bun run --cwd packages/kicad-web build:app
bun run --cwd packages/kicad-web serve        # http://127.0.0.1:4173/?wasm=1
bun run --cwd packages/kicad-web bench
```
