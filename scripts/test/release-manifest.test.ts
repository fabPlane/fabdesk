import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnginePackManifest, verifyEnginePackSignature } from "../../packages/kicad/src/engine-manifest";
import { buildEnginePackManifest, buildManifest, classify } from "../release-manifest";

describe("classify", () => {
  test("maps electron-builder artifact names", () => {
    expect(classify("fabPlane-0.2.0-mac-arm64.dmg")).toEqual({ platform: "darwin", arch: "arm64", kind: "dmg" });
    expect(classify("fabPlane-0.2.0-mac-x64.zip")).toEqual({ platform: "darwin", arch: "x64", kind: "zip" });
    expect(classify("fabPlane-0.2.0-linux-x64.AppImage")).toEqual({ platform: "linux", arch: "x64", kind: "AppImage" });
    expect(classify("fabPlane-0.2.0-linux-x64.deb")).toEqual({ platform: "linux", arch: "x64", kind: "deb" });
    expect(classify("fabPlane-0.2.0-win-x64.exe")).toEqual({ platform: "win32", arch: "x64", kind: "exe" });
    expect(classify("Fabdesk-0.1.42-win-x64-portable.exe")).toEqual({ platform: "win32", arch: "x64", kind: "portable" });
    expect(classify("SHA256SUMS")).toBeNull();
  });
});

describe("buildManifest", () => {
  test("hashes every installer and writes sums", () => {
    const dir = mkdtempSync(join(tmpdir(), "fabdesk-rel-"));
    writeFileSync(join(dir, "fabPlane-0.1.1-mac-arm64.dmg"), "hello");
    writeFileSync(join(dir, "fabPlane-0.1.1-win-x64.exe"), "world");
    writeFileSync(join(dir, "notes.txt"), "ignored");
    const { manifest, sums } = buildManifest({ dir, version: "0.1.1", tag: "v0.1.1", repo: "TensorFleet/fabdesk", commit: "abc" });
    expect(manifest.assets).toHaveLength(2);
    expect(manifest.assets[0]?.sha256).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
    expect(manifest.assets[0]?.url).toBe("https://github.com/TensorFleet/fabdesk/releases/download/v0.1.1/fabPlane-0.1.1-mac-arm64.dmg");
    expect(sums.split("\n").filter(Boolean)).toHaveLength(2);
    expect(manifest.notes).toBeUndefined();
  });
  test("carries trimmed release notes when given", () => {
    const dir = mkdtempSync(join(tmpdir(), "fabdesk-rel-"));
    writeFileSync(join(dir, "fabPlane-0.1.1-mac-arm64.dmg"), "hello");
    const { manifest } = buildManifest({ dir, version: "0.1.1", tag: "v0.1.1", repo: "TensorFleet/fabdesk", commit: "abc", notes: "- Fix a thing\n- Add another\n" });
    expect(manifest.notes).toBe("- Fix a thing\n- Add another");
  });
});

