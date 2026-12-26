#!/usr/bin/env bun
/**
 * Put every benchmark board (and the KiCanvas bundle) into `<cache>/boards/<id>/` and verify it.
 *
 *   bun run --cwd packages/kicad-web boards [--only id,id]
 *
 * Downloads are checked against the sha256 in boards.ts; fixtures are copied out of vendor/fab_pcb
 * (read-only) and their hashes recorded. Prints the resolved list as JSON.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { cacheDir } from "../src/paths";
import { BOARDS, KICANVAS, type Board } from "./boards";

export interface ResolvedBoard extends Board {
  dir: string;
}

const sha256 = async (p: string) => createHash("sha256").update(await readFile(p)).digest("hex");

async function download(url: string, to: string): Promise<void> {
  const res = await fetch(url, { headers: { "user-agent": "fabdesk-kicad-web-bench" } });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status} ${res.statusText}`);
  const tmp = `${to}.part`;
  await Bun.write(tmp, res);
  await rename(tmp, to);
}

export async function resolveBoards(only?: readonly string[]): Promise<ResolvedBoard[]> {
  const out: ResolvedBoard[] = [];
  for (const b of BOARDS) {
    if (only && only.length && !only.includes(b.id)) continue;
    const dir = join(cacheDir(), "boards", b.id);
    await mkdir(dir, { recursive: true });
    const files = [];
    for (const f of b.files) {
      const dest = join(dir, f.name);
      if (b.fixtureDir) {
        await copyFile(join(b.fixtureDir, f.name), dest);
      } else if (!existsSync(dest) || (await sha256(dest)) !== f.sha256) {
        console.error(`[boards] downloading ${f.url}`);
        await download(f.url!, dest);
      }
      const got = await sha256(dest);
      if (f.sha256 && got !== f.sha256) throw new Error(`${b.id}/${f.name}: sha256 ${got}, expected ${f.sha256}`);
      files.push({ ...f, sha256: got, bytes: Bun.file(dest).size });
    }
    out.push({ ...b, files, dir });
  }
  return out;
}

export async function resolveKicanvas(): Promise<{ path: string; sha256: string; matchesPin: boolean }> {
  const dir = join(cacheDir(), "kicanvas");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "kicanvas.js");
  if (!existsSync(path)) {
    console.error(`[boards] downloading ${KICANVAS.url}`);
    await download(KICANVAS.url, path);
  }
  const got = await sha256(path);
  if (got !== KICANVAS.sha256) console.error(`[boards] warning: kicanvas.js sha256 ${got} differs from the pinned ${KICANVAS.sha256}`);
  return { path, sha256: got, matchesPin: got === KICANVAS.sha256 };
}

if (import.meta.main) {
  const i = process.argv.indexOf("--only");
  const only = i >= 0 ? (process.argv[i + 1] ?? "").split(",").filter(Boolean) : undefined;
  const boards = await resolveBoards(only);
  const kc = await resolveKicanvas();
  console.log(JSON.stringify({ boards: boards.map((b) => ({ id: b.id, dir: b.dir, files: b.files })), kicanvas: kc }, null, 2));
}
