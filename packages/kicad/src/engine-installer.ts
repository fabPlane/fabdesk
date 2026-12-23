/**
 * Staged, verified, atomic engine pack installer with Ed25519 provenance verification,
 * rollback revalidation, strict path containment, and lock coordination.
 *
 * Layout under `<home>/engines/<packId>/`:
 *   versions/<version>-<shortSha>-<nonce>/   immutable extracted pack contents
 *   state.json                               atomically swapped pointer to `current` and `previous`
 *   .lock                                    cross-process install lock (PID + timestamp)
 *   .staging/<pid>-<nonce>/                  temporary download and extraction area
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import {
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  statfs,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  checkPackCompatibility,
  detectHostTarget,
  selectEnginePack,
  verifyEnginePackSignature,
  type EnginePackEntry,
  type EnginePackId,
  type EnginePackManifest,
  type EnginePostInstallCheck,
  type HostTarget,
} from "./engine-manifest";

export interface InstalledEngineVersion {
  version: string;
  artifactId: string;
  sha256: string;
  dir: string;
  executable?: string;
  postInstallChecks?: EnginePostInstallCheck[];
  installedAt: string;
}

export interface EnginePackState {
  id: EnginePackId;
  current: InstalledEngineVersion | null;
  previous: InstalledEngineVersion | null;
  lastError?: string;
}

export interface EngineInstallPlan {
  id: EnginePackId;
  displayName: string;
  version: string;
  artifactId: string;
  url: string;
  bytes: number;
  sha256: string;
  signed: boolean;
  license: EnginePackEntry["license"];
  dependencies: string[];
  installDir: string;
  reason: string;
  setupCommand: string;
}

export interface EngineVerificationResult {
  ok: boolean;
  checks: Array<{
    check: EnginePostInstallCheck;
    ok: boolean;
    detail?: string;
  }>;
}

export interface EngineInstallerDeps {
  home: string;
  env?: NodeJS.ProcessEnv;
  host?: HostTarget;
  fetchImpl?: typeof fetch;
  /** Trusted Ed25519 public keys (PEM) used to verify pack signatures before execution. */
  trustedPublicKeys?: string[];
  /** Explicit dev-only opt-in to allow unsigned manifests/packs (default false). */
  allowUnsigned?: boolean;
  /** Injectable dependency check (returns true if dependency is satisfied). */
  checkDependency?: (dep: string) => Promise<boolean> | boolean;
  /** Injectable free-space probe (returns available bytes for a path). */
  availableBytes?: (dir: string) => Promise<number>;
  /** Injectable archive extractor for tests. */
  extractArchive?: (
    format: EnginePackEntry["artifact"]["format"],
    archivePath: string,
    destDir: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  /** Lock wait timeout in ms (default 30_000). */
  lockTimeoutMs?: number;
}

export function enginesRoot(home: string): string {
  return join(home, "engines");
}

export function enginePackDir(home: string, id: EnginePackId): string {
  return join(enginesRoot(home), id);
}

export function engineStatePath(home: string, id: EnginePackId): string {
  return join(enginePackDir(home, id), "state.json");
}

export function readEnginePackState(home: string, id: EnginePackId): EnginePackState {
  const path = engineStatePath(home, id);
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as EnginePackState;
    if (parsed && parsed.id === id) {
      return {
        id,
        current: parsed.current ?? null,
        previous: parsed.previous ?? null,
        ...(parsed.lastError ? { lastError: parsed.lastError } : {}),
      };
    }
  } catch {
    // Missing or corrupt state file -> empty state.
  }
  return { id, current: null, previous: null };
}

/**
 * Returns the active managed install directory for `id` when present on disk.
 * Safe for offline restarts: reads only local state.json without network access.
 */
export function resolveManagedEngineDir(home: string, id: EnginePackId): string | null {
  const state = readEnginePackState(home, id);
  if (!state.current?.dir) return null;
  try {
    return statSync(state.current.dir).isDirectory() ? state.current.dir : null;
  } catch {
    return null;
  }
}

export function resolveManagedEngineExecutable(home: string, id: EnginePackId): string | null {
  const state = readEnginePackState(home, id);
  if (!state.current?.dir || !state.current.executable) return null;
  const full = resolveContainedPath(state.current.dir, state.current.executable);
  if (!full) return null;
  try {
    return statSync(full).isFile() ? full : null;
  } catch {
    return null;
  }
}

/** Strictly resolves `relPath` inside `rootDir`; returns null if it escapes `rootDir`. */
export function resolveContainedPath(rootDir: string, relPath: string): string | null {
  if (!relPath || relPath.includes("\0") || isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath)) {
    return null;
  }
  const normalizedRoot = resolve(rootDir);
  const target = resolve(normalizedRoot, relPath);
  const rel = relative(normalizedRoot, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return target;
}

