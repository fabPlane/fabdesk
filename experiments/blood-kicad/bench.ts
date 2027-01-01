/**
 * Measures the editor on both fixture boards, and reads both processes' memory and idle CPU from outside.
 *   bun experiments/blood-kicad/bench.ts --app <built fabkicad.bench.main> [--kicad <kicad-cli>] [--show]
 * Drawing off screen, a frame's work includes waiting for the GPU to finish it; `--show` uses a real window instead.
 */
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { $ } from "bun";
import { BOARDS, KICAD, serve } from "./engine";

const { values } = parseArgs({ options: { app: { type: "string" }, kicad: { type: "string", default: KICAD }, show: { type: "boolean" }, board: { type: "string" } } });
if (!values.app) throw new Error("Pass --app <built fabkicad.bench.main>");
const app = resolve(values.app);

const seconds = (t: string) => t.trim().split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
const used = async (pid: number) => seconds(await $`ps -o cputime= -p ${pid}`.text());
const memory = async (pid: number) => /Footprint: (.*?) \(/i.exec(await $`footprint -p ${pid}`.nothrow().text())?.[1] ?? "?";

for (const board of values.board ? [resolve(values.board)] : ["pic_programmer/pic_programmer", "stickhub/StickHub"].map(board => join(BOARDS, `${board}.kicad_pcb`))) {
  console.error(`\n${board}`);
  const code = await serve(board, values.kicad, async ({ socket, pid }, signal) => {
    const env = { ...process.env, FABKICAD_SOCKET: socket, ...(values.show ? { FABKICAD_VISIBLE: "1" } : {}) };
    const child = Bun.spawn([app], { env, stdout: "inherit", stderr: "pipe", signal });
    for await (const chunk of child.stderr) {
      const text = new TextDecoder().decode(chunk);
      process.stderr.write(text);
      if (!text.includes("idle\n")) continue;
      const [a, k] = [await used(child.pid), await used(pid)];
      await Bun.sleep(5000);
      const cpu = (now: number, then: number) => `${(((now - then) / 5) * 100).toFixed(1)}%`;
      console.error(`editor: ${await memory(child.pid)}, idle CPU ${cpu(await used(child.pid), a)}; kicad-cli: ${await memory(pid)}, idle CPU ${cpu(await used(pid), k)}`);
    }
    return child.exited;
  });
  if (code !== 0) process.exit(code);
}
