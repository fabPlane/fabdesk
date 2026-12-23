/**
 * One Bambu Lab printer on the local network, without Bambu's cloud: status and controls over MQTT
 * (port 8883), files over FTPS (port 990), both with the user name `bblp` and the printer's access code.
 *
 * Printers present a certificate that names their serial number but is not signed by a public
 * authority. The certificate seen when the printer is added is remembered, and the access code is only
 * ever sent to a machine that shows the same one.
 */
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { Client as FtpClient } from "basic-ftp";
import { MqttClient } from "mqtt";
import { z } from "zod/v4";
import type { Printer, PrinterAction, PrinterActivity } from "@fabdesk/protocol";

export const SavedPrinter = z.object({
  id: z.string(),
  name: z.string(),
  host: z.string(),
  accessCode: z.string(),
  serial: z.string(),
  fingerprint: z.string(),
});
export type SavedPrinter = z.infer<typeof SavedPrinter>;

export interface BambuTiming {
  timeoutMs?: number;
  retryMs?: number;
  mqttPort?: number;
  ftpPort?: number;
}

const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const SERIAL = /^[A-Z0-9]{8,32}$/;
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
/** Serial number prefixes of the models we are sure about; others simply show no model. */
const MODELS: Record<string, string> = { "00M": "X1 Carbon", "00W": "X1", "03W": "X1E", "01S": "P1P", "01P": "P1S", "030": "A1 mini", "039": "A1" };

export class PrinterError extends Error {}
/** The printer said no, as opposed to not answering. */
class RefusedError extends PrinterError {}

export function checkHost(host: string): string {
  if (!HOST.test(host)) throw new PrinterError("Enter the printer's IP address, as shown in its network settings.");
  return host;
}

function openTls(host: string, port: number, timeoutMs: number): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    // Not verified here because no public authority signs these; `identity` is compared by the caller.
    const socket = tlsConnect({ host, port, rejectUnauthorized: false, maxVersion: "TLSv1.2" });
    const fail = (e: Error) => {
      socket.destroy();
      reject(e);
    };
    socket.setTimeout(timeoutMs, () => fail(new Error("timed out")));
    socket.once("error", fail);
    socket.once("secureConnect", () => {
      socket.setTimeout(0);
      socket.off("error", fail);
      resolve(socket);
    });
  });
}

function identity(socket: TLSSocket): { serial: string; fingerprint: string } {
  const cert = socket.getPeerCertificate();
  const cn = cert.subject?.CN;
  return { serial: String(Array.isArray(cn) ? cn[0] : (cn ?? "")).toUpperCase(), fingerprint: cert.fingerprint256 ?? "" };
}

/** Fields differ between models and firmware; one we cannot read must not hide the others. */
const Report = z.looseObject({
  command: z.string().optional().catch(undefined),
  sequence_id: z.union([z.string(), z.number()]).optional().catch(undefined),
  result: z.string().optional().catch(undefined),
  reason: z.string().optional().catch(undefined),
  gcode_state: z.string().optional().catch(undefined),
  mc_percent: z.number().optional().catch(undefined),
  mc_remaining_time: z.number().optional().catch(undefined),
  layer_num: z.number().optional().catch(undefined),
  total_layer_num: z.number().optional().catch(undefined),
  subtask_name: z.string().optional().catch(undefined),
  gcode_file: z.string().optional().catch(undefined),
  nozzle_temper: z.number().optional().catch(undefined),
  bed_temper: z.number().optional().catch(undefined),
});
type Report = z.infer<typeof Report>;

export function activityOf(state: string | null | undefined): PrinterActivity {
  switch (state?.toUpperCase()) {
    case "IDLE":
      return "idle";
    case "PREPARE":
    case "SLICING":
      return "preparing";
    case "RUNNING":
      return "printing";
    case "PAUSE":
      return "paused";
    case "FINISH":
      return "finished";
    case "FAILED":
      return "failed";
    default:
      return "other";
  }
}

export const isActive = (a: PrinterActivity): boolean => a === "preparing" || a === "printing" || a === "paused";

export function jobOf(r: { name?: string | null | undefined; file?: string | null | undefined; percent?: number | null | undefined; remaining?: number | null | undefined; layer?: number | null | undefined; layers?: number | null | undefined }): NonNullable<Printer["job"]> {
  const name = r.name || (r.file ? basename(r.file) : "") || "Print";
  return {
    name: name.replace(/(\.gcode)?\.3mf$|\.gcode$/i, "").slice(0, 200),
    progress: Math.min(1, Math.max(0, (r.percent ?? 0) / 100)),
    ...(typeof r.remaining === "number" && r.remaining >= 0 ? { remainingMinutes: r.remaining } : {}),
    ...(typeof r.layer === "number" ? { layer: r.layer } : {}),
    ...(r.layers ? { layers: r.layers } : {}),
  };
}

