/**
 * A fab_mill job server on another computer (`fab-mill serve`, docs/job-server.md in fabPlane/fabmill).
 * The main process owns the connection and the token; the renderer sees only this state. The job and
 * server shapes mirror `packages/server/src/protocol.ts` in that repository, read leniently so a
 * newer server can add fields.
 */
import { z } from "zod/v4";

export const RemoteMillJobState = z.enum([
  "preparing",
  "held",
  "queued",
  "running",
  "paused",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type RemoteMillJobState = z.infer<typeof RemoteMillJobState>;

export const RemoteMillJob = z.object({
  id: z.string().regex(/^[\w-]{1,64}$/),
  name: z.string(),
  source: z.enum(["gerber", "gcode"]),
  state: RemoteMillJobState,
  progress: z.number().min(0).max(1),
  note: z.string().optional(),
  error: z.string().optional(),
  warnings: z.array(z.string()),
  lines: z.number().optional(),
  estimateSeconds: z.number().optional(),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
});
export type RemoteMillJob = z.infer<typeof RemoteMillJob>;

const Position = z.object({ x: z.number(), y: z.number(), z: z.number() });

export const RemoteMillServer = z.object({
  name: z.string(),
  version: z.string(),
  machine: z.object({
    label: z.string(),
    kind: z.string(),
    connected: z.boolean(),
    /** Machine state word: idle, run, hold, alarm, … */
    state: z.string(),
    wpos: Position.optional(),
    spindleRpm: z.number().optional(),
    tool: z.number().optional(),
    alarm: z.string().optional(),
  }),
  /** Jobs wait for a release on the server's own computer. */
  holdJobs: z.boolean(),
  activeJobId: z.string().nullable(),
});
export type RemoteMillServer = z.infer<typeof RemoteMillServer>;

export const RemoteMillStatus = z.enum(["not_paired", "connecting", "online", "offline", "unauthorized"]);
export type RemoteMillStatus = z.infer<typeof RemoteMillStatus>;

export const RemoteMillState = z.object({
  status: RemoteMillStatus,
  /** What the user paired with; never the token. */
  paired: z.object({ name: z.string(), address: z.string() }).optional(),
  /** Last answer from the server. Out of date unless `status` is `online`. */
  server: RemoteMillServer.optional(),
  jobs: z.array(RemoteMillJob),
  lastSeen: z.string().optional(),
  message: z.string().optional(),
});
export type RemoteMillState = z.infer<typeof RemoteMillState>;

export const RemoteMillJobAction = z.enum(["pause", "resume", "cancel", "release"]);
export type RemoteMillJobAction = z.infer<typeof RemoteMillJobAction>;

export const REMOTE_MILL_CHANNELS = {
  state: "fabdesk:remote-mill-state",
  pair: "fabdesk:remote-mill-pair",
  unpair: "fabdesk:remote-mill-unpair",
  sendJob: "fabdesk:remote-mill-send-job",
  jobAction: "fabdesk:remote-mill-job-action",
  changed: "fabdesk:remote-mill-changed",
} as const;

/** Preload surface (`window.fabdesk.remoteMill`). Calls reject with a message to show the user. */
export interface RemoteMillBridge {
  getState(): Promise<RemoteMillState>;
  /** `fabmill://host:port?token=…`, from `fab-mill link`. */
  pair(link: string): Promise<RemoteMillState>;
  unpair(): Promise<RemoteMillState>;
  /** Opens a file picker in the main process and uploads what the user chose. */
  sendJob(): Promise<RemoteMillState>;
  jobAction(jobId: string, action: RemoteMillJobAction): Promise<RemoteMillState>;
  onState(cb: (state: RemoteMillState) => void): () => void;
}
