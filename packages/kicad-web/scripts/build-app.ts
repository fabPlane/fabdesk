#!/usr/bin/env bun
/**
 * Build the vendored FabPlane PCB browser app (vendor/fab_pcb/apps/web) with the KiCad WebAssembly
 * engine, entirely outside vendor/, then precompress it (brotli q11 + gzip -9).
 *
 *   bun run --cwd packages/kicad-web build:app [--out <dir>] [--force]
 *
 * vendor/fab_pcb is never written to: the pinned commit is exported with `git archive` into
 * `<cache>/src/<commit>` and installed and built there (`bun install` inside vendor/ is not
 * allowed, and apps/web is not a fabdesk workspace). The wasm module is the KiCad fork's release
 * tarball, checked against its SHA256SUMS; `KICAD_WASM_DIR` uses a local build instead.
 *
 * Environment:
 *   FABDESK_KICAD_WEB_CACHE  cache root (default ~/.cache/fabdesk-kicad-web)
 *   KICAD_WASM_RELEASE       fork release tag (default fp-pcb/2026-09-11-events-queue)
 *   KICAD_WASM_REPO          fork repository (default TensorFleet/kicad)
 *   KICAD_WASM_DIR           a directory with kicad_api.{js,wasm,data} to use instead of a release
 *
 * Prints the output directory; `build.json` in it records what went in.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { cacheDir, FAB_PCB } from "../src/paths";
import { precompressDir, summarize } from "../src/precompress";

const DEFAULT_RELEASE = "fp-pcb/2026-09-11-events-queue";

const argv = process.argv.slice(2);
const arg = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const force = argv.includes("--force");

function run(cmd: string[], cwd: string, env: Record<string, string> = {}): string {
  const p = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) {
    console.error(p.stdout.toString());
    console.error(p.stderr.toString());
    throw new Error(`${cmd.join(" ")} (in ${cwd}) exited ${p.exitCode}`);
  }
  return p.stdout.toString();
}

const sha256 = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
const log = (...a: unknown[]) => console.error("[kicad-web]", ...a);

/** Export the submodule's checked-out commit (not its working tree) into the cache. */
async function exportFabPcb(cache: string): Promise<{ commit: string; dir: string }> {
  if (!existsSync(join(FAB_PCB, "package.json"))) throw new Error(`${FAB_PCB} is not checked out (git submodule update --init vendor/fab_pcb)`);
  const commit = run(["git", "rev-parse", "HEAD"], FAB_PCB).trim();
  const dir = join(cache, "src", commit);
  const marker = join(dir, ".fabdesk-export");
  if (!existsSync(marker) || force) {
    log(`exporting vendor/fab_pcb ${commit.slice(0, 10)} -> ${dir}`);
    const tmp = `${dir}.tmp-${process.pid}`;
    await rm(tmp, { recursive: true, force: true });
    await mkdir(tmp, { recursive: true });
    const tarball = join(cache, `fab_pcb-${commit}.tar`);
    run(["git", "archive", "--format=tar", "-o", tarball, commit], FAB_PCB);
    run(["tar", "-xf", tarball, "-C", tmp], cache);
    await rm(tarball, { force: true });
    await rm(dir, { recursive: true, force: true });
    await rename(tmp, dir);
    await writeFile(marker, commit + "\n");
  }
  log("bun install --frozen-lockfile (in the exported copy)");
  run(["bun", "install", "--frozen-lockfile"], dir);
  return { commit, dir };
}

interface WasmSource {
  dir: string;
  release: string | null;
  files: { name: string; bytes: number; sha256: string }[];
}

