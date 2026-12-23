/**
 * Runs the installed fab_mill add-on: a free loopback port on 127.0.0.1, the verified executable
 * (or `bun fab-mill.js` for the portable bundle) started as `<entry> --port <port> --host 127.0.0.1`,
 * `GET /bridge/health` polled until it answers, and a clean SIGTERM → SIGKILL stop on demand or at
 * app quit. The child gets the desktop's environment minus GitHub credentials.
 */
import { type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { FabMillInstalled, FabMillRunning } from "@fabdesk/protocol";
import { spawnSidecar } from "./child-process-env";
import { FAB_MILL_HEALTH_PATH, type FabMillProcess } from "./mill-runtime";

const SECRET_ENV = ["GITHUB_TOKEN", "GH_TOKEN", "FABDESK_FAB_CAD_BRIDGE_TOKEN"] as const;

export interface FabMillCommand {
  command: string;
  args: string[];
  cwd: string;
}

/** The Bun used for the portable bundle: `BUN_PATH`, else `bun` on PATH or in its usual homes. */
export function findBun(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env["BUN_PATH"]?.trim();
  if (explicit) return isAbsolute(explicit) && existsSync(explicit) ? explicit : null;
  const exe = process.platform === "win32" ? "bun.exe" : "bun";
  const dirs = [
    ...(env["PATH"] ?? "").split(delimiter).filter(Boolean),
    join(homedir(), ".bun", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of dirs) {
    const candidate = join(dir, exe);
    if (isAbsolute(candidate) && existsSync(candidate)) return candidate;
  }
  return null;
}

export function fabMillCommand(
  dir: string,
  installed: Pick<FabMillInstalled, "target" | "entry">,
  port: number,
  env: NodeJS.ProcessEnv = process.env,
): FabMillCommand {
  const entry = join(dir, installed.entry);
  const serve = ["--port", String(port), "--host", "127.0.0.1"];
  if (installed.target === "portable") {
    const bun = findBun(env);
    if (!bun)
      throw new Error(
        "The portable fab_mill build needs Bun (https://bun.sh). Install Bun or set BUN_PATH, then launch again.",
      );
    return { command: bun, args: [entry, ...serve], cwd: dir };
  }
  return { command: entry, args: serve, cwd: dir };
}

export async function availableLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => ready());
  });
  const address = server.address();
  await new Promise<void>((closed) => server.close(() => closed()));
  if (!address || typeof address === "string")
    throw new Error("could not allocate a loopback port for fab_mill");
  return address.port;
}

async function healthy(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(750) });
    await response.body?.cancel().catch(() => {});
    return response.ok;
  } catch {
    return false;
  }
}

export interface FabMillSupervisorOptions {
  env?: NodeJS.ProcessEnv;
  /** Health wait, ms (default 30 s). */
  timeoutMs?: number;
  log?: (line: string) => void;
}

export class FabMillSupervisor implements FabMillProcess {
  private child: ChildProcess | null = null;
  private exitListeners: Array<(message: string) => void> = [];
  private tail: string[] = [];
  /** Counts stops, so one that arrives while a start is still preparing cancels it. */
  private stops = 0;

  constructor(private readonly options: FabMillSupervisorOptions = {}) {}

  onExit(cb: (message: string) => void): void {
    this.exitListeners.push(cb);
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  async start({ dir, installed }: { dir: string; installed: FabMillInstalled }): Promise<FabMillRunning> {
    await this.stop();
    const stops = this.stops;
    const env = this.options.env ?? process.env;
    const port = await availableLoopbackPort();
    const command = fabMillCommand(dir, installed, port, env);
    if (installed.target !== "portable" && process.platform !== "win32")
      await chmod(command.command, 0o755);
    if (stops !== this.stops) throw new Error("fab_mill was stopped before it started");
    const childEnv: NodeJS.ProcessEnv = { ...env, HOST: "127.0.0.1", PORT: String(port) };
    for (const key of SECRET_ENV) delete childEnv[key];
    this.tail = [];
    const child = spawnSidecar(command.command, command.args, {
      cwd: command.cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    const log = this.options.log ?? ((line: string) => console.error(`[fab-mill] ${line}`));
    const collect = (data: Buffer) => {
      for (const line of data.toString("utf8").split(/\r?\n/)) {
        if (!line) continue;
        log(line);
        this.tail.push(line);
        if (this.tail.length > 20) this.tail.shift();
      }
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    let spawnError: Error | null = null;
    child.once("error", (e) => {
      spawnError = e;
    });
    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      const message = `fab_mill stopped unexpectedly (${signal ?? `exit code ${code}`})`;
      for (const listener of this.exitListeners) listener(message);
    });

    const url = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + (this.options.timeoutMs ?? 30_000);
    for (;;) {
      if (spawnError) throw new Error(`fab_mill could not start: ${(spawnError as Error).message}`);
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(
          `fab_mill exited during startup (${child.signalCode ?? `exit code ${child.exitCode}`})${this.tail.length ? `: ${this.tail.slice(-3).join(" | ")}` : ""}`,
        );
      if (await healthy(url + FAB_MILL_HEALTH_PATH)) break;
      if (Date.now() >= deadline) {
        await this.stop();
        throw new Error(`fab_mill did not become healthy at ${url}${FAB_MILL_HEALTH_PATH} in time`);
      }
      await new Promise((done) => setTimeout(done, 150));
    }
    return { url, bridgeUrl: `${url}/bridge`, port, version: installed.version };
  }

  async stop(): Promise<void> {
    this.stops++;
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((done) => child.once("exit", () => done()));
    child.kill("SIGTERM");
    await Promise.race([exited, new Promise<void>((done) => setTimeout(done, 3_000))]);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await Promise.race([exited, new Promise<void>((done) => setTimeout(done, 1_000))]);
    }
  }
}
