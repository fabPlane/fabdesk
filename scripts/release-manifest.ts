#!/usr/bin/env bun
/**
 * Builds `manifest.json` + `SHA256SUMS` for a set of installers.
 *
 * The manifest is the contract between fabdesk releases, the fabplane.com website script
 * (which republishes it as `desktop/latest.json`) and the desktop app's update checker.
 *
 *   bun run scripts/release-manifest.ts --dir artifacts --version 0.1.42 --tag v0.1.42 \
 *     --repo fabPlane/fabdesk --commit <sha> --out artifacts/manifest.json --sums artifacts/SHA256SUMS \
 *     [--notes-file artifacts/NOTES.md]
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import {
  ENGINE_PACK_MANIFEST_SCHEMA,
  EnginePackEntrySchema,
  EnginePackManifestSchema,
  signEnginePack,
  type EnginePackEntry,
  type EnginePackManifest,
} from "../packages/kicad/src/engine-manifest";

export type ReleasePlatform = "darwin" | "linux" | "win32";
export type ReleaseArch = "arm64" | "x64";
export type ReleaseKind = "dmg" | "zip" | "AppImage" | "deb" | "exe" | "portable";

export interface ReleaseAsset {
  filename: string;
  platform: ReleasePlatform;
  arch: ReleaseArch;
  kind: ReleaseKind;
  url: string;
  sha256: string;
  size: number;
}

export interface ReleaseManifest {
  schema: 1;
  version: string;
  tag: string;
  channel: "public";
  commit: string;
  publishedAt: string;
  releaseUrl: string;
  /** Markdown release notes (commit list since the previous tag); shown on fabplane.com/download. */
  notes?: string;
  assets: ReleaseAsset[];
}

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const value = i >= 0 ? process.argv[i + 1] : undefined;
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    console.error(`missing --${name}`);
    process.exit(2);
  }
  return value;
}

