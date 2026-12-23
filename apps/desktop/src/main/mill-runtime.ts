/**
 * On-demand PCB milling add-on (`fab_mill`, public source at github.com/fabPlane/fabmill), installed
 * from that repository's GitHub Releases.
 *
 * Main-process policy, never renderer input: the repository, the manifest URL, which artifact URLs
 * are trusted, and where the add-on lives (`<userData>/addons/fab-mill/`). An install
 *  1. reads the release's `manifest.json` and validates it against that policy,
 *  2. picks `${platform}-${arch}` (else the `portable` Bun bundle),
 *  3. downloads it with progress, checking size and SHA-256 against the manifest,
 *  4. extracts it safely into a staging directory (`mill-archive.ts`),
 *  5. checks `addon.json` against the manifest and the entry's SHA-256 against `addon.json`,
 *  6. swaps the staging directory into place atomically (the previous install survives failures).
 * Every launch re-hashes the entry first, so an install modified on disk never starts.
 *
 * The primary path is the anonymous public download: `releases/latest/download/manifest.json` and
 * the artifact URLs the manifest lists. Only when github.com answers 401/403/404 and a token is
 * already set in `GITHUB_TOKEN` / `GH_TOKEN` does it retry through the authenticated GitHub API
 * (release/asset endpoints only, never the download host the API redirects to). The `gh` CLI is
 * never invoked. Each request is logged as `[fab-mill]` with its path kind and URL (no query string,
 * no token).
 * `FABDESK_FAB_MILL_MANIFEST_URL` / `FABDESK_FAB_MILL_RELEASE_API_URL` override the endpoints for
 * local testing (https, or http on loopback).
 */
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, rename, rm, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  FabMillInstalled,
  type FabMillRunning,
  type FabMillState,
} from "@fabdesk/protocol";
import { extractAddonArchive, sha256File } from "./mill-archive";

export const FAB_MILL_REPOSITORY = "fabPlane/fabmill";
export const FAB_MILL_REPOSITORY_URL = `https://github.com/${FAB_MILL_REPOSITORY}`;
export const FAB_MILL_MANIFEST_URL = `${FAB_MILL_REPOSITORY_URL}/releases/latest/download/manifest.json`;
export const FAB_MILL_RELEASE_API_URL = `https://api.github.com/repos/${FAB_MILL_REPOSITORY}/releases/latest`;
export const FAB_MILL_HEALTH_PATH = "/bridge/health";
const MAX_ARTIFACT_BYTES = 1_000_000_000;
const MAX_INSTALLED_BYTES = 2_000_000_000;

export interface FabMillArtifact {
  filename: string;
  url: string;
  sha256: string;
  size: number;
  entry: string;
}
export interface FabMillManifest {
  format: 1;
  version: string;
  tag: string;
  commit: string;
  artifacts: Record<string, FabMillArtifact>;
}
export interface FabMillAddonJson {
  format: 1;
  name: "fab-mill";
  version: string;
  commit: string;
  target: string;
  entry: string;
  sha256: string;
  health: string;
}

const SHA256 = /^[a-f0-9]{64}$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const TARGET = /^(?:darwin|linux|win32)-(?:arm64|x64)$/;

/** The entry an artifact must declare: a Bun bundle for `portable`, else the executable. */
export function expectedEntry(target: string): string {
  if (target === "portable") return "fab-mill.js";
  return target.startsWith("win32-") ? "fab-mill.exe" : "fab-mill";
}

function isLoopback(url: URL): boolean {
  return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
}

/** https anywhere, plain http only on loopback (local mock servers). */
export function allowedEndpoint(raw: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (url.username || url.password) throw new Error(`${label} must not carry credentials`);
  if (url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url))) return url;
  throw new Error(`${label} must be https (or http on loopback)`);
}

/** Download prefixes trusted for artifacts of `tag`: the release itself, plus an override's directory. */
export function trustedArtifactBases(tag: string, manifestOverride?: string): string[] {
  const bases = [`${FAB_MILL_REPOSITORY_URL}/releases/download/${tag}/`];
  if (manifestOverride) bases.push(new URL(".", allowedEndpoint(manifestOverride, "FABDESK_FAB_MILL_MANIFEST_URL")).href);
  return bases;
}

