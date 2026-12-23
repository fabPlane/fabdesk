// Small native-shaped fixtures keep upgrade and first-launch races cheap.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { host, platform } from "./targets.mjs";

const home = await mkdtemp(join(tmpdir(), "MCP upgrades "));
const env = { ...process.env, HOME: home, USERPROFILE: home, FABDESK_OFFLINE: "0", npm_config_offline: "false" };
const cache = join(home, ".local/share/fabplane/mcp");
const archives = new Map();
const server = createServer((req, res) => res.end(archives.get(req.url)));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
try {
  const pkg = join(home, "package");
  await mkdir(join(pkg, "engines"), { recursive: true });
  for (const file of ["engines/versions.json", "runtime.sha256", platform(host).core])
    await writeFile(join(pkg, file), "");
  async function build(version) {
    const dir = join(home, version);
    await mkdir(dir);
    for (const file of ["bootstrap.mjs", "targets.mjs"])
      await copyFile(new URL(file, import.meta.url), join(dir, file));
    await writeFile(join(pkg, "launch.mjs"), 'console.log(' + JSON.stringify(version) + ')');
    const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
    execFileSync(tar, ["-czf", "kit.tgz", "package"], { cwd: home });
    const data = await readFile(join(home, "kit.tgz"));
    archives.set("/" + version, data);
    const url = "http://127.0.0.1:" + server.address().port + "/" + version;
    const sha256 = createHash("sha256").update(data).digest("hex");
    await writeFile(join(dir, "assets.json"), JSON.stringify({ [host]: { version, url, sha256, bytes: data.length } }));
    return async () => (await promisify(execFile)(process.execPath, [join(dir, "bootstrap.mjs")], { env })).stdout.trim();
  }
  const old = await build("old");
  const next = await build("next");
  assert.deepEqual(await Promise.all([old(), old()]), ["old", "old"]);
  const data = archives.get("/next");
  archives.set("/next", Buffer.alloc(data.length));
  await assert.rejects(next(), /checksum mismatch/);
  assert.deepEqual(await readdir(cache), ["old"]);
  assert.equal(await old(), "old");
  archives.set("/next", data);
  assert.equal(await next(), "next");
  env.FABDESK_OFFLINE = "1";
  assert.deepEqual(await Promise.all([old(), next()]), ["old", "next"]);
  console.log("Concurrent install, failed upgrade, offline rollback passed");
} finally {
  server.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
}
