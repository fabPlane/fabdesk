/** Every 3D printer the user added, directly or through Bambuddy, as one list. Credentials stay in this process. */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod/v4";
import type { AddPrinter, AddPrintServer, PrinterAction, PrintersState, SentFile } from "@fabdesk/protocol";
import { BambuPrinter, PrinterError, SavedPrinter, type BambuTiming } from "./bambu-printer";
import { BambuddyServer, SavedServer, type BambuddyOptions } from "./bambuddy";

const Saved = z.object({ printers: z.array(SavedPrinter), servers: z.array(SavedServer) });
export const SLICED_FILE = /\.(gcode\.3mf|3mf|gcode)$/i;

export interface PrintersDeps {
  /** `<userData>/addons/printers.json`, written with mode 0600. */
  file: string;
  changed?(state: PrintersState): void;
  bambu?: BambuTiming;
  bambuddy?: BambuddyOptions;
}

export class Printers {
  private direct: BambuPrinter[] = [];
  private servers: BambuddyServer[] = [];
  private loaded: Promise<void> | null = null;
  private saving: Promise<void> = Promise.resolve();
  private message: string | undefined;
  private last = "";

  constructor(private readonly deps: PrintersDeps) {}

  /** Read the saved printers and start watching them. Safe to call more than once. */
  start(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const saved = Saved.parse(JSON.parse(await readFile(this.deps.file, "utf8")));
        this.direct = saved.printers.map((p) => BambuPrinter.open(p, this.publish, this.deps.bambu));
        this.servers = saved.servers.map((s) => new BambuddyServer(s, this.publish, this.deps.bambuddy));
        for (const s of this.servers) s.watch(0);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.message = "The saved printers could not be read. Add them again.";
      }
      this.publish();
    })();
    return this.loaded;
  }

  async getState(): Promise<PrintersState> {
    await this.start();
    return this.state();
  }

  async add(to: AddPrinter): Promise<PrintersState> {
    await this.start();
    const added = await BambuPrinter.add(to, this.publish, this.deps.bambu);
    // The same machine again means a new address or access code: replace it, keeping its name.
    const same = this.direct.find((p) => p.saved.serial === added.saved.serial);
    if (same) {
      if (!to.name) added.rename(same.saved.name);
      same.stop();
    }
    this.direct = same ? this.direct.map((p) => (p === same ? added : p)) : [...this.direct, added];
    return this.commit();
  }

  async addServer(to: AddPrintServer): Promise<PrintersState> {
    await this.start();
    const added = await BambuddyServer.add(to, this.publish, this.deps.bambuddy);
    const same = this.servers.find((s) => s.saved.url === added.saved.url);
    same?.stop();
    this.servers = same ? this.servers.map((s) => (s === same ? added : s)) : [...this.servers, added];
    added.watch();
    return this.commit();
  }

  async rename(id: string, name: string): Promise<PrintersState> {
    await this.start();
    const p = this.direct.find((d) => d.saved.id === id);
    if (!p) throw new PrinterError("Rename this printer in Bambuddy.");
    p.rename(name.trim().slice(0, 80) || p.saved.name);
    return this.commit();
  }

  async remove(id: string): Promise<PrintersState> {
    await this.start();
    for (const x of [...this.direct, ...this.servers]) if (x.saved.id === id) x.stop();
    this.direct = this.direct.filter((p) => p.saved.id !== id);
    this.servers = this.servers.filter((s) => s.saved.id !== id);
    return this.commit();
  }

  async act(id: string, action: PrinterAction): Promise<PrintersState> {
    const { direct, server } = await this.find(id);
    if (direct) await direct.act(action);
    else await server!.act(id, action);
    return this.state();
  }

  async sendFile(id: string, path: string): Promise<SentFile> {
    if (!SLICED_FILE.test(path)) throw new PrinterError("Choose a sliced file: .gcode.3mf or .gcode, exported from Bambu Studio or OrcaSlicer.");
    const { direct, server } = await this.find(id);
    if (direct) {
      await direct.sendFile(path);
      return "stored";
    }
    await server!.sendFile(id, path);
    return "queued";
  }

  /** Stop watching (app quit). Prints are not affected. */
  stop(): void {
    for (const x of [...this.direct, ...this.servers]) x.stop();
  }

  // ---------------------------------------------------------------- internals

  private async find(id: string): Promise<{ direct?: BambuPrinter; server?: BambuddyServer }> {
    await this.start();
    const direct = this.direct.find((p) => p.saved.id === id);
    if (direct) return { direct };
    const server = this.servers.find((s) => s.printers.some((p) => p.id === id));
    if (server) return { server };
    throw new PrinterError("That printer is no longer in the list.");
  }

  private async commit(): Promise<PrintersState> {
    this.message = undefined;
    const text = JSON.stringify({ printers: this.direct.map((p) => p.saved), servers: this.servers.map((s) => s.saved) }, null, 2) + "\n";
    this.saving = this.saving.catch(() => {}).then(async () => {
      await mkdir(dirname(this.deps.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.deps.file}.${process.pid}.tmp`;
      await writeFile(tmp, text, { mode: 0o600 });
      await rename(tmp, this.deps.file);
    });
    await this.saving;
    return this.publish();
  }

  private state(): PrintersState {
    return {
      printers: [...this.direct.map((p) => p.state), ...this.servers.flatMap((s) => s.printers)],
      servers: this.servers.map((s) => s.state),
      ...(this.message ? { message: this.message } : {}),
    };
  }

  private readonly publish = (): PrintersState => {
    const state = this.state();
    const text = JSON.stringify(state);
    if (text !== this.last) {
      this.last = text;
      this.deps.changed?.(state);
    }
    return state;
  };
}
