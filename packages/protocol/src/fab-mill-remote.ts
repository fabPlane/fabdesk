/**
 * fab_mill job servers on other computers (`fab-mill serve`, docs/job-server.md in fabPlane/fabmill).
 * The main process owns the connections and the tokens; the renderer sees only this state. The job and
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
  /** Tells servers apart when their address changes. Absent before fab_mill v0.3.0. */
  id: z.string().optional(),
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

export const RemoteMillStatus = z.enum(["connecting", "online", "offline", "unauthorized"]);
export type RemoteMillStatus = z.infer<typeof RemoteMillStatus>;

/** One saved server. Never contains its token. */
export const RemoteMill = z.object({
  /** Made up here when the server was added. */
  id: z.string(),
  name: z.string(),
  address: z.string(),
  status: RemoteMillStatus,
  /** Last answer from the server. Out of date unless `status` is `online`. */
  server: RemoteMillServer.optional(),
  jobs: z.array(RemoteMillJob),
  lastSeen: z.string().optional(),
  message: z.string().optional(),
});
export type RemoteMill = z.infer<typeof RemoteMill>;

/** A server that announced itself on the local network and has not been added yet. */
export const FoundRemoteMill = z.object({ id: z.string(), name: z.string(), address: z.string() });
export type FoundRemoteMill = z.infer<typeof FoundRemoteMill>;

export const RemoteMillsState = z.object({
  mills: z.array(RemoteMill),
  discovery: z.object({ enabled: z.boolean(), found: z.array(FoundRemoteMill), message: z.string().optional() }),
  /** We asked a found server to let us in; someone there has to approve `code`. */
  asking: z.object({ id: z.string(), name: z.string(), code: z.string() }).optional(),
  message: z.string().optional(),
});
export type RemoteMillsState = z.infer<typeof RemoteMillsState>;

export const RemoteMillJobAction = z.enum(["pause", "resume", "cancel", "release"]);
export type RemoteMillJobAction = z.infer<typeof RemoteMillJobAction>;

export const REMOTE_MILL_CHANNELS = {
  state: "fabdesk:remote-mill-state",
  add: "fabdesk:remote-mill-add",
  rename: "fabdesk:remote-mill-rename",
  remove: "fabdesk:remote-mill-remove",
  sendJob: "fabdesk:remote-mill-send-job",
  jobAction: "fabdesk:remote-mill-job-action",
  discovery: "fabdesk:remote-mill-discovery",
  ask: "fabdesk:remote-mill-ask",
  stopAsking: "fabdesk:remote-mill-stop-asking",
  changed: "fabdesk:remote-mill-changed",
} as const;

/** Preload surface (`window.fabdesk.remoteMills`). Calls reject with a message to show the user. */
export interface RemoteMillsBridge {
  getState(): Promise<RemoteMillsState>;
  /** `fabmill://host:port?token=…`, from `fab-mill link`. */
  add(link: string): Promise<RemoteMillsState>;
  rename(id: string, name: string): Promise<RemoteMillsState>;
  remove(id: string): Promise<RemoteMillsState>;
  /** Opens a file picker in the main process and uploads what the user chose. */
  sendJob(id: string): Promise<RemoteMillsState>;
  jobAction(id: string, jobId: string, action: RemoteMillJobAction): Promise<RemoteMillsState>;
  /** Look for servers on the local network. Off until the user turns it on; remembered. */
  setDiscovery(enabled: boolean): Promise<RemoteMillsState>;
  /** Ask a found server to let this computer in. The answer arrives through `onState`. */
  ask(foundId: string): Promise<RemoteMillsState>;
  stopAsking(): Promise<RemoteMillsState>;
  onState(cb: (state: RemoteMillsState) => void): () => void;
}
