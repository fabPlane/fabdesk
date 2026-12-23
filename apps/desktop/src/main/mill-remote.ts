/**
 * Client for fab_mill job servers on other computers. Runs in the main process so tokens never reach
 * the renderer, and so web content cannot aim requests at a mill.
 *
 * A server owns its jobs. Losing the connection changes nothing over there, so this side only has to
 * say plainly that what it shows is old, and keep trying.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname } from "node:path";
import { z } from "zod/v4";
import {
  RemoteMillJob,
  RemoteMillServer,
  type RemoteMill,
  type RemoteMillJobAction,
  type RemoteMillsState,
} from "@fabdesk/protocol";
import type { FindMills, FoundMill } from "./mill-discovery";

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

const SavedMill = Pairing.extend({ id: z.string(), serverId: z.string().optional() });
type SavedMill = z.infer<typeof SavedMill>;
const Saved = z.object({ discovery: z.boolean(), mills: z.array(SavedMill) });

const PairReply = z.object({
  id: z.string().regex(/^[\w-]{20,128}$/),
  code: z.string().regex(/^\d{6}$/),
  state: z.enum(["pending", "approved", "denied"]),
  token: z.string().regex(/^[\w-]{32,128}$/).optional(),
});

export interface RemoteMillsDeps {
  /** `<userData>/addons/fab-mill-remote.json`, written with mode 0600. */
  file: string;
  changed?(state: RemoteMillsState): void;
  /** Watches the local network; only called while the user has discovery turned on. */
  find?: FindMills;
  fetch?: typeof fetch;
  pollMs?: number;
  timeoutMs?: number;
  uploadTimeoutMs?: number;
}

/** Every saved server, plus looking for new ones on the local network. */
export class RemoteMills {
  private mills: MillConnection[] = [];
  private loaded: Promise<void> | null = null;
  private saving: Promise<void> = Promise.resolve();
  private discovery = false;
  private found: FoundMill[] = [];
  private discoveryError: string | undefined;
  private stopFinding: (() => void) | null = null;
  private asking: { mill: FoundMill; code: string; abort: AbortController } | null = null;
  private message: string | undefined;
  private last = "";

  constructor(private readonly deps: RemoteMillsDeps) {}