describe("buildEnginePackManifest", () => {
  test("builds a validated versioned manifest for separate KiCad, library, and router packs", () => {
    const dir = mkdtempSync(join(tmpdir(), "fabdesk-eng-rel-"));
    writeFileSync(join(dir, "fabplane-kicad-10.99.0-linux-x64.tar.gz"), "kicad-bytes");
    writeFileSync(join(dir, "kicad-libraries-10.0.0.tar.gz"), "lib-bytes");
    const { manifest, sums } = buildEnginePackManifest({
      dir,
      baseUrl: "https://downloads.fabplane.com/engines/v0.5.0",
      releaseVersion: "0.5.0",
      specs: [
        {
          id: "kicad",
          displayName: "fabPlane KiCad",
          description: "Compatible KiCad 10.99 pack",
          version: "10.99.0",
          platform: "linux",
          arch: "x64",
          artifact: {
            id: "fabplane-kicad-10.99.0-linux-x64",
            filename: "fabplane-kicad-10.99.0-linux-x64.tar.gz",
            format: "tar.gz",
            executable: "bin/kicad-cli",
          },
          compatibility: { bridgeCompatible: true, kicadVersion: "10.99.0", requiredCpuFeatures: [] },
          provenance: { sourceRepo: "fabPlane/fabdesk", commit: "abc1234" },
          license: { spdx: "GPL-3.0-or-later", redistributable: true, sourceUrl: "https://github.com/fabPlane/kicad" },
          dependencies: [],
          postInstallChecks: [{ kind: "executable", path: "bin/kicad-cli" }],
        },
        {
          id: "kicad-libraries",
          displayName: "KiCad Standard Libraries",
          description: "Footprint and symbol libraries",
          version: "10.0.0",
          platform: "any",
          arch: "any",
          artifact: {
            id: "kicad-libraries-10.0.0",
            filename: "kicad-libraries-10.0.0.tar.gz",
            format: "tar.gz",
          },
          compatibility: { requiredCpuFeatures: [] },
          provenance: { sourceRepo: "kicad/kicad-footprints" },
          license: { spdx: "CC-BY-SA-4.0", redistributable: true, sourceUrl: "https://gitlab.com/kicad/libraries" },
          dependencies: ["kicad"],
          postInstallChecks: [],
        },
      ],
    });
    expect(manifest.schema).toBe(1);
    expect(manifest.packs).toHaveLength(2);
    expect(manifest.packs[0]?.artifact.url).toBe(
      "https://downloads.fabplane.com/engines/v0.5.0/fabplane-kicad-10.99.0-linux-x64.tar.gz",
    );
    expect(manifest.packs[1]?.dependencies).toEqual(["kicad"]);
    expect(sums.split("\n").filter(Boolean)).toHaveLength(2);
  });

  test("P0: signed manifest with omitted postInstallChecks defaults verifies after JSON round-trip and authenticates compatibility/dependencies", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const dir = mkdtempSync(join(tmpdir(), "fabdesk-eng-sign-rt-"));
    writeFileSync(join(dir, "kicad-cli"), "#!/bin/bash\necho 10.99.0\n");
    const { manifest } = buildEnginePackManifest({
      dir,
      baseUrl: "https://downloads.fabplane.com/engines/v0.5.0",
      releaseVersion: "0.5.0",
      signingKeyPem: privateKey,
      signingKeyId: "release-2026",
      specs: [
        {
          id: "kicad",
          displayName: "fabPlane KiCad",
          description: "Compatible KiCad 10.99 pack",
          version: "10.99.0",
          platform: "linux",
          arch: "x64",
          artifact: {
            id: "kicad-10.99.0-linux-x64",
            filename: "kicad-cli",
            format: "file",
            executable: "kicad-cli",
          },
          compatibility: { bridgeCompatible: true, minCoreVersion: "0.5.0", requiredCpuFeatures: [] },
          provenance: { sourceRepo: "fabPlane/fabdesk", commit: "abc1234" },
          license: { spdx: "GPL-3.0-or-later", redistributable: true, sourceUrl: "https://github.com/fabPlane/kicad" },
          dependencies: ["libfoo"],
          // Intentionally omit `expectExit` and `args` defaults to prove normalization happens before signing!
          postInstallChecks: [{ kind: "command", path: "kicad-cli" } as any],
        },
      ],
    });
    const roundTripped = parseEnginePackManifest(JSON.parse(JSON.stringify(manifest)));
    const pack = roundTripped.packs[0]!;
    expect(pack.provenance.signature).toBeTruthy();
    expect(pack.provenance.signingKeyId).toBe("release-2026");
    expect(verifyEnginePackSignature(pack, pack.provenance.signature!, publicKey)).toBe(true);

    // Tampering with compatibility or dependencies invalidates the signature
    const tamperedDep = { ...pack, dependencies: ["evil-dep"] };
    expect(verifyEnginePackSignature(tamperedDep, pack.provenance.signature!, publicKey)).toBe(false);
    const tamperedCompat = { ...pack, compatibility: { ...pack.compatibility, minCoreVersion: "0.1.0" } };
    expect(verifyEnginePackSignature(tamperedCompat, pack.provenance.signature!, publicKey)).toBe(false);
  });
});
