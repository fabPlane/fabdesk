/**
 * Versioned platform manifest for optional engineering packs (KiCad, libraries, routers).
 *
 * Defines artifact identity, byte size, compatibility constraints, SHA-256 checksum,
 * Ed25519 signed provenance metadata, license notices, dependencies, and post-install checks.
 */
import { createPublicKey, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { release as osRelease } from "node:os";
import { z } from "zod/v4";

export const ENGINE_PACK_MANIFEST_SCHEMA = 1 as const;
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
export const DEFAULT_ENGINE_MANIFEST_URL =
  "https://downloads.fabplane.com/engines/latest/manifest.json";

const SafeFilenameSchema = z
  .string()
  .min(1)
  .refine(
    (name) => !name.includes("/") && !name.includes("\\") && name !== "." && name !== ".." && !name.includes("\0"),
    "filename must be a plain basename with no path separators or traversal",
  );

const SafeRelativePathSchema = z
  .string()
  .min(1)
  .refine((p) => {
    if (p.includes("\0") || isAbsolute(p) || /^[A-Za-z]:/.test(p)) return false;
    const rel = relative("/root", resolve("/root", p));
    return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
  }, "path must be relative and stay within the pack root");

export const EnginePackIdSchema = z.enum([
  "kicad",
  "kicad-libraries",
  "freerouting",
  "tracemaker",
  "krt",
  "atlc",
]);
export type EnginePackId = z.infer<typeof EnginePackIdSchema>;

export const EnginePlatformSchema = z.enum(["darwin", "linux", "win32", "any"]);
export type EnginePlatform = z.infer<typeof EnginePlatformSchema>;

export const EngineArchSchema = z.enum(["arm64", "x64", "any"]);
export type EngineArch = z.infer<typeof EngineArchSchema>;

export const EngineArtifactFormatSchema = z.enum(["tar.gz", "tar.bz2", "zip", "jar", "file"]);
export type EngineArtifactFormat = z.infer<typeof EngineArtifactFormatSchema>;

export const EnginePostInstallCheckSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("file_exists"),
    path: SafeRelativePathSchema,
  }),
  z.object({
    kind: z.literal("executable"),
    path: SafeRelativePathSchema,
  }),
  z.object({
    kind: z.literal("command"),
    path: SafeRelativePathSchema,
    args: z.array(z.string()).default([]),
    expectExit: z.number().int().default(0),
    expectOutputRegex: z.string().min(1).optional(),
  }),
]);
export type EnginePostInstallCheck = z.infer<typeof EnginePostInstallCheckSchema>;

export const EnginePackEntrySchema = z.object({
  id: EnginePackIdSchema,
  displayName: z.string().min(1),
  description: z.string().min(1),
  version: z.string().min(1),
  platform: EnginePlatformSchema,
  arch: EngineArchSchema,
  artifact: z.object({
    id: z.string().min(1),
    filename: SafeFilenameSchema,
    url: z.string().url(),
    bytes: z.number().int().positive(),
    sha256: z.string().regex(SHA256_HEX_RE, "sha256 must be 64 lowercase hex characters"),
    format: EngineArtifactFormatSchema,
    executable: SafeRelativePathSchema.optional(),
  }),
  compatibility: z
    .object({
      minCoreVersion: z.string().min(1).optional(),
      maxCoreVersion: z.string().min(1).optional(),
      bridgeCompatible: z.boolean().optional(),
      kicadVersion: z.string().min(1).optional(),
      minOsVersion: z.string().min(1).optional(),
      requiredCpuFeatures: z.array(z.string().min(1)).default([]),
    })
    .default({ requiredCpuFeatures: [] }),
  provenance: z.object({
    sourceRepo: z.string().min(1),
    commit: z.string().min(1).optional(),
    buildWorkflow: z.string().min(1).optional(),
    /** Base64-encoded Ed25519 signature over `canonicalArtifactSigningPayload(pack)`. */
    signature: z.string().min(1).optional(),
    signatureUrl: z.string().url().optional(),
    attestationUrl: z.string().url().optional(),
    signerIdentity: z.string().min(1).optional(),
    signingKeyId: z.string().min(1).optional(),
  }),
  license: z.object({
    spdx: z.string().min(1),
    redistributable: z.boolean(),
    noticeFile: SafeRelativePathSchema.optional(),
    sourceUrl: z.string().url(),
  }),
  dependencies: z.array(z.string().min(1)).default([]),
  postInstallChecks: z.array(EnginePostInstallCheckSchema).default([]),
});
export type EnginePackEntry = z.infer<typeof EnginePackEntrySchema>;

