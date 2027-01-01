/**
 * Runs the Blood prototype against a real core in a throwaway profile, never the user's own.
 *   bun experiments/blood-chat/demo.ts --board <KiCad project folder> --app <built fabchat> [--kicad <kicad-cli>]
 * The board and schematic editors change the copy of the project in that profile. `--kicad ""` leaves them out.
 * `--serve` starts only the core and the page, and prints what the app needs. Ctrl-C or closing the
 * window stops everything and deletes the profile.
 */
import { Database } from "bun:sqlite";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { componentModelEnvironment } from "../../packages/kicad/src/cli";

const { values } = parseArgs({ options: { board: { type: "string" }, app: { type: "string" }, serve: { type: "boolean" }, kicad: { type: "string", default: "/Applications/fabPlane.app/Contents/Resources/pcb/kicad/kicad-cli" } } });
const here = import.meta.dir;
const repo = resolve(here, "../..");
const board = resolve(values.board ?? join(repo, "vendor/fab_pcb/e2e/fixtures/pic_programmer"));
if (!values.app && !values.serve) throw new Error("Pass --app <built fabchat>, or --serve");

const root = await realpath(await mkdtemp(join(tmpdir(), "fabchat-")));
const home = join(root, "home");
const projects = join(root, "projects");
const pageDir = join(root, "page");
const source = join(root, "source", basename(board));
let core: Bun.Subprocess | undefined;
let app: Bun.Subprocess | undefined;
let bridge: Bun.Subprocess | undefined;
let page: Bun.Server<undefined> | undefined;

let stopping: Promise<never> | undefined;
const stop = (code: number) => (stopping ??= cleanUp(code));
async function cleanUp(code: number): Promise<never> {
  // The app stops its own KiCad engines, also when it is killed.
  app?.kill();
  await app?.exited;
  core?.kill();
  bridge?.kill();
  await Promise.all([core?.exited, bridge?.exited]);
  page?.stop(true);
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  process.exit(code);
}
process.on("SIGINT", () => void stop(130));
process.on("SIGTERM", () => void stop(143));

async function run(): Promise<number> {
  await mkdir(home, { recursive: true });
  await writeFile(join(home, ".fabdesk-dev"), ""); // The core only allows local sign-in for a marked profile.
  await cp(board, source, { recursive: true });
  await writeFile(join(source, "NOTES.md"), "# Notes\n\nBring-up plan for this board.\n\n- [x] Check the **supply** rails\n- [ ] Program `U1`\n\n| Rail | Expected |\n|---|---|\n| VCC | 5.0 V |\n| VPP | 13 V |\n");

  const build = Bun.spawn(["bunx", "vite", "build", "-c", join(here, "web/vite.config.ts"), "--logLevel", "error"], { cwd: repo, env: { ...process.env, FAB_EMBED_OUT: pageDir }, stdout: "inherit", stderr: "inherit" });
  page = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname);
      const file = Bun.file(join(pageDir, path === "/" ? "index.html" : path));
      return (await file.exists()) ? new Response(file) : new Response("Not found", { status: 404 });
    },
  });

  const freePort = async () => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    await probe.stop(true);
    return port;
  };
  const port = await freePort();
  // The core runs the design checks through this bridge. Without its own it would ask the installed app's.
  const bridgePort = await freePort();
  const bundle = "/Applications/fabPlane.app/Contents/Resources/pcb";
  const tools = values.kicad ? { KICAD_CLI: resolve(values.kicad), KICAD10_FOOTPRINT_DIR: join(bundle, "libraries/footprints"), KICAD_SYMBOL_DIR: join(bundle, "libraries/symbols") } : {};
  const bridgeLog = Bun.file(join(root, "bridge.log"));
  bridge = Bun.spawn(["bun", "src/main.ts"], { cwd: join(repo, "vendor/fab_pcb/packages/bridge"), stdout: bridgeLog, stderr: bridgeLog, env: { ...process.env, ...tools, HOST: "127.0.0.1", PORT: String(bridgePort), WORKSPACE_ROOT: root } });
  const token = crypto.randomUUID();
  const base = `http://127.0.0.1:${port}`;
  core = Bun.spawn(["bun", "run", "apps/core/src/main.ts", "serve", "--port", String(port), "--local-auth"], {
    cwd: repo, stdout: Bun.file(join(root, "core.log")), stderr: Bun.file(join(root, "core.log")),
    env: { ...process.env, ...tools, FABDESK_FP_PCB_BRIDGE_URL: `http://127.0.0.1:${bridgePort}`, FABDESK_HOME: home, FABDESK_PROJECTS_DIR: projects, FABDESK_TOKEN: token, FABDESK_AUTH_MODE: "local", FABDESK_CHANNEL: "internal", FABDESK_TAILSCALE_CLI: "off" },
  });
  const call = async (path: string, method = "GET", body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  if ((await build.exited) !== 0) throw new Error("The page did not build");
  for (let tries = 0; ; tries++) {
    try { await call("/health"); break; } catch (error) {
      if (tries > 100 || core.exitCode !== null) throw new Error(`The core did not start: ${await Bun.file(join(root, "core.log")).text()}`, { cause: error });
      await Bun.sleep(100);
    }
  }
  await call("/settings", "PATCH", { errorReporting: false, productAnalytics: false });
  const { project: { id } } = (await call("/projects/import-folder", "POST", { path: source, name: basename(board).replaceAll("_", " ") })) as { project: { id: string } };
  const thread = (await call("/threads", "POST", { agentId: "claude", projectId: id, title: "Fix the DRC errors" })) as { id: string };
  // Written straight to the profile's database, because sending a message would start a real agent.
  const db = new Database(join(home, "fabdesk.db"));
  const messages = (await Bun.file(join(here, "fixtures/thread.json")).json()) as { id: string; role: string; contentMd: string; parts: { type: string }[] }[];
  // The fixture also holds an unknown part, which this core would refuse to read back.
  for (const m of messages) m.parts = m.parts.filter((part) => part.type !== "hologram");
  messages.forEach((m, i) => db.run("INSERT INTO messages (id, thread_id, role, content_md, parts_json, created_at) VALUES (?, ?, ?, ?, ?, ?)", [m.id, thread.id, m.role, m.contentMd, JSON.stringify(m.parts), new Date(Date.now() + i).toISOString()]));
  db.close();

  const env = { FABCHAT_CORE: base, FABCHAT_TOKEN: token, FABCHAT_PAGE: `http://127.0.0.1:${page.port}/`, FABCHAT_LOGO: join(repo, "packages/ui/src/assets/fabplane-icon.png"), ...(values.kicad ? { FABCHAT_KICAD: resolve(values.kicad) } : {}) };
  // KiCad finds the 3D parts through its environment, which the engine gets from the app.
  const models = values.kicad ? componentModelEnvironment(process.env, resolve(values.kicad)) : process.env;
  if (!values.app) {
    for (const [k, v] of Object.entries(models)) if (/^KICAD\d+_3DMODEL_DIR$/.test(k) && v) Object.assign(env, { [k]: v });
    console.log(Object.entries(env).map(([k, v]) => `export ${k}=${v}`).join("\n") + `\n# project ${id}`);
    return core.exited;
  }
  app = Bun.spawn([resolve(values.app)], { env: { ...models, ...env }, stdout: "inherit", stderr: "inherit" });
  return app.exited;
}
await stop(await run().catch((error) => { console.error(error); return 1; }));