export function validateFabMillManifest(raw: unknown, manifestOverride?: string): FabMillManifest {
  const m = raw as Partial<FabMillManifest> | null;
  if (!m || typeof m !== "object" || m.format !== 1)
    throw new Error("Unsupported fab_mill manifest format");
  if (typeof m.version !== "string" || !VERSION.test(m.version))
    throw new Error("Invalid fab_mill manifest version");
  if (m.tag !== `v${m.version}`) throw new Error("fab_mill manifest tag does not match its version");
  if (typeof m.commit !== "string" || !/^[a-f0-9]{40}$/.test(m.commit))
    throw new Error("Invalid fab_mill manifest commit");
  if (!m.artifacts || typeof m.artifacts !== "object" || Array.isArray(m.artifacts))
    throw new Error("fab_mill manifest lists no artifacts");
  const bases = trustedArtifactBases(m.tag, manifestOverride);
  const artifacts: Record<string, FabMillArtifact> = {};
  for (const [target, value] of Object.entries(m.artifacts)) {
    if (target !== "portable" && !TARGET.test(target)) continue; // future targets are ignored
    const a = value as Partial<FabMillArtifact> | null;
    const filename = `fab-mill-${target}.tar.gz`;
    if (
      !a ||
      a.filename !== filename ||
      typeof a.url !== "string" ||
      !bases.some((base) => a.url === base + filename) ||
      typeof a.sha256 !== "string" ||
      !SHA256.test(a.sha256) ||
      !Number.isSafeInteger(a.size) ||
      (a.size as number) < 1 ||
      (a.size as number) > MAX_ARTIFACT_BYTES ||
      a.entry !== expectedEntry(target)
    )
      throw new Error(`Invalid or untrusted fab_mill artifact for ${target}`);
    artifacts[target] = {
      filename,
      url: a.url,
      sha256: a.sha256,
      size: a.size as number,
      entry: a.entry,
    };
  }
  if (Object.keys(artifacts).length === 0) throw new Error("fab_mill manifest lists no artifacts");
  return { format: 1, version: m.version, tag: m.tag, commit: m.commit, artifacts };
}

/** `${platform}-${arch}` when the release has it, else the portable bundle. */
export function pickArtifact(
  manifest: FabMillManifest,
  target: string,
): { target: string; artifact: FabMillArtifact } {
  const native = manifest.artifacts[target];
  if (native) return { target, artifact: native };
  const portable = manifest.artifacts["portable"];
  if (portable) return { target: "portable", artifact: portable };
  throw new Error(`fab_mill ${manifest.version} has no build for ${target}`);
}

export function validateAddonJson(
  raw: unknown,
  expected: { version: string; commit: string; target: string; entry: string },
): FabMillAddonJson {
  const a = raw as Partial<FabMillAddonJson> | null;
  if (
    !a ||
    a.format !== 1 ||
    a.name !== "fab-mill" ||
    a.version !== expected.version ||
    a.commit !== expected.commit ||
    a.target !== expected.target ||
    a.entry !== expected.entry ||
    typeof a.sha256 !== "string" ||
    !SHA256.test(a.sha256) ||
    a.health !== FAB_MILL_HEALTH_PATH
  )
    throw new Error("fab_mill addon.json does not match the release manifest");
  return a as FabMillAddonJson;
}

async function readBounded(response: Response, limit: number, label: string): Promise<Buffer> {
  if (!response.body) throw new Error(`Empty ${label}`);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    length += chunk.length;
    if (length > limit) throw new Error(`${label} is too large`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * `GITHUB_TOKEN`, else `GH_TOKEN`; null when neither is set. Only used for the secondary
 * authenticated fallback; never logged, never read from the `gh` CLI.
 */
export function resolveGitHubToken(env: NodeJS.ProcessEnv = process.env): string | null {
  return env["GITHUB_TOKEN"]?.trim() || env["GH_TOKEN"]?.trim() || null;
}

/** A URL safe to log: origin and path only (signed download URLs carry credentials in the query). */
export function loggableUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "<invalid url>";
  }
}

const AUTH_STATUSES = new Set([401, 403, 404]);

interface ReleaseAsset {
  name: string;
  url: string;
}

