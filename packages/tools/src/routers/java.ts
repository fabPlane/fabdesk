import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { downloadAndVerify } from "./checksum";

// Freerouting 2.4.1 uses class-file version 69. Keep the archive and consent display in sync.
export const javaVersion = "25.0.5.1+2";
const assets: Record<string, [string, number]> = {
  x64: ["2edef9e4f81ec5ee426d023336d4cfbd7b4644e99884e7a73a6a867b70b17acf", 61751939],
  arm64: ["c6161dcfb365024fbfbcda265343d562d6f821c78dd8e7aeaeaf294893f6ff8b", 60526698],
};
const asset = process.platform === "linux" ? assets[process.arch] : undefined;
export const javaPack = asset && {
  sha256: asset[0], bytes: asset[1],
  url: `https://github.com/adoptium/temurin25-binaries/releases/download/jdk-25.0.5.1%2B2/OpenJDK25U-jre_${process.arch === "arm64" ? "aarch64" : "x64"}_linux_hotspot_25.0.5.1_2.tar.gz`,
};
export const javaDir = (home: string) => join(home, "engines", "java", javaVersion);
const override = (env: NodeJS.ProcessEnv) =>
  env.FP_PCB_JAVA?.trim() || env.FABDESK_FREEROUTING_JAVA?.trim() || env.FREEROUTING_JAVA?.trim();

export function compatibleJava(path: string, env: NodeJS.ProcessEnv) {
  const r = spawnSync(path, ["-version"], { env, encoding: "utf8", timeout: 3000, windowsHide: true });
  return r.status === 0 && Number(/version "(\d+)/.exec(r.stderr + r.stdout)?.[1]) >= 25;
}

export function freeroutingJava(home: string, env: NodeJS.ProcessEnv) {
  const configured = override(env);
  const managed = join(javaDir(home), "bin", "java");
  const candidates = configured ? [configured] : [
    ...(home && existsSync(managed) ? [managed] : []),
    ...(env.JAVA_HOME ? [join(env.JAVA_HOME, "bin", process.platform === "win32" ? "java.exe" : "java")] : []),
    Bun.which("java", { PATH: env.PATH ?? "" }),
  ];
  return candidates.find(p => p && compatibleJava(p, env)) ?? null;
}

export async function installFreeroutingJava(home: string, env: NodeJS.ProcessEnv, signal?: AbortSignal, fetchImpl?: typeof fetch) {
  if (freeroutingJava(home, env)) return;
  if (override(env)) throw Error("Configured Freerouting Java is incompatible. Fix the override to use Java 25 or newer.");
  if (!javaPack) throw Error("Install Java 25 or newer and set FP_PCB_JAVA on this platform.");
  if (env.FABDESK_OFFLINE === "1") throw Error("Cannot install Java offline.");
  const root = join(home, "engines", "java");
  await mkdir(root, { recursive: true });
  const stage = await mkdtemp(join(root, ".install-"));
  try {
    const dest = join(stage, "java.tar.gz");
    await downloadAndVerify({ ...javaPack, dest, ...(signal ? { signal } : {}), ...(fetchImpl ? { fetchImpl } : {}) });
    signal?.throwIfAborted();
    const dir = join(stage, "runtime");
    await mkdir(dir);
    const unpack = spawnSync("tar", ["-xzf", dest, "--strip-components=1", "-C", dir], { timeout: 60000 });
    if (unpack.status !== 0 || !compatibleJava(join(dir, "bin", "java"), env)) throw Error("Temurin 25 verification failed");
    signal?.throwIfAborted();
    await rename(dir, javaDir(home)).catch(error => {
      if (!freeroutingJava(home, env)) throw error;
    });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
