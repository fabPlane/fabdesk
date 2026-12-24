import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classify, sha256File, type ReleaseManifest } from "../release-manifest";

const targets = [
  ["win", "win32", "x64", "exe", "bun-windows-x64"],
  ["linux", "linux", "x64", "deb", "bun-linux-x64"],
  ["mac", "darwin", "arm64", "zip", "bun-darwin-arm64"],
] as const;

type Asset = Pick<
  ReleaseManifest["assets"][number],
  "platform" | "arch" | "kind" | "url" | "sha256"
>;

export function renderInstaller(manifest: ReleaseManifest, windows = false) {
  return render(manifest.tag, manifest.assets, windows);
}

function render(tag: string, assets: Asset[], windows: boolean, localTarget?: string) {
  if (!/^[\w.-]+$/.test(tag) || tag.startsWith(".")) throw Error("Invalid tag");
  let script = readFileSync(
    new URL(windows ? "./install.template.ps1" : "./install.template.sh", import.meta.url),
    "utf8",
  ).replaceAll("@tag@", tag);
  for (const [os, platform, arch, kind, target] of targets) {
    if ((os === "win") !== windows) continue;
    const matches = assets.filter(
      (a) => a.platform === platform && a.arch === arch && a.kind === kind,
    );
    const asset = matches[0];
    const enabled = !localTarget || target === localTarget;
    const validSource = localTarget ? /^[\w-][\w.-]*$/ : /^https:\/\/[\w./%-]+$/;
    if (
      enabled &&
      (matches.length !== 1 ||
        !asset ||
        !validSource.test(asset.url) ||
        !/^[a-f0-9]{64}$/.test(asset.sha256))
    )
      throw Error("Invalid Desktop asset for " + os);
    script = script
      .replace("@" + os + "_url@", enabled ? asset!.url : "")
      .replace("@" + os + "_sha@", enabled ? asset!.sha256 : "");
  }
  return script;
}

// Branch builds have one verified platform per artifact and no public download URL.
export function writeLocalInstaller(dir: string, target: string, tag: string) {
  const spec = targets.find((entry) => entry[4] === target);
  if (!spec) throw Error("Unknown installer target");
  const sums = join(dir, `SHA256SUMS-${target}.txt`);
  const assets: Asset[] = [];
  for (const line of readFileSync(sums, "utf8").split(/\r?\n/)) {
    if (!line) continue;
    const match = /^([a-f0-9]{64})  ([\w-][\w.-]*)$/.exec(line);
    if (!match) throw Error("Invalid installer checksum entry");
    const url = match[2]!;
    const info = classify(url);
    if (info) assets.push({ ...info, url, sha256: match[1]! });
  }
  const windows = spec[0] === "win";
  const name = windows ? "install.ps1" : "install.sh";
  const path = join(dir, name);
  writeFileSync(path, render(tag, assets, windows, target), { mode: 0o755 });
  appendFileSync(sums, `${sha256File(path)}  ${name}\n`);
}

if (import.meta.main) {
  if (process.argv[2] === "--local") {
    writeLocalInstaller(process.argv[3]!, process.argv[4]!, process.argv[5]!);
  } else {
    writeFileSync(
      process.argv[3]!,
      renderInstaller(await Bun.file(process.argv[2]!).json(), process.argv[3]!.endsWith(".ps1")),
      { mode: 0o755 },
    );
  }
}
