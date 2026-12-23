/**
 * Client for a fab_mill job server on another computer. Runs in the main process so the token never
 * reaches the renderer, and so web content cannot aim requests at the mill.
 *
 * The server owns the jobs. Losing the connection changes nothing over there, so this side only has
 * to say plainly that what it shows is old, and keep trying.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { z } from "zod/v4";
import {
  RemoteMillJob,
  RemoteMillServer,
  type RemoteMillJobAction,
  type RemoteMillState,
} from "@fabdesk/protocol";

const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;

const Pairing = z.object({ host: z.string(), port: z.number().int(), token: z.string(), name: z.string() });
export type Pairing = z.infer<typeof Pairing>;

export function parseMillLink(raw: string): Pairing {
  const bad = new Error("That is not a fab_mill connection link. Run “fab-mill link” on the mill's computer and paste the whole line.");
  // Custom schemes parse differently between URL implementations; http does not.
  const m = /^fabmill:\/\/(\S+)$/i.exec(raw.trim());
  if (!m) throw bad;
  let url: URL;
  try {
    url = new URL(`http://${m[1]}`);
  } catch {
    throw bad;
  }
  const token = url.searchParams.get("token") ?? "";
  if (!url.hostname || url.username || url.password || url.pathname !== "/" || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw bad;
  const name = (url.searchParams.get("name") ?? "").trim().slice(0, 80);
  return { host: url.hostname, port: Number(url.port || 80), token, name: name || url.hostname };
}

/** The server said no (or something unexpected); retrying the same request will not help. */
class MillReplyError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface RemoteMillDeps {
  /** `<userData>/addons/fab-mill-remote.json`, written with mode 0600. */
  file: string;
  changed?(state: RemoteMillState): void;
  fetch?: typeof fetch;
  pollMs?: number;
  timeoutMs?: number;
  uploadTimeoutMs?: number;
}

export class RemoteMill {
  private pairing: Pairing | null = null;
  private current: RemoteMillState = { status: "not_paired", jobs: [] };
  private loaded: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped on pair, unpair and shutdown so replies from an earlier pairing are dropped. */
  private generation = 0;

  constructor(private readonly deps: RemoteMillDeps) {}

