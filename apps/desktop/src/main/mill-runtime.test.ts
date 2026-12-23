import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FabMillState } from "@fabdesk/protocol";
import {
  FAB_MILL_MANIFEST_URL,
  FabMillAddon,
  allowedEndpoint,
  expectedEntry,
  loggableUrl,
  resolveGitHubToken,
  pickArtifact,
  validateAddonJson,
  validateFabMillManifest,
  verifyInstall,
  type FabMillProcess,
} from "./mill-runtime";
import { FabMillSupervisor } from "./mill-supervisor";
import { FAKE_FAB_MILL_SERVER, TEST_COMMIT, addonArchive, manifestFor, sha256 } from "./mill-test-support";

const HOST = `${process.platform}-${process.arch}`;
const RELEASE_BASE = "https://github.com/fabPlane/fabmill/releases/download/v0.1.0/";
const roots: string[] = [];
const servers: Array<{ stop(force?: boolean): unknown }> = [];
const supervisors: FabMillSupervisor[] = [];
afterEach(async () => {
  await Promise.all(supervisors.splice(0).map((s) => s.stop()));
  for (const s of servers.splice(0)) s.stop(true);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "fabmill-runtime-"));
  roots.push(dir);
  return dir;
}

function goodManifest(): Record<string, unknown> {
  const sha = "a".repeat(64);
  return {
    format: 1,
    version: "0.1.0",
    tag: "v0.1.0",
    commit: TEST_COMMIT,
    artifacts: {
      "darwin-arm64": { filename: "fab-mill-darwin-arm64.tar.gz", url: `${RELEASE_BASE}fab-mill-darwin-arm64.tar.gz`, sha256: sha, size: 10, entry: "fab-mill" },
      "linux-x64": { filename: "fab-mill-linux-x64.tar.gz", url: `${RELEASE_BASE}fab-mill-linux-x64.tar.gz`, sha256: sha, size: 10, entry: "fab-mill" },
      portable: { filename: "fab-mill-portable.tar.gz", url: `${RELEASE_BASE}fab-mill-portable.tar.gz`, sha256: sha, size: 10, entry: "fab-mill.js" },
    },
  };
}

