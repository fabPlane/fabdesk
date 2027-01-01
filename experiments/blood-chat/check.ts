/**
 * Uses the built app on a throwaway project, in its real window and with a real core and KiCad.
 *   bun experiments/blood-chat/check.ts --app <built fabchat.appcheck.main>             drives it, then reads the files it saved
 *   bun experiments/blood-chat/check.ts --app <built fabchat.appcheck.main> --measure   memory at each screen
 *   bun experiments/blood-chat/check.ts --app <built fabchat.appcheck.main> --solid     only the 3D board: pictures a second and memory; with --web in the web view
 *   bun experiments/blood-chat/check.ts --app <built fabchat> --kill                    what is left after the app is killed
 */
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { $ } from "bun";

const { values } = parseArgs({ options: { app: { type: "string" }, measure: { type: "boolean" }, solid: { type: "boolean" }, web: { type: "boolean" }, board: { type: "string" }, detail: { type: "string" }, kill: { type: "boolean" } } });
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
/** Turns the page's own 3D board as `spin` in `app_check.blood` does, one step for each frame, and reports through the page's messages.
 *  macOS gives a page behind a locked screen no frames. It then draws as fast as it can, which tells what a frame costs and not how it looks. */
const TURN = `(async (what) => {
  const say = (message) => webkit.messageHandlers.fab.postMessage(JSON.stringify({ type: "error", message }));
  if (window.__seen === undefined) {
    const own = window.requestAnimationFrame.bind(window);
    window.__seen = await Promise.race([new Promise((done) => own(() => done(true))), new Promise((done) => setTimeout(() => done(false), 1500))]);
    if (!window.__seen) {
      let waiting = []; const line = new MessageChannel();
      line.port1.onmessage = () => { const now = waiting; waiting = []; for (const f of now) f && f(performance.now()); };
      window.requestAnimationFrame = (f) => { const n = waiting.push(f); line.port2.postMessage(0); return n; };
    }
  }
  const frame = () => new Promise((done) => requestAnimationFrame(done));
  let c; while (!(c = document.querySelector('canvas[aria-label^="3D model"]'))) await new Promise((done) => setTimeout(done, 20));
  if (what === "first") { await frame(); await frame(); return say("first"); }
  // Waits for the graphics card too. Without the display nothing else would hold the loop back.
  const gl = window.__seen ? null : c.getContext("webgl2"), dot = new Uint8Array(4);
  c.setPointerCapture = c.releasePointerCapture = () => {};
  const at = c.getBoundingClientRect(), send = (type, x, y) => c.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, pointerType: "mouse", button: type === "pointermove" ? -1 : 0, buttons: type === "pointerup" ? 0 : 1, clientX: at.x + at.width / 2 + x, clientY: at.y + at.height / 2 + y, pageX: x, pageY: y }));
  send("pointerdown", 0, 0);
  const n = Number(what), times = []; let last = performance.now();
  for (let i = 1; i <= n; i++) { send("pointermove", Math.sin(i * .05) * 250, Math.cos(i * .05) * 62); await frame(); if (gl) gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, dot); const now = performance.now(); times.push(now - last); last = now; }
  send("pointerup", 0, 0);
  const total = times.reduce((a, b) => a + b, 0); times.sort((a, b) => a - b);
  say("turned " + what + ": median " + times[n >> 1].toFixed(1) + " / p95 " + times[Math.floor(n * .95)].toFixed(1) + " / worst " + times[n - 1].toFixed(1) + " ms, " + (n * 1000 / total).toFixed(0) + " a second" + (window.__seen ? "" : ", screen locked") + "; " + c.width + " x " + c.height);
})`;
const label = (p: Proc) => (webkit(p) ? /com\.apple\.WebKit\.(\w+)/.exec(p.command)![1]! : p.command.includes("kicad-cli") ? `KiCad ${p.command.includes(".kicad_sch") ? "schematic" : "board"}` : p.command.startsWith("/bin/sh") ? "guard" : "app");

const serve = Bun.spawn(["bun", join(import.meta.dir, "demo.ts"), "--serve", ...(values.board ? ["--board", values.board] : [])], { stdout: "pipe", stderr: "inherit" });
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
  const cli = env.FABCHAT_KICAD!;
  // Without its own engine the app shows the boards in the web view. The core keeps its KiCad, which makes the 3D model.
  if (values.web) delete env.FABCHAT_KICAD;
  const projects = (await (await fetch(`${env.FABCHAT_CORE}/projects`, { headers: { authorization: `Bearer ${env.FABCHAT_TOKEN}` } })).json()) as { path: string }[];
  const project = projects[0]!.path;
  const before = new Set((await processes()).filter(webkit).map((p) => p.pid));
  const started = performance.now();
  const child = Bun.spawn([app], { env: { ...process.env, ...env, FABCHAT_RETINA: "1", ...(values.solid ? { FABCHAT_MEASURE: "3d", FABCHAT_TURN_JS: TURN } : values.measure ? { FABCHAT_MEASURE: "1" } : { FABCHAT_SHOW: values.kill ? "boards/3d" : "boards/pcb" }) }, stdout: "inherit", stderr: "pipe" });
  const seen = new Set<number>();
  let text = "";
  if (values.kill) {
    // In the middle of making the 3D model, when the most is running.
    const making = async () => (await processes()).some((p) => p.parent === child.pid && p.command.includes("pcb export glb"));
    for (let n = 0; n < 400 && !(await making()); n++) await Bun.sleep(50);
    await Bun.sleep(1000);
    say(await making(), "KiCad is making the 3D model");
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
        if (at && values.detail) await Promise.all(now.filter((p) => label(p) !== "guard").map((p) => $`vmmap -summary ${p.pid} > ${join(values.detail!, `${at} ${label(p)}.txt`.replaceAll(" ", "-"))}`.quiet().nothrow()));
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
      await $`${cli} pcb export pos ${join(project, "board.kicad_pcb")} --format csv --units mm -o ${join(out, "parts.csv")}`.quiet();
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
