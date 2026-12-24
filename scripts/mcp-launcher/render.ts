import { readFileSync, writeFileSync } from "node:fs";
import type { ReleaseManifest } from "../release-manifest";

export function renderInstaller(manifest: ReleaseManifest, windows = false) {
  if (!/^[\w.-]+$/.test(manifest.tag) || manifest.tag.startsWith(".")) throw Error("Invalid tag");
  let script = readFileSync(
    new URL(windows ? "./install.template.ps1" : "./install.template.sh", import.meta.url),
    "utf8",
  ).replaceAll("@tag@", manifest.tag);
  for (const [os, platform, arch, kind] of [
    ["win", "win32", "x64", "exe"],
    ["linux", "linux", "x64", "deb"],
    ["mac", "darwin", "arm64", "zip"],
  ] as const) {
    if ((os === "win") !== windows) continue;
    const matches = manifest.assets.filter(
      (a) => a.platform === platform && a.arch === arch && a.kind === kind,
    );
    const asset = matches[0];
    if (
      matches.length !== 1 ||
      !asset ||
      !/^https:\/\/[\w./%-]+$/.test(asset.url) ||
      !/^[a-f0-9]{64}$/.test(asset.sha256)
    )
      throw Error("Invalid Desktop asset for " + os);
    script = script
      .replace("@" + os + "_url@", asset.url)
      .replace("@" + os + "_sha@", asset.sha256);
  }
  return script;
}

if (import.meta.main) {
  writeFileSync(
    process.argv[3]!,
    renderInstaller(await Bun.file(process.argv[2]!).json(), process.argv[3]!.endsWith(".ps1")),
    { mode: 0o755 },
  );
}