/**
 * Fetches release metadata and assets. Primary: the anonymous public github.com URLs. Secondary,
 * only on 401/403/404 with `GITHUB_TOKEN` / `GH_TOKEN` set: the authenticated GitHub API.
 */
export class FabMillReleaseClient {
  private assets: Map<string, string> | null = null;
  private token: string | null | undefined;
  private readonly manifestUrl: string;
  private readonly apiUrl: URL;
  constructor(
    private readonly deps: {
      fetch: typeof fetch;
      env: NodeJS.ProcessEnv;
      token?: () => Promise<string | null>;
      log?: (line: string) => void;
    },
  ) {
    const override = deps.env["FABDESK_FAB_MILL_MANIFEST_URL"]?.trim();
    this.manifestUrl = override
      ? allowedEndpoint(override, "FABDESK_FAB_MILL_MANIFEST_URL").href
      : FAB_MILL_MANIFEST_URL;
    this.apiUrl = allowedEndpoint(
      deps.env["FABDESK_FAB_MILL_RELEASE_API_URL"]?.trim() || FAB_MILL_RELEASE_API_URL,
      "FABDESK_FAB_MILL_RELEASE_API_URL",
    );
  }

  get manifestOverride(): string | undefined {
    return this.manifestUrl === FAB_MILL_MANIFEST_URL ? undefined : this.manifestUrl;
  }

  private get kind(): string {
    return this.manifestOverride ? "FABDESK_FAB_MILL_MANIFEST_URL override, unauthenticated" : "public, unauthenticated";
  }

  private log(line: string): void {
    (this.deps.log ?? ((l: string) => console.info(l)))(`[fab-mill] ${line}`);
  }

  private async githubToken(): Promise<string | null> {
    if (this.token === undefined)
      this.token = this.deps.token ? await this.deps.token() : resolveGitHubToken(this.deps.env);
    return this.token;
  }