export class BambuPrinter {
  state: Printer;
  private report: Report = {};
  private client: MqttClient | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private readonly answers = new Map<string, (r: Report) => void>();

  private constructor(
    public saved: SavedPrinter,
    private readonly changed: () => void,
    private readonly timing: BambuTiming,
  ) {
    const model = MODELS[saved.serial.slice(0, 3)];
    this.state = { id: saved.id, name: saved.name, serial: saved.serial, address: saved.host, ...(model ? { model } : {}), connection: "connecting", activity: "other" };
  }

  /** A saved printer: keeps trying in the background. */
  static open(saved: SavedPrinter, changed: () => void, timing: BambuTiming = {}): BambuPrinter {
    const p = new BambuPrinter(saved, changed, timing);
    void p.run();
    return p;
  }

  /** A new printer: learns its serial number, checks the access code, and explains what is wrong if it fails. */
  static async add(to: { host: string; accessCode: string; name: string }, changed: () => void, timing: BambuTiming = {}): Promise<BambuPrinter> {
    const host = checkHost(to.host);
    let socket: TLSSocket;
    try {
      socket = await openTls(host, timing.mqttPort ?? 8883, timing.timeoutMs ?? 5000);
    } catch {
      throw new PrinterError(`Could not reach a printer at ${host}. Check the address and that both are on the same network.`);
    }
    const { serial, fingerprint } = identity(socket);
    if (!SERIAL.test(serial) || !fingerprint) {
      socket.destroy();
      throw new PrinterError(`The device at ${host} does not look like a Bambu Lab printer.`);
    }
    const name = to.name || MODELS[serial.slice(0, 3)] || `Printer ${serial.slice(-4)}`;
    const p = new BambuPrinter({ id: randomUUID(), name, host, accessCode: to.accessCode, serial, fingerprint }, changed, timing);
    try {
      await p.session(socket);
    } catch (e) {
      p.stop();
      if (e instanceof RefusedError) throw new PrinterError("The printer refused the access code. It is shown on the printer's screen, in the network or LAN settings, and can change.");
      throw new PrinterError("The printer accepted the connection but sent no status. Try again in a moment.");
    }
    return p;
  }

