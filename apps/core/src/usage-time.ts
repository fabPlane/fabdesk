/**
 * Usage time: seconds of hands-on use and open windows (reported by the desktop) plus seconds an
 * agent run was working (measured here), summed and sent as one `fabdesk_usage` event per interval.
 */
const TICK_MS = 15_000;
const FLUSH_MS = 5 * 60_000;
/** An app left open but unused reports once an hour, not every five minutes. */
const IDLE_REPORT_MS = 60 * 60_000;

export type UsageSeconds = { active_seconds: number; open_seconds: number; agent_seconds: number };

/** A desktop report: seconds sampled from `since` (epoch ms, same computer) until now. */
export type UsageReport = { since: number; activeSeconds: number; openSeconds: number };

export class UsageTime {
  /** Reports that began before this mix two people, or opted-out time, and are dropped. */
  private boundary = 0;
  private activeMs = 0;
  private openMs = 0;
  private agentMs = 0;
  private readonly runs = new Set<string>();
  private lastTick = 0;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private readonly flushTimer: ReturnType<typeof setInterval>;
  private readonly now: () => number;

  constructor(
    private readonly opts: {
      allowed: () => boolean;
      send: (usage: UsageSeconds) => void;
      now?: () => number;
    },
  ) {
    this.now = opts.now ?? Date.now;
    this.flushTimer = setInterval(() => this.flush(), FLUSH_MS);
    this.flushTimer.unref?.();
  }

  add(usage: UsageReport): void {
    if (!this.opts.allowed() || usage.since < this.boundary) return;
    this.activeMs += usage.activeSeconds * 1_000;
    this.openMs += usage.openSeconds * 1_000;
  }

  /** Overlapping runs count once: this is time with at least one agent working. */
  runStarted(runId: string): void {
    this.tick();
    this.runs.add(runId);
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => this.tick(), TICK_MS);
    this.tickTimer.unref?.();
  }

  runEnded(runId: string): void {
    this.tick();
    this.runs.delete(runId);
    if (this.runs.size === 0) this.stopTicking();
  }

  /** `force` also sends open-only time that has not reached the hourly report yet. */
  flush(force = false): void {
    this.tick();
    if (!this.opts.allowed()) {
      this.clear();
      return;
    }
    const used = this.activeMs > 0 || this.agentMs > 0;
    if (!used && !force && this.openMs < IDLE_REPORT_MS) return;
    const usage: UsageSeconds = {
      active_seconds: Math.round(this.activeMs / 1_000),
      open_seconds: Math.round(this.openMs / 1_000),
      agent_seconds: Math.round(this.agentMs / 1_000),
    };
    this.clear();
    if (usage.active_seconds + usage.open_seconds + usage.agent_seconds > 0) this.opts.send(usage);
  }

  /** The person changes: send what the core has as theirs; the desktop's unsent part is dropped. */
  cut(): void {
    this.flush(true);
    this.boundary = this.now();
  }

  /** Consent changes: forget unsent time here and in the desktop. */
  reset(): void {
    this.clear();
    this.boundary = this.now();
  }

  private clear(): void {
    this.activeMs = 0;
    this.openMs = 0;
    this.agentMs = 0;
    this.lastTick = this.now();
  }

  close(): void {
    this.flush(true);
    clearInterval(this.flushTimer);
    this.stopTicking();
    this.runs.clear();
  }

  private tick(): void {
    const now = this.now();
    // Capped, so a laptop that slept through a run does not add the hours it was asleep.
    if (this.runs.size > 0 && this.opts.allowed())
      this.agentMs += Math.min(Math.max(now - this.lastTick, 0), TICK_MS * 2);
    this.lastTick = now;
  }

  private stopTicking(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
  }
}