  /** Read the saved servers and start watching them. Safe to call more than once. */
  start(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const raw: unknown = JSON.parse(await readFile(this.deps.file, "utf8"));
        // The first version of this file held a single pairing.
        const one = Pairing.safeParse(raw);
        const saved = one.success ? { discovery: false, mills: [{ ...one.data, id: randomUUID() }] } : Saved.parse(raw);
        this.mills = saved.mills.map((m) => this.connection(m));
        for (const m of this.mills) m.watch(0);
        if (saved.discovery) this.look();
        if (one.success) await this.save();
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.message = "The saved mill connections could not be read. Add them again.";
      }
      this.publish();
    })();
    return this.loaded;
  }

  async getState(): Promise<RemoteMillsState> {
    await this.start();
    return this.state();
  }

  add(link: string): Promise<RemoteMillsState> {
    return this.connect(parseMillLink(link));
  }

  private async connect(to: Pairing, signal?: AbortSignal): Promise<RemoteMillsState> {
    await this.start();
    // Prove the link works before replacing a connection that may still be good.
    const probe = this.connection({ ...to, id: randomUUID() });
    await probe.prove();
    if (signal?.aborted) return this.state(); // the user stopped waiting meanwhile
    const same = this.mills.find((m) => m.isSameServer(probe));
    const next = same ? this.connection({ ...to, id: same.saved.id, name: same.saved.name, ...(probe.saved.serverId ? { serverId: probe.saved.serverId } : {}) }, probe.state) : probe;
    same?.stop();
    this.mills = same ? this.mills.map((m) => (m === same ? next : m)) : [...this.mills, next];
    this.message = undefined;
    await this.save();
    next.watch();
    return this.publish();
  }

  async rename(id: string, name: string): Promise<RemoteMillsState> {
    const mill = await this.mill(id);
    mill.rename(name.trim().slice(0, 80) || mill.state.name);
    await this.save();
    return this.publish();
  }

  async remove(id: string): Promise<RemoteMillsState> {
    const mill = await this.mill(id);
    mill.stop();
    this.mills = this.mills.filter((m) => m !== mill);
    await this.save();
    return this.publish();
  }

  async sendFiles(id: string, paths: string[]): Promise<RemoteMillsState> {
    await (await this.mill(id)).sendFiles(paths);
    return this.state();
  }

  async jobAction(id: string, jobId: string, action: RemoteMillJobAction): Promise<RemoteMillsState> {
    await (await this.mill(id)).jobAction(jobId, action);
    return this.state();
  }

  async setDiscovery(enabled: boolean): Promise<RemoteMillsState> {
    await this.start();
    if (enabled !== this.discovery) {
      if (enabled) this.look();
      else this.stopLooking();
      await this.save();
    }
    return this.publish();
  }

  /** Ask a found server for access, then wait in the background until someone there answers. */
  async ask(foundId: string): Promise<RemoteMillsState> {
    await this.start();
    const mill = this.found.find((f) => f.id === foundId);
    if (!mill) throw new Error("That mill is no longer on the network.");
    this.stopAskingNow();
    const abort = new AbortController();
    const url = `http://${mill.host}:${mill.port}/v1/pair`;
    let reply: z.infer<typeof PairReply>;
    try {
      const client = hostname().replace(/\.local$/, "");
      reply = PairReply.parse(await requestJson(this.deps, `${url}?client=${encodeURIComponent(client)}`, { method: "POST" }));
    } catch (e) {
      throw e instanceof MillReplyError ? e : new Error(`Could not ask ${mill.name} for access. Use its connection link instead.`);
    }
    this.asking = { mill, code: reply.code, abort };
    this.message = undefined;
    void this.awaitAnswer(mill, `${url}/${reply.id}`, abort.signal);
    return this.publish();
  }

  async stopAsking(): Promise<RemoteMillsState> {
    this.stopAskingNow();
    return this.publish();
  }

  /** Stop watching (app quit). Jobs on the servers are not affected. */
  stop(): void {
    this.stopAskingNow();
    this.stopFinding?.();
    this.stopFinding = null;
    for (const m of this.mills) m.stop();
  }

  // ---------------------------------------------------------------- internals

  private async awaitAnswer(mill: FoundMill, url: string, signal: AbortSignal): Promise<void> {
    const end = (message?: string) => {
      if (signal.aborted) return;
      this.asking = null;
      this.message = message;
      this.publish();
    };
    while (!signal.aborted) {
      await new Promise((r) => setTimeout(r, this.deps.pollMs ?? 1000));
      if (signal.aborted) return;
      try {
        const r = PairReply.parse(await requestJson(this.deps, url));
        if (signal.aborted) return;
        if (r.state === "denied") return end(`${mill.name} refused the request.`);
        if (r.state === "approved" && r.token) {
          await this.connect({ host: mill.host, port: mill.port, token: r.token, name: mill.name }, signal);
          return end();
        }
      } catch (e) {
        if (e instanceof MillReplyError && e.status === 404) return end(`Nobody approved the request at ${mill.name} in time. Ask again.`);
        // Anything else may pass: keep waiting until the request expires or the user stops it.
      }
    }
  }

  private stopAskingNow(): void {
    this.asking?.abort.abort();
    this.asking = null;
  }

  private look(): void {
    this.discovery = true;
    this.discoveryError = undefined;
    this.stopFinding = this.deps.find?.({
      changed: (found) => {
        this.found = found;
        this.discoveryError = undefined;
        this.publish();
      },
      failed: () => {
        this.discoveryError = "Could not search this network. Check that this app may use the local network, or add the mill with its link.";
        this.publish();
      },
    }) ?? null;
  }

  private stopLooking(): void {
    this.discovery = false;
    this.discoveryError = undefined;
    this.stopFinding?.();
    this.stopFinding = null;
    this.found = [];
  }

  private connection(saved: SavedMill, known?: RemoteMill): MillConnection {
    return new MillConnection(saved, this.deps, () => this.publish(), known);
  }

  private async mill(id: string): Promise<MillConnection> {
    await this.start();
    const mill = this.mills.find((m) => m.saved.id === id);
    if (!mill) throw new Error("That mill is no longer in the list.");
    return mill;
  }

  private save(): Promise<void> {
    const text = JSON.stringify({ discovery: this.discovery, mills: this.mills.map((m) => m.saved) }, null, 2) + "\n";
    this.saving = this.saving.catch(() => {}).then(async () => {
      await mkdir(dirname(this.deps.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.deps.file}.${process.pid}.tmp`;
      await writeFile(tmp, text, { mode: 0o600 });
      await rename(tmp, this.deps.file);
    });
    return this.saving;
  }

  private state(): RemoteMillsState {
    const isNew = (f: FoundMill) => !this.mills.some((m) => m.saved.serverId === f.id || (m.saved.host === f.host && m.saved.port === f.port));
    return {
      mills: this.mills.map((m) => m.state),
      discovery: {
        enabled: this.discovery,
        found: this.found.filter(isNew).map((f) => ({ id: f.id, name: f.name, address: `${f.host}:${f.port}` })),
        ...(this.discoveryError ? { message: this.discoveryError } : {}),
      },
      ...(this.asking ? { asking: { id: this.asking.mill.id, name: this.asking.mill.name, code: this.asking.code } } : {}),
      ...(this.message ? { message: this.message } : {}),
    };
  }

  private publish(): RemoteMillsState {
    const state = this.state();
    const text = JSON.stringify(state);
    if (text !== this.last) {
      this.last = text;
      this.deps.changed?.(state);
    }
    return state;
  }
}

/** One server: polls it and passes requests on. */
class MillConnection {
  state: RemoteMill;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    public saved: SavedMill,
    private readonly deps: RemoteMillsDeps,
    private readonly changed: () => void,
    known?: RemoteMill,
  ) {
    this.state = { status: "connecting", jobs: [], ...known, id: saved.id, name: saved.name, address: address(saved) };
  }

  isSameServer(o: MillConnection): boolean {
    if (this.saved.serverId && o.saved.serverId) return this.saved.serverId === o.saved.serverId;
    return address(this.saved) === address(o.saved);
  }

  /** First contact with a new server; explains what is wrong when it fails. */
  async prove(): Promise<void> {
    try {
      this.answered(await this.read());
    } catch (e) {
      if (e instanceof MillReplyError && e.status === 401) throw new Error("The mill refused this link. It may have been reset; ask for a new one.");
      if (e instanceof MillReplyError) throw e;
      throw new Error(`Could not reach the mill at ${address(this.saved)}. Check that both computers are on the same network and that the server is running.`);
    }
  }

  rename(name: string): void {
    this.saved = { ...this.saved, name };
    this.state = { ...this.state, name };
  }

  /** Upload one job: a G-code file, a zip, or a set of Gerber and drill files. */
  async sendFiles(paths: string[]): Promise<void> {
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
        await this.request("/v1/jobs", { method: "POST", body: form }, this.deps.uploadTimeoutMs ?? 120_000);
        break;
      } catch (e) {
        if (e instanceof MillReplyError) throw e;
        if (attempt === 3) throw new Error("The connection to the mill dropped while sending. Check the job list before you send it again: the job may have arrived.");
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
    await this.poll();
  }

  async jobAction(jobId: string, action: RemoteMillJobAction): Promise<void> {
    try {
      await this.request(`/v1/jobs/${encodeURIComponent(jobId)}/${action}`, { method: "POST" });
    } catch (e) {
      if (e instanceof MillReplyError) throw e;
      throw new Error(`Could not reach the mill, so it may not have received “${action}”. If something is wrong at the machine, use its emergency stop.`);
    }
    await this.poll();
  }

  watch(ms = this.deps.pollMs ?? 1000): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(), ms);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private async poll(): Promise<void> {
    let next: () => void;
    try {
      const snapshot = await this.read();
      next = () => this.answered(snapshot);
    } catch (e) {
      // Keep the last known jobs on screen, marked as out of date.
      next = () => {
        this.state =
          e instanceof MillReplyError && e.status === 401
            ? { ...this.state, status: "unauthorized", message: "The mill no longer accepts this link. Add it again with a new one." }
            : { ...this.state, status: "offline", message: e instanceof MillReplyError ? e.message : "No answer from the mill. Jobs that are already there carry on without this computer." };
      };
    }
    if (this.stopped) return;
    next();
    this.watch(this.state.status === "online" ? undefined : (this.deps.pollMs ?? 1000) * 5);
    this.changed();
  }

  private answered(snapshot: Pick<RemoteMill, "jobs"> & { server: RemoteMillServer }): void {
    const { message: _old, ...known } = this.state;
    this.state = { ...known, status: "online", ...snapshot, lastSeen: new Date().toISOString() };
    if (snapshot.server.id) this.saved = { ...this.saved, serverId: snapshot.server.id };
  }

  private async read(): Promise<Pick<RemoteMill, "jobs"> & { server: RemoteMillServer }> {
    const [server, jobs] = await Promise.all([this.request("/v1/server"), this.request("/v1/jobs")]);
    const s = RemoteMillServer.safeParse(server);
    const j = z.object({ jobs: z.array(RemoteMillJob) }).safeParse(jobs);
    if (!s.success || !j.success) throw new MillReplyError("The mill's answer was not understood. Update fab_mill and fabPlane to the latest versions.", 200);
    return { server: s.data, jobs: j.data.jobs };
  }

  private request(path: string, init: RequestInit = {}, timeoutMs?: number): Promise<unknown> {
    return requestJson(this.deps, `http://${address(this.saved)}${path}`, { ...init, headers: { authorization: `Bearer ${this.saved.token}` } }, timeoutMs);
  }
}

async function requestJson(deps: RemoteMillsDeps, url: string, init: RequestInit = {}, timeoutMs = deps.timeoutMs ?? 5000): Promise<unknown> {
  const res = await (deps.fetch ?? fetch)(url, {
    ...init,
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
    throw new MillReplyError(said.success ? said.data.error.message : `Unexpected answer from ${new URL(url).host} (HTTP ${res.status}).`, res.status);
  }
  return body;
}

const address = (p: Pairing): string => `${p.host}:${p.port}`;
