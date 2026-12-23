// Assemble the tiny public package from tested, same-revision native kits.
// Local smoke builds use a loopback server, one target and a private package.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { npm } from "./npm.mjs";
import { host, supportedTargets } from "./targets.mjs";

const [kits, base, destination] = process.argv.slice(2);
if (!destination) throw Error("Usage: pack-npm.mjs <kits-directory> <asset-base-url> <output-directory>");
const url = new URL(base);
const local = url.protocol === "http:" && url.hostname === "127.0.0.1";
if ((!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash)
  throw Error("Use a public HTTPS directory URL");
if (!url.pathname.endsWith("/")) url.pathname += "/";
const assets = {};
let revision;
// The automated workflow has no Windows runner. Manual three-platform
// releases still require a tested Windows kit from the same revision.
const targets = process.argv[5] === "--ci-kits" ? ["linux-x64", "darwin-arm64"] : supportedTargets;
for (const target of local ? [host] : targets) {
  const dir = join(kits, target);
  const files = (await readdir(dir)).filter(f => f.endsWith(".tgz"));
  const match = /^fabplane-mcp-(0\.0\.0-rc\.([0-9a-f]{12})(?:\.([\w-]+))?)\.tgz$/.exec(files[0]);
  if (files.length !== 1 || !match || (match[3] ?? "linux-x64") !== target ||
      (revision && revision !== match[2])) throw Error("Expected one matching full kit per target: " + dir);
  revision = match[2];
  const path = join(dir, files[0]);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  const asset = assets[target] = {
    version: match[1], url: new URL(files[0], url).href,
    bytes: (await stat(path)).size, sha256: hash.digest("hex"),
  };
  if (!local) {
    // Avoid publishing a launcher pointing at private or stale assets.
    const response = await fetch(asset.url, { signal: AbortSignal.timeout(30 * 60_000) });
    if (!response.ok || !response.url.startsWith("https:")) throw Error("Unavailable: " + asset.url);
    const remote = createHash("sha256");
    for await (const chunk of response.body) remote.update(chunk);
    if (remote.digest("hex") !== asset.sha256) throw Error("Release checksum mismatch: " + target);
  }
}
const out = resolve(destination);
await mkdir(out, { recursive: true });
const stage = await mkdtemp(join(tmpdir(), "fabplane-launcher-"));
try {
  for (const file of ["bootstrap.mjs", "targets.mjs", "npm-README.md"])
    await copyFile(new URL(file, import.meta.url), join(stage, file.replace("npm-", "")));
  await copyFile("LICENSE", join(stage, "LICENSE"));
  await chmod(join(stage, "bootstrap.mjs"), 0o755);
  await writeFile(join(stage, "assets.json"), JSON.stringify(assets, null, 2));
  await writeFile(join(stage, "package.json"), JSON.stringify({
    name: "@fabplane/mcp", version: "0.0.0-rc.g" + revision, private: local,
    license: "Apache-2.0", description: "Local fabPlane MCP server for KiCad design and review",
    mcpName: "io.github.fabPlane/fabplane", bin: { "fabplane-mcp": "bootstrap.mjs" },
    engines: { node: ">=22" }, publishConfig: { access: "public", tag: "next" },
  }, null, 2));
  npm(["pack", "--silent", "--ignore-scripts", "--pack-destination", out], { cwd: stage, stdio: "inherit" });
} finally {
  await rm(stage, { recursive: true, force: true });
}
