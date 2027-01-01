/**
 * Opens the Blood board editor on a temporary copy of a board, with its own KiCad engine behind it.
 *   bun experiments/blood-kicad/demo.ts --app <built fabkicad> [--board <file.kicad_pcb>] [--kicad <kicad-cli>]
 * Closing the window or Ctrl-C stops that engine and deletes the copy, so Save changes only the copy;
 * `--keep` leaves the folder and prints where it is.
 */
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BOARDS, KICAD, serve } from "./engine";

const { values } = parseArgs({ options: { app: { type: "string" }, board: { type: "string" }, schematic: { type: "string" }, kicad: { type: "string" }, keep: { type: "boolean" }, models: { type: "boolean" } } });
if (!values.app) throw new Error("Pass --app <built fabkicad>");
const app = resolve(values.app);
if (values.board && values.schematic) throw new Error("Choose --board or --schematic, not both");
const board = resolve(values.schematic ?? values.board ?? join(BOARDS, "pic_programmer/pic_programmer.kicad_pcb"));
process.exit(await serve(board, values.kicad ?? KICAD, ({ socket, pid, folder }, signal) =>
  Bun.spawn([app], { env: { ...process.env, FABKICAD_SOCKET: socket, FABKICAD_FOLDER: folder, FABKICAD_KICAD_PID: String(pid) }, stdout: "inherit", stderr: "inherit", signal }).exited, values.keep, values.models));