describe("manifest policy", () => {
  test("accepts the published shape", () => {
    const m = validateFabMillManifest(goodManifest());
    expect(Object.keys(m.artifacts).sort()).toEqual(["darwin-arm64", "linux-x64", "portable"]);
  });

  test("ignores unknown targets but keeps the rest", () => {
    const raw = goodManifest();
    (raw["artifacts"] as Record<string, unknown>)["riscv-future"] = { filename: "x", url: "https://evil.invalid/x" };
    expect(Object.keys(validateFabMillManifest(raw).artifacts)).not.toContain("riscv-future");
  });

  const mutate = (fn: (m: any) => void) => {
    const m = goodManifest() as any;
    fn(m);
    return m;
  };
  test.each([
    ["format", (m: any) => (m.format = 2)],
    ["version", (m: any) => (m.version = "latest")],
    ["tag/version mismatch", (m: any) => (m.tag = "v0.2.0")],
    ["commit", (m: any) => (m.commit = "abc")],
    ["untrusted host", (m: any) => (m.artifacts["linux-x64"].url = "https://evil.invalid/fab-mill-linux-x64.tar.gz")],
    ["other repository", (m: any) => (m.artifacts["linux-x64"].url = "https://github.com/someone/fabmill/releases/download/v0.1.0/fab-mill-linux-x64.tar.gz")],
    ["other tag", (m: any) => (m.artifacts["linux-x64"].url = "https://github.com/fabPlane/fabmill/releases/download/v9.9.9/fab-mill-linux-x64.tar.gz")],
    ["http", (m: any) => (m.artifacts["linux-x64"].url = RELEASE_BASE.replace("https", "http") + "fab-mill-linux-x64.tar.gz")],
    ["filename", (m: any) => (m.artifacts["linux-x64"].filename = "../fab-mill-linux-x64.tar.gz")],
    ["sha256", (m: any) => (m.artifacts["linux-x64"].sha256 = "ABC")],
    ["size", (m: any) => (m.artifacts["linux-x64"].size = 0)],
    ["huge size", (m: any) => (m.artifacts["linux-x64"].size = 5_000_000_000)],
    ["entry", (m: any) => (m.artifacts["linux-x64"].entry = "../../bin/sh")],
    ["portable entry", (m: any) => (m.artifacts.portable.entry = "fab-mill")],
    ["no artifacts", (m: any) => (m.artifacts = {})],
  ])("rejects a bad %s", (_label, fn) => {
    expect(() => validateFabMillManifest(mutate(fn))).toThrow();
  });

  test("an override manifest URL also trusts artifacts beside it, and nothing else", () => {
    const override = "http://127.0.0.1:9/rel/manifest.json";
    const m = mutate((x) => (x.artifacts["linux-x64"].url = "http://127.0.0.1:9/rel/fab-mill-linux-x64.tar.gz"));
    expect(() => validateFabMillManifest(m)).toThrow();
    expect(validateFabMillManifest(m, override).artifacts["linux-x64"]?.url).toContain("127.0.0.1");
    const elsewhere = mutate((x) => (x.artifacts["linux-x64"].url = "http://127.0.0.1:9/other/fab-mill-linux-x64.tar.gz"));
    expect(() => validateFabMillManifest(elsewhere, override)).toThrow();
  });

  test("endpoint overrides must be https, or http on loopback, without credentials", () => {
    expect(allowedEndpoint("https://example.com/m.json", "x").href).toBe("https://example.com/m.json");
    expect(allowedEndpoint("http://127.0.0.1:4000/m.json", "x").port).toBe("4000");
    expect(() => allowedEndpoint("http://example.com/m.json", "x")).toThrow();
    expect(() => allowedEndpoint("file:///etc/passwd", "x")).toThrow();
    expect(() => allowedEndpoint("https://user:pw@example.com/", "x")).toThrow(/credentials/);
  });

  test("picks the host build, else portable", () => {
    const m = validateFabMillManifest(goodManifest());
    expect(pickArtifact(m, "darwin-arm64").target).toBe("darwin-arm64");
    expect(pickArtifact(m, "win32-x64").target).toBe("portable");
    delete (m.artifacts as Record<string, unknown>)["portable"];
    expect(() => pickArtifact(m, "win32-x64")).toThrow(/no build/);
    expect(expectedEntry("win32-x64")).toBe("fab-mill.exe");
  });

  test("addon.json must match the manifest", () => {
    const expected = { version: "0.1.0", commit: TEST_COMMIT, target: "portable", entry: "fab-mill.js" };
    const good = { format: 1, name: "fab-mill", ...expected, sha256: "b".repeat(64), health: "/bridge/health" };
    expect(validateAddonJson(good, expected).sha256).toBe("b".repeat(64));
    for (const bad of [
      { ...good, version: "0.0.9" },
      { ...good, commit: "c".repeat(40) },
      { ...good, target: "linux-x64" },
      { ...good, entry: "evil.js" },
      { ...good, sha256: "nope" },
      { ...good, name: "other" },
      { ...good, health: "/" },
    ])
      expect(() => validateAddonJson(bad, expected)).toThrow();
  });
});

