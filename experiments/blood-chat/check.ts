/**
 * Uses the built app on a throwaway project, in its real window and with a real core and KiCad.
 *   bun experiments/blood-chat/check.ts --app <built fabchat.appcheck.main>             drives it, then reads the files it saved
 *   bun experiments/blood-chat/check.ts --app <built fabchat.appcheck.main> --measure   memory at each screen
 *   bun experiments/blood-chat/check.ts --app <built fabchat> --kill                    what is left after the app is killed
 */
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { $ } from "bun";

const { values } = parseArgs({ options: { app: { type: "string" }, measure: { type: "boolean" }, kill: { type: "boolean" } } });
if (!values.app) throw new Error("Pass --app <built app>");
const app = resolve(values.app);
const original = resolve(import.meta.dir, "../../vendor/fab_pcb/e2e/fixtures/pic_programmer/pic_programmer.kicad_pcb");

interface Proc { pid: number; parent: number; command: string }
async function processes(): Promise<Proc[]> {
  return (await $`ps -axo pid=,ppid=,command=`.quiet().text()).split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), parent: Number(m[2]), command: m[3]! }] : [];
  });
}
const webkit = (p: Proc) => p.command.includes("com.apple.WebKit.");
/** WebKit's processes belong to launchd, so the app's are the ones that were not there before it. */
const ours = (all: Proc[], pid: number, before: Set<number>) => all.filter((p) => p.pid === pid || p.parent === pid || (webkit(p) && !before.has(p.pid)));
async function footprint(pid: number): Promise<number> {
  const text = await $`footprint -p ${pid}`.quiet().nothrow().text();
  const m = /Footprint:\s+([\d.]+)\s+(KB|MB|GB)/.exec(text);
  return m ? Number(m[1]) * { KB: 1 / 1024, MB: 1, GB: 1024 }[m[2] as "KB" | "MB" | "GB"] : NaN;
}
const label = (p: Proc) => (webkit(p) ? /com\.apple\.WebKit\.(\w+)/.exec(p.command)![1]! : p.command.includes("kicad-cli") ? `KiCad ${p.command.includes(".kicad_sch") ? "schematic" : "board"}` : p.command.startsWith("/bin/sh") ? "guard" : "app");

const serve = Bun.spawn(["bun", join(import.meta.dir, "demo.ts"), "--serve"], { stdout: "pipe", stderr: "inherit" });
let failed = 0;
const say = (ok: boolean, what: string) => { if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${what}`); };
try {
  const env: Record<string, string> = {};
  let head = "";
  for await (const chunk of serve.stdout) {
    head += new TextDecoder().decode(chunk);
    if (head.includes("# project")) break;
  }
  for (const m of head.matchAll(/^export (\w+)=(.*)$/gm)) env[m[1]!] = m[2]!;
  const projects = (await (await fetch(`${env.FABCHAT_CORE}/projects`, { headers: { authorization: `Bearer ${env.FABCHAT_TOKEN}` } })).json()) as { path: string }[];
  const project = projects[0]!.path;
  const before = new Set((await processes()).filter(webkit).map((p) => p.pid));
  const started = performance.now();
  const child = Bun.spawn([app], { env: { ...process.env, ...env, FABCHAT_RETINA: "1", ...(values.measure ? { FABCHAT_MEASURE: "1" } : { FABCHAT_SHOW: "boards/pcb" }) }, stdout: "inherit", stderr: "pipe" });
  const seen = new Set<number>();
  let text = "";
  if (values.kill) {
    for (let n = 0; n < 100 && !(await processes()).some((p) => p.parent === child.pid && p.command.includes("kicad-cli")); n++) await Bun.sleep(50);
    await Bun.sleep(1500);
    for (const p of ours(await processes(), child.pid, before)) seen.add(p.pid);
    child.kill("SIGKILL");
  } else {
    for await (const chunk of child.stderr) {
      const part = new TextDecoder().decode(chunk);
      text += part;
      for (const line of part.split("\n")) {
        const at = /^measure (.*)$/.exec(line)?.[1];
        if (/^(ok|FAIL|\d+ passed)/.test(line)) console.log(line, line.includes("2D board opens") ? `(${Math.round(performance.now() - started)} ms after launch)` : "");
        else if (line && !at) console.log(`     ${line}`);
        if (!at && line !== "leaving") continue;
        const now = ours(await processes(), child.pid, before);
        for (const p of now) seen.add(p.pid);
        if (at?.includes("after the sketch")) say(!now.some((p) => label(p) === "WebContent"), "the web page's process is gone");
        if (at) console.log(`${at}: ${(await Promise.all(now.filter((p) => label(p) !== "guard").map(async (p) => `${label(p)} ${(await footprint(p.pid)).toFixed(0)}`))).join(", ")} MB`);
      }
    }
  }
  const code = await child.exited;
  if (!values.kill) say(code === 0, `the app ends with ${code}`);
  await Bun.sleep(3000);
  const left = (await processes()).filter((p) => seen.has(p.pid));
  say(seen.size > 1 && left.length === 0, `none of its ${seen.size} processes is left ${left.map((p) => p.command.slice(0, 90)).join("; ")}`);
  const saved = /saved R10 (\S+) (\S+)/.exec(text);
  if (saved) {
    const out = await mkdtemp(join(tmpdir(), "fabcheck-"));
    try {
      await $`${env.FABCHAT_KICAD} pcb export pos ${join(project, "board.kicad_pcb")} --format csv --units mm -o ${join(out, "parts.csv")}`.quiet();
      const row = (await readFile(join(out, "parts.csv"), "utf8")).split("\n").map((l) => l.split(",")).find((c) => c[0] === '"R10"')!.slice(-4, -2).map(Number);
      say(Math.abs(row[0]! - Number(saved[1])) < 0.001 && Math.abs(-row[1]! - Number(saved[2])) < 0.001, `KiCad reads R10 from the saved file at ${row}`);
      const tracks = async (file: string) => (await readFile(file, "utf8")).split("\n").filter((l) => l.trim() === "(segment").length;
      say((await tracks(join(project, "board.kicad_pcb"))) === (await tracks(original)), "the undone track is not in it");
      say(!existsSync(join(project, "~board.kicad_pro.lck")), "no lock file is left");
    } finally { await rm(out, { recursive: true, force: true }); }
  }
} finally {
  serve.kill();
  await serve.exited;
}
process.exit(failed ? 1 : 0);
