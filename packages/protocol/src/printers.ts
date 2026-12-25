import { z } from "zod/v4";

/**
 * 3D printers: Bambu Lab printers on the local network, reached directly or through a Bambuddy server
 * (github.com/maziggy/bambuddy). The main process owns the connections, the access codes and the API
 * keys; none of those are part of this state.
 */
export const PrinterConnection = z.enum(["connecting", "online", "offline", "unauthorized"]);
export type PrinterConnection = z.infer<typeof PrinterConnection>;

/** What the printer is doing. `other` is a state we do not know; it is never treated as printing. */
export const PrinterActivity = z.enum(["idle", "preparing", "printing", "paused", "finished", "failed", "other"]);
export type PrinterActivity = z.infer<typeof PrinterActivity>;

export const PrinterAction = z.enum(["pause", "resume", "cancel"]);
export type PrinterAction = z.infer<typeof PrinterAction>;

export const Printer = z.object({
  id: z.string(),
  name: z.string(),
  model: z.string().optional(),
  /** Set when the printer comes from a Bambuddy server. */
  serverId: z.string().optional(),
  /** Tells whether two entries are the same machine. */
  serial: z.string().optional(),
  address: z.string().optional(),
  connection: PrinterConnection,
  /** Last known. Out of date unless `connection` is `online`. */
  activity: PrinterActivity,
  job: z
    .object({
      name: z.string(),
      progress: z.number().min(0).max(1),
      remainingMinutes: z.number().optional(),
      layer: z.number().optional(),
      layers: z.number().optional(),
    })
    .optional(),
  nozzle: z.number().optional(),
  bed: z.number().optional(),
  lastSeen: z.string().optional(),
  message: z.string().optional(),
});
export type Printer = z.infer<typeof Printer>;

export const PrintServer = z.object({
  id: z.string(),
  name: z.string(),
  address: z.string(),
  connection: PrinterConnection,
  message: z.string().optional(),
});
export type PrintServer = z.infer<typeof PrintServer>;

export const PrintersState = z.object({
  printers: z.array(Printer),
  servers: z.array(PrintServer),
  message: z.string().optional(),
});
export type PrintersState = z.infer<typeof PrintersState>;

export const AddPrinter = z.object({
  host: z.string().trim().min(1).max(253),
  accessCode: z.string().trim().min(1).max(64),
  name: z.string().trim().max(80),
});
export type AddPrinter = z.infer<typeof AddPrinter>;

export const AddPrintServer = z.object({
  url: z.string().trim().min(1).max(300),
  /** Empty when the server has sign-in turned off. */
  apiKey: z.string().trim().max(300),
});
export type AddPrintServer = z.infer<typeof AddPrintServer>;

export const PRINTER_CHANNELS = {
  state: "fabdesk:printers-state",
  add: "fabdesk:printers-add",
  addServer: "fabdesk:printers-add-server",
  rename: "fabdesk:printers-rename",
  remove: "fabdesk:printers-remove",
  act: "fabdesk:printers-act",
  sendFile: "fabdesk:printers-send-file",
  changed: "fabdesk:printers-changed",
} as const;

/** What happened to a sent file: `queued` starts when the server gets to it, `stored` waits to be started at the printer. */
export type SentFile = "queued" | "stored" | "cancelled";

/** Preload surface (`window.fabdesk.printers`). Calls reject with a message to show the user. */
export interface PrintersBridge {
  getState(): Promise<PrintersState>;
  add(printer: AddPrinter): Promise<PrintersState>;
  addServer(server: AddPrintServer): Promise<PrintersState>;
  /** Printers added here only; Bambuddy names its own. */
  rename(id: string, name: string): Promise<PrintersState>;
  /** Removes a printer added here, or a server with all its printers. */
  remove(id: string): Promise<PrintersState>;
  act(id: string, action: PrinterAction): Promise<PrintersState>;
  /** Opens a file picker in the main process and sends the sliced file the user chose. */
  sendFile(id: string): Promise<SentFile>;
  onState(cb: (state: PrintersState) => void): () => void;
}
