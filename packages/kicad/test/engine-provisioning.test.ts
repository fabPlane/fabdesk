import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveKicadCliDetailed,
  findKicadCli,
} from "../src/cli";
import {
  ENGINE_PACK_MANIFEST_SCHEMA,
  EngineInstaller,
  assertExtractedContainment,
  checkPackCompatibility,
  enginePackDir,
  parseEnginePackManifest,
  resolveManagedEngineDir,
  resolveManagedEngineExecutable,
  selectEnginePack,
  signEnginePack,
  type EnginePackManifest,
} from "../src/engines";

const { publicKey: TEST_PUB_PEM, privateKey: TEST_PRIV_PEM } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const servers: Array<{ stop(): void }> = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  for (const server of servers) server.stop();
});

function sha256(buf: Buffer | Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeStubScript(version: string, opts: { bridgeApi?: boolean } = {}): Buffer {
  const hasApi = opts.bridgeApi !== false && version.startsWith("10.99");
  const apiServer = hasApi ? " api-server" : "";
  return Buffer.from(
    `#!/bin/bash
if [ "$1" = "version" ]; then echo "${version}"; exit 0; fi
if [ "$1" = "--help" ]; then echo "Usage: kicad-cli [pcb sch version${apiServer}]"; exit 0; fi
if [ "$1" = "pcb" ] && [ "$2" = "--help" ]; then echo "drc render export"; exit 0; fi
if [ "$1" = "sch" ] && [ "$2" = "--help" ]; then echo "erc export"; exit 0; fi
if [ "$1" = "api-server" ] && [ "$2" = "--help" ]; then ${hasApi ? 'echo "api-server"; exit 0' : 'exit 1'}; fi
exit 1
`,
    "utf8",
  );
}

async function serveBytes(
  payload: Buffer,
  opts: { status?: number; truncateAt?: number } = {},
): Promise<string> {
  const server = Bun.serve({
    port: 0,
    fetch() {
      if (opts.truncateAt !== undefined) {
        return new Response(payload.subarray(0, opts.truncateAt), {
          status: opts.status ?? 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return new Response(payload, {
        status: opts.status ?? 200,
        headers: { "content-type": "application/octet-stream" },
      });
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/kicad-cli`;
}

function makeManifest(opts: {
  url: string;
  bytes: number;
  sha256: string;
  version: string;
  platform?: "darwin" | "linux" | "win32" | "any";
  arch?: "arm64" | "x64" | "any";
  requiredCpuFeatures?: string[];
  minCoreVersion?: string;
  maxCoreVersion?: string;
  minOsVersion?: string;
  dependencies?: string[];
  expectVersionRegex?: string;
  redistributable?: boolean;
  sign?: boolean;
  signatureOverride?: string;
}): EnginePackManifest {
  const manifest = parseEnginePackManifest({
    schema: ENGINE_PACK_MANIFEST_SCHEMA,
    generatedAt: new Date().toISOString(),
    releaseVersion: "0.5.0",
    packs: [
      {
        id: "kicad",
        displayName: "fabPlane KiCad",
        description: "Compatible KiCad 10.99 pack for CLI and PCB bridge",
        version: opts.version,
        platform: opts.platform ?? "any",
        arch: opts.arch ?? "any",
        artifact: {
          id: `fabplane-kicad-${opts.version}`,
          filename: "kicad-cli",
          url: opts.url,
          bytes: opts.bytes,
          sha256: opts.sha256,
          format: "file",
          executable: "kicad-cli",
        },
        compatibility: {
          bridgeCompatible: true,
          kicadVersion: opts.version,
          requiredCpuFeatures: opts.requiredCpuFeatures ?? [],
          ...(opts.minCoreVersion ? { minCoreVersion: opts.minCoreVersion } : {}),
          ...(opts.maxCoreVersion ? { maxCoreVersion: opts.maxCoreVersion } : {}),
          ...(opts.minOsVersion ? { minOsVersion: opts.minOsVersion } : {}),
        },
        provenance: {
          sourceRepo: "fabPlane/fabdesk",
          commit: "deadbeef",
        },
        license: {
          spdx: "GPL-3.0-or-later",
          redistributable: opts.redistributable ?? true,
          sourceUrl: "https://github.com/fabPlane/kicad",
        },
        dependencies: opts.dependencies ?? [],
        postInstallChecks: [
          {
            kind: "command",
            path: "kicad-cli",
            args: ["version"],
            expectExit: 0,
            expectOutputRegex: opts.expectVersionRegex ?? "^10\\.99\\.",
          },
        ],
      },
    ],
  });
  if (opts.signatureOverride) {
    manifest.packs[0]!.provenance.signature = opts.signatureOverride;
  } else if (opts.sign !== false) {
    manifest.packs[0]!.provenance.signature = signEnginePack(manifest.packs[0]!, TEST_PRIV_PEM);
  }
  return manifest;
}

describe("engine pack manifest compatibility and containment", () => {
  test("enforces CPU arch, CPU features, core version, and OS version constraints", () => {
    const manifest = makeManifest({
      url: "https://example.test/kicad",
      bytes: 10,
      sha256: "a".repeat(64),
      version: "10.99.0",
      platform: "linux",
      arch: "x64",
      requiredCpuFeatures: ["avx2"],
      minCoreVersion: "0.5.0",
      maxCoreVersion: "1.0.0",
      minOsVersion: "5.15.0",
    });
    const pack = manifest.packs[0]!;

    expect(
      checkPackCompatibility(pack, { platform: "linux", arch: "arm64", cpuFeatures: new Set(["avx2"]) }).compatible,
    ).toBe(false);

    expect(
      checkPackCompatibility(pack, { platform: "linux", arch: "x64", cpuFeatures: new Set(["sse4_2"]) }).compatible,
    ).toBe(false);

    // Missing cpuFeatures set fails closed when requiredCpuFeatures is non-empty
    expect(
      checkPackCompatibility(pack, { platform: "linux", arch: "x64" }).compatible,
    ).toBe(false);

    // Too-old core version rejected
    const oldCore = checkPackCompatibility(pack, {
      platform: "linux",
      arch: "x64",
      cpuFeatures: new Set(["avx2"]),
      coreVersion: "0.4.9",
      osVersion: "6.1.0",
    });
    expect(oldCore.compatible).toBe(false);
    expect(oldCore.reason).toMatch(/fabdesk-core >= 0.5.0/);

    // Too-old OS version rejected
    const oldOs = checkPackCompatibility(pack, {
      platform: "linux",
      arch: "x64",
      cpuFeatures: new Set(["avx2"]),
      coreVersion: "0.5.1",
      osVersion: "4.19.0",
    });
    expect(oldOs.compatible).toBe(false);
    expect(oldOs.reason).toMatch(/OS version >= 5.15.0/);

    // Compatible host passes
    expect(
      checkPackCompatibility(pack, {
        platform: "linux",
        arch: "x64",
        cpuFeatures: new Set(["avx2"]),
        coreVersion: "0.5.1",
        osVersion: "6.6.0",
      }).compatible,
    ).toBe(true);
  });

  test("rejects path traversal in filename, executable, postInstallChecks, and extracted symlinks", async () => {
    const base = makeManifest({
      url: "https://example.test/kicad",
      bytes: 10,
      sha256: "a".repeat(64),
      version: "10.99.0",
    });
    expect(() =>
      parseEnginePackManifest({
        ...base,
        packs: [{ ...base.packs[0]!, artifact: { ...base.packs[0]!.artifact, filename: "../evil" } }],
      }),
    ).toThrow();
    expect(() =>
      parseEnginePackManifest({
        ...base,
        packs: [{ ...base.packs[0]!, artifact: { ...base.packs[0]!.artifact, executable: "../../bin/sh" } }],
      }),
    ).toThrow();
    expect(() =>
      parseEnginePackManifest({
        ...base,
        packs: [
          {
            ...base.packs[0]!,
            postInstallChecks: [{ kind: "file_exists", path: "/etc/passwd" }],
          },
        ],
      }),
    ).toThrow();

    if (process.platform !== "win32") {
      const root = await mkdtemp(join(tmpdir(), "fabdesk-contain-"));
      tempDirs.push(root);
      symlinkSync("/etc/hosts", join(root, "escape-link"));
      expect(() => assertExtractedContainment(root)).toThrow(/escapes install root/);
    }
  });

  test("refuses non-redistributable packs", () => {
    const manifest = makeManifest({
      url: "https://example.test/kicad",
      bytes: 10,
      sha256: "a".repeat(64),
      version: "10.99.0",
      redistributable: false,
    });
    const selected = selectEnginePack(manifest, "kicad");
    expect(selected.pack).toBeNull();
    expect(selected.reason).toMatch(/not redistributable/i);
  });
});

describe.skipIf(process.platform === "win32")("EngineInstaller staged atomic provisioning", () => {
  test("P0: enforces Ed25519 signed provenance by default and rejects tampered signatures", async () => {
    const home = await mkdtemp(join(tmpdir(), "fabdesk-eng-sig-"));
    tempDirs.push(home);
    const v1 = makeStubScript("10.99.1-fabplane");
    const url1 = await serveBytes(v1);

    // Unsigned pack fails closed by default
    const unsigned = makeManifest({
      url: url1,
      bytes: v1.length,
      sha256: sha256(v1),
      version: "10.99.1",
      sign: false,
    });
    const strictInstaller = new EngineInstaller({
      home,
      env: {},
      trustedPublicKeys: [TEST_PUB_PEM],
    });
    await expect(strictInstaller.install(unsigned, "kicad")).rejects.toThrow(/unsigned engine pack/i);

    // Tampered signature fails closed
    const tampered = makeManifest({
      url: url1,
      bytes: v1.length,
      sha256: sha256(v1),
      version: "10.99.1",
      signatureOverride: Buffer.from("not-a-valid-signature").toString("base64"),
    });
    await expect(strictInstaller.install(tampered, "kicad")).rejects.toThrow(
      /signature verification failed/i,
    );

    // Valid Ed25519 signature succeeds
    const signed = makeManifest({
      url: url1,
      bytes: v1.length,
      sha256: sha256(v1),
      version: "10.99.1",
      sign: true,
    });
    const installed = await strictInstaller.install(signed, "kicad");
    expect(installed.current?.version).toBe("10.99.1");
  });

  test("plan(), signed install(), forced reinstall preserving active tree, rollback revalidation, and offline restart", async () => {
    const home = await mkdtemp(join(tmpdir(), "fabdesk-eng-"));
    tempDirs.push(home);

    const v1 = makeStubScript("10.99.1-fabplane");
    const v2 = makeStubScript("10.99.2-fabplane");
    const url1 = await serveBytes(v1);
    const url2 = await serveBytes(v2);

    const m1 = makeManifest({ url: url1, bytes: v1.length, sha256: sha256(v1), version: "10.99.1" });
    const m2 = makeManifest({ url: url2, bytes: v2.length, sha256: sha256(v2), version: "10.99.2" });

    const installer = new EngineInstaller({
      home,
      env: {},
      trustedPublicKeys: [TEST_PUB_PEM],
    });
    const plan = installer.plan(m1, "kicad", "native DRC");
    expect(plan.version).toBe("10.99.1");
    expect(plan.signed).toBe(true);
    expect(resolveManagedEngineDir(home, "kicad")).toBeNull();

    // Install v1
    const s1 = await installer.install(m1, "kicad");
    expect(s1.current?.version).toBe("10.99.1");
    expect(resolveManagedEngineExecutable(home, "kicad")).toBe(join(s1.current!.dir, "kicad-cli"));

    // P1: Forced reinstall of same version creates a fresh directory without deleting prior active tree
    const s1Force = await installer.install(m1, "kicad", { force: true });
    expect(s1Force.current?.dir).not.toBe(s1.current?.dir);
    expect(existsSync(s1.current!.dir)).toBe(true);
    expect(s1Force.previous?.dir).toBe(s1.current?.dir);

    // Upgrade to v2
    const s2 = await installer.install(m2, "kicad");
    expect(s2.current?.version).toBe("10.99.2");
    expect(s2.previous?.version).toBe("10.99.1");

    // Offline restart resolves v2 without network
    const offlineRes = await resolveKicadCliDetailed(undefined, {
      home,
      env: { FABDESK_OFFLINE: "1", PATH: "/nonexistent", FABDESK_BUNDLED_KICAD: "/nonexistent" },
    });
    expect(offlineRes.state).toBe("ready");
    expect(offlineRes.source).toBe("managed");
    expect(offlineRes.cli?.version).toBe("10.99.2-fabplane");
    expect(offlineRes.bridgeCompatible).toBe(true);

    // Rollback restores v1 after revalidation
    const rolled = await installer.rollback("kicad");
    expect(rolled.current?.version).toBe("10.99.1");
    expect(rolled.previous?.version).toBe("10.99.2");

    // Corrupting the rollback candidate (v2) causes rollback to fail closed
    rmSync(join(rolled.previous!.dir, "kicad-cli"));
    await expect(installer.rollback("kicad")).rejects.toThrow(/rollback candidate.*failed validation/i);

    // Staging dir is cleaned up
    const stagingDir = join(enginePackDir(home, "kicad"), ".staging");
    expect(existsSync(stagingDir) ? readdirSync(stagingDir) : []).toEqual([]);
  });

  test("enforces missing dependencies, checksum mismatch, interrupted download, low disk space, and offline mode", async () => {
    const home = await mkdtemp(join(tmpdir(), "fabdesk-eng-fail-"));
    tempDirs.push(home);

    const v1 = makeStubScript("10.99.1-good");
    const url1 = await serveBytes(v1);
    const m1 = makeManifest({ url: url1, bytes: v1.length, sha256: sha256(v1), version: "10.99.1" });
    const installer = new EngineInstaller({ home, env: {}, trustedPublicKeys: [TEST_PUB_PEM] });
    const good = await installer.install(m1, "kicad");

    // Missing dependency rejected
    const depManifest = makeManifest({
      url: url1,
      bytes: v1.length,
      sha256: sha256(v1),
      version: "10.99.1",
      dependencies: ["nonexistent-dep-xyz"],
    });
    await expect(installer.install(depManifest, "kicad", { force: true })).rejects.toThrow(
      /missing required dependency/i,
    );

    // Checksum mismatch
    const badShaManifest = makeManifest({
      url: url1,
      bytes: v1.length,
      sha256: "f".repeat(64),
      version: "10.99.9",
    });
    await expect(installer.install(badShaManifest, "kicad")).rejects.toThrow(/checksum mismatch/);
    expect(installer.state("kicad").current?.version).toBe(good.current?.version);

    // Interrupted download
    const truncUrl = await serveBytes(v1, { truncateAt: Math.floor(v1.length / 2) });
    const truncManifest = makeManifest({
      url: truncUrl,
      bytes: v1.length,
      sha256: sha256(v1),
      version: "10.99.8",
    });
    await expect(installer.install(truncManifest, "kicad", { force: true })).rejects.toThrow(
      /interrupted download/,
    );

    // Insufficient disk space
    const lowSpaceInstaller = new EngineInstaller({
      home,
      env: {},
      trustedPublicKeys: [TEST_PUB_PEM],
      availableBytes: async () => 10,
    });
    await expect(lowSpaceInstaller.install(m1, "kicad", { force: true })).rejects.toThrow(
      /insufficient disk space/,
    );

    // Offline mode
    const offlineInstaller = new EngineInstaller({
      home,
      env: { FABDESK_OFFLINE: "1" },
      trustedPublicKeys: [TEST_PUB_PEM],
    });
    await expect(offlineInstaller.install(m1, "kicad", { force: true })).rejects.toThrow(
      /offline mode/i,
    );
    expect(offlineInstaller.state("kicad").current?.version).toBe("10.99.1");
  });

  test("P2: concurrent installs for different versions do not collide; aborted lock wait fails cleanly", async () => {
    const home = await mkdtemp(join(tmpdir(), "fabdesk-eng-conc-"));
    tempDirs.push(home);

    const v1 = makeStubScript("10.99.3-v1");
    const v2 = makeStubScript("10.99.4-v2");
    const url1 = await serveBytes(v1);
    const url2 = await serveBytes(v2);
    const m1 = makeManifest({ url: url1, bytes: v1.length, sha256: sha256(v1), version: "10.99.3" });
    const m2 = makeManifest({ url: url2, bytes: v2.length, sha256: sha256(v2), version: "10.99.4" });

    const installer = new EngineInstaller({ home, env: {}, trustedPublicKeys: [TEST_PUB_PEM] });
    const [r1, r2] = await Promise.all([
      installer.install(m1, "kicad"),
      installer.install(m2, "kicad"),
    ]);
    expect(r1.current?.version).toBe("10.99.3");
    expect(r2.current?.version).toBe("10.99.4");

    // Hold a live lock and ensure AbortSignal cancels lock wait cleanly
    const packDir = enginePackDir(home, "kicad");
    mkdirSync(packDir, { recursive: true });
    const lockFile = join(packDir, ".lock");
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }));
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("user cancelled lock wait")), 80);
    await expect(installer.install(m1, "kicad", { force: true, signal: ac.signal })).rejects.toThrow(
      /cancelled/,
    );
    rmSync(lockFile, { force: true });
  });
});

describe.skipIf(process.platform === "win32")("resolveKicadCliDetailed override surfacing and identity validation", () => {
  test("P1: rejects fake non-KiCad executable such as /bin/echo", async () => {
    const echoBin = existsSync("/usr/bin/echo") ? "/usr/bin/echo" : "/bin/echo";
    const res = await resolveKicadCliDetailed(echoBin, { env: { PATH: "/nonexistent" } });
    expect(res.state).toBe("failed");
    expect(res.cli).toBeNull();
    expect(res.override?.reason).toMatch(/not a valid KiCad version/i);
  });

  test("broken explicit override surfaces failed state and never silently falls back to bundled KiCad", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-kicad-override-"));
    tempDirs.push(root);
    const bundledCli = join(root, "kicad-cli");
    writeFileSync(bundledCli, makeStubScript("10.99.0-bundled"));
    chmodSync(bundledCli, 0o755);

    const res = await resolveKicadCliDetailed("/definitely/missing/kicad-cli", {
      env: { FABDESK_BUNDLED_KICAD: root, PATH: "/nonexistent" },
    });
    expect(res.state).toBe("failed");
    expect(res.cli).toBeNull();
    expect(res.source).toBe("override");
    expect(res.override?.name).toBe("Settings.kicadCliPath");
    expect(res.override?.reason).toMatch(/does not exist/);

    const cli = await findKicadCli("/definitely/missing/kicad-cli", {
      env: { FABDESK_BUNDLED_KICAD: root, PATH: "/nonexistent" },
    });
    expect(cli).toBeNull();
  });

  test("P1: failed KiCad subcommand probes retain NO positive capabilities", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-kicad-failprobe-"));
    tempDirs.push(root);
    const cliPath = join(root, "kicad-cli");
    writeFileSync(
      cliPath,
      `#!/bin/bash
if [ "$1" = "version" ]; then echo "10.99.0"; exit 0; fi
if [ "$1" = "--help" ]; then echo "Usage: kicad-cli [pcb sch api-server version]"; exit 0; fi
exit 1
`,
    );
    chmodSync(cliPath, 0o755);

    const res = await resolveKicadCliDetailed(cliPath, { env: { PATH: "/nonexistent" } });
    expect(res.state).toBe("ready");
    expect(res.bridgeCompatible).toBe(false);
    expect(res.capabilities).toEqual({
      zoneCheckedExports: [],
      drc: false,
      erc: false,
      render: false,
      export: false,
      bridgeApi: false,
    });
  });

  test("P1: KiCad 10.99 without api-server subcommand reports bridgeCompatible=false (no version-only inference)", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-kicad-noapi-"));
    tempDirs.push(root);
    const cliPath = join(root, "kicad-cli");
    writeFileSync(cliPath, makeStubScript("10.99.0-no-api", { bridgeApi: false }));
    chmodSync(cliPath, 0o755);

    const res = await resolveKicadCliDetailed(cliPath, { env: { PATH: "/nonexistent" } });
    expect(res.state).toBe("ready");
    expect(res.bridgeCompatible).toBe(false);
    expect(res.capabilities.bridgeApi).toBe(false);
    expect(res.capabilities.drc).toBe(true);
  });

  test("stock KiCad 10.0 reports CLI capabilities ready but bridgeCompatible=false", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-kicad-stock-"));
    tempDirs.push(root);
    const stockCli = join(root, "kicad-cli");
    writeFileSync(stockCli, makeStubScript("10.0.1", { bridgeApi: false }));
    chmodSync(stockCli, 0o755);

    const res = await resolveKicadCliDetailed(stockCli, { env: { PATH: "/nonexistent" } });
    expect(res.state).toBe("ready");
    expect(res.source).toBe("override");
    expect(res.bridgeCompatible).toBe(false);
    expect(res.capabilities).toEqual({
      zoneCheckedExports: [],
      drc: true,
      erc: true,
      render: true,
      export: true,
      bridgeApi: false,
    });
  });
});