/** A release server: public (`/rel/...`) and private (GitHub API with assets) flavours. */
function releaseServer(opts: {
  archives: Record<string, { archive: Buffer; entry: string }>;
  /** Serve the manifest from a different file than the one listed. */
  tamper?: (target: string, archive: Buffer) => Buffer;
  token?: string;
}) {
  const seen: Array<{ path: string; auth: string | null; accept: string | null; host: string }> = [];
  let manifestBase = "";
  const assetIds = new Map<string, string>();
  const files = new Map<string, Buffer>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      seen.push({ path: url.pathname, auth: req.headers.get("authorization"), accept: req.headers.get("accept"), host: url.host });
      if (url.pathname === "/rel/manifest.json") return Response.json(manifestFor(manifestBase, opts.archives));
      const rel = url.pathname.match(/^\/rel\/(fab-mill-.+\.tar\.gz)$/);
      if (rel) {
        const file = files.get(rel[1]!);
        return file ? new Response(file) : new Response("missing", { status: 404 });
      }
      // GitHub API flavour.
      const authorized = opts.token && req.headers.get("authorization") === `Bearer ${opts.token}`;
      if (url.pathname === "/repos/fabPlane/fabmill/releases/latest") {
        if (!authorized) return new Response("Not Found", { status: 404 });
        return Response.json({
          tag_name: "v0.1.0",
          assets: [...assetIds].map(([name, id]) => ({ name, url: `${server.url.origin}/repos/fabPlane/fabmill/releases/assets/${id}` })),
        });
      }
      const asset = url.pathname.match(/^\/repos\/fabPlane\/fabmill\/releases\/assets\/(\d+)$/);
      if (asset) {
        if (!authorized || req.headers.get("accept") !== "application/octet-stream") return new Response("Not Found", { status: 404 });
        const name = [...assetIds].find(([, id]) => id === asset[1])?.[0];
        // Like GitHub: redirect to a signed URL on the download host.
        return new Response(null, { status: 302, headers: { location: `${server.url.origin}/signed/${name}?sig=1` } });
      }
      const signed = url.pathname.match(/^\/signed\/(.+)$/);
      if (signed) {
        if (req.headers.get("authorization")) return new Response("token must not follow the redirect", { status: 400 });
        if (signed[1] === "manifest.json") return Response.json(manifestFor(RELEASE_BASE, opts.archives));
        const file = files.get(signed[1]!);
        return file ? new Response(file) : new Response("missing", { status: 404 });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  servers.push(server);
  manifestBase = `${server.url.origin}/rel/`;
  let id = 100;
  assetIds.set("manifest.json", String(id++));
  for (const [target, { archive }] of Object.entries(opts.archives)) {
    const name = `fab-mill-${target}.tar.gz`;
    files.set(name, opts.tamper ? opts.tamper(target, archive) : archive);
    assetIds.set(name, String(id++));
  }
  return { server, seen, manifestUrl: `${server.url.origin}/rel/manifest.json`, apiUrl: `${server.url.origin}/repos/fabPlane/fabmill/releases/latest` };
}

function fakeProcess(): FabMillProcess & { started: number; stopped: number; exit?: (m: string) => void } {
  const p = {
    started: 0,
    stopped: 0,
    exit: undefined as undefined | ((m: string) => void),
    async start({ installed }: { installed: { version: string } }) {
      p.started++;
      return { url: "http://127.0.0.1:5555", bridgeUrl: "http://127.0.0.1:5555/bridge", port: 5555, version: installed.version };
    },
    async stop() {
      p.stopped++;
    },
    onExit(cb: (m: string) => void) {
      p.exit = cb;
    },
  };
  return p;
}

function portableArchive(extra?: Parameters<typeof addonArchive>[0]["extra"]) {
  return { archive: addonArchive({ target: "portable", entry: "fab-mill.js", entryData: FAKE_FAB_MILL_SERVER, ...(extra ? { extra } : {}) }), entry: "fab-mill.js" };
}

async function addonFor(env: NodeJS.ProcessEnv, opts: { process?: FabMillProcess; token?: string | null; fetch?: typeof fetch; target?: string } = {}) {
  const root = join(await temp(), "addons", "fab-mill");
  const states: FabMillState[] = [];
  const addon = new FabMillAddon({
    root,
    target: opts.target ?? "plan9-mips",
    process: opts.process ?? fakeProcess(),
    env,
    token: async () => opts.token ?? null,
    log: () => {},
    freeBytes: async () => 10 * 1024 ** 3,
    now: () => new Date("2026-12-18T12:00:00Z"),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    changed: (s) => states.push(s),
  });
  return { addon, root, states };
}

describe("FabMillAddon install", () => {
  test("downloads with progress, verifies, installs atomically and uninstalls", async () => {
    const rel = releaseServer({ archives: { portable: portableArchive() } });
    const { addon, root, states } = await addonFor({ FABDESK_FAB_MILL_MANIFEST_URL: rel.manifestUrl });
    expect((await addon.getStatus()).status).toBe("not_installed");
    const done = await addon.install();
    expect(done.status).toBe("installed");
    expect(done.installed).toMatchObject({ version: "0.1.0", tag: "v0.1.0", target: "portable", entry: "fab-mill.js", commit: TEST_COMMIT });
    expect(done.installed?.entrySha256).toBe(sha256(FAKE_FAB_MILL_SERVER));
    const statuses = states.map((s) => s.status);
    expect(statuses).toContain("checking");
    expect(statuses).toContain("downloading");
    expect(statuses).toContain("verifying");
    const last = states.filter((s) => s.status === "downloading").at(-1);
    expect(last?.progress?.received).toBe(last?.progress?.total);
    expect((await readdir(root)).sort()).toEqual(["current"]);
    expect((await readdir(join(root, "current"))).sort()).toEqual(["addon.json", "examples", "fab-mill.js", "install.json"]);
    expect(rel.seen.every((r) => r.auth === null)).toBe(true);

    // A fresh manager (next app launch) re-verifies what is on disk.
    const again = new FabMillAddon({ root, target: "plan9-mips", process: fakeProcess() });
    expect((await again.getStatus()).installed?.version).toBe("0.1.0");

    const removed = await addon.uninstall();
    expect(removed.status).toBe("not_installed");
    expect(await readdir(root)).toEqual([]);
  });

  test("picks the host build when the release has one", async () => {
    const native = addonArchive({ target: HOST, entry: expectedEntry(HOST), entryData: "#!/bin/sh\nexit 0\n" });
    const rel = releaseServer({ archives: { [HOST]: { archive: native, entry: expectedEntry(HOST) }, portable: portableArchive() } });
    const { addon } = await addonFor({ FABDESK_FAB_MILL_MANIFEST_URL: rel.manifestUrl }, { target: HOST });
    const done = await addon.install();
    expect(done.installed?.target).toBe(HOST);
    expect(rel.seen.some((r) => r.path.endsWith(`fab-mill-${HOST}.tar.gz`))).toBe(true);
    expect(rel.seen.some((r) => r.path.endsWith("fab-mill-portable.tar.gz"))).toBe(false);
  });

  test("rejects an archive whose SHA-256 differs from the manifest, keeping the previous install", async () => {
    const good = releaseServer({ archives: { portable: portableArchive() } });
    const { addon, root } = await addonFor({ FABDESK_FAB_MILL_MANIFEST_URL: good.manifestUrl });
    await addon.install();
    const before = await readFile(join(root, "current", "install.json"), "utf8");

    // Same length, one flipped byte: only the hash can tell.
    const tampered = releaseServer({
      archives: { portable: portableArchive() },
      tamper: (_t, archive) => {
        const copy = Buffer.from(archive);
        copy[copy.length - 10] = copy[copy.length - 10]! ^ 0xff;
        return copy;
      },
    });
    const { addon: second } = await addonFor({ FABDESK_FAB_MILL_MANIFEST_URL: tampered.manifestUrl });
    const failed = await second.install();
    expect(failed.status).toBe("error");
    expect(failed.message).toMatch(/SHA-256/);

    // Retarget the first manager at the tampered release: its good install survives.
    const env = { FABDESK_FAB_MILL_MANIFEST_URL: tampered.manifestUrl };
    const retry = new FabMillAddon({ root, target: "plan9-mips", process: fakeProcess(), env, token: async () => null, freeBytes: async () => 1e12 });
    const result = await retry.install();
    expect(result.status).toBe("error");
    expect(result.installed?.version).toBe("0.1.0");
    expect(await readFile(join(root, "current", "install.json"), "utf8")).toBe(before);
    expect((await readdir(root)).sort()).toEqual(["current"]);
  });

  test("rejects an entry whose SHA-256 differs from addon.json", async () => {
    const archive = addonArchive({ target: "portable", entry: "fab-mill.js", entryData: FAKE_FAB_MILL_SERVER, addonSha: "0".repeat(64) });
    const rel = releaseServer({ archives: { portable: { archive, entry: "fab-mill.js" } } });
    const { addon, root } = await addonFor({ FABDESK_FAB_MILL_MANIFEST_URL: rel.manifestUrl });
    const failed = await addon.install();
    expect(failed.status).toBe("error");
    expect(failed.message).toMatch(/entry failed its SHA-256/);
    expect(await readdir(root)).toEqual([]);
  });

  test("rejects an archive with a traversal entry even when its hash matches", async () => {
    const rel = releaseServer({ archives: { portable: portableArchive([{ name: "../escape", data: "x" }]) } });
    const { addon, root } = await addonFor({ FABDESK_FAB_MILL_MANIFEST_URL: rel.manifestUrl });
    const failed = await addon.install();
    expect(failed.message).toMatch(/Unsafe path/);
    expect(await readdir(join(root, ".."))).toEqual(["fab-mill"]);
  });

  test("rejects addon.json from another release", async () => {
    const archive = addonArchive({ target: "portable", entry: "fab-mill.js", entryData: FAKE_FAB_MILL_SERVER, version: "0.0.1" });
    const rel = releaseServer({ archives: { portable: { archive, entry: "fab-mill.js" } } });
    const { addon } = await addonFor({ FABDESK_FAB_MILL_MANIFEST_URL: rel.manifestUrl });
    expect((await addon.install()).message).toMatch(/addon.json does not match/);
  });

  test("the default path is the anonymous public github.com download, with no API call and no token", async () => {
    const portable = portableArchive();
    const requests: Array<{ url: string; auth: string | null }> = [];
    // Stand in for github.com: the real manifest URL and the release asset URLs it lists.
    const github: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      requests.push({ url, auth: new Headers(init?.headers).get("authorization") });
      if (url === FAB_MILL_MANIFEST_URL)
        return Response.json(manifestFor(RELEASE_BASE, { portable }));
      if (url === `${RELEASE_BASE}fab-mill-portable.tar.gz`) return new Response(portable.archive);
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;
    const lines: string[] = [];
    const root = join(await temp(), "addons", "fab-mill");
    let tokenAsked = false;
    const addon = new FabMillAddon({
      root,
      target: "plan9-mips",
      process: fakeProcess(),
      env: { GITHUB_TOKEN: "ghp_must_not_be_sent_0123456789" },
      token: async () => {
        tokenAsked = true;
        return "ghp_must_not_be_sent_0123456789";
      },
      fetch: github,
      log: (l) => lines.push(l),
      freeBytes: async () => 1e12,
    });
    const done = await addon.install();
    expect(done.status).toBe("installed");
    expect(FAB_MILL_MANIFEST_URL).toBe("https://github.com/fabPlane/fabmill/releases/latest/download/manifest.json");
    expect(requests.map((r) => r.url)).toEqual([FAB_MILL_MANIFEST_URL, `${RELEASE_BASE}fab-mill-portable.tar.gz`]);
    expect(requests.every((r) => r.auth === null)).toBe(true);
    expect(tokenAsked).toBe(false);
    expect(lines.join("\n")).toContain(`manifest (public, unauthenticated): GET ${FAB_MILL_MANIFEST_URL}`);
    expect(lines.join("\n")).not.toContain("fallback");
    expect(lines.join("\n")).not.toContain("ghp_");
  });

  test("resolveGitHubToken reads only the environment", () => {
    expect(resolveGitHubToken({})).toBeNull();
    expect(resolveGitHubToken({ GH_TOKEN: " abc " })).toBe("abc");
    expect(resolveGitHubToken({ GITHUB_TOKEN: "x", GH_TOKEN: "y" })).toBe("x");
    expect(loggableUrl("https://objects.example/x/y?sig=secret&token=1")).toBe("https://objects.example/x/y");
  });

  test("a private mirror uses the token on the GitHub API only, never on the redirected download", async () => {
    const token = "ghp_testtoken_0123456789abcdefABCDEF";
    const rel = releaseServer({ archives: { portable: portableArchive() }, token });
    // github.com answers 404 for a private release; route it to the mock.
    const github: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://github.com/")) {
        rel.seen.push({ path: url, auth: new Headers(init?.headers).get("authorization"), accept: null, host: "github.com" });
        return new Response("Not Found", { status: 404 });
      }
      return fetch(input, init);
    }) as typeof fetch;
    const { addon, states } = await addonFor({ FABDESK_FAB_MILL_RELEASE_API_URL: rel.apiUrl }, { token, fetch: github });
    const done = await addon.install();
    expect(done).toMatchObject({ status: "installed" });
    expect(rel.seen.some((r) => r.path === FAB_MILL_MANIFEST_URL)).toBe(true);
    for (const request of rel.seen) {
      const api = request.path.startsWith("/repos/");
      expect(request.auth).toBe(api ? `Bearer ${token}` : null);
    }
    expect(rel.seen.filter((r) => r.path.startsWith("/repos/fabPlane/fabmill/releases/assets/")).every((r) => r.accept === "application/octet-stream")).toBe(true);
    expect(rel.seen.some((r) => r.path === "/signed/fab-mill-portable.tar.gz")).toBe(true);
    expect(JSON.stringify(states)).not.toContain(token);
  });

  test("a missing release without a token never asks gh and explains where it looked", async () => {
    const notFound = (async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch;
    const { addon } = await addonFor({}, { fetch: notFound, token: null });
    const failed = await addon.install();
    expect(failed.status).toBe("error");
    expect(failed.message).toContain("https://github.com/fabPlane/fabmill/releases");
    expect(failed.message).toMatch(/GITHUB_TOKEN or GH_TOKEN/);
  });

  test("an install modified on disk fails verification and never launches", async () => {
    const rel = releaseServer({ archives: { portable: portableArchive() } });
    const proc = fakeProcess();
    const { addon, root } = await addonFor({ FABDESK_FAB_MILL_MANIFEST_URL: rel.manifestUrl }, { process: proc });
    await addon.install();
    await writeFile(join(root, "current", "fab-mill.js"), "console.log('modified')");
    await expect(verifyInstall(join(root, "current"))).rejects.toThrow(/SHA-256/);
    const failed = await addon.start();
    expect(failed.status).toBe("error");
    expect(failed.message).toMatch(/failed verification/);
    expect(proc.started).toBe(0);
  });

  test("start, stop and an unexpected exit move between installed and running", async () => {
    const rel = releaseServer({ archives: { portable: portableArchive() } });
    const proc = fakeProcess();
    const { addon } = await addonFor({ FABDESK_FAB_MILL_MANIFEST_URL: rel.manifestUrl }, { process: proc });
    expect((await addon.start()).message).toMatch(/not installed/);
    await addon.install();
    const running = await addon.start();
    expect(running.status).toBe("running");
    expect(running.running?.bridgeUrl).toBe("http://127.0.0.1:5555/bridge");
    expect((await addon.start()).status).toBe("running");
    expect(proc.started).toBe(1);
    expect((await addon.stop()).status).toBe("installed");
    await addon.start();
    proc.exit?.("fab_mill stopped unexpectedly (exit code 1)");
    expect(addon.state()).toMatchObject({ status: "installed", message: "fab_mill stopped unexpectedly (exit code 1)" });
  });

  test("leftover staging directories from an interrupted install are cleaned up", async () => {
    const { root } = await addonFor({});
    await mkdir(join(root, ".staging-1-abcd"), { recursive: true });
    await mkdir(join(root, ".download-1-abcd"), { recursive: true });
    const addon = new FabMillAddon({ root, target: "plan9-mips", process: fakeProcess() });
    expect((await addon.getStatus()).status).toBe("not_installed");
    expect(await readdir(root)).toEqual([]);
  });
});