  /** Read the saved pairing and start watching. Safe to call more than once. */
  start(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        this.pairing = Pairing.parse(JSON.parse(await readFile(this.deps.file, "utf8")));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.set({ status: "not_paired", jobs: [], message: "The saved mill connection could not be read. Connect again." });
        return;
      }
      this.set(this.fresh());
      this.schedule(0);
    })();
    return this.loaded;
  }

  async getState(): Promise<RemoteMillState> {
    await this.start();
    return this.current;
  }

  async pair(link: string): Promise<RemoteMillState> {
    await this.start();
    const next = parseMillLink(link);
    // Prove the link works before replacing a pairing that may still be good.
    const snapshot = await this.read(next).catch((e: unknown) => {
      if (e instanceof MillReplyError && e.status === 401) throw new Error("The mill refused this link. It may have been reset; ask for a new one.");
      if (e instanceof MillReplyError) throw e;
      throw new Error(`Could not reach the mill at ${address(next)}. Check that both computers are on the same network and that the server is running.`);
    });
    await mkdir(dirname(this.deps.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.deps.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(next) + "\n", { mode: 0o600 });
    await rename(tmp, this.deps.file);
    this.generation++;
    this.pairing = next;
    this.schedule(this.deps.pollMs ?? 1000);
    return this.set({ status: "online", paired: { name: next.name, address: address(next) }, ...snapshot, lastSeen: new Date().toISOString() });
  }

  async unpair(): Promise<RemoteMillState> {
    await this.start();
    this.stop();
    this.pairing = null;
    await rm(this.deps.file, { force: true });
    return this.set({ status: "not_paired", jobs: [] });
  }

  /** Upload one job: a G-code file, a zip, or a set of Gerber and drill files. */
  async sendFiles(paths: string[]): Promise<RemoteMillState> {
    const to = this.requirePairing();
    let total = 0;
    for (const p of paths) total += (await stat(p)).size;
    if (total > MAX_UPLOAD_BYTES) throw new Error("These files are too large for one job (64 MB at most).");
    const files = await Promise.all(paths.map(async (p) => new File([new Uint8Array(await readFile(p))], basename(p))));
    // The same id on every attempt: if only the reply was lost, the server finds the first upload.
    const clientJobId = randomUUID();
    for (let attempt = 1; ; attempt++) {
      const form = new FormData();
      for (const f of files) form.append("files", f);
      form.append("clientJobId", clientJobId);
      try {
        await this.request(to, "/v1/jobs", { method: "POST", body: form }, this.deps.uploadTimeoutMs ?? 120_000);
        break;
      } catch (e) {
        if (e instanceof MillReplyError) throw e;
        if (attempt === 3) throw new Error("The connection to the mill dropped while sending. Check the job list before you send it again: the job may have arrived.");
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
    return this.poll();
  }

  async jobAction(jobId: string, action: RemoteMillJobAction): Promise<RemoteMillState> {
    const to = this.requirePairing();
    try {
      await this.request(to, `/v1/jobs/${encodeURIComponent(jobId)}/${action}`, { method: "POST" });
    } catch (e) {
      if (e instanceof MillReplyError) throw e;
      throw new Error(`Could not reach the mill, so it may not have received “${action}”. If something is wrong at the machine, use its emergency stop.`);
    }
    return this.poll();
  }

  /** Stop watching (app quit). Jobs on the server are not affected. */
  stop(): void {
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // ---------------------------------------------------------------- internals

  private requirePairing(): Pairing {
    if (!this.pairing) throw new Error("No mill is connected.");
    return this.pairing;
  }

  private fresh(): RemoteMillState {
    const p = this.requirePairing();
    return { status: "connecting", paired: { name: p.name, address: address(p) }, jobs: [] };
  }

  private set(state: RemoteMillState): RemoteMillState {
    const changed = JSON.stringify(state) !== JSON.stringify(this.current);
    this.current = state;
    if (changed) this.deps.changed?.(state);
    return state;
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(), ms);
    this.timer.unref?.();
  }

  private async poll(): Promise<RemoteMillState> {
    const to = this.pairing;
    if (!to) return this.current;
    const generation = this.generation;
    let next: RemoteMillState;
    try {
      const snapshot = await this.read(to);
      next = { status: "online", paired: { name: to.name, address: address(to) }, ...snapshot, lastSeen: new Date().toISOString() };
    } catch (e) {
      // Keep the last known jobs on screen, marked as out of date.
      const { message: _old, ...known } = this.current;
      next =
        e instanceof MillReplyError && e.status === 401
          ? { ...known, status: "unauthorized", message: "The mill no longer accepts this link. Connect again with a new one." }
          : { ...known, status: "offline", message: e instanceof MillReplyError ? e.message : "No answer from the mill. Jobs that are already there carry on without this computer." };
    }
    if (generation !== this.generation) return this.current;
    this.schedule(next.status === "online" ? (this.deps.pollMs ?? 1000) : (this.deps.pollMs ?? 1000) * 5);
    return this.set(next);
  }

  private async read(from: Pairing): Promise<Pick<RemoteMillState, "jobs"> & { server: RemoteMillServer }> {
    const [server, jobs] = await Promise.all([this.request(from, "/v1/server"), this.request(from, "/v1/jobs")]);
    const s = RemoteMillServer.safeParse(server);
    const j = z.object({ jobs: z.array(RemoteMillJob) }).safeParse(jobs);
    if (!s.success || !j.success) throw new MillReplyError("The mill's answer was not understood. Update fab_mill and fabPlane to the latest versions.", 200);
    return { server: s.data, jobs: j.data.jobs };
  }

  private async request(to: Pairing, path: string, init: RequestInit = {}, timeoutMs = this.deps.timeoutMs ?? 5000): Promise<unknown> {
    const res = await (this.deps.fetch ?? fetch)(`http://${address(to)}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${to.token}` },
      redirect: "error", // never carry the token to another host
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (text.length > MAX_REPLY_BYTES) throw new MillReplyError("The mill's answer was too large.", res.status);
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* reported below */
    }
    if (!res.ok || body === null) {
      const said = z.object({ error: z.object({ message: z.string().max(500) }) }).safeParse(body);
      throw new MillReplyError(said.success ? said.data.error.message : `Unexpected answer from ${address(to)} (HTTP ${res.status}).`, res.status);
    }
    return body;
  }
}

const address = (p: Pairing): string => `${p.host}:${p.port}`;
