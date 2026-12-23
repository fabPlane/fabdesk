/** A Bambuddy server (github.com/maziggy/bambuddy): all of its printers, through its HTTP API. */
import { randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import { basename } from "node:path";
import { z } from "zod/v4";
import type { Printer, PrinterAction, PrintServer } from "@fabdesk/protocol";
import { activityOf, isActive, jobOf, PrinterError } from "./bambu-printer";

export const SavedServer = z.object({ id: z.string(), name: z.string(), url: z.string(), apiKey: z.string() });
export type SavedServer = z.infer<typeof SavedServer>;

export interface BambuddyOptions {
  fetch?: typeof fetch;
  pollMs?: number;
  timeoutMs?: number;
}

const ListedPrinter = z.object({ id: z.number().int(), name: z.string(), model: z.string().nullish(), serial_number: z.string().nullish() });
const Status = z.object({
  connected: z.boolean(),
  state: z.string().nullish(),
  subtask_name: z.string().nullish(),
  gcode_file: z.string().nullish(),
  progress: z.number().nullish(),
  remaining_time: z.number().nullish(),
  layer_num: z.number().nullish(),
  total_layers: z.number().nullish(),
  temperatures: z.record(z.string(), z.unknown()).nullish(),
});
/** Bambuddy keeps a disconnected printer's last status for weeks. Trust it only this long after we saw the printer connected. */
const LAST_STATUS_MS = 60 * 60_000;
const MAX_PRINTERS = 100;
const MAX_REPLY_CHARS = 8_000_000;

class ReplyError extends PrinterError {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Accepts `192.168.1.5:8000`, `http://bambuddy.local:8000/` or an https address. */
export function parseServerUrl(text: string): string {
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `http://${text}`);
  } catch {
    throw new PrinterError("Enter the address you open Bambuddy at, for example http://192.168.1.5:8000.");
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new PrinterError("Enter only the address you open Bambuddy at, for example http://192.168.1.5:8000.");
  return url.origin + url.pathname.replace(/\/+$/, "");
}

export class BambuddyServer {
  state: PrintServer;
  printers: Printer[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    readonly saved: SavedServer,
    private readonly changed: () => void,
    private readonly options: BambuddyOptions = {},
  ) {
    this.state = { id: saved.id, name: saved.name, address: saved.url, connection: "connecting" };
  }

  static async add(to: { url: string; apiKey: string }, changed: () => void, options: BambuddyOptions = {}): Promise<BambuddyServer> {
    const url = parseServerUrl(to.url);
    const server = new BambuddyServer({ id: randomUUID(), name: `Bambuddy at ${new URL(url).hostname}`, url, apiKey: to.apiKey }, changed, options);
    try {
      server.answered(await server.read());
    } catch (e) {
      if (e instanceof ReplyError && (e.status === 401 || e.status === 403))
        throw new PrinterError(to.apiKey ? "Bambuddy refused this API key. It needs permission to read printer status." : "This Bambuddy needs an API key. Make one in its settings.");
      if (e instanceof PrinterError) throw e;
      throw new PrinterError(`Could not reach Bambuddy at ${url}.`);
    }
    return server;
  }

  watch(ms = this.options.pollMs ?? 3000): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(), ms);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  async act(id: string, action: PrinterAction): Promise<void> {
    try {
      await this.request(`/printers/${this.numberOf(id)}/print/${action === "cancel" ? "stop" : action}`, { method: "POST" });
    } catch (e) {
      if (e instanceof ReplyError && e.status === 403) throw new PrinterError("This API key may not control printers. Allow it in Bambuddy's settings.");
      if (e instanceof PrinterError) throw e;
      throw new PrinterError(`Could not reach Bambuddy, so the printer may not have received “${action}”. If something is wrong, use the printer's own screen or power switch.`);
    }
    await this.poll();
  }

  /** Uploads a sliced file to Bambuddy's library and queues it for this printer; Bambuddy decides when it starts. */
  async sendFile(id: string, path: string): Promise<void> {
    const form = new FormData();
    form.append("file", await openAsBlob(path), basename(path));
    const uploaded = z.object({ id: z.number().int() }).parse(await this.request("/library/files", { method: "POST", body: form }, 10 * 60_000));
    const queued = z
      .object({ added: z.array(z.unknown()), errors: z.array(z.object({ error: z.string() })) })
      .parse(
        await this.request("/library/files/add-to-queue", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ file_ids: [uploaded.id], printer_id: this.numberOf(id) }),
        }),
      );
    if (!queued.added.length) throw new PrinterError(`Bambuddy has the file but did not queue it: ${queued.errors[0]?.error.slice(0, 300) ?? "no reason given"}`);
  }

  // ---------------------------------------------------------------- internals

  private numberOf(id: string): number {
    return Number(id.slice(id.lastIndexOf("-") + 1));
  }

  private async poll(): Promise<void> {
    let next: () => void;
    try {
      const printers = await this.read();
      next = () => this.answered(printers);
    } catch (e) {
      const refused = e instanceof ReplyError && (e.status === 401 || e.status === 403);
      const connection = refused ? "unauthorized" : "offline";
      const message = refused ? "Bambuddy no longer accepts this API key. Add it again with a new one." : e instanceof PrinterError ? e.message : "No answer from Bambuddy. Prints that are running carry on.";
      next = () => {
        this.state = { ...this.state, connection, message };
        // Keep what was last known on screen, marked as out of date.
        this.printers = this.printers.map((p) => ({ ...p, connection }));
      };
    }
    if (this.stopped) return;
    next();
    this.watch(this.state.connection === "online" ? undefined : (this.options.pollMs ?? 3000) * 3);
    this.changed();
  }

  private answered(printers: Printer[]): void {
    const { message: _message, ...known } = this.state;
    this.state = { ...known, connection: "online" };
    this.printers = printers;
  }

  private async read(): Promise<Printer[]> {
    const list = z.array(ListedPrinter).safeParse(await this.request("/printers/"));
    if (!list.success) throw new PrinterError("The answer was not understood. Check that this is a Bambuddy address and that Bambuddy is up to date.");
    return Promise.all(
      list.data.slice(0, MAX_PRINTERS).map(async (p): Promise<Printer> => {
        const base = {
          id: `${this.saved.id}-${p.id}`,
          serverId: this.saved.id,
          name: p.name,
          ...(p.model ? { model: p.model } : {}),
          ...(p.serial_number ? { serial: p.serial_number } : {}),
        };
        const s = Status.safeParse(await this.request(`/printers/${p.id}/status`));
        if (!s.success) return { ...base, connection: "offline", activity: "other", message: "Bambuddy's status for this printer was not understood." };
        const lastSeen = s.data.connected ? new Date().toISOString() : this.printers.find((o) => o.id === base.id)?.lastSeen;
        const current = lastSeen !== undefined && Date.now() - Date.parse(lastSeen) < LAST_STATUS_MS;
        const activity = current ? activityOf(s.data.state) : "other";
        const temperature = (key: string) => {
          const v = s.data.temperatures?.[key];
          return typeof v === "number" ? Math.round(v) : undefined;
        };
        const nozzle = temperature("nozzle");
        const bed = temperature("bed");
        return {
          ...base,
          connection: s.data.connected ? "online" : "offline",
          activity,
          ...(lastSeen ? { lastSeen } : {}),
          ...(s.data.connected ? {} : { message: "Bambuddy is not connected to this printer." }),
          ...(isActive(activity) || activity === "finished" || activity === "failed"
            ? { job: jobOf({ name: s.data.subtask_name, file: s.data.gcode_file, percent: s.data.progress, remaining: s.data.remaining_time, layer: s.data.layer_num, layers: s.data.total_layers }) }
            : {}),
          ...(current && nozzle !== undefined ? { nozzle } : {}),
          ...(current && bed !== undefined ? { bed } : {}),
        };
      }),
    );
  }

  private async request(path: string, init: RequestInit = {}, timeoutMs = this.options.timeoutMs ?? 8000): Promise<unknown> {
    const res = await (this.options.fetch ?? fetch)(`${this.saved.url}/api/v1${path}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), ...(this.saved.apiKey ? { "x-api-key": this.saved.apiKey } : {}) },
      redirect: "error", // never carry the key to another host
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (text.length > MAX_REPLY_CHARS) throw new ReplyError("Bambuddy's answer was too large.", res.status);
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* reported below */
    }
    if (!res.ok || body === null) {
      const said = z.object({ detail: z.string() }).safeParse(body);
      throw new ReplyError(said.success ? said.data.detail.slice(0, 300) : `Unexpected answer from Bambuddy (HTTP ${res.status}).`, res.status);
    }
    return body;
  }
}