export const EnginePackManifestSchema = z.object({
  schema: z.literal(ENGINE_PACK_MANIFEST_SCHEMA),
  generatedAt: z.string().min(1),
  releaseVersion: z.string().min(1).optional(),
  /** Optional manifest-level Ed25519 signature over canonical packs payload. */
  signature: z.string().min(1).optional(),
  signingKeyId: z.string().min(1).optional(),
  packs: z.array(EnginePackEntrySchema).min(1),
});
export type EnginePackManifest = z.infer<typeof EnginePackManifestSchema>;

export type HostTarget = {
  platform: NodeJS.Platform | string;
  arch: string;
  osVersion?: string;
  coreVersion?: string;
  cpuFeatures?: ReadonlySet<string>;
};

export function normalizeHostArch(arch: string): EngineArch | null {
  if (arch === "x64" || arch === "x86_64" || arch === "amd64") return "x64";
  if (arch === "arm64" || arch === "aarch64") return "arm64";
  return null;
}

export function normalizeHostPlatform(platform: string): EnginePlatform | null {
  if (platform === "darwin" || platform === "macos") return "darwin";
  if (platform === "linux") return "linux";
  if (platform === "win32" || platform === "windows") return "win32";
  return null;
}

/** Detects host platform, arch, OS release, and CPU instruction flags where available. */
export function detectHostTarget(coreVersion?: string): HostTarget {
  const cpuFeatures = new Set<string>();
  if (process.platform === "linux") {
    try {
      const cpuinfo = readFileSync("/proc/cpuinfo", "utf8");
      const match = /^(?:flags|Features)\s*:\s*(.+)$/m.exec(cpuinfo);
      if (match?.[1]) {
        for (const flag of match[1].trim().split(/\s+/)) {
          if (flag) cpuFeatures.add(flag.toLowerCase());
        }
      }
    } catch {
      // /proc/cpuinfo unavailable in restricted container
    }
  }
  return {
    platform: process.platform,
    arch: process.arch,
    osVersion: osRelease(),
    ...(coreVersion ? { coreVersion } : {}),
    cpuFeatures,
  };
}

/** Compares dotted numeric versions (e.g. "0.5.1" vs "0.5.0"). Returns -1, 0, or 1. */
export function compareDottedVersion(a: string, b: string): number {
  const pa = a.replace(/^v/i, "").split(/[.-]/).map((x) => Number(x));
  const pb = b.replace(/^v/i, "").split(/[.-]/).map((x) => Number(x));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = Number.isFinite(pa[i]) ? pa[i]! : 0;
    const nb = Number.isFinite(pb[i]) ? pb[i]! : 0;
    if (na !== nb) return na < nb ? -1 : 1;
  }
  return 0;
}

/** Canonical byte payload signed by Ed25519 for an engine pack artifact + compatibility + checks. */
export function canonicalPackSigningPayload(pack: EnginePackEntry): Buffer {
  // Always normalize through the Zod schema first so omitted defaults (e.g. expectExit: 0, args: [])
  // produce identical canonical bytes before and after JSON serialization.
  const normalized = EnginePackEntrySchema.parse(pack);
  const canonical = {
    id: normalized.id,
    version: normalized.version,
    platform: normalized.platform,
    arch: normalized.arch,
    artifact: {
      id: normalized.artifact.id,
      filename: normalized.artifact.filename,
      bytes: normalized.artifact.bytes,
      sha256: normalized.artifact.sha256,
      format: normalized.artifact.format,
      ...(normalized.artifact.executable ? { executable: normalized.artifact.executable } : {}),
    },
    compatibility: normalized.compatibility,
    dependencies: normalized.dependencies,
    postInstallChecks: normalized.postInstallChecks,
  };
  return Buffer.from(JSON.stringify(canonical), "utf8");
}

/** Signs a pack entry with an Ed25519 private key (PEM) and returns base64 signature. */
export function signEnginePack(pack: EnginePackEntry, privateKeyPem: string): string {
  const sig = sign(null, canonicalPackSigningPayload(pack), privateKeyPem);
  return sig.toString("base64");
}

