// Assemble the tiny public package from tested, same-revision native kits.
// Local smoke builds use a loopback server, one target and a private package.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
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
  const releaseVersion = "0.0.0-rc.g" + revision;
  await writeFile(join(stage, "package.json"), JSON.stringify({
    name: "@fabplane/mcp", version: releaseVersion, private: local,
    license: "Apache-2.0", description: "Local fabPlane MCP server for KiCad design and review",
    mcpName: "io.github.fabPlane/fabplane", bin: { "fabplane-mcp": "bootstrap.mjs" },
    engines: { node: ">=22" }, publishConfig: { access: "public", tag: "next" },
  }, null, 2));
  npm(["pack", "--silent", "--ignore-scripts", "--pack-destination", out], { cwd: stage, stdio: "inherit" });
  const render = (template, vars) =>
    Object.entries(vars).reduce((text, [k, v]) => text.replaceAll(`@${k}@`, String(v ?? "")), template);
  // A reused output directory must never retain an installer for an absent kit.
  if (assets["linux-x64"] || assets["darwin-arm64"]) {
    const shTemplate = await readFile(new URL("./install.template.sh", import.meta.url), "utf8");
    const shOut = join(out, "install.sh");
    await writeFile(shOut, render(shTemplate.replaceAll("\r\n", "\n"), {
      RELEASE_VERSION: releaseVersion,
      LINUX_X64_VERSION: assets["linux-x64"]?.version ?? "",
      LINUX_X64_URL: assets["linux-x64"]?.url ?? "",
      LINUX_X64_BYTES: assets["linux-x64"]?.bytes ?? "",
      LINUX_X64_SHA256: assets["linux-x64"]?.sha256 ?? "",
      DARWIN_ARM64_VERSION: assets["darwin-arm64"]?.version ?? "",
      DARWIN_ARM64_URL: assets["darwin-arm64"]?.url ?? "",
      DARWIN_ARM64_BYTES: assets["darwin-arm64"]?.bytes ?? "",
      DARWIN_ARM64_SHA256: assets["darwin-arm64"]?.sha256 ?? "",
    }));
    await chmod(shOut, 0o755);
  } else {
    await rm(join(out, "install.sh"), { force: true });
  }
  if (assets["windows-x64"]) {
    const ps1Template = await readFile(new URL("./install.template.ps1", import.meta.url), "utf8");
    await writeFile(join(out, "install.ps1"), render(ps1Template, {
      RELEASE_VERSION: releaseVersion,
      WIN_VERSION: assets["windows-x64"]?.version ?? "",
      WIN_URL: assets["windows-x64"]?.url ?? "",
      WIN_BYTES: assets["windows-x64"]?.bytes ?? "",
      WIN_SHA256: assets["windows-x64"]?.sha256 ?? "",
    }));
  } else {
    await rm(join(out, "install.ps1"), { force: true });
  }
} finally {
  await rm(stage, { recursive: true, force: true });
}
