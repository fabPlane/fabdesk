/** Serves a temporary copy of a board from its own `kicad-cli api-server`, for `demo.ts` and `check.ts`. */
import { copyFile, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const KICAD = "/Applications/fabPlane.app/Contents/Resources/pcb/kicad/kicad-cli";
export const BOARDS = resolve(import.meta.dir, "../../vendor/fab_pcb/e2e/fixtures/boards");

export interface Served { board: string; socket: string; pid: number; folder: string }

/** Runs `use`, then stops the engine and deletes the copy, also after Ctrl-C. */
export async function serve(board: string, kicad: string, use: (s: Served, signal: AbortSignal) => Promise<number>, keep = false): Promise<number> {
  // A unix socket's path may hold only about 100 characters, which macOS's own temp folder nearly fills.
  const folder = await realpath(await mkdtemp("/tmp/fabkicad-"));
  const stem = basename(board, ".kicad_pcb");
  for (const name of await readdir(dirname(board))) if (name.startsWith(`${stem}.kicad_p`)) await copyFile(join(dirname(board), name), join(folder, name));

  const log = Bun.file(join(folder, "kicad.log"));
  const socket = join(folder, "api.sock");
  const copy = join(folder, basename(board));
  const engine = Bun.spawn([kicad, "api-server", copy, "--socket", socket], { stdout: log, stderr: log });
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop.abort());
  try {
    for (let tries = 0; !existsSync(socket); tries++) {
      if (tries > 600 || engine.exitCode !== null || stop.signal.aborted) throw new Error(`KiCad did not start: ${await log.text()}`);
      await Bun.sleep(50);
    }
    return await use({ board: copy, socket, pid: engine.pid, folder }, stop.signal);
  } finally {
    engine.kill();
    await engine.exited;
    if (keep) console.log(folder);
    else await rm(folder, { recursive: true, force: true });
  }
}
