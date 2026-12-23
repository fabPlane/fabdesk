import { canSandbox, restrictions, sandboxArgs } from "./python-sandbox";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, stat, mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { findKicadCli } from "@fabdesk/kicad";
import {
  bootstrapUv,
  findUv,
  krtLockText,
  type EngineeringPythonExecInput,
  type EngineeringPythonExecResult,
  type EngineeringPythonInfo,
  type EngineeringPythonLibrary,
  type EngineeringPythonService,
} from "@fabdesk/tools";
import lock from "./engineering-lock.json";

// Extra wheels are pinned in engineering-lock.json. See docs/engineering-python.md.
export const engineeringRequirements = krtLockText() + lock.join("\n") + "\n";
const version = createHash("sha256").update(engineeringRequirements).digest("hex").slice(0, 16);
const interpreter = process.platform === "win32" ? "Scripts/python.exe" : "bin/python";

function engineeringDir(home: string) {
  return join(home, "engineering-python", "3.12-" + version);
}

export function installedPython(home: string) {
  const path = join(engineeringDir(home), interpreter);
  return existsSync(path) ? path : undefined;
}

/**
 * Expose the optional on-demand engineering Python via `FABDESK_PYTHON` without shadowing
 * `python` / `python3` on `PATH` (so host `pcbnew` and user virtualenvs remain intact).
 */
export async function agentPython(home: string, source: NodeJS.ProcessEnv = process.env) {
  const override = source.FABDESK_PYTHON;
  const python = override || installedPython(home);
  if (!python || !isAbsolute(python) || !Bun.which(python)) return undefined;
  return {
    kind: override ? ("custom" as const) : ("managed" as const),
    env: {
      FABDESK_PYTHON: python,
    },
  };
}

function cleanEnv() {
  const env = { ...process.env };
  for (const key of ["PYTHONHOME", "PYTHONPATH", "VIRTUAL_ENV"]) delete env[key];
  return env;
}

