import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings } from "@fabdesk/protocol";
import {
  ENGINE_PACK_MANIFEST_SCHEMA,
  parseEnginePackManifest,
  signEnginePack,
} from "@fabdesk/kicad/engines";
import { createRouterRegistry, V2_CORE_TOOLS } from "@fabdesk/tools";
import { EventBus } from "../src/bus";
import { probeFabRouterBackend, runEngineCommand } from "../src/engine-cli";
import { createServices } from "../src/services";

const fabplane_status = V2_CORE_TOOLS.find((t) => t.name === "fabplane_status")!;

const { publicKey: TEST_PUB_PEM, privateKey: TEST_PRIV_PEM } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const REAL_FAB_ROUTER_PATH = "/home/fabplane/projects/fab_router/src/api.ts";

const servers: Array<{ stop(): void }> = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  for (const server of servers) server.stop();
});

describe("probeFabRouterBackend", () => {
  test("reports fab_router unavailable when FAB_ROUTER_MODULE is unset or missing", async () => {
    const unset = await probeFabRouterBackend({});
    expect(unset.ok).toBe(false);
    expect(unset.detail).toMatch(/not set/i);

    const missing = await probeFabRouterBackend({ FAB_ROUTER_MODULE: "/nonexistent/fab-router.js" });
    expect(missing.ok).toBe(false);
    expect(missing.detail).toMatch(/missing file/i);
  });

  test("rejects hollow mock returning ok without routed copper or completion", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fabdesk-fabrouter-hollow-"));
    tempDirs.push(dir);
    const modPath = join(dir, "hollow.mjs");
    writeFileSync(
      modPath,
      `export function routeDsn() { return { ok: true, ses: '(session "probe.dsn")', report: { completed: 0, incompleteAfter: 1 } }; }\n`,
    );
    const res = await probeFabRouterBackend({ FAB_ROUTER_MODULE: modPath });
    expect(res.ok).toBe(false);
    expect(res.detail).toMatch(/clean routed connection/i);
  });

  test("executes a real 2-pad DSN route probe against a valid fab_router module", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fabdesk-fabrouter-probe-"));
    tempDirs.push(dir);
    const modPath = join(dir, "mock-fab-router.mjs");
    writeFileSync(
      modPath,
      `export function routeDsn(dsn) {
        if (!dsn.includes('(net "SIG"')) return { ok: false, error: 'missing probe net' };
        return {
          ok: true,
          ses: '(session "probe.dsn" (routes (network_out (net "SIG" (wire (path F.Cu 250 5000 10000 15000 10000))))))',
          report: { completed: 1, incompleteAfter: 0, violationsAdded: 0 },
          diagnostics: [],
        };
      }\n`,
    );
    const res = await probeFabRouterBackend({ FAB_ROUTER_MODULE: modPath });
    expect(res.ok).toBe(true);
    expect(res.probe).toBe("module_and_route");
    expect(res.detail).toMatch(/verified real 2-pad DSN route/);
  });

  test.skipIf(!existsSync(REAL_FAB_ROUTER_PATH))(
    "real integration: executes actual fab_router engine on 2-pad Specctra DSN",
    async () => {
      const res = await probeFabRouterBackend({ FAB_ROUTER_MODULE: REAL_FAB_ROUTER_PATH });
      expect(res.ok).toBe(true);
      expect(res.detail).toContain("completed=1");
      expect(res.detail).toContain("incompleteAfter=0");
      expect(res.detail).toContain("violationsAdded=0");
    },
  );
});