  private async releaseAssets(signal?: AbortSignal): Promise<Map<string, string>> {
    if (this.assets) return this.assets;
    const token = await this.githubToken();
    if (!token)
      throw new Error(
        `No downloadable fab_mill release was found at ${FAB_MILL_REPOSITORY_URL}/releases. Check your connection and retry; for a private mirror set GITHUB_TOKEN or GH_TOKEN.`,
      );
    this.log(`authenticated GitHub API fallback: ${loggableUrl(this.apiUrl.href)}`);
    const response = await this.deps.fetch(this.apiUrl.href, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
      signal: signal ?? AbortSignal.timeout(15_000),
    });
    if (!response.ok)
      throw new Error(
        response.status === 401 || response.status === 404
          ? `GitHub denied access to the fab_mill release (${response.status}). Check that GITHUB_TOKEN / GH_TOKEN can read ${FAB_MILL_REPOSITORY}.`
          : `fab_mill release lookup failed (${response.status})`,
      );
    const release = JSON.parse((await readBounded(response, 2 * 1024 * 1024, "fab_mill release metadata")).toString("utf8")) as {
      assets?: Array<Partial<ReleaseAsset>>;
    };
    const prefix = `${this.apiUrl.origin}/repos/${FAB_MILL_REPOSITORY}/releases/assets/`;
    const assets = new Map<string, string>();
    for (const asset of release.assets ?? [])
      if (typeof asset.name === "string" && typeof asset.url === "string" && asset.url.startsWith(prefix) && /^\d+$/.test(asset.url.slice(prefix.length)))
        assets.set(asset.name, asset.url);
    this.assets = assets;
    return assets;
  }

  /**
   * One asset through the API (`Accept: application/octet-stream`). GitHub answers with a redirect
   * to a signed download URL, which is followed by hand without the token.
   */
  private async apiAsset(name: string, signal?: AbortSignal): Promise<Response> {
    const url = (await this.releaseAssets(signal)).get(name);
    if (!url) throw new Error(`The fab_mill release has no ${name}`);
    const token = await this.githubToken();
    const response = await this.deps.fetch(url, {
      headers: {
        accept: "application/octet-stream",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
      redirect: "manual",
      ...(signal ? { signal } : {}),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error(`fab_mill ${name} redirect has no location`);
      const target = allowedEndpoint(new URL(location, url).href, "fab_mill download redirect");
      this.log(`authenticated fallback: following the signed ${name} redirect without the token to ${loggableUrl(target.href)}`);
      return this.deps.fetch(target.href, { ...(signal ? { signal } : {}) });
    }
    return response;
  }

  async manifest(): Promise<FabMillManifest> {
    this.log(`manifest (${this.kind}): GET ${loggableUrl(this.manifestUrl)}`);
    let response = await this.deps.fetch(this.manifestUrl, { signal: AbortSignal.timeout(15_000) });
    this.log(`manifest (${this.kind}): ${response.status}`);
    if (!response.ok && AUTH_STATUSES.has(response.status) && !this.manifestOverride) {
      await response.body?.cancel().catch(() => {});
      response = await this.apiAsset("manifest.json", AbortSignal.timeout(15_000));
    }
    if (!response.ok)
      throw new Error(
        response.status === 404
          ? `No fab_mill release has been published at ${FAB_MILL_REPOSITORY_URL}/releases yet.`
          : `fab_mill manifest download failed (${response.status})`,
      );
    const text = (await readBounded(response, 64 * 1024, "fab_mill manifest")).toString("utf8");
    return validateFabMillManifest(JSON.parse(text), this.manifestOverride);
  }

  /** The artifact body: its public URL first, else (token set, public URL refused) through the API. */
  async artifact(artifact: FabMillArtifact, signal: AbortSignal): Promise<Response> {
    if (!this.assets) {
      this.log(`artifact (${this.kind}): GET ${loggableUrl(artifact.url)}`);
      const response = await this.deps.fetch(artifact.url, { signal });
      this.log(`artifact (${this.kind}): ${response.status}`);
      if (response.ok || !AUTH_STATUSES.has(response.status) || this.manifestOverride) return response;
      await response.body?.cancel().catch(() => {});
    }
    return this.apiAsset(artifact.filename, signal);
  }
}

/** Starts and stops the installed add-on (`mill-supervisor.ts`); injected so tests can fake it. */
export interface FabMillProcess {
  start(install: { dir: string; installed: FabMillInstalled }): Promise<FabMillRunning>;
  stop(): Promise<void>;
  /** Called by the process host when the add-on exits on its own. */
  onExit(cb: (message: string) => void): void;
}

export interface FabMillAddonDeps {
  /** `<userData>/addons/fab-mill` */
  root: string;
  target: string;
  process: FabMillProcess;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  token?: () => Promise<string | null>;
  log?: (line: string) => void;
  freeBytes?: () => Promise<number>;
  now?: () => Date;
  changed?(state: FabMillState): void;
}

/** Install/uninstall/start/stop state machine behind the `fabdesk:fab-mill-*` IPC channels. */
export class FabMillAddon {
  private current: FabMillState = { status: "not_installed" };
  private installed: FabMillInstalled | null = null;
  private operation: Promise<FabMillState> | null = null;
  private initialized: Promise<void> | null = null;
  private shuttingDown = false;

  constructor(private readonly deps: FabMillAddonDeps) {
    deps.process.onExit((message) => {
      if (this.current.status !== "running") return;
      this.set(this.idle(message));
    });
  }

  get installDir(): string {
    return join(this.deps.root, "current");
  }

  state(): FabMillState {
    return this.current;
  }

  private set(state: FabMillState): FabMillState {
    this.current = state;
    this.deps.changed?.(state);
    return state;
  }

  private idle(message?: string): FabMillState {
    return this.installed
      ? { status: "installed", installed: this.installed, ...(message ? { message } : {}) }
      : { status: "not_installed", ...(message ? { message } : {}) };
  }

  /** Serialises install/uninstall/start/stop: a second click joins the running operation. */
  private exclusive(work: () => Promise<FabMillState>): Promise<FabMillState> {
    if (this.operation) return this.operation;
    const task = (async () => {
      await this.initialize();
      return work();
    })();
    this.operation = task;
    void task.finally(() => {
      if (this.operation === task) this.operation = null;
    }).catch(() => {});
    return task;
  }

  /** Cleans leftovers of interrupted installs and verifies what is installed. */
  initialize(): Promise<void> {
    this.initialized ??= (async () => {
      await mkdir(this.deps.root, { recursive: true, mode: 0o700 });
      for (const name of await readdir(this.deps.root))
        if (name.startsWith(".staging-") || name.startsWith(".download-") || name.startsWith(".previous-"))
          await rm(join(this.deps.root, name), { recursive: true, force: true });
      try {
        this.installed = await verifyInstall(this.installDir);
        this.set(this.idle());
      } catch (e) {
        this.installed = null;
        const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
        this.set(missing ? { status: "not_installed" } : { status: "error", message: `Installed fab_mill failed verification: ${errorText(e)}. Reinstall or uninstall it.` });
      }
    })();
    return this.initialized;
  }

  async getStatus(): Promise<FabMillState> {
    await this.initialize();
    return this.current;
  }

  install(): Promise<FabMillState> {
    return this.exclusive(() => this.installInner());
  }

  private async installInner(): Promise<FabMillState> {
    if (this.current.status === "running") await this.stopInner();
    const env = this.deps.env ?? process.env;
    const work = join(this.deps.root, `.download-${process.pid}-${randomBytes(4).toString("hex")}`);
    const staging = join(this.deps.root, `.staging-${process.pid}-${randomBytes(4).toString("hex")}`);
    try {
      this.set({ status: "checking", ...(this.installed ? { installed: this.installed } : {}) });
      const client = new FabMillReleaseClient({
        fetch: this.deps.fetch ?? fetch,
        env,
        ...(this.deps.token ? { token: this.deps.token } : {}),
        ...(this.deps.log ? { log: this.deps.log } : {}),
      });
      const manifest = await client.manifest();
      const { target, artifact } = pickArtifact(manifest, this.deps.target);
      const base = { version: manifest.version, target, ...(this.installed ? { installed: this.installed } : {}) };
      const free = this.deps.freeBytes
        ? await this.deps.freeBytes()
        : await statfs(this.deps.root).then((s) => s.bavail * s.bsize);
      if (free < artifact.size * 4 + 64 * 1024 * 1024)
        throw new Error("Not enough free disk space to download and install fab_mill");

      await mkdir(work, { recursive: true, mode: 0o700 });
      const archive = join(work, artifact.filename);
      this.set({ status: "downloading", ...base, progress: { received: 0, total: artifact.size } });
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 30 * 60_000);
      try {
        const response = await client.artifact(artifact, abort.signal);
        if (!response.ok || !response.body) throw new Error(`fab_mill download failed (${response.status})`);
        const hash = createHash("sha256");
        const file = await open(archive, "wx", 0o600);
        let received = 0;
        let reported = 0;
        try {
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            received += chunk.length;
            if (received > artifact.size) throw new Error("fab_mill download is larger than its manifest says");
            hash.update(chunk);
            await file.write(chunk);
            if (received - reported >= 256 * 1024 || received === artifact.size) {
              reported = received;
              this.set({ status: "downloading", ...base, progress: { received, total: artifact.size } });
            }
          }
          await file.sync();
        } finally {
          await file.close();
        }
        if (received !== artifact.size) throw new Error("fab_mill download is incomplete");
        if (hash.digest("hex") !== artifact.sha256)
          throw new Error("fab_mill download failed its SHA-256 check; nothing was installed");
      } finally {
        clearTimeout(timer);
      }

      this.set({ status: "verifying", ...base });
      await mkdir(staging, { mode: 0o700 });
      await extractAddonArchive(archive, staging, { maxBytes: MAX_INSTALLED_BYTES });
      const addon = validateAddonJson(JSON.parse(await readFile(join(staging, "addon.json"), "utf8")), {
        version: manifest.version,
        commit: manifest.commit,
        target,
        entry: artifact.entry,
      });
      const entry = join(staging, addon.entry);
      if (!(await lstat(entry)).isFile()) throw new Error("fab_mill entry is not a regular file");
      if ((await sha256File(entry)) !== addon.sha256)
        throw new Error("fab_mill entry failed its SHA-256 check; nothing was installed");
      const record: FabMillInstalled = {
        version: manifest.version,
        tag: manifest.tag,
        commit: manifest.commit,
        target,
        entry: addon.entry,
        archiveSha256: artifact.sha256,
        entrySha256: addon.sha256,
        installedAt: (this.deps.now?.() ?? new Date()).toISOString(),
      };
      await writeFile(join(staging, "install.json"), JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
      await swapInto(staging, this.installDir, this.deps.root);
      this.installed = await verifyInstall(this.installDir);
      return this.set({ status: "installed", installed: this.installed });
    } catch (e) {
      return this.set({ ...this.idle(), status: "error", message: errorText(e) });
    } finally {
      await rm(work, { recursive: true, force: true });
      await rm(staging, { recursive: true, force: true });
    }
  }

  uninstall(): Promise<FabMillState> {
    return this.exclusive(async () => {
      if (this.current.status === "running") await this.stopInner();
      this.set({ status: "uninstalling", ...(this.installed ? { installed: this.installed } : {}) });
      try {
        const trash = join(this.deps.root, `.previous-${Date.now()}`);
        await rename(this.installDir, trash).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== "ENOENT") throw e;
        });
        await rm(trash, { recursive: true, force: true });
        this.installed = null;
        return this.set({ status: "not_installed" });
      } catch (e) {
        return this.set({ ...this.idle(), status: "error", message: errorText(e) });
      }
    });
  }

  start(): Promise<FabMillState> {
    return this.exclusive(async () => {
      if (this.current.status === "running") return this.current;
      try {
        // Re-verify on every launch: never run an entry that changed after install.
        this.installed = await verifyInstall(this.installDir);
      } catch (e) {
        this.installed = null;
        return this.set({
          status: "error",
          message: (e as NodeJS.ErrnoException).code === "ENOENT" ? "fab_mill is not installed" : `Installed fab_mill failed verification: ${errorText(e)}. Reinstall it.`,
        });
      }
      const installed = this.installed;
      if (this.shuttingDown) return this.current;
      this.set({ status: "starting", installed });
      try {
        const running = await this.deps.process.start({ dir: this.installDir, installed });
        return this.set({ status: "running", installed, running });
      } catch (e) {
        await this.deps.process.stop().catch(() => {});
        return this.set({ status: "error", installed, message: errorText(e) });
      }
    });
  }

  stop(): Promise<FabMillState> {
    return this.exclusive(() => this.stopInner());
  }

  private async stopInner(): Promise<FabMillState> {
    if (this.current.status !== "running" && this.current.status !== "starting") {
      await this.deps.process.stop();
      return this.current.status === "error" ? this.current : this.set(this.idle());
    }
    this.set({ ...this.current, status: "stopping" });
    await this.deps.process.stop();
    return this.set(this.idle());
  }

  /** App quit: stop the process regardless of any in-flight operation, and let none start one. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await this.deps.process.stop();
  }
}

/** Reads and re-verifies an install: record, `addon.json`, and the entry's SHA-256. */
export async function verifyInstall(dir: string): Promise<FabMillInstalled> {
  const record = FabMillInstalled.parse(JSON.parse(await readFile(join(dir, "install.json"), "utf8")));
  if (record.entry !== expectedEntry(record.target)) throw new Error("unexpected entry");
  const addon = validateAddonJson(JSON.parse(await readFile(join(dir, "addon.json"), "utf8")), {
    version: record.version,
    commit: record.commit,
    target: record.target,
    entry: record.entry,
  });
  if (addon.sha256 !== record.entrySha256) throw new Error("addon.json checksum differs from the install record");
  const entry = join(dir, record.entry);
  if (!(await lstat(entry)).isFile()) throw new Error("entry is not a regular file");
  if ((await sha256File(entry)) !== record.entrySha256) throw new Error("entry SHA-256 mismatch");
  return record;
}

/** Atomically replaces `final` with `staging`; a previous install is restored on failure. */
async function swapInto(staging: string, final: string, root: string): Promise<void> {
  const previous = join(root, `.previous-${Date.now()}-${randomBytes(4).toString("hex")}`);
  let moved = false;
  try {
    await rename(final, previous);
    moved = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  try {
    await rename(staging, final);
  } catch (e) {
    if (moved) await rename(previous, final).catch(() => {});
    throw e;
  }
  if (moved) await rm(previous, { recursive: true, force: true });
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