  rename(name: string): void {
    this.saved = { ...this.saved, name };
    this.state = { ...this.state, name };
  }

  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.client?.end(true);
    this.client = null;
  }

  async act(action: PrinterAction): Promise<void> {
    const client = this.client;
    const verb = action === "cancel" ? "stop" : action;
    const lost = () => new PrinterError(`The printer did not confirm “${action}”, so it may not have received it. If something is wrong, use the printer's own screen or power switch.`);
    if (!client?.connected) throw lost();
    const id = String(Date.now() % 1_000_000_000);
    const answer = new Promise<Report | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), this.timing.timeoutMs ?? 5000);
      this.answers.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
    });
    client.publish(`device/${this.saved.serial}/request`, JSON.stringify({ print: { sequence_id: id, command: verb, param: "" } }));
    const r = await answer;
    this.answers.delete(id);
    if (!r) throw lost();
    if (r.result && r.result.toLowerCase() !== "success")
      throw new PrinterError(
        /verify/i.test(r.reason ?? "")
          ? "The printer only takes commands from other apps in Developer Mode (LAN Only mode, in its network settings). You can still watch it here."
          : `The printer refused “${action}”${r.reason ? `: ${r.reason.slice(0, 200)}` : ""}.`,
      );
  }

  /** Copies a sliced file to the printer. Starting it is left to its screen, where the filament is chosen. */
  async sendFile(path: string): Promise<void> {
    const name = basename(path).replace(/[^\p{L}\p{N} ._()+-]/gu, "_");
    const { size } = await stat(path);
    if (size > MAX_FILE_BYTES) throw new PrinterError("This file is too large (1 GB at most).");
    const ftp = new FtpClient(this.timing.timeoutMs ?? 15_000);
    try {
      await ftp.connectImplicitTLS(this.saved.host, this.timing.ftpPort ?? 990, { rejectUnauthorized: false, maxVersion: "TLSv1.2" });
      if (!this.isSamePrinter(ftp.ftp.socket as TLSSocket)) throw new PrinterError(CHANGED);
      await ftp.login("bblp", this.saved.accessCode);
      await ftp.useDefaultSettings();
      await ftp.uploadFrom(path, `/${name}`);
      if ((await ftp.size(`/${name}`)) !== size) throw new PrinterError("The file did not arrive in full. Send it again.");
    } catch (e) {
      if (e instanceof PrinterError) throw e;
      throw new PrinterError("Could not copy the file to the printer. It needs a memory card or USB drive, and LAN Only mode may have to be on.");
    } finally {
      ftp.close();
    }
  }

  // ---------------------------------------------------------------- internals

  private isSamePrinter(socket: TLSSocket): boolean {
    const now = identity(socket);
    return now.fingerprint === this.saved.fingerprint && now.serial === this.saved.serial;
  }

  private async run(): Promise<void> {
    if (this.stopped) return;
    try {
      const socket = await openTls(this.saved.host, this.timing.mqttPort ?? 8883, this.timing.timeoutMs ?? 5000);
      if (!this.isSamePrinter(socket)) {
        socket.destroy();
        this.lost("unauthorized", CHANGED);
      } else await this.session(socket);
    } catch (e) {
      if (e instanceof RefusedError) this.lost("unauthorized", "The printer no longer accepts this access code. Remove it and add it again with the new one.");
      else this.lost("offline", "No answer from the printer. A print that is running carries on without this computer.");
    }
  }

  /** Runs MQTT on a socket that is known to be this printer; resolves with the first status. */
  private session(socket: TLSSocket): Promise<void> {
    return new Promise((resolve, reject) => {
      const client = new MqttClient(() => socket, {
        protocolId: "MQTT",
        protocolVersion: 4,
        clientId: `fabplane-${randomUUID().slice(0, 8)}`,
        username: "bblp",
        password: this.saved.accessCode,
        reconnectPeriod: 0,
        keepalive: 20,
        connectTimeout: this.timing.timeoutMs ?? 5000,
      });
      this.client = client;
      let started = false;
      const end = (e: Error) => {
        clearTimeout(noStatus);
        if (this.client !== client) return reject(e);
        this.client = null;
        client.end(true);
        if (started) this.lost("offline", "No answer from the printer. A print that is running carries on without this computer.");
        reject(e);
      };
      const noStatus = setTimeout(() => end(new Error("no status")), (this.timing.timeoutMs ?? 5000) * 2);
      client.on("error", (e) => {
        const code = (e as { code?: unknown }).code;
        end(code === 4 || code === 5 ? new RefusedError("access code") : e);
      });
      client.on("close", () => end(new Error("closed")));
      client.on("connect", () => {
        client.subscribe(`device/${this.saved.serial}/report`, (e) => {
          if (e) return end(e);
          // The P1 and A1 only send what changed, so ask once for everything.
          client.publish(`device/${this.saved.serial}/request`, JSON.stringify({ pushing: { sequence_id: "0", command: "pushall", version: 1, push_target: 1 } }));
        });
      });
      client.on("message", (_topic, payload) => {
        let print: Report;
        try {
          print = Report.parse((JSON.parse(payload.toString("utf8")) as { print?: unknown }).print);
        } catch {
          return; // other message kinds, or a field in a shape we do not know
        }
        if (print.command !== "push_status") {
          if (print.result !== undefined) this.answers.get(String(print.sequence_id))?.(print);
          return;
        }
        this.report = { ...this.report, ...print };
        if (this.report.gcode_state === undefined) return;
        clearTimeout(noStatus);
        this.heard();
        started = true;
        resolve();
      });
    });
  }

  private heard(): void {
    const r = this.report;
    const activity = activityOf(r.gcode_state);
    const { message: _message, job: _job, ...known } = this.state;
    this.state = {
      ...known,
      connection: "online",
      activity,
      ...(isActive(activity) || activity === "finished" || activity === "failed"
        ? { job: jobOf({ name: r.subtask_name, file: r.gcode_file, percent: r.mc_percent, remaining: r.mc_remaining_time, layer: r.layer_num, layers: r.total_layer_num }) }
        : {}),
      ...(r.nozzle_temper !== undefined ? { nozzle: Math.round(r.nozzle_temper) } : {}),
      ...(r.bed_temper !== undefined ? { bed: Math.round(r.bed_temper) } : {}),
      lastSeen: new Date().toISOString(),
    };
    this.changed();
  }

  private lost(connection: "offline" | "unauthorized", message: string): void {
    if (this.stopped) return;
    this.report = {};
    this.state = { ...this.state, connection, message };
    this.changed();
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => void this.run(), (this.timing.retryMs ?? 10_000) * (connection === "unauthorized" ? 6 : 1));
    this.retry.unref?.();
  }
}

const CHANGED = "A different device answers at this printer's address, so the access code was not sent. If the printer got a new address or was reset, remove it and add it again.";
