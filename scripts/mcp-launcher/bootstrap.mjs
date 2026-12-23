#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rename, rm, statfs, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { host, platform } from "./targets.mjs";

async function download(asset, archive) {
  const response = await fetch(asset.url, { signal: AbortSignal.timeout(30 * 60_000) });
  if (!response.ok || !response.body) throw Error("Download failed: HTTP " + response.status);
  if (new URL(response.url).protocol !== new URL(asset.url).protocol)
    throw Error("Unexpected download redirect");
  const hash = createHash("sha256");
  let bytes = 0;
  let lastPct = -5;
  let lastLog = Date.now();
  const totalMb = (asset.bytes / (1024 * 1024)).toFixed(1);
  const logProgress = (force = false) => {
    if (asset.bytes <= 0) return;
    const pct = Math.min(100, Math.floor((bytes * 100) / asset.bytes));
    const now = Date.now();
    if (!force && pct < lastPct + 5 && now - lastLog < 2000) return;
    lastPct = pct;
    lastLog = now;
    const doneMb = (bytes / (1024 * 1024)).toFixed(1);
    console.error(`Downloading fabPlane MCP: ${pct}% (${doneMb}/${totalMb} MB)`);
  };
  await pipeline(response.body, async function* (source) {
    for await (const chunk of source) {
      bytes += chunk.length;
      if (bytes > asset.bytes) throw Error("Archive larger than expected");
      hash.update(chunk);
      logProgress();
      yield chunk;
    }
  }, createWriteStream(archive, { flags: "wx" }));
  if (bytes !== asset.bytes || hash.digest("hex") !== asset.sha256)
    throw Error("Archive checksum mismatch");
  if (lastPct < 100 && bytes > 0) logProgress(true);
}

async function install() {
  const layout = platform(host);
  const assets = JSON.parse(await readFile(new URL("./assets.json", import.meta.url), "utf8"));
  const asset = assets[host];
  if (!asset) throw Error("This candidate does not include " + host);
  const cache = join(homedir(), ".local", "share", "fabplane", "mcp");
  const root = join(cache, asset.version);
  const launcher = join(root, "launch.mjs");
  const receipt = ".archive-sha256";
  async function verify() {
    if (await readFile(join(root, receipt), "utf8") !== asset.sha256)
      throw Error("Different archive already installed at " + root);
    for (const file of ["launch.mjs", "runtime.sha256", layout.core, "engines/versions.json"])
      await access(join(root, file));
  }
  try {
    await access(root);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (process.env.FABDESK_OFFLINE === "1" || process.env.npm_config_offline === "true")
      throw Error("Offline and missing " + root + ". Run fabplane-mcp doctor online first.");
    await mkdir(cache, { recursive: true, mode: 0o700 });
    const { bavail, bsize } = await statfs(cache);
    if (bavail * bsize < asset.bytes + 2 * 1024 ** 3)
      throw Error("Insufficient free space for fabPlane MCP in " + cache);
    console.error("Installing fabPlane MCP " + asset.version + " for " + host + " in " + root);
    const stage = await mkdtemp(root + ".");
    try {
      const archive = join(stage, "download.tgz");
      await download(asset, archive);
      const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
      execFileSync(tar, ["-xzf", archive, "--strip-components=1", "-C", stage]);
      await rm(archive);
      await writeFile(join(stage, receipt), asset.sha256, { flag: "wx" });
      try {
        await rename(stage, root);
      } catch (error) {
        // A concurrent installer may have committed the same archive first.
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code)) throw error;
        await access(root);
      }
    } finally {
      await rm(stage, { recursive: true, force: true, maxRetries: 5 });
    }
  }
  await verify();
  return launcher;
}

try {
  if (Number(process.versions.node.split(".")[0]) < 22) throw Error("Node.js 22+ required");
  // Run in this process so the installed launcher owns stdio, signals and exit codes.
  await import(pathToFileURL(await install()).href);
} catch (error) {
  console.error("fabPlane MCP:", error.message, error.cause?.message ?? "");
  process.exitCode = 1;
}
