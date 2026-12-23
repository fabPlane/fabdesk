// Exercise npm resolution and the real native archive without publishing or
// allowing a fallback to a registry package on the development machine.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { host, platform } from "./targets.mjs";
import { exerciseDesign } from "./design.mjs";

const kits = resolve(process.argv[2]);
const home = await realpath(await mkdtemp(join(tmpdir(), "npm MCP ")));
const project = join(home, "my board");
const kit = (await readdir(join(kits, host))).find(f => f.endsWith(".tgz"));
const archive = join(kits, host, kit);
let mode = "corrupt";
let requests = 0;
let tarball, metadata;
const server = createServer((req, res) => {
  if (decodeURIComponent(req.url) === "/@fabplane/mcp") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(metadata));
  } else if (req.url === "/launcher.tgz") {
    res.end(tarball);
  } else if (req.url === "/" + kit) {
    requests++;
    if (mode === "corrupt") res.end("corrupt");
    else if (mode === "interrupt") {
      res.writeHead(200, { "Content-Length": 1000 });
      res.write("partial", () => res.destroy());
    } else createReadStream(archive).pipe(res);
  } else res.writeHead(404).end();
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
try {
  const registry = "http://127.0.0.1:" + server.address().port;
  const out = join(home, "packed");
  execFileSync(process.execPath, ["scripts/mcp-launcher/pack-npm.mjs", kits, registry, out]);
  const file = (await readdir(out))[0];
  tarball = await readFile(join(out, file));
  assert(tarball.length < 64 * 1024);
  const version = file.slice("fabplane-mcp-".length, -4);
  const name = "@fabplane/mcp";
  const dist = { tarball: registry + "/launcher.tgz",
    integrity: "sha512-" + createHash("sha512").update(tarball).digest("base64") };
  metadata = { name, "dist-tags": { next: version }, versions: {
    [version]: { name, version, bin: { "fabplane-mcp": "bootstrap.mjs" }, dist },
  }};
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, FABDESK_HOME: join(home, "data"),
    FABDESK_PROJECTS_DIR: join(home, "projects"), FABDESK_TELEMETRY_ENABLED: "false",
    npm_config_registry: registry, npm_config_cache: join(home, "cache"),
    npm_config_update_notifier: "false", npm_config_audit: "false", FABDESK_OFFLINE: "0",
  };
  const windows = process.platform === "win32";
  const npx = (...args) => promisify(execFile)(windows ? process.execPath : "npx", [
    ...(windows ? [join(dirname(process.execPath), "node_modules/npm/bin/npx-cli.js")] : []),
    "-y", name + "@next", ...args,
  ], { cwd: home, env, timeout: 300_000 });
  const cache = join(home, ".local/share/fabplane/mcp");
  const root = join(cache, kit.slice("fabplane-mcp-".length, -4));
  env.FABDESK_OFFLINE = "1";
  await assert.rejects(npx("doctor"), /Offline and missing/);
  assert.equal(requests, 0);
  env.FABDESK_OFFLINE = "0";
  await assert.rejects(npx("doctor"), /checksum mismatch/);
  mode = "interrupt";
  await assert.rejects(npx("doctor"), /terminated|fetch failed|socket/);
  assert.deepEqual(await readdir(cache), []);
  mode = "ok";
  const doctor = await npx("doctor");
  assert(doctor.stdout.includes(join(root, "engines", platform(host).cli)), doctor.stdout);
  assert.equal(requests, 3);
  env.FABDESK_OFFLINE = "1";
  await npx("init", project);
  const config = JSON.parse(await readFile(join(project, ".mcp.json"), "utf8"));
  assert(!config.mcpServers.fabplane.args.includes("--standalone"));
  assert(!(await readFile(join(project, ".codex/config.toml"), "utf8")).includes("--standalone"));
  assert.equal(config.mcpServers.fabplane.args[0], join(root, "launch.mjs"));
  const status = JSON.parse((await npx("call", project, "fabplane_status")).stdout);
  assert.equal(status.access, "edit");
  assert.equal(requests, 3);
  const receipt = join(root, ".archive-sha256");
  const digest = await readFile(receipt);
  await writeFile(receipt, "different");
  await assert.rejects(npx("doctor"), /Different archive/);
  await writeFile(receipt, digest);
  // A project must outlive the temporary npx installation.
  await rm(env.npm_config_cache, { recursive: true, force: true, maxRetries: 5 });
  const empty = join(home, "empty board");
  await mkdir(empty);
  const entry = config.mcpServers.fabplane;
  entry.args[entry.args.length - 1] = empty;
  const cli = join(root, "engines", platform(host).cli);
  await exerciseDesign({ runtime: "standalone", config, cwd: home, env, cli, project: empty,
    setup: { name: "project_create", args: {} } });
  const source = join(home, "ordinary KiCad");
  const destination = join(home, "editable copy");
  await mkdir(source);
  const originals = new Map();
  for (const ext of ["pcb", "sch", "pro"]) {
    const data = await readFile(join(project, "board.kicad_" + ext));
    const path = join(source, "indicator.kicad_" + ext);
    originals.set(path, data);
    await writeFile(path, data);
  }
  entry.args[entry.args.length - 1] = source;
  entry.args.push("--approve-import-copy", destination);
  await exerciseDesign({ runtime: "standalone", config, cwd: home, env, cli, project: destination,
    setup: { name: "project_import_copy", args: {} } });
  assert.equal((await readdir(source)).length, originals.size);
  for (const [path, data] of originals) assert.deepEqual(await readFile(path), data);
  console.log({ host, version, launcherBytes: tarball.length, requests });
} finally {
  server.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
}