/** Classifies an electron-builder artifact name (`fabPlane-0.2.0-mac-arm64.dmg`). */
export function classify(filename: string): Pick<ReleaseAsset, "platform" | "arch" | "kind"> | null {
  const lower = filename.toLowerCase();
  const arch: ReleaseArch = /arm64|aarch64/.test(lower) ? "arm64" : "x64";
  if (lower.endsWith(".dmg")) return { platform: "darwin", arch, kind: "dmg" };
  if (lower.endsWith(".zip") && /mac|darwin/.test(lower)) return { platform: "darwin", arch, kind: "zip" };
  if (lower.endsWith(".appimage")) return { platform: "linux", arch, kind: "AppImage" };
  if (lower.endsWith(".deb")) return { platform: "linux", arch, kind: "deb" };
  if (lower.endsWith(".exe")) return { platform: "win32", arch, kind: /portable/.test(lower) ? "portable" : "exe" };
  return null;
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function buildManifest(opts: {
  dir: string;
  version: string;
  tag: string;
  repo: string;
  commit: string;
  baseUrl?: string;
  notes?: string;
}): { manifest: ReleaseManifest; sums: string } {
  const baseUrl = opts.baseUrl ?? `https://github.com/${opts.repo}/releases/download/${opts.tag}`;
  const assets: ReleaseAsset[] = [];
  const sums: string[] = [];
  for (const name of readdirSync(opts.dir).sort()) {
    const info = classify(name);
    if (!info) continue;
    const path = join(opts.dir, name);
    const sha256 = sha256File(path);
    assets.push({
      filename: name,
      ...info,
      url: `${baseUrl}/${encodeURIComponent(name)}`,
      sha256,
      size: statSync(path).size,
    });
    sums.push(`${sha256}  ${name}`);
  }
  if (assets.length === 0) throw new Error(`no installers found in ${opts.dir}`);
  return {
    manifest: {
      schema: 1,
      version: opts.version,
      tag: opts.tag,
      channel: "public",
      commit: opts.commit,
      publishedAt: new Date().toISOString(),
      releaseUrl: `https://github.com/${opts.repo}/releases/tag/${opts.tag}`,
      ...(opts.notes && opts.notes.trim() ? { notes: opts.notes.trim() } : {}),
      assets,
    },
    sums: `${sums.join("\n")}\n`,
  };
}

export interface EnginePackSpec extends Omit<EnginePackEntry, "artifact"> {
  artifact: Omit<EnginePackEntry["artifact"], "bytes" | "sha256" | "url"> & {
    /** Optional explicit URL; defaults to `${baseUrl}/${encodeURIComponent(filename)}`. */
    url?: string;
  };
}

/**
 * Builds a validated versioned EnginePackManifest + SHA256SUMS from staged pack files
 * (KiCad, libraries, routers) and their metadata specs.
 */
export function buildEnginePackManifest(opts: {
  dir: string;
  specs: EnginePackSpec[];
  baseUrl: string;
  releaseVersion?: string;
  /** Optional Ed25519 private key (PEM) to sign each pack's provenance. */
  signingKeyPem?: string;
  signingKeyId?: string;
}): { manifest: EnginePackManifest; sums: string } {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const packs: EnginePackEntry[] = [];
  const sums: string[] = [];

  for (const spec of opts.specs) {
    const filePath = join(opts.dir, spec.artifact.filename);
    const sha256 = sha256File(filePath);
    const bytes = statSync(filePath).size;
    const url = spec.artifact.url ?? `${baseUrl}/${encodeURIComponent(spec.artifact.filename)}`;
    // Normalize & validate through EnginePackEntrySchema BEFORE signing so defaults match verification.
    const entry = EnginePackEntrySchema.parse({
      ...spec,
      artifact: {
        ...spec.artifact,
        url,
        bytes,
        sha256,
      },
    });
    if (opts.signingKeyPem) {
      entry.provenance = {
        ...entry.provenance,
        signature: signEnginePack(entry, opts.signingKeyPem),
        ...(opts.signingKeyId ? { signingKeyId: opts.signingKeyId } : {}),
      };
    }
    packs.push(entry);
    sums.push(`${sha256}  ${spec.artifact.filename}`);
  }

  const manifest = EnginePackManifestSchema.parse({
    schema: ENGINE_PACK_MANIFEST_SCHEMA,
    generatedAt: new Date().toISOString(),
    ...(opts.releaseVersion ? { releaseVersion: opts.releaseVersion } : {}),
    packs,
  });
  return { manifest, sums: `${sums.join("\n")}\n` };
}

if (import.meta.main) {
  if (process.argv.includes("--engine-packs")) {
    const specs = JSON.parse(readFileSync(arg("engine-packs"), "utf8")) as EnginePackSpec[];
    const repo = arg("repo", process.env.GITHUB_REPOSITORY || "fabPlane/fabdesk");
    const tag = arg("tag");
    const baseUrl = process.argv.includes("--base-url")
      ? arg("base-url")
      : `https://github.com/${repo}/releases/download/${tag}`;
    const signingKeyPem = process.argv.includes("--signing-key")
      ? readFileSync(arg("signing-key"), "utf8")
      : process.env.FABDESK_ENGINE_SIGNING_KEY?.trim() || undefined;
    const signingKeyId = process.argv.includes("--signing-key-id")
      ? arg("signing-key-id")
      : process.env.FABDESK_ENGINE_SIGNING_KEY_ID?.trim() || undefined;
    const { manifest, sums } = buildEnginePackManifest({
      dir: arg("dir"),
      specs,
      baseUrl,
      ...(process.argv.includes("--version") ? { releaseVersion: arg("version") } : {}),
      ...(signingKeyPem ? { signingKeyPem } : {}),
      ...(signingKeyId ? { signingKeyId } : {}),
    });
    writeFileSync(arg("out"), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(arg("sums"), sums);
    console.log(`${manifest.packs.length} engine packs → ${basename(arg("out"))}, ${basename(arg("sums"))}`);
  } else {
    const { manifest, sums } = buildManifest({
      dir: arg("dir"),
      version: arg("version"),
      tag: arg("tag"),
      repo: arg("repo", process.env.GITHUB_REPOSITORY || "fabPlane/fabdesk"),
      commit: arg("commit", "unknown"),
      ...(process.argv.includes("--base-url") ? { baseUrl: arg("base-url") } : {}),
      ...(process.argv.includes("--notes-file") ? { notes: readFileSync(arg("notes-file"), "utf8") } : {}),
    });
    writeFileSync(arg("out"), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(arg("sums"), sums);
    console.log(`${manifest.assets.length} assets → ${basename(arg("out"))}, ${basename(arg("sums"))}`);
  }
}
