/**
 * Opens the Blood board editor on a temporary copy of a board, with its own KiCad engine behind it.
 *   bun experiments/blood-kicad/demo.ts --app <built fabkicad> [--board <file.kicad_pcb>] [--kicad <kicad-cli>]
 * Closing the window or Ctrl-C stops that engine and deletes the copy, so Save changes only the copy;
 * `--keep` leaves the folder and prints where it is.
 */
import { copyFile, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { app: { type: "string" }, board: { type: "string" }, kicad: { type: "string" }, keep: { type: "boolean" } } });
if (!values.app) throw new Error("Pass --app <built fabkicad>");
const board = resolve(values.board ?? join(import.meta.dir, "../../vendor/fab_pcb/e2e/fixtures/boards/pic_programmer/pic_programmer.kicad_pcb"));
const kicad = values.kicad ?? "/Applications/fabPlane.app/Contents/Resources/pcb/kicad/kicad-cli";

// A unix socket's path may hold only about 100 characters, which macOS's own temp folder nearly fills.
const root = await realpath(await mkdtemp("/tmp/fabkicad-"));
const stem = basename(board, ".kicad_pcb");
for (const name of await readdir(dirname(board))) if (name.startsWith(`${stem}.kicad_p`)) await copyFile(join(dirname(board), name), join(root, name));

const log = Bun.file(join(root, "kicad.log"));
const socket = join(root, "api.sock");
const engine = Bun.spawn([kicad, "api-server", join(root, basename(board)), "--socket", socket], { stdout: log, stderr: log });
let app: Bun.Subprocess | undefined;
const interrupt = () => (app ? app.kill() : engine.kill());
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);

let code = 1;
try {
  for (let tries = 0; !existsSync(socket); tries++) {
    if (tries > 600 || engine.exitCode !== null) throw new Error(`KiCad did not start: ${await log.text()}`);
    await Bun.sleep(50);
  }
  app = Bun.spawn([resolve(values.app)], { env: { ...process.env, FABKICAD_SOCKET: socket }, stdout: "inherit", stderr: "inherit" });
  code = await app.exited;
} finally {
  engine.kill();
  await engine.exited;
  if (values.keep) console.log(root);
  else await rm(root, { recursive: true, force: true });
}
process.exit(code);
