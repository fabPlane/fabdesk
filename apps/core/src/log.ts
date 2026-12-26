/** stderr logger; stdout is reserved for the ReadyLine / stdio MCP transport. */
export type Level = "debug" | "info" | "warn" | "error";

const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
let threshold: Level = (process.env["FABDESK_LOG"] as Level | undefined) ?? "info";
let stderrClosed = false;
let stderrObserved = false;

function isBrokenPipe(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EPIPE";
}

function observeStderr(): void {
  if (stderrObserved) return;
  stderrObserved = true;
  // The desktop can close its logging pipe before the core's parent watchdog
  // shuts down. Bun reports EPIPE asynchronously on the stream; a write
  // callback or a try/catch alone does not handle that error event.
  process.stderr.on("error", (error: unknown) => {
    if (!isBrokenPipe(error)) throw error;
    stderrClosed = true;
  });
}

export function setLogLevel(level: Level): void {
  threshold = level;
}

export function log(level: Level, msg: string, data?: Record<string, unknown>): void {
  if (stderrClosed || order[level] < order[threshold]) return;
  observeStderr();
  const line = `${new Date().toISOString()} ${level.padEnd(5)} ${msg}${data ? " " + safeJson(data) : ""}\n`;
  try {
    process.stderr.write(line);
  } catch (error) {
    // Some runtimes report the same closed pipe synchronously.
    if (!isBrokenPipe(error)) throw error;
    stderrClosed = true;
  }
}

export const logger = {
  debug: (m: string, d?: Record<string, unknown>) => log("debug", m, d),
  info: (m: string, d?: Record<string, unknown>) => log("info", m, d),
  warn: (m: string, d?: Record<string, unknown>) => log("warn", m, d),
  error: (m: string, d?: Record<string, unknown>) => log("error", m, d),
};

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