/** Verifies every extracted file/symlink stays strictly contained inside `rootDir`. */
export function assertExtractedContainment(rootDir: string): void {
  const realRoot = realpathSync(rootDir);
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const lstat = lstatSync(full);
      if (lstat.isSymbolicLink()) {
        const realTarget = realpathSync(full);
        const rel = relative(realRoot, realTarget);
        if (rel.startsWith("..") || isAbsolute(rel)) {
          throw new Error(`extracted symlink escapes install root: ${entry}`);
        }
      } else if (lstat.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(realRoot);
}

async function writeStateAtomic(home: string, state: EnginePackState): Promise<void> {
  const dir = enginePackDir(home, state.id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = engineStatePath(home, state.id);
  const tmp = join(dir, `.state.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, target);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function acquirePackLock(
  dir: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<() => Promise<void>> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lockPath = join(dir, ".lock");
  const deadline = Date.now() + timeoutMs;

  while (true) {
    signal?.throwIfAborted();
    try {
      const handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }),
      );
      await handle.close();
      return async () => {
        await unlink(lockPath).catch(() => undefined);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const raw = await readFile(lockPath, "utf8");
        const parsed = JSON.parse(raw) as { pid?: number };
        if (parsed.pid && !isPidAlive(parsed.pid)) {
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch {
        // Lock file may have just been removed or partially written; retry.
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for concurrent engine install lock at ${lockPath}`);
      }
      await new Promise<void>((resolveWait, rejectWait) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolveWait();
        }, 50);
        const onAbort = () => {
          clearTimeout(timer);
          rejectWait(signal?.reason ?? new Error("engine install lock acquisition aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}

async function defaultAvailableBytes(dir: string): Promise<number> {
  let probe = dir;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const stats = await statfs(probe);
  return Number(stats.bavail) * Number(stats.bsize);
}

async function defaultExtractArchive(
  format: EnginePackEntry["artifact"]["format"],
  archivePath: string,
  destDir: string,
  signal?: AbortSignal,
): Promise<void> {
  await mkdir(destDir, { recursive: true });
  if (format === "file" || format === "jar") {
    const filename = archivePath.split(/[\\/]/).pop() ?? "artifact";
    const target = resolveContainedPath(destDir, filename);
    if (!target) throw new Error(`invalid artifact filename: ${filename}`);
    await rename(archivePath, target);
    if (format === "file") await chmod(target, 0o755).catch(() => undefined);
    return;
  }
  let cmd: string[];
  if (format === "tar.gz") cmd = ["tar", "-xzf", archivePath, "-C", destDir];
  else if (format === "tar.bz2") cmd = ["tar", "-xjf", archivePath, "-C", destDir];
  else {
    cmd =
      process.platform === "win32"
        ? [
            "powershell",
            "-NoProfile",
            "-Command",
            `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
          ]
        : ["unzip", "-q", "-o", archivePath, "-d", destDir];
  }
  const proc = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    ...(signal ? { signal } : {}),
  });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) {
    throw new Error(`failed to extract ${format} archive (exit ${code}): ${stderr.trim()}`);
  }
  assertExtractedContainment(destDir);
}

function isRunnableFile(path: string): boolean {
  try {
    const s = statSync(path);
    if (!s.isFile()) return false;
    return process.platform === "win32" || (s.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export async function runPostInstallChecks(
  installDir: string,
  checks: readonly EnginePostInstallCheck[],
  signal?: AbortSignal,
): Promise<EngineVerificationResult> {
  const results: EngineVerificationResult["checks"] = [];
  for (const check of checks) {
    signal?.throwIfAborted();
    const target = resolveContainedPath(installDir, check.path);
    if (!target) {
      results.push({ check, ok: false, detail: `path escapes install root: ${check.path}` });
      continue;
    }
    if (check.kind === "file_exists") {
      const ok = existsSync(target);
      results.push({ check, ok, ...(ok ? {} : { detail: `missing file: ${check.path}` }) });
    } else if (check.kind === "executable") {
      const ok = isRunnableFile(target);
      results.push({
        check,
        ok,
        ...(ok ? {} : { detail: `missing or non-executable file: ${check.path}` }),
      });
    } else {
      if (!isRunnableFile(target)) {
        results.push({ check, ok: false, detail: `command target is not executable: ${check.path}` });
        continue;
      }
      try {
        const proc = Bun.spawn([target, ...check.args], {
          cwd: installDir,
          stdout: "pipe",
          stderr: "pipe",
          windowsHide: true,
          ...(signal ? { signal } : {}),
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        const expectExit = check.expectExit ?? 0;
        if (exitCode !== expectExit) {
          results.push({
            check,
            ok: false,
            detail: `exited with ${exitCode} (expected ${expectExit}): ${(stderr || stdout).trim().slice(0, 200)}`,
          });
          continue;
        }
        if (check.expectOutputRegex) {
          const combined = `${stdout}\n${stderr}`;
          const re = new RegExp(check.expectOutputRegex);
          if (!re.test(combined)) {
            results.push({
              check,
              ok: false,
              detail: `output did not match /${check.expectOutputRegex}/`,
            });
            continue;
          }
        }
        results.push({ check, ok: true });
      } catch (error) {
        results.push({
          check,
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return { ok: results.every((r) => r.ok), checks: results };
}

export class EngineInstaller {
  private readonly env: NodeJS.ProcessEnv;
  private readonly host: HostTarget;
  private readonly inflight = new Map<string, Promise<EnginePackState>>();

  constructor(private readonly deps: EngineInstallerDeps) {
    this.env = deps.env ?? process.env;
    this.host = deps.host ?? detectHostTarget();
  }

  state(id: EnginePackId): EnginePackState {
    return readEnginePackState(this.deps.home, id);
  }

  private trustedKeys(): string[] {
    const keys: string[] = [...(this.deps.trustedPublicKeys ?? [])];
    const fromEnv = this.env["FABDESK_ENGINE_PUBLIC_KEY"]?.trim();
    if (fromEnv) keys.push(fromEnv);
    return keys;
  }

  private allowUnsigned(): boolean {
    return this.deps.allowUnsigned === true || this.env["FABDESK_ALLOW_UNSIGNED_ENGINES"] === "1";
  }

  private async verifyProvenance(pack: EnginePackEntry, signal?: AbortSignal): Promise<void> {
    const keys = this.trustedKeys();
    let signature = pack.provenance.signature?.trim();
    if (!signature && pack.provenance.signatureUrl) {
      if (this.env["FABDESK_OFFLINE"] === "1") {
        throw new Error(
          `offline mode (FABDESK_OFFLINE=1): cannot fetch signature from ${pack.provenance.signatureUrl}`,
        );
      }
      const fetchImpl = this.deps.fetchImpl ?? fetch;
      const res = await fetchImpl(pack.provenance.signatureUrl, {
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        throw new Error(
          `failed to fetch artifact signature (${res.status}) from ${pack.provenance.signatureUrl}`,
        );
      }
      signature = (await res.text()).trim();
    }

    if (!signature) {
      if (this.allowUnsigned()) return;
      throw new Error(
        `unsigned engine pack "${pack.id}" (${pack.artifact.id}): signed provenance is required before execution (pass --allow-unsigned or FABDESK_ALLOW_UNSIGNED_ENGINES=1 for development fixtures only)`,
      );
    }

    if (keys.length === 0) {
      if (this.allowUnsigned()) return;
      throw new Error(
        `cannot verify signature for engine pack "${pack.id}": no trusted public key configured (set FABDESK_ENGINE_PUBLIC_KEY)`,
      );
    }

    const valid = keys.some((key) => verifyEnginePackSignature(pack, signature!, key));
    if (!valid) {
      throw new Error(
        `signature verification failed for engine pack "${pack.id}" (${pack.artifact.id}): untrusted or tampered provenance`,
      );
    }
  }

  private async verifyDependencies(pack: EnginePackEntry): Promise<void> {
    if (pack.dependencies.length === 0) return;
    const missing: string[] = [];
    for (const dep of pack.dependencies) {
      if (this.deps.checkDependency) {
        const ok = await this.deps.checkDependency(dep);
        if (!ok) missing.push(dep);
        continue;
      }
      // Check if dependency is a managed engine pack or an executable on PATH.
      const asPack = resolveManagedEngineDir(this.deps.home, dep as EnginePackId);
      const onPath = Bun.which(dep, { PATH: this.env["PATH"] ?? "" });
      if (!asPack && !onPath) missing.push(dep);
    }
    if (missing.length > 0) {
      throw new Error(
        `missing required dependency for ${pack.displayName}: ${missing.join(", ")}`,
      );
    }
  }

  /**
   * Produces a dry-run plan showing what will download and why, without performing any I/O.
   */
  plan(manifest: EnginePackManifest, id: EnginePackId, reason = "requested by user"): EngineInstallPlan {
    const selected = selectEnginePack(manifest, id, this.host);
    if (!selected.pack) {
      throw new Error(selected.reason ?? `no compatible pack found for ${id}`);
    }
    const pack = selected.pack;
    return {
      id: pack.id,
      displayName: pack.displayName,
      version: pack.version,
      artifactId: pack.artifact.id,
      url: pack.artifact.url,
      bytes: pack.artifact.bytes,
      sha256: pack.artifact.sha256,
      signed: Boolean(pack.provenance.signature || pack.provenance.signatureUrl),
      license: pack.license,
      dependencies: pack.dependencies,
      installDir: enginePackDir(this.deps.home, pack.id),
      reason,
      setupCommand: `fabdesk-core engine install ${pack.id}`,
    };
  }

  async install(
    manifest: EnginePackManifest,
    id: EnginePackId,
    opts: {
      signal?: AbortSignal;
      onProgress?: (phase: string, detail: string) => void;
      force?: boolean;
    } = {},
  ): Promise<EnginePackState> {
    const selected = selectEnginePack(manifest, id, this.host);
    if (!selected.pack) {
      throw new Error(selected.reason ?? `no compatible pack found for ${id}`);
    }
    const dedupKey = `${id}:${selected.pack.artifact.id}:${selected.pack.artifact.sha256}:${opts.force ? "force" : "normal"}`;
    const existing = this.inflight.get(dedupKey);
    if (existing) return existing;

    const promise = this.installInternal(selected.pack, opts);
    this.inflight.set(dedupKey, promise);
    try {
      return await promise;
    } finally {
      if (this.inflight.get(dedupKey) === promise) this.inflight.delete(dedupKey);
    }
  }

  private async installInternal(
    pack: EnginePackEntry,
    opts: {
      signal?: AbortSignal;
      onProgress?: (phase: string, detail: string) => void;
      force?: boolean;
    },
  ): Promise<EnginePackState> {
    const id = pack.id;
    const compat = checkPackCompatibility(pack, this.host);
    if (!compat.compatible) {
      throw new Error(compat.reason ?? `pack ${id} is incompatible with this host`);
    }

    // Verify signed provenance BEFORE any download or post-install execution.
    await this.verifyProvenance(pack, opts.signal);
    await this.verifyDependencies(pack);

    const packRoot = enginePackDir(this.deps.home, id);
    const releaseLock = await acquirePackLock(
      packRoot,
      this.deps.lockTimeoutMs ?? 30_000,
      opts.signal,
    );

    const stagingDir = join(
      packRoot,
      ".staging",
      `${process.pid}-${randomUUID().slice(0, 8)}`,
    );

    try {
      const prior = readEnginePackState(this.deps.home, id);
      if (
        !opts.force &&
        prior.current &&
        prior.current.sha256 === pack.artifact.sha256 &&
        existsSync(prior.current.dir)
      ) {
        opts.onProgress?.("ready", `${pack.displayName} ${pack.version} is already installed`);
        return prior;
      }

      if (this.env["FABDESK_OFFLINE"] === "1") {
        throw new Error(
          `offline mode (FABDESK_OFFLINE=1): cannot download ${pack.displayName} ${pack.version}; reconnect or provide an explicit local path`,
        );
      }

      const requiredBytes = Math.ceil(pack.artifact.bytes * 2.5);
      const freeBytes = await (this.deps.availableBytes ?? defaultAvailableBytes)(packRoot);
      if (freeBytes < requiredBytes) {
        throw new Error(
          `insufficient disk space for ${pack.displayName}: need ${requiredBytes} bytes, only ${freeBytes} bytes available`,
        );
      }

      await mkdir(stagingDir, { recursive: true, mode: 0o700 });
      const archivePath = resolveContainedPath(stagingDir, pack.artifact.filename);
      if (!archivePath) {
        throw new Error(`unsafe artifact filename: ${pack.artifact.filename}`);
      }

      opts.onProgress?.("downloading", `downloading ${pack.artifact.filename} (${pack.artifact.bytes} bytes)`);
      const fetchImpl = this.deps.fetchImpl ?? fetch;
      const response = await fetchImpl(pack.artifact.url, {
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (!response.ok) {
        throw new Error(`download failed (${response.status}) from ${pack.artifact.url}`);
      }
      if (!response.body) {
        throw new Error(`empty response body from ${pack.artifact.url}`);
      }

      const hash = createHash("sha256");
      const file = await open(archivePath, "wx", 0o600);
      let received = 0;
      try {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          opts.signal?.throwIfAborted();
          received += chunk.length;
          if (received > pack.artifact.bytes) {
            throw new Error(
              `download exceeded advertised size (${pack.artifact.bytes} bytes) for ${pack.artifact.filename}`,
            );
          }
          hash.update(chunk);
          await file.write(chunk);
        }
        await file.sync();
      } finally {
        await file.close();
      }

      if (received !== pack.artifact.bytes) {
        throw new Error(
          `interrupted download: expected ${pack.artifact.bytes} bytes, got ${received} bytes`,
        );
      }
      const actualSha = hash.digest("hex");
      if (actualSha !== pack.artifact.sha256) {
        throw new Error(
          `checksum mismatch for ${pack.artifact.filename}: expected ${pack.artifact.sha256.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…`,
        );
      }

      opts.onProgress?.("extracting", `extracting ${pack.artifact.filename}`);
      const extractedDir = join(stagingDir, "extracted");
      await (this.deps.extractArchive ?? defaultExtractArchive)(
        pack.artifact.format,
        archivePath,
        extractedDir,
        opts.signal,
      );
      assertExtractedContainment(extractedDir);

      if (pack.artifact.executable) {
        const execPath = resolveContainedPath(extractedDir, pack.artifact.executable);
        if (!execPath) {
          throw new Error(`unsafe executable path: ${pack.artifact.executable}`);
        }
        if (existsSync(execPath)) {
          await chmod(execPath, 0o755).catch(() => undefined);
        }
      }

      opts.onProgress?.("verifying", `verifying ${pack.displayName} ${pack.version}`);
      const checks: EnginePostInstallCheck[] = [
        ...(pack.artifact.executable
          ? [{ kind: "executable" as const, path: pack.artifact.executable }]
          : []),
        ...pack.postInstallChecks,
      ];
      const verification = await runPostInstallChecks(extractedDir, checks, opts.signal);
      if (!verification.ok) {
        const failed = verification.checks
          .filter((c) => !c.ok)
          .map((c) => c.detail ?? c.check.path)
          .join("; ");
        throw new Error(`post-install verification failed for ${pack.displayName}: ${failed}`);
      }

      // Always place the new installation in a fresh unique directory so the active
      // `prior.current.dir` is NEVER deleted before atomic activation completes.
      const versionsDir = join(packRoot, "versions");
      await mkdir(versionsDir, { recursive: true, mode: 0o700 });
      const versionTag = `${pack.version.replace(/[^a-zA-Z0-9._-]/g, "_")}-${pack.artifact.sha256.slice(0, 12)}-${randomUUID().slice(0, 8)}`;
      const versionDir = join(versionsDir, versionTag);
      await rename(extractedDir, versionDir);

      const nextVersion: InstalledEngineVersion = {
        version: pack.version,
        artifactId: pack.artifact.id,
        sha256: pack.artifact.sha256,
        dir: versionDir,
        ...(pack.artifact.executable ? { executable: pack.artifact.executable } : {}),
        ...(checks.length > 0 ? { postInstallChecks: checks } : {}),
        installedAt: new Date().toISOString(),
      };

      const nextState: EnginePackState = {
        id,
        current: nextVersion,
        previous:
          prior.current && prior.current.dir !== versionDir && existsSync(prior.current.dir)
            ? prior.current
            : prior.previous,
      };
      await writeStateAtomic(this.deps.home, nextState);
      opts.onProgress?.("ready", `activated ${pack.displayName} ${pack.version}`);
      return nextState;
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      await releaseLock();
    }
  }

  /**
   * Rolls back `id` to the retained previous known-good version after revalidating it.
   */
  async rollback(id: EnginePackId, signal?: AbortSignal): Promise<EnginePackState> {
    const packRoot = enginePackDir(this.deps.home, id);
    const releaseLock = await acquirePackLock(packRoot, this.deps.lockTimeoutMs ?? 30_000, signal);
    try {
      const state = readEnginePackState(this.deps.home, id);
      if (!state.previous || !existsSync(state.previous.dir)) {
        throw new Error(`no previous known-good version available to roll back ${id}`);
      }
      const checks: EnginePostInstallCheck[] = state.previous.postInstallChecks ?? (
        state.previous.executable ? [{ kind: "executable", path: state.previous.executable }] : []
      );
      if (checks.length > 0) {
        const verification = await runPostInstallChecks(state.previous.dir, checks, signal);
        if (!verification.ok) {
          const failed = verification.checks
            .filter((c) => !c.ok)
            .map((c) => c.detail ?? c.check.path)
            .join("; ");
          throw new Error(`rollback candidate for ${id} failed validation: ${failed}`);
        }
      }
      const next: EnginePackState = {
        id,
        current: state.previous,
        previous: state.current,
      };
      await writeStateAtomic(this.deps.home, next);
      return next;
    } finally {
      await releaseLock();
    }
  }
}