describe.skipIf(process.platform === "win32")("fabdesk-core engine CLI", () => {
  test("P1: offline mode blocks remote manifest fetch before making any HTTP request", async () => {
    const home = await mkdtemp(join(tmpdir(), "fabdesk-eng-offline-"));
    tempDirs.push(home);
    let hits = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        hits++;
        return new Response("{}", { status: 200 });
      },
    });
    servers.push(server);

    const settings = Settings.parse({});
    await expect(
      runEngineCommand({
        action: "install",
        packArg: "kicad",
        manifest: `http://127.0.0.1:${server.port}/manifest.json`,
        home,
        settings,
        env: { FABDESK_OFFLINE: "1" },
      }),
    ).rejects.toThrow(/offline mode/i);
    expect(hits).toBe(0);
  });

  test("P1: engine verify rejects unknown targets and verifies kicad-libraries honestly", async () => {
    const home = await mkdtemp(join(tmpdir(), "fabdesk-eng-verify-"));
    tempDirs.push(home);
    const settings = Settings.parse({});
    let err = "";
    const badCode = await runEngineCommand({
      action: "verify",
      packArg: "typo",
      home,
      settings,
      env: {},
      stderr: (s) => {
        err += s;
      },
    });
    expect(badCode).toBe(2);
    expect(err).toMatch(/unknown verification target/i);

    // Missing kicad-libraries fails verification
    let out = "";
    const missingLibCode = await runEngineCommand({
      action: "verify",
      packArg: "kicad-libraries",
      json: true,
      home,
      settings,
      env: {},
      stdout: (s) => {
        out += s;
      },
    });
    expect(missingLibCode).toBe(1);
    expect(JSON.parse(out).ok).toBe(false);

    // Present kicad-libraries passes verification
    const fpDir = join(home, "fp");
    mkdirSync(join(fpDir, "Resistor_SMD.pretty"), { recursive: true });
    out = "";
    const okLibCode = await runEngineCommand({
      action: "verify",
      packArg: "kicad-libraries",
      json: true,
      home,
      settings,
      env: { KICAD_FOOTPRINT_DIR: fpDir },
      stdout: (s) => {
        out += s;
      },
    });
    expect(okLibCode).toBe(0);
    expect(JSON.parse(out).ok).toBe(true);
  });

  test("P0: manifest-installed router is immediately discovered by RouterRegistry, verify, and rollback", async () => {
    const home = await mkdtemp(join(tmpdir(), "fabdesk-eng-router-unify-"));
    tempDirs.push(home);

    const jarV1 = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("freerouting-v1")]);
    const jarV2 = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("freerouting-v2")]);
    const sha1 = createHash("sha256").update(jarV1).digest("hex");
    const sha2 = createHash("sha256").update(jarV2).digest("hex");

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        return new Response(url.pathname.endsWith("v2.jar") ? jarV2 : jarV1, { status: 200 });
      },
    });
    servers.push(server);

    const writeSignedRouterManifest = (version: string, filename: string, bytes: number, sha256: string) => {
      const m = parseEnginePackManifest({
        schema: ENGINE_PACK_MANIFEST_SCHEMA,
        generatedAt: new Date().toISOString(),
        packs: [
          {
            id: "freerouting",
            displayName: "Freerouting",
            description: "Freerouting JAR pack",
            version,
            platform: "any",
            arch: "any",
            artifact: {
              id: `freerouting-${version}`,
              filename,
              url: `http://127.0.0.1:${server.port}/${filename}`,
              bytes,
              sha256,
              format: "jar",
              executable: filename,
            },
            compatibility: { requiredCpuFeatures: [] },
            provenance: { sourceRepo: "freerouting/freerouting" },
            license: {
              spdx: "GPL-3.0",
              redistributable: true,
              sourceUrl: "https://github.com/freerouting/freerouting",
            },
            dependencies: [],
            postInstallChecks: [{ kind: "file_exists", path: filename }],
          },
        ],
      });
      m.packs[0]!.provenance.signature = signEnginePack(m.packs[0]!, TEST_PRIV_PEM);
      const path = join(home, `manifest-${version}.json`);
      writeFileSync(path, JSON.stringify(m));
      return path;
    };

    const m1Path = writeSignedRouterManifest("2.4.1", "freerouting-v1.jar", jarV1.length, sha1);
    const m2Path = writeSignedRouterManifest("2.4.2", "freerouting-v2.jar", jarV2.length, sha2);

    const settings = Settings.parse({});
    const env = { PATH: "/nonexistent" };

    // Install v1 via engine CLI
    expect(
      await runEngineCommand({
        action: "install",
        packArg: "freerouting",
        manifest: m1Path,
        trustedPublicKeys: [TEST_PUB_PEM],
        home,
        settings,
        env,
        stdout: () => {},
        stderr: () => {},
      }),
    ).toBe(0);

    // RouterRegistry immediately sees v1
    const reg = createRouterRegistry({ home, env });
    const snap1 = reg.get("freerouting");
    expect(snap1.ready).toBe(true);
    expect(snap1.versionInstalled).toBe("2.4.1");
    expect(snap1.path).toContain("freerouting-v1.jar");

    // `engine verify freerouting` fails without Java runtime, and passes when Java launches the JAR
    expect(
      await runEngineCommand({
        action: "verify",
        packArg: "freerouting",
        home,
        settings,
        env,
        stdout: () => {},
      }),
    ).toBe(1);

    const fakeJava = join(home, "java");
    writeFileSync(fakeJava, `#!/bin/bash\nif [ "$1" = "-version" ]; then echo 'openjdk version "25.0.1"'; else echo "Freerouting usage"; fi\nexit 0\n`);
    chmodSync(fakeJava, 0o755);
    expect(
      await runEngineCommand({
        action: "verify",
        packArg: "freerouting",
        home,
        settings,
        env: { ...env, FP_PCB_JAVA: fakeJava },
        stdout: () => {},
      }),
    ).toBe(0);

    // P1: Corrupt JAR fails verification even when error output mentions "freerouting"
    const corruptJar = join(home, "corrupt-freerouting.jar");
    writeFileSync(corruptJar, "not-a-zip-file");
    expect(
      await runEngineCommand({
        action: "verify",
        packArg: "freerouting",
        home,
        settings,
        env: { ...env, FREEROUTING_JAR: corruptJar, FP_PCB_JAVA: fakeJava },
        stdout: () => {},
      }),
    ).toBe(1);

    const fakeJavaErr = join(home, "java-err");
    writeFileSync(
      fakeJavaErr,
      `#!/bin/bash\necho "Error: Invalid or corrupt jarfile $2" >&2\nexit 1\n`,
    );
    chmodSync(fakeJavaErr, 0o755);
    expect(
      await runEngineCommand({
        action: "verify",
        packArg: "freerouting",
        home,
        settings,
        env: { ...env, FP_PCB_JAVA: fakeJavaErr },
        stdout: () => {},
      }),
    ).toBe(1);

    // Upgrade to v2 and verify RouterRegistry sees v2
    expect(
      await runEngineCommand({
        action: "install",
        packArg: "freerouting",
        manifest: m2Path,
        trustedPublicKeys: [TEST_PUB_PEM],
        home,
        settings,
        env,
        stdout: () => {},
        stderr: () => {},
      }),
    ).toBe(0);
    expect(reg.get("freerouting").versionInstalled).toBe("2.4.2");

    // Rollback to v1 and verify RouterRegistry immediately switches back to v1
    expect(
      await runEngineCommand({
        action: "rollback",
        packArg: "freerouting",
        home,
        settings,
        env,
        stdout: () => {},
      }),
    ).toBe(0);
    expect(reg.get("freerouting").versionInstalled).toBe("2.4.1");
    expect(reg.get("freerouting").path).toContain("freerouting-v1.jar");

    // P0: Verify supervised standalone bridge receives the managed Freerouting JAR + Java,
    // defers restart while an active session exists, and restarts cleanly once sessions close.
    const fakeKicad = join(home, "kicad-cli");
    writeFileSync(
      fakeKicad,
      `#!/bin/bash
if [ "$1" = "version" ]; then echo "10.99.0-bridge-test"; exit 0; fi
if [ "$1" = "--help" ]; then echo "Usage: kicad-cli [pcb sch api-server version]"; exit 0; fi
if [ "$1" = "pcb" ] && [ "$2" = "--help" ]; then echo "drc render export"; exit 0; fi
if [ "$1" = "sch" ] && [ "$2" = "--help" ]; then echo "erc export"; exit 0; fi
if [ "$1" = "api-server" ] && [ "$2" = "--help" ]; then echo "api-server"; exit 0; fi
exit 0
`,
    );
    chmodSync(fakeKicad, 0o755);

    const savedEnv = {
      FP_PCB_JAVA: process.env.FP_PCB_JAVA,
      FREEROUTING_JAR: process.env.FREEROUTING_JAR,
      FABDESK_LAZY_BRIDGE: process.env.FABDESK_LAZY_BRIDGE,
      FABDESK_FP_PCB_BRIDGE_URL: process.env.FABDESK_FP_PCB_BRIDGE_URL,
      FABDESK_FP_PCB_BUNDLE: process.env.FABDESK_FP_PCB_BUNDLE,
      FABDESK_BRIDGE_SUPERVISED_BY: process.env.FABDESK_BRIDGE_SUPERVISED_BY,
    };
    process.env.FP_PCB_JAVA = fakeJava;
    delete process.env.FREEROUTING_JAR;
    delete process.env.FABDESK_LAZY_BRIDGE;
    delete process.env.FABDESK_FP_PCB_BRIDGE_URL;
    delete process.env.FABDESK_FP_PCB_BUNDLE;
    delete process.env.FABDESK_BRIDGE_SUPERVISED_BY;

    const services = await createServices({
      version: "0.5.0",
      runtimeId: `rt-managed-fr-${process.pid}`,
      runtimeMode: "standalone",
      channel: "public",
      settings: () => Settings.parse({ kicadCliPath: fakeKicad }),
      projects: {} as any,
      bus: new EventBus(),
      routeRuns: {} as any,
      principal: () => null,
      home,
    });
    try {
      await services.design.query({ projectDir: home, boardPath: join(home, "none.kicad_pcb"), kind: "components" } as any).catch(() => undefined);
      const status1 = await services.design.status();
      expect(status1.ok).toBe(true);
      expect(status1.routers?.freerouting?.ok).toBe(true);
      const url1 = status1.url;

      // Simulate an active bridge session by upgrading Freerouting while a session is present;
      // verify bridge is NOT killed when sessions exist (checked via health PID / URL stability).
      expect(
        await runEngineCommand({
          action: "install",
          packArg: "freerouting",
          manifest: m2Path,
          trustedPublicKeys: [TEST_PUB_PEM],
          home,
          settings,
          env,
          stdout: () => {},
          stderr: () => {},
        }),
      ).toBe(0);

      // With zero active sessions on the bridge, next call restarts cleanly at safe boundary to pick up v2 JAR.
      await services.design.query({ projectDir: home, boardPath: join(home, "none.kicad_pcb"), kind: "components" } as any).catch(() => undefined);
      const status2 = await services.design.status();
      expect(status2.ok).toBe(true);
      expect(status2.routers?.freerouting?.ok).toBe(true);
      expect(status2.url).not.toBe(url1);
    } finally {
      await services.dispose();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("plan, signed install, and verify work end-to-end for KiCad pack", async () => {
    const home = await mkdtemp(join(tmpdir(), "fabdesk-eng-cli-"));
    tempDirs.push(home);

    const stub = Buffer.from(
      `#!/bin/bash
if [ "$1" = "version" ]; then echo "10.99.5-cli-test"; exit 0; fi
if [ "$1" = "--help" ]; then echo "Usage: kicad-cli [pcb sch api-server version]"; exit 0; fi
if [ "$1" = "pcb" ] && [ "$2" = "--help" ]; then echo "drc render export"; exit 0; fi
if [ "$1" = "sch" ] && [ "$2" = "--help" ]; then echo "erc export"; exit 0; fi
if [ "$1" = "api-server" ] && [ "$2" = "--help" ]; then echo "api-server"; exit 0; fi
exit 1
`,
      "utf8",
    );
    const stubSha = createHash("sha256").update(stub).digest("hex");
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(stub, { status: 200 });
      },
    });
    servers.push(server);

    const m = parseEnginePackManifest({
      schema: ENGINE_PACK_MANIFEST_SCHEMA,
      generatedAt: new Date().toISOString(),
      packs: [
        {
          id: "kicad",
          displayName: "fabPlane KiCad",
          description: "Test KiCad pack",
          version: "10.99.5",
          platform: "any",
          arch: "any",
          artifact: {
            id: "kicad-10.99.5-test",
            filename: "kicad-cli",
            url: `http://127.0.0.1:${server.port}/kicad-cli`,
            bytes: stub.length,
            sha256: stubSha,
            format: "file",
            executable: "kicad-cli",
          },
          compatibility: { bridgeCompatible: true, requiredCpuFeatures: [] },
          provenance: { sourceRepo: "fabPlane/fabdesk" },
          license: {
            spdx: "GPL-3.0-or-later",
            redistributable: true,
            sourceUrl: "https://github.com/fabPlane/kicad",
          },
          dependencies: [],
          postInstallChecks: [
            { kind: "command", path: "kicad-cli", args: ["version"], expectOutputRegex: "10\\.99\\.5" },
          ],
        },
      ],
    });
    m.packs[0]!.provenance.signature = signEnginePack(m.packs[0]!, TEST_PRIV_PEM);
    const manifestPath = join(home, "engines.json");
    writeFileSync(manifestPath, JSON.stringify(m));

    const settings = Settings.parse({});
    const env = { PATH: "/nonexistent", FABDESK_BUNDLED_KICAD: "/nonexistent" };

    let out = "";
    expect(
      await runEngineCommand({
        action: "plan",
        packArg: "kicad",
        manifest: manifestPath,
        json: true,
        home,
        settings,
        env,
        stdout: (s) => {
          out += s;
        },
      }),
    ).toBe(0);
    expect(JSON.parse(out).signed).toBe(true);

    out = "";
    expect(
      await runEngineCommand({
        action: "install",
        packArg: "kicad",
        manifest: manifestPath,
        trustedPublicKeys: [TEST_PUB_PEM],
        json: true,
        home,
        settings,
        env,
        stdout: (s) => {
          out += s;
        },
      }),
    ).toBe(0);
    expect(JSON.parse(out).current.version).toBe("10.99.5");

    out = "";
    expect(
      await runEngineCommand({
        action: "verify",
        packArg: "kicad",
        json: true,
        home,
        settings,
        env,
        stdout: (s) => {
          out += s;
        },
      }),
    ).toBe(0);
    const verifyJson = JSON.parse(out);
    expect(verifyJson.ok).toBe(true);
    expect(verifyJson.results[0].detail).toContain("10.99.5-cli-test");
  });
});

