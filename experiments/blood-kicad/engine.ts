/** Serves a disposable project copy from its own KiCad IPC server, never the user's source. */
import { copyFile, cp, lstat, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const KICAD = "/Applications/fabPlane.app/Contents/Resources/pcb/kicad/kicad-cli";
export const BOARDS = process.env.FABKICAD_FIXTURES ? resolve(process.env.FABKICAD_FIXTURES) : resolve(import.meta.dir, "../../vendor/fab_pcb/e2e/fixtures/boards");

export interface Served { board: string; socket: string; pid: number; folder: string }

/** This prototype only edits same-directory hierarchical sheets. Reject paths which might reach
 * outside the copy (including absolute, parent-relative, symlink and variable-expanded paths). */
export function childSheets(contents: string): string[] {
  const names: string[] = [];
  for (const m of contents.matchAll(/\(property\s+"(?:Sheetfile|Sheet file)"\s+"((?:\\.|[^"\\])*)"/gi)) {
    const file = JSON.parse(`"${m[1]}"`) as string;
    if (!/^[^/\\:$%\x00-\x1f]+\.kicad_sch$/i.test(file) || file === ".kicad_sch") {
      throw new Error(`Refusing to edit unsupported sheet path ${JSON.stringify(file)}`);
    }
    names.push(file);
  }
  return names;
}

async function copySchematicTree(src: string, folder: string, root: string, copied = new Set<string>()) {
  if (copied.has(root)) return;
  const file = join(src, root);
  const st = await lstat(file);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error(`Not a regular schematic: ${root}`);
  copied.add(root);
  const text = await readFile(file, "utf8");
  const children = childSheets(text);
  await copyFile(file, join(folder, root));
  for (const child of children) await copySchematicTree(src, folder, child, copied);
}

async function copyProject(board: string, folder: string, models: boolean) {
  const schematic = board.endsWith(".kicad_sch");
  if (!(schematic || board.endsWith(".kicad_pcb"))) throw new Error("Use a .kicad_sch or .kicad_pcb file");
  if (!(await lstat(board)).isFile()) throw new Error("Source must be a regular project file");
  const stem = basename(board, schematic ? ".kicad_sch" : ".kicad_pcb");
  const src = dirname(board);
  if (schematic) await copySchematicTree(src, folder, basename(board));
  for (const entry of await readdir(src, { withFileTypes: true })) {
    const name = entry.name;
    if (entry.isFile() && (name === `${stem}.kicad_pro` || name === `${stem}.kicad_pcb` || name === `${stem}.kicad_dru` ||
      (schematic && (/\.kicad_sym$/.test(name) || name === "sym-lib-table" || name === "fp-lib-table")))) {
      await copyFile(join(src, name), join(folder, name));
    } else if (entry.isDirectory() && ((schematic && name.endsWith(".pretty")) || (models && name.endsWith(".3dshapes")))) {
      await cp(join(src, name), join(folder, name), { recursive: true, filter: async source => !(await lstat(source)).isSymbolicLink() });
    }
  }
}

/** Runs use(), then stops only its own engine and cleans up, including failed preflight. */
export async function serve(board: string, kicad: string, use: (s: Served, signal: AbortSignal) => Promise<number>, keep = false, models = false): Promise<number> {
  const folder = await realpath(await mkdtemp("/tmp/fabkicad-"));
  let engine: ReturnType<typeof Bun.spawn> | undefined;
  const stop = new AbortController();
  const abort = () => stop.abort();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, abort);
  try {
    await copyProject(board, folder, models);
    const log = Bun.file(join(folder, "kicad.log"));
    const socket = join(folder, "api.sock");
    const copy = join(folder, basename(board));
    engine = Bun.spawn([kicad, "api-server", copy, "--socket", socket], { stdout: log, stderr: log });
    for (let tries = 0; !existsSync(socket); tries++) {
      if (tries > 600 || engine.exitCode !== null || stop.signal.aborted) throw new Error(`KiCad did not start: ${await log.text()}`);
      await Bun.sleep(50);
    }
    return await use({ board: copy, socket, pid: engine.pid, folder }, stop.signal);
  } finally {
    if (engine) { engine.kill(); await engine.exited; }
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.off(signal, abort);
    if (keep) console.log(folder);
    else await rm(folder, { recursive: true, force: true });
  }
}