describe("mock GitHub Release → install → launch → /bridge/health → stop", () => {
  test("portable bundle under Bun", async () => {
    const rel = releaseServer({ archives: { portable: portableArchive() } });
    const env = { ...process.env, BUN_PATH: process.execPath, GITHUB_TOKEN: "ghp_should_not_leak_0123456789" };
    const supervisor = new FabMillSupervisor({ env, log: () => {} });
    supervisors.push(supervisor);
    const { addon } = await addonFor({ FABDESK_FAB_MILL_MANIFEST_URL: rel.manifestUrl }, { process: supervisor });
    expect((await addon.install()).status).toBe("installed");
    const running = await addon.start();
    expect(running.status).toBe("running");
    const { url, bridgeUrl, port } = running.running!;
    expect(url).toBe(`http://127.0.0.1:${port}`);
    expect(await (await fetch(`${bridgeUrl}/health`)).json()).toMatchObject({ ok: true });
    expect(await (await fetch(url)).text()).toContain("fab_mill");
    const pid = supervisor.pid!;
    expect((await addon.stop()).status).toBe("installed");
    expect(() => process.kill(pid, 0)).toThrow();
    await expect(fetch(`${bridgeUrl}/health`, { signal: AbortSignal.timeout(500) })).rejects.toThrow();
  }, 30_000);

  test("native executable for this host", async () => {
    if (process.platform === "win32") return;
    const dir = await temp();
    const server = join(dir, "server.js");
    await writeFile(server, FAKE_FAB_MILL_SERVER);
    const script = `#!/bin/sh\nexec "${process.execPath}" "${server}" "$@"\n`;
    const entry = expectedEntry(HOST);
    const archive = addonArchive({ target: HOST, entry, entryData: script });
    const rel = releaseServer({ archives: { [HOST]: { archive, entry } } });
    const supervisor = new FabMillSupervisor({ log: () => {} });
    supervisors.push(supervisor);
    const { addon, root } = await addonFor({ FABDESK_FAB_MILL_MANIFEST_URL: rel.manifestUrl }, { process: supervisor, target: HOST });
    expect((await addon.install()).installed?.target).toBe(HOST);
    expect((await stat(join(root, "current", entry))).mode & 0o111).not.toBe(0);
    const running = await addon.start();
    expect(running.status).toBe("running");
    expect((await fetch(`${running.running!.bridgeUrl}/health`)).ok).toBe(true);
    await addon.shutdown();
  }, 30_000);

  test("quitting while a launch is still being prepared starts nothing", async () => {
    const rel = releaseServer({ archives: { portable: portableArchive() } });
    const supervisor = new FabMillSupervisor({ env: { ...process.env, BUN_PATH: process.execPath }, log: () => {} });
    supervisors.push(supervisor);
    const { addon } = await addonFor({ FABDESK_FAB_MILL_MANIFEST_URL: rel.manifestUrl }, { process: supervisor });
    const { installed } = await addon.install();
    // Before the check of the installed files finishes…
    const launch = addon.start();
    await addon.shutdown();
    expect((await launch).status).not.toBe("running");
    expect(supervisor.pid).toBeUndefined();
    // …and while the port is being chosen.
    const direct = supervisor.start({ dir: addon.installDir, installed: installed! });
    await Promise.resolve();
    await supervisor.stop();
    await expect(direct).rejects.toThrow("stopped before it started");
    expect(supervisor.pid).toBeUndefined();
  }, 30_000);

  test("an entry that exits during startup reports its output", async () => {
    if (process.platform === "win32") return;
    const entry = expectedEntry(HOST);
    const archive = addonArchive({ target: HOST, entry, entryData: "#!/bin/sh\necho 'boom: no license' >&2\nexit 7\n" });
    const rel = releaseServer({ archives: { [HOST]: { archive, entry } } });
    const supervisor = new FabMillSupervisor({ log: () => {} });
    supervisors.push(supervisor);
    const { addon } = await addonFor({ FABDESK_FAB_MILL_MANIFEST_URL: rel.manifestUrl }, { process: supervisor, target: HOST });
    await addon.install();
    const failed = await addon.start();
    expect(failed.status).toBe("error");
    expect(failed.message).toMatch(/exit code 7.*boom/);
    expect(failed.installed?.version).toBe("0.1.0");
  }, 30_000);
});