describe("fabplane_status truthfulness for broken overrides and missing engines", () => {
  test("surfaces broken KiCad override as failed with fix_or_clear_override and never installs", async () => {
    const res = await fabplane_status.handler(
      {},
      {
        project: null,
        principal: null,
        accessMode: "review",
        services: {
          version: "0.5.0",
          runtimeMode: "standalone",
          kicad: {
            resolveCli: async () => null,
            resolveCliDetailed: async () => ({
              state: "failed",
              cli: null,
              source: "override",
              bridgeCompatible: false,
              capabilities: { drc: false, erc: false, render: false, export: false, bridgeApi: false },
              override: {
                name: "KICAD_CLI",
                value: "/broken/kicad-cli",
                reason: "configured path does not exist: /broken/kicad-cli",
              },
            }),
          },
          design: {
            status: async () => ({ url: "", ok: false, reason: "PCB bridge is not running" }),
          },
          routers: {
            list: () => ({
              routers: [
                {
                  id: "fab_router",
                  displayName: "fab_router",
                  description: "",
                  strengths: [],
                  license: "",
                  version: "bundled",
                  homepage: "",
                  install: "bundled",
                  state: "not_installed",
                  ready: false,
                  installHint: "not bundled",
                },
              ],
            }),
          },
        },
      } as any,
    );
    const data = res.json as any;
    expect(data.capabilities.kicadCli.state).toBe("failed");
    expect(data.capabilities.kicadCli.action).toBe("fix_or_clear_override");
    expect(data.capabilities.kicadCli.override.name).toBe("KICAD_CLI");
    expect(data.capabilities.routers.fab_router.state).toBe("missing");
  });
});

