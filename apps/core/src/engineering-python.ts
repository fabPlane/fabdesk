import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { stat, mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { findKicadCli } from "@fabdesk/kicad";
import { bootstrapUv, findUv, krtLockText } from "@fabdesk/tools";
import lock from "./engineering-lock.json";

// Extra wheels are pinned in engineering-lock.json. See docs/engineering-python.md.
export const engineeringRequirements = krtLockText() + lock.join("\n") + "\n";
const version = createHash("sha256").update(engineeringRequirements).digest("hex").slice(0, 16);
const interpreter = process.platform === "win32" ? "Scripts/python.exe" : "bin/python";

function engineeringDir(home: string) {
  return join(home, "engineering-python", "3.12-" + version);
}

export const bundledInterpreter = process.platform === "win32" ? "python.exe" : "bin/python3.12";

export function installedPython(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  exe = process.execPath,
) {
  for (const resources of [env.FABDESK_RESOURCES, resolve(dirname(exe), "..")]) {
    if (!resources || !isAbsolute(resources)) continue;
    const bundled = join(resources, "engineering-python", bundledInterpreter);
    if (existsSync(bundled)) return bundled;
  }
  const path = join(engineeringDir(home), interpreter);
  return existsSync(path) ? path : undefined;
}

/** Expose only the two Python commands, never the rest of an override's bin directory. */
export async function agentPython(home: string, source: NodeJS.ProcessEnv = process.env) {
  const override = source.FABDESK_PYTHON;
  const python = override || installedPython(home, source);
  if (!python || !isAbsolute(python) || !Bun.which(python)) return undefined;
  const host =
    source.PATH &&
    (Bun.which("python3", { PATH: source.PATH }) || Bun.which("python", { PATH: source.PATH }));
  const managed = !override;
  const dir = join(resolve(home), managed ? "agent-python-managed-v2" : "agent-python-v1");
  // Build both entry points together, including when multiple agents start at once.
  if (!existsSync(dir)) {
    await mkdir(resolve(home), { recursive: true });
    const work = await mkdtemp(dir + "-");
    try {
      const win = process.platform === "win32";
      // Keep the signed installation immutable and ignore conflicting user site packages.
      const flags = managed ? " -Bs" : "";
      const entry = win
        ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "PYTHONHOME="\r\nset "PYTHONPATH="\r\nset "VIRTUAL_ENV="\r\n"%FABDESK_PYTHON%"${flags} %*\r\n`
        : `#!/bin/sh\nunset PYTHONHOME PYTHONPATH VIRTUAL_ENV\nexec "$FABDESK_PYTHON"${flags} "$@"\n`;
      for (const name of ["python", "python3"])
        await writeFile(join(work, name + (win ? ".cmd" : "")), entry, { mode: 0o700 });
      await rename(work, dir).catch((error) => {
        if (!existsSync(dir)) throw error;
      });
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  return {
    kind: override ? ("custom" as const) : ("managed" as const),
    env: {
      FABDESK_PYTHON: python,
      ...(host ? { FABDESK_HOST_PYTHON: host } : {}),
      PATH: [dir, source.PATH].filter(Boolean).join(delimiter),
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