async function setup(home: string) {
  const installed = installedPython(home);
  if (installed) return installed;
  const root = join(home, "engineering-python");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const uv = findUv() ?? (await bootstrapUv(join(home, "routers")));
  const work = await mkdtemp(join(root, ".setup-"));
  const venv = join(work, "venv");
  const python = join(venv, interpreter);
  const env = { ...cleanEnv(), UV_NO_CONFIG: "1", UV_PYTHON_INSTALL_DIR: join(root, "runtime") };
  const run = async (cmd: string[]) => {
    const code = await Bun.spawn(cmd, { cwd: work, env, stdout: "inherit", stderr: "inherit" })
      .exited;
    if (code) throw Error(cmd[0] + " failed with exit code " + code);
  };
  try {
    const file = join(work, "requirements.txt");
    await writeFile(file, engineeringRequirements);
    await run([uv, "venv", "--relocatable", "--managed-python", "--python", "3.12", venv]);
    await run([
      uv,
      "pip",
      "install",
      "--python",
      python,
      "--require-hashes",
      "--only-binary",
      ":all:",
      "-r",
      file,
    ]);
    await run([python, "-I", "-c", "import numpy, scipy.optimize, shapely, kipy, sexpdata"]);
    // Publish only complete environments. Concurrent installers can use the first winner.
    await rename(venv, engineeringDir(home)).catch((error) => {
      if (!installedPython(home)) throw error;
    });
    return join(engineeringDir(home), interpreter);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function engineeringPython(home: string, args: string[]) {
  if (args.length === 1 && args[0] === "setup") {
    console.log(await setup(home));
    return 0;
  }
  const board = args[0] === "--board" ? args[1] : undefined;
  if (!args.length || (args[0] === "--board" && (!board || args.length < 3))) {
    console.error("Usage: fabpcb python setup | [--board FILE] <python arguments...>");
    return 2;
  }
  const python = process.env.FABDESK_PYTHON || installedPython(home);
  if (!python)
    throw Error("Run fabpcb python setup once with network access to install engineering Python.");
  const env = cleanEnv();
  if (python === installedPython(home)) {
    env.PYTHONDONTWRITEBYTECODE = "1";
    env.PYTHONNOUSERSITE = "1";
  }
  const run = async () => {
    const child = Bun.spawn([python, ...args.slice(board ? 2 : 0)], {
      env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    const stop = () => child.kill();
    process.once("SIGTERM", stop);
    try {
      return await child.exited;
    } finally {
      process.off("SIGTERM", stop);
    }
  };
  if (!board) return run();
  if (!board.endsWith(".kicad_pcb") || !(await stat(board)).isFile())
    throw Error("--board requires an existing .kicad_pcb file");
  const cli = await findKicadCli();
  if (!cli) throw Error("Set KICAD_CLI to a KiCad build with api-server support.");
  const stock = resolve(dirname(env.FABDESK_KICAD_BINARY || cli.path), "../share/kicad");
  if (!env.KICAD_STOCK_DATA_HOME && existsSync(join(stock, "schemas/api.v1.schema.json")))
    env.KICAD_STOCK_DATA_HOME = stock;
  const dir = await mkdtemp(join(tmpdir(), "fp-"));
  try {
    const socket = join(dir, "k.sock");
    const token = randomUUID();
    const server = Bun.spawn(
      [cli.path, "api-server", "--no-events", "--socket", socket, "--token", token, resolve(board)],
      {
        env,
        stdout: "pipe",
        stderr: "inherit",
      },
    );
    const stop = () => server.kill();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    try {
      const timer = setTimeout(() => server.kill("SIGKILL"), 30000);
      let listening: string | undefined;
      try {
        const reader = server.stdout.getReader();
        let text = "";
        const decoder = new TextDecoder();
        while (!listening) {
          const { done, value } = await reader.read();
          if (done)
            throw Error(
              "KiCad API server failed to start. Check the board and kicad-cli api-server support.",
            );
          text = (text + decoder.decode(value, { stream: true })).slice(-4096);
          const match = /KiCad API server listening at ([^\r\n]+)\r?\n/.exec(text);
          if (match) listening = match[1]!.trim();
        }
        reader.releaseLock();
        // Drain later messages without mixing server output into the script's stdout.
        void server.stdout.pipeTo(new WritableStream()).catch(() => {});
      } finally {
        clearTimeout(timer);
      }
      env.KICAD_API_SOCKET = listening;
      env.KICAD_API_TOKEN = token;
      return await run();
    } finally {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      stop();
      const force = setTimeout(() => server.kill("SIGKILL"), 3000);
      await server.exited.finally(() => clearTimeout(force));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const PROBED_LIBRARIES = ["numpy", "scipy", "shapely", "kipy", "sexpdata"] as const;
const DEFAULT_EXEC_TIMEOUT_MS = 15_000;
const MAX_EXEC_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 32_768;
const MAX_OUTPUT_BYTES = 131_072;

/**
 * Audited Python runner prelude executed with `-I`:
 * - Blocks outbound socket connections (network isolation)
 * - Blocks subprocess/os.system/exec/spawn/fork
 * - Restricts filesystem writes/deletes/renames strictly to the isolated workspace directory
 * - Applies best-effort POSIX CPU rlimit
 * - Exposes `INPUT_DATA`, `BOARD_PATH` (read-only snapshot), `WORKSPACE_DIR`, and `write_result(obj)`
 */
const ISOLATED_RUNNER_PY = `
import builtins, json, os, pathlib, socket, subprocess, sys
${restrictions}

WORKSPACE_DIR = os.path.realpath(os.environ["FABDESK_WORKSPACE_DIR"])
INPUT_PATH = os.environ.get("FABDESK_INPUT_PATH")
RESULT_PATH = os.environ["FABDESK_RESULT_PATH"]
BOARD_PATH = os.environ.get("FABDESK_BOARD_SNAPSHOT") or None
SCRIPT_PATH = os.environ["FABDESK_SCRIPT_PATH"]
TIMEOUT_SEC = max(1, int(os.environ.get("FABDESK_TIMEOUT_SEC", "15")))

try:
    import resource
    resource.setrlimit(resource.RLIMIT_CPU, (TIMEOUT_SEC + 2, TIMEOUT_SEC + 4))
except Exception:
    pass

def _deny_net(*args, **kwargs):
    raise PermissionError("Network access is disabled in python_exec")

socket.socket.connect = _deny_net
socket.socket.connect_ex = _deny_net
socket.create_connection = _deny_net

def _deny_subproc(*args, **kwargs):
    raise PermissionError("Subprocess execution is disabled in python_exec")

subprocess.Popen = _deny_subproc
for _fn in ("system", "popen", "fork", "forkpty", "execl", "execle", "execlp", "execlpe", "execv", "execve", "execvp", "execvpe", "spawnl", "spawnle", "spawnv", "spawnve"):
    if hasattr(os, _fn):
        setattr(os, _fn, _deny_subproc)

_real_open = builtins.open
_real_remove = os.remove
_real_unlink = os.unlink
_real_rename = os.rename
_real_replace = os.replace
_real_mkdir = os.mkdir
_real_makedirs = os.makedirs

def _in_workspace(path):
    try:
        p = os.fspath(path)
    except TypeError:
        return False
    if isinstance(p, bytes):
        p = p.decode("utf-8", errors="replace")
    abs_p = os.path.realpath(p if os.path.isabs(p) else os.path.join(os.getcwd(), p))
    return abs_p == WORKSPACE_DIR or abs_p.startswith(WORKSPACE_DIR + os.sep)

def _guarded_open(file, mode="r", *args, **kwargs):
    if any(m in mode for m in ("w", "a", "x", "+")) and not _in_workspace(file):
        raise PermissionError(f"Writes outside isolated workspace are disabled in python_exec: {file}")
    return _real_open(file, mode, *args, **kwargs)

def _guard_write_path(fn):
    def _wrapped(path, *args, **kwargs):
        if not _in_workspace(path):
            raise PermissionError(f"Filesystem mutation outside isolated workspace is disabled in python_exec: {path}")
        return fn(path, *args, **kwargs)
    return _wrapped

def _guard_two_paths(fn):
    def _wrapped(src, dst, *args, **kwargs):
        if not _in_workspace(src) or not _in_workspace(dst):
            raise PermissionError("Filesystem mutation outside isolated workspace is disabled in python_exec")
        return fn(src, dst, *args, **kwargs)
    return _wrapped

builtins.open = _guarded_open
os.remove = _guard_write_path(_real_remove)
os.unlink = _guard_write_path(_real_unlink)
os.mkdir = _guard_write_path(_real_mkdir)
os.makedirs = _guard_write_path(_real_makedirs)
os.rename = _guard_two_paths(_real_rename)
os.replace = _guard_two_paths(_real_replace)

INPUT_DATA = None
if INPUT_PATH and os.path.exists(INPUT_PATH):
    with _real_open(INPUT_PATH, "r", encoding="utf-8") as _f:
        INPUT_DATA = json.load(_f)

def write_result(value):
    with _real_open(RESULT_PATH, "w", encoding="utf-8") as _f:
        json.dump(value, _f)

with _real_open(SCRIPT_PATH, "r", encoding="utf-8") as _sf:
    _code = _sf.read()

_globals = {
    "__name__": "__main__",
    "__file__": SCRIPT_PATH,
    "WORKSPACE_DIR": WORKSPACE_DIR,
    "BOARD_PATH": BOARD_PATH,
    "INPUT_DATA": INPUT_DATA,
    "write_result": write_result,
}
exec(compile(_code, SCRIPT_PATH, "exec"), _globals)
`;

function resolvePythonInterpreter(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): { kind: "managed" | "custom" | "system" | "missing"; path: string | null } {
  const override = env["FABDESK_PYTHON"]?.trim();
  if (override && isAbsolute(override) && existsSync(override)) {
    return { kind: "custom", path: override };
  }
  const managed = installedPython(home);
  if (managed) {
    return { kind: "managed", path: managed };
  }
  const sys = Bun.which("python3") ?? Bun.which("python");
  if (sys) {
    return { kind: "system", path: sys };
  }
  return { kind: "missing", path: null };
}

async function readStreamBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total < maxBytes) {
        const remaining = maxBytes - total;
        if (value.byteLength <= remaining) {
          chunks.push(value);
          total += value.byteLength;
        } else {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          truncated = true;
        }
      } else {
        truncated = true;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(buf), truncated };
}

export function createEngineeringPythonService(opts: {
  home: string;
  env?: NodeJS.ProcessEnv;
  isolationAvailable?: boolean;
}): EngineeringPythonService {
  const sourceEnv = opts.env ?? process.env;
  const isolated = (path: string | null) => opts.isolationAvailable !== false && canSandbox(opts.home, path);

  return {
    async info(): Promise<EngineeringPythonInfo> {
      const resolved = resolvePythonInterpreter(opts.home, sourceEnv);
      const isolationSupported = isolated(resolved.path);
      const cli = await findKicadCli().catch(() => null);
      if (!resolved.path) {
        return {
          available: false,
          kind: "missing",
          interpreter: null,
          pythonVersion: null,
          libraries: PROBED_LIBRARIES.map((name) => ({ name, version: null, available: false })),
          boardAccess: { readOnlySnapshot: false, liveKicadApi: Boolean(cli) },
          isolation: {
            supported: isolationSupported,
            mode: isolationSupported ? "isolated_workspace_copy" : "unavailable",
            guarantees: [],
            limitations: ["No Python interpreter found on host or in managed engineering-python cache."],
          },
          missingPrerequisites: ["Python 3.12+ interpreter (run `fabpcb python setup` or set FABDESK_PYTHON)"],
          setupCommand: "fabpcb python setup",
        };
      }

      const probeScript = `
import importlib.metadata, json, sys
libs = []
for name in ${JSON.stringify(PROBED_LIBRARIES)}:
    try:
        __import__(name)
        try:
            ver = importlib.metadata.version(name)
        except Exception:
            ver = None
        libs.append({"name": name, "version": ver, "available": True})
    except Exception:
        libs.append({"name": name, "version": None, "available": False})
print(json.dumps({"version": sys.version.split()[0], "libraries": libs}))
`;
      let pythonVersion: string | null = null;
      let libraries: EngineeringPythonLibrary[] = PROBED_LIBRARIES.map((name) => ({
        name,
        version: null,
        available: false,
      }));
      try {
        const proc = Bun.spawn([resolved.path, "-I", "-c", probeScript], {
          env: {
            PATH: sourceEnv["PATH"] ?? "",
            PYTHONDONTWRITEBYTECODE: "1",
            PYTHONNOUSERSITE: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
          signal: AbortSignal.timeout(5_000),
        });
        const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
        if (exitCode === 0 && stdout.trim()) {
          const parsed = JSON.parse(stdout.trim()) as {
            version?: string;
            libraries?: EngineeringPythonLibrary[];
          };
          pythonVersion = parsed.version ?? null;
          if (Array.isArray(parsed.libraries)) libraries = parsed.libraries;
        }
      } catch {
        // leave defaults
      }

      const missingLibs = libraries.filter((l) => !l.available).map((l) => l.name);
      const missingPrerequisites: string[] = [];
      if (missingLibs.length > 0) {
        missingPrerequisites.push(
          `Optional engineering packages missing (${missingLibs.join(", ")}); run \`fabpcb python setup\` to install managed venv.`,
        );
      }
      if (!isolationSupported) {
        missingPrerequisites.push(
          "Script isolation is unavailable in this environment; use direct typed MCP tools (pcb_place, pcb_copper, schematic_edit) instead.",
        );
      }

      return {
        available: true,
        kind: resolved.kind,
        interpreter: resolved.path,
        pythonVersion,
        libraries,
        boardAccess: {
          readOnlySnapshot: true,
          liveKicadApi: Boolean(cli && libraries.some((l) => l.name === "kipy" && l.available)),
        },
        isolation: {
          supported: isolationSupported,
          mode: isolationSupported ? "isolated_workspace_copy" : "unavailable",
          guarantees: isolationSupported
            ? [
                "Runs in a fresh temporary workspace; canonical project files are never directly writable.",
                "Board access uses a read-only snapshot copy (0444).",
                "Host credentials and environment secrets are stripped.",
                "Outbound network sockets and subprocess spawning are blocked.",
                "Execution time, CPU, and stdout/stderr output are bounded and cancellable.",
              ]
            : [],
          limitations: isolationSupported
            ? [
                "Linux bubblewrap and seccomp. Apply design changes only via typed MCP tools (pcb_place, pcb_copper, schematic_edit) with revision checks.",
              ]
            : ["Script isolation is unavailable in this runtime; python_exec is disabled while direct tools remain usable."],
        },
        missingPrerequisites,
        setupCommand: "fabpcb python setup",
      };
    },

    async exec(input: EngineeringPythonExecInput): Promise<EngineeringPythonExecResult> {
      const resolved = resolvePythonInterpreter(opts.home, sourceEnv);
      if (!isolated(resolved.path)) {
        throw new Error(
          "Script isolation is unavailable in this runtime; refusing to run python_exec. Direct typed tools (pcb_place, pcb_copper, schematic_edit) remain usable.",
        );
      }
      if (!resolved.path) {
        throw new Error(
          "No Python interpreter is available for python_exec. Run `fabpcb python setup` or set FABDESK_PYTHON.",
        );
      }
      const timeoutMs = Math.min(MAX_EXEC_TIMEOUT_MS, Math.max(500, input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS));
      const maxOutputBytes = Math.min(MAX_OUTPUT_BYTES, Math.max(1024, input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES));

      const workDir = await mkdtemp(join(tmpdir(), "fabdesk-pyexec-"));
      await chmod(workDir, 0o700).catch(() => {});
      const realWorkDir = await realpath(workDir);
      const startedAt = Date.now();
      try {
        const scriptPath = join(realWorkDir, "script.py");
        const runnerPath = join(realWorkDir, "_fabdesk_runner.py");
        const inputPath = join(realWorkDir, "input.json");
        const resultPath = join(realWorkDir, "result.json");

        await writeFile(scriptPath, input.code, "utf8");
        await writeFile(runnerPath, ISOLATED_RUNNER_PY, "utf8");
        if (input.input !== undefined) {
          await writeFile(inputPath, JSON.stringify(input.input), "utf8");
        }

        let boardSnapshotPath: string | undefined;
        if (input.projectDir && input.pcbRel) {
          const root = await realpath(input.projectDir);
          const srcPcb = await realpath(resolve(input.projectDir, input.pcbRel));
          if (!srcPcb.startsWith(root + "/") || !srcPcb.endsWith(".kicad_pcb") || !(await stat(srcPcb)).isFile()) {
            throw Error("Board snapshot must be a KiCad board within the selected project.");
          }
          if (existsSync(srcPcb)) {
            const snapDir = join(realWorkDir, "snapshot");
            await mkdir(snapDir, { recursive: true, mode: 0o700 });
            const dstPcb = join(snapDir, basename(srcPcb));
            await copyFile(srcPcb, dstPcb);
            await chmod(dstPcb, 0o444).catch(() => {});
            boardSnapshotPath = dstPcb;
          }
        }

        // Strict allowlist environment: zero host tokens, API keys, or cloud credentials.
        const sanitizedEnv: Record<string, string> = {
          PATH: "/usr/bin:/bin",
          OPENBLAS_NUM_THREADS: "1",
          HOME: realWorkDir,
          TMPDIR: realWorkDir,
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONNOUSERSITE: "1",
          NO_PROXY: "*",
          HTTP_PROXY: "http://127.0.0.1:1",
          HTTPS_PROXY: "http://127.0.0.1:1",
          FABDESK_WORKSPACE_DIR: realWorkDir,
          FABDESK_SCRIPT_PATH: scriptPath,
          FABDESK_RESULT_PATH: resultPath,
          FABDESK_TIMEOUT_SEC: String(Math.ceil(timeoutMs / 1000)),
          ...(input.input !== undefined ? { FABDESK_INPUT_PATH: inputPath } : {}),
          ...(boardSnapshotPath ? { FABDESK_BOARD_SNAPSHOT: boardSnapshotPath } : {}),
        };

        let timedOut = false;
        let cancelled = false;
        // Bind individual inputs read-only. Only a pre-created result file crosses back
        // from private tmpfs, so a script cannot substitute a symlink or a FIFO.
        await writeFile(resultPath, "", { mode: 0o600 });
        const args = sandboxArgs(opts.home, resolved.path);
        args.push("--dir", realWorkDir);
        for (const file of [scriptPath, runnerPath, inputPath, boardSnapshotPath]) {
          if (file && existsSync(file)) args.push("--ro-bind", file, file);
        }
        args.push("--bind", resultPath, resultPath, "--chdir", realWorkDir, resolved.path, "-I", "-B", runnerPath);
        const proc = Bun.spawn(args, {
          stdin: "ignore",
          cwd: realWorkDir,
          env: sanitizedEnv,
          stdout: "pipe",
          stderr: "pipe",
          windowsHide: true,
        });

        const killProc = () => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // already exited
          }
        };

        const timer = setTimeout(() => {
          timedOut = true;
          killProc();
        }, timeoutMs);

        const onAbort = () => {
          cancelled = true;
          killProc();
        };
        if (input.signal.aborted) {
          onAbort();
        } else {
          input.signal.addEventListener("abort", onAbort, { once: true });
        }

        let stdoutRes: { text: string; truncated: boolean };
        let stderrRes: { text: string; truncated: boolean };
        let exitCode: number;
        try {
          [stdoutRes, stderrRes, exitCode] = await Promise.all([
            readStreamBounded(proc.stdout, maxOutputBytes),
            readStreamBounded(proc.stderr, maxOutputBytes),
            proc.exited,
          ]);
        } finally {
          clearTimeout(timer);
          input.signal.removeEventListener("abort", onAbort);
        }

        let result: unknown = undefined;
        if (existsSync(resultPath)) {
          try {
            result = JSON.parse(await readFile(resultPath, "utf8"));
          } catch {
            result = undefined;
          }
        }

        return {
          ok: !timedOut && !cancelled && exitCode === 0,
          exitCode,
          timedOut,
          cancelled,
          stdout: stdoutRes.text,
          stderr: stderrRes.text,
          truncated: stdoutRes.truncated || stderrRes.truncated,
          ...(result !== undefined ? { result } : {}),
          durationMs: Date.now() - startedAt,
          isolation: {
            mode: "isolated_workspace_copy",
            workspaceDir: realWorkDir,
            ...(boardSnapshotPath ? { boardSnapshotPath } : {}),
            networkBlocked: true,
            subprocessBlocked: true,
            credentialsStripped: true,
          },
        };
      } finally {
        await rm(realWorkDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}
