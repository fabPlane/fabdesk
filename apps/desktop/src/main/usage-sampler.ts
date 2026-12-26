/**
 * Samples whether fabPlane is really being used: a window has focus and the computer had keyboard
 * or mouse input within the last minute. Runs in the main process because the CAD and milling tabs
 * are iframes whose input never reaches the renderer. Only totals leave this class.
 */
export const SAMPLE_MS = 15_000;
export const REPORT_MS = 60_000;
export const IDLE_AFTER_SECONDS = 60;

/** `since` (epoch ms) lets the core drop time from before a sign-in, sign-out or consent change. */
export type UsageReport = { since: number; activeSeconds: number; openSeconds: number };

export class UsageSampler {
  private activeMs = 0;
  private openMs = 0;
  private lastSample: number;
  private lastReport: number;
  private since: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;

  constructor(
    private readonly opts: {
      windowOpen: () => boolean;
      windowFocused: () => boolean;
      idleSeconds: () => number;
      /** Resolves true once the core took the report; otherwise the time is kept for the next one. */
      report: (usage: UsageReport) => Promise<boolean>;
      now?: () => number;
    },
  ) {
    this.now = opts.now ?? Date.now;
    this.lastSample = this.lastReport = this.since = this.now();
  }

  start(): void {
    this.timer ??= setInterval(() => {
      this.sample();
      if (this.now() - this.lastReport >= REPORT_MS) void this.report();
    }, SAMPLE_MS);
  }

  /** Last sample and report; call while the core still answers. */
  async stop(): Promise<void> {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.sample();
    await this.report();
  }

  sample(): void {
    const now = this.now();
    // Capped, so time asleep is not counted when the computer wakes.
    const elapsed = Math.min(Math.max(now - this.lastSample, 0), SAMPLE_MS * 2);
    this.lastSample = now;
    if (!this.opts.windowOpen()) return;
    this.openMs += elapsed;
    if (this.opts.windowFocused() && this.opts.idleSeconds() < IDLE_AFTER_SECONDS) this.activeMs += elapsed;
  }

  async report(): Promise<void> {
    this.lastReport = this.now();
    const { activeMs, openMs, since } = this;
    // The next report's first sample measures from the last one, not from now.
    this.since = this.lastSample;
    if (openMs === 0) return;
    this.activeMs = 0;
    this.openMs = 0;
    const sent = await this.opts
      .report({ since, activeSeconds: activeMs / 1_000, openSeconds: openMs / 1_000 })
      .catch(() => false);
    if (sent) return;
    this.since = since;
    this.activeMs += activeMs;
    this.openMs += openMs;
  }
}