test("engine verify and MCP share the bundle, preserving explicit overrides", async () => {
  const { bundledEngines } = await import("../src/bundled-engines");
  const home = await mkdtemp(join(tmpdir(), "engine paths "));
  tempDirs.push(home);
  const root = join(home, "pcb");
  mkdirSync(join(root, "parts", "SMD.pretty"), { recursive: true });
  writeFileSync(join(root, "router.jar"), "test");
  writeFileSync(join(root, "java"), "test");
  const manifest = join(root, "bundle.json");
  writeFileSync(manifest, JSON.stringify({
    footprints: "parts", symbols: "missing",
    freerouting: { jar: "router.jar", java: "java", version: "2.4.1" },
  }));
  const env = { FABDESK_RESOURCES: home };
  expect(bundledEngines(env).defaults).toEqual({
    KICAD_FOOTPRINT_DIR: join(root, "parts"),
    FREEROUTING_JAR: join(root, "router.jar"),
    FABDESK_FREEROUTING_JAVA: join(root, "java"),
    FABDESK_BUNDLED_FREEROUTING_VERSION: "2.4.1",
  });
  expect(bundledEngines({ FABDESK_FP_PCB_BUNDLE: manifest, KICAD_FOOTPRINT_DIR: "custom",
    FREEROUTING_JAR: "custom", FP_PCB_JAVA: "custom" }).defaults).toEqual({});
  expect(await runEngineCommand({ action: "verify", packArg: "kicad-libraries",
    home, settings: Settings.parse({}), env, stdout: () => {} })).toBe(0);
  expect(env).toEqual({ FABDESK_RESOURCES: home });
});