/** Verifies an Ed25519 base64 signature for a pack against a PEM public key. */
export function verifyEnginePackSignature(
  pack: EnginePackEntry,
  signatureBase64: string,
  publicKeyPem: string,
): boolean {
  try {
    const key = createPublicKey(publicKeyPem);
    const sigBuf = Buffer.from(signatureBase64.trim(), "base64");
    return verify(null, canonicalPackSigningPayload(pack), key, sigBuf);
  } catch {
    return false;
  }
}

export function checkPackCompatibility(
  pack: EnginePackEntry,
  host: HostTarget = detectHostTarget(),
): { compatible: boolean; reason?: string } {
  const hostPlatform = normalizeHostPlatform(host.platform);
  if (pack.platform !== "any" && pack.platform !== hostPlatform) {
    return {
      compatible: false,
      reason: `pack ${pack.id} targets platform ${pack.platform}, but host is ${host.platform}`,
    };
  }
  const hostArch = normalizeHostArch(host.arch);
  if (pack.arch !== "any" && pack.arch !== hostArch) {
    return {
      compatible: false,
      reason: `pack ${pack.id} targets CPU architecture ${pack.arch}, but host is ${host.arch} (unsupported CPU)`,
    };
  }
  const required = pack.compatibility.requiredCpuFeatures ?? [];
  if (required.length > 0) {
    if (!host.cpuFeatures || host.cpuFeatures.size === 0) {
      return {
        compatible: false,
        reason: `unsupported CPU: cannot verify required feature(s) ${required.join(", ")}`,
      };
    }
    const missing = required.filter((f) => !host.cpuFeatures!.has(f.toLowerCase()));
    if (missing.length > 0) {
      return {
        compatible: false,
        reason: `unsupported CPU: missing required feature(s) ${missing.join(", ")}`,
      };
    }
  }
  if (pack.compatibility.minCoreVersion && host.coreVersion) {
    if (compareDottedVersion(host.coreVersion, pack.compatibility.minCoreVersion) < 0) {
      return {
        compatible: false,
        reason: `pack ${pack.id} requires fabdesk-core >= ${pack.compatibility.minCoreVersion} (host is ${host.coreVersion})`,
      };
    }
  }
  if (pack.compatibility.maxCoreVersion && host.coreVersion) {
    if (compareDottedVersion(host.coreVersion, pack.compatibility.maxCoreVersion) > 0) {
      return {
        compatible: false,
        reason: `pack ${pack.id} requires fabdesk-core <= ${pack.compatibility.maxCoreVersion} (host is ${host.coreVersion})`,
      };
    }
  }
  if (pack.compatibility.minOsVersion) {
    const actualOs = host.osVersion ?? osRelease();
    if (compareDottedVersion(actualOs, pack.compatibility.minOsVersion) < 0) {
      return {
        compatible: false,
        reason: `pack ${pack.id} requires OS version >= ${pack.compatibility.minOsVersion} (host is ${actualOs})`,
      };
    }
  }
  return { compatible: true };
}

/**
 * Selects the best matching pack entry for `id` on `host`.
 * Prefers exact platform+arch matches over `"any"` fallbacks.
 */
export function selectEnginePack(
  manifest: EnginePackManifest,
  id: EnginePackId,
  host: HostTarget = detectHostTarget(),
): { pack: EnginePackEntry | null; reason?: string } {
  const candidates = manifest.packs.filter((p) => p.id === id);
  if (candidates.length === 0) {
    return { pack: null, reason: `pack "${id}" is not present in the engine manifest` };
  }
  const hostPlatform = normalizeHostPlatform(host.platform);
  const hostArch = normalizeHostArch(host.arch);
  const compatible: Array<{ pack: EnginePackEntry; score: number }> = [];
  const reasons: string[] = [];

  for (const pack of candidates) {
    const check = checkPackCompatibility(pack, host);
    if (!check.compatible) {
      if (check.reason) reasons.push(check.reason);
      continue;
    }
    if (!pack.license.redistributable) {
      reasons.push(`pack ${pack.id} (${pack.license.spdx}) is not redistributable`);
      continue;
    }
    const score =
      (pack.platform === hostPlatform ? 2 : 0) + (pack.arch === hostArch ? 1 : 0);
    compatible.push({ pack, score });
  }

  compatible.sort((a, b) => b.score - a.score);
  if (compatible[0]) return { pack: compatible[0].pack };
  return {
    pack: null,
    reason: reasons[0] ?? `no compatible ${id} pack for ${host.platform}-${host.arch}`,
  };
}

export function parseEnginePackManifest(raw: unknown): EnginePackManifest {
  return EnginePackManifestSchema.parse(raw);
}
