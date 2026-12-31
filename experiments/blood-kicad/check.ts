/**
 * Runs the editor's own check against a real KiCad, then has KiCad read the saved board again.
 *   bun experiments/blood-kicad/check.ts --app <built fabkicad.check.main> [--kicad <kicad-cli>]
 */
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { $ } from "bun";
import { BOARDS, KICAD, serve } from "./engine";

const { values } = parseArgs({ options: { app: { type: "string" }, kicad: { type: "string", default: KICAD } } });
if (!values.app) throw new Error("Pass --app <built fabkicad.check.main>");
const app = resolve(values.app);
const original = join(BOARDS, "pic_programmer/pic_programmer.kicad_pcb");

/** The x, y and turn of one part, as KiCad's position file has them. */
async function placed(board: string, folder: string, part: string): Promise<number[]> {
  const out = join(folder, "parts.csv");
  await $`${values.kicad} pcb export pos ${board} --format csv --units mm -o ${out}`.quiet();
  const row = (await readFile(out, "utf8")).split("\n").map((l) => l.split(",")).find((c) => c[0] === `"${part}"`);
  return row ? row.slice(-4, -1).map(Number) : []; // From the end: a value such as "5,1K" holds a comma itself.
}
const segments = async (board: string) => (await readFile(board, "utf8")).split("\n").filter((l) => l.trim() === "(segment").length;

process.exit(await serve(original, values.kicad, async ({ board, socket, folder }, signal) => {
  const before = await placed(board, folder, "R10"); // On the copy: kicad-cli leaves files beside what it reads.
  const child = Bun.spawn([app], { env: { ...process.env, FABKICAD_SOCKET: socket }, stdout: "inherit", stderr: "pipe", signal });
  const text = await new Response(child.stderr).text();
  process.stderr.write(text);
  if ((await child.exited) !== 0) return 1;
  const saved = /saved R10 (\S+) (\S+)/.exec(text);
  const after = await placed(board, folder, "R10");
  // The position file's y points up and its turn is counted the same way as the board's.
  const moved = saved && Math.abs(after[0]! - Number(saved[1])) < 0.001 && Math.abs(-after[1]! - Number(saved[2])) < 0.001;
  const turned = ((after[2]! - before[2]! + 360) % 360) === 90;
  const drawn = (await segments(board)) - (await segments(original));
  console.error(`${moved && turned ? "ok  " : "FAIL"} KiCad reads R10 back from the file: ${before} -> ${after}`);
  console.error(`${drawn === 1 ? "ok  " : "FAIL"} the file has ${drawn} more track`);
  return moved && turned && drawn === 1 ? 0 : 1;
}));