async function fetchWasm(cache: string): Promise<WasmSource> {
  const local = process.env["KICAD_WASM_DIR"];
  let dir: string;
  let release: string | null = null;
  if (local) {
    dir = resolve(local);
  } else {
    release = process.env["KICAD_WASM_RELEASE"] ?? DEFAULT_RELEASE;
    const repo = process.env["KICAD_WASM_REPO"] ?? "TensorFleet/kicad";
    const asset = `kicad-wasm-${release.replaceAll("/", "-")}.tar.gz`;
    const base = join(cache, "wasm", release.replaceAll("/", "-"));
    dir = join(base, "unpacked");
    if (!existsSync(join(dir, "SHA256SUMS")) || force) {
      const url = `https://github.com/${repo}/releases/download/${release}/${asset}`;
      log(`downloading ${url}`);
      const res = await fetch(url, { headers: { "user-agent": "fabdesk-kicad-web-build" } });
      if (!res.ok) throw new Error(`GET ${url} -> ${res.status} ${res.statusText}`);
      await mkdir(base, { recursive: true });
      const tgz = join(base, asset);
      await Bun.write(tgz, res);
      // Only plain names: the tarball is flat (kicad_api.*, kicad-wasm.json, SHA256SUMS).
      const names = run(["tar", "-tzf", tgz], base).split("\n").filter(Boolean);
      const bad = names.filter((n) => !/^[A-Za-z0-9._-]+$/.test(n));
      if (bad.length) throw new Error(`unexpected entries in ${asset}: ${bad.join(", ")}`);
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true });
      run(["tar", "-xzf", tgz, "-C", dir], base);
    }
    // Verify every time: the cache is outside git and could have been touched.
    for (const line of (await readFile(join(dir, "SHA256SUMS"), "utf8")).split("\n").filter(Boolean)) {
      const [want, name] = line.trim().split(/\s+\*?/);
      if (!want || !name) continue;
      const got = await sha256(join(dir, name));
      if (got !== want) throw new Error(`${name}: sha256 ${got} != SHA256SUMS ${want}`);
    }
  }
  for (const req of ["kicad_api.js", "kicad_api.wasm"]) if (!existsSync(join(dir, req))) throw new Error(`no ${req} in ${dir}`);
  const files = [];
  for (const name of ["kicad_api.js", "kicad_api.wasm", "kicad_api.data"]) {
    const p = join(dir, name);
    if (existsSync(p)) files.push({ name, bytes: Bun.file(p).size, sha256: await sha256(p) });
  }
  return { dir, release, files };
}

function findMaps(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile() && e.name.endsWith(".map")) out.push(join(e.parentPath, e.name));
  }
  return out;
}

const cache = cacheDir();
const src = await exportFabPcb(cache);
const wasm = await fetchWasm(cache);
const web = join(src.dir, "apps/web");
log("vite build (source maps off)");
await rm(join(web, "dist"), { recursive: true, force: true });
run(["bunx", "--bun", "vite", "build", "--sourcemap", "false"], web, { KICAD_WASM_DIR: wasm.dir });
const slug = `${src.commit.slice(0, 12)}-${(wasm.release ?? "local").replaceAll("/", "-")}`;
const out = resolve(arg("--out") ?? join(cache, "app", slug));
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await cp(join(web, "dist"), out, { recursive: true });
// Never ship source maps (AGENTS.md); the wasm release has none, and the build was told not to.
for (const m of findMaps(out)) await rm(m);

log("precompressing (brotli q11, gzip -9)");
const t0 = performance.now();
const entries = await precompressDir(out, {
  onFile: (e) => log(`  ${e.path}  ${e.bytes} -> br ${e.br ?? "-"} / gz ${e.gzip ?? "-"}  (${e.ms} ms)`),
});
const totals = summarize(entries);
const manifest = {
  schema: 1,
  builtAt: new Date().toISOString(),
  fabPcbCommit: src.commit,
  wasm: { release: wasm.release, dir: wasm.release ? null : wasm.dir, files: wasm.files },
  precompress: { brotliQuality: 11, gzipLevel: 9, ms: Math.round(performance.now() - t0), totals, files: entries },
};
await writeFile(join(out, "build.json"), JSON.stringify(manifest, null, 2) + "\n");
log(`totals: ${totals.bytes} bytes raw, ${totals.br} br, ${totals.gzip} gzip`);
console.log(out);
