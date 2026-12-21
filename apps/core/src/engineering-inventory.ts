import { spawnSync } from "node:child_process";
import { statSync, readFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { findKicadCli } from "@fabdesk/kicad";
import {
  createRouterRegistry,
  FREEROUTING_SHA256,
  FREEROUTING_VERSION,
  sha256File,
} from "@fabdesk/tools";
import { installedPython } from "./engineering-python";
import { VERSION } from "./config";

// Isolate imports from project files (a local numpy.py must never run during discovery).
const probe = `
import importlib, importlib.metadata, json, platform
result = {}
for module, package in [('numpy','numpy'),('scipy','scipy'),('shapely','shapely'),('sexpdata','sexpdata'),('kipy','kicad-python'),('pcbnew',None)]:
    try:
        lib = importlib.import_module(module)
        if module == "kipy": lib.KiCad
        version = importlib.metadata.version(package) if package else lib.Version()
        result[module] = dict(available=True, version=version)
    except Exception as e:
        result[module] = dict(available=False, error=type(e).__name__)
print(json.dumps(dict(version=platform.python_version(), modules=result)))
`;

function output(bin: string, args: string[]) {
  const r = spawnSync(bin, args, {
    encoding: "utf8",
    timeout: 8000,
    maxBuffer: 262144,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return r.status === 0 ? r.stdout : null;
}
function pythonInfo(path: string | null, source: string) {
  if (!path) return null;
  const raw = output(path, ["-I", "-B", "-c", probe]);
  if (raw)
    try {
      return { path, source, ...JSON.parse(raw.trim().split("\n").at(-1)!) };
    } catch {}
  return { path, source, error: "Python probe failed" };
}
function file(path: string | undefined) {
  return path && statSync(path, { throwIfNoEntry: false })?.isFile() ? path : null;
}
function directory(path: string | undefined) {
  return path && statSync(path, { throwIfNoEntry: false })?.isDirectory() ? path : null;
}

export async function engineeringInventory(home: string) {
  const env = process.env;
  const managed = installedPython(home);
  const shimDirs = new Set([
    join(resolve(home), "agent-python-managed-v2"),
    join(resolve(home), "agent-python-v1"),
  ]);
  const hostPath = (env.PATH ?? "")
    .split(delimiter)
    .filter((entry) => entry && !shimDirs.has(resolve(entry)))
    .join(delimiter);
  const host =
    env.FABDESK_HOST_PYTHON ||
    (hostPath
      ? Bun.which("python3", { PATH: hostPath }) || Bun.which("python", { PATH: hostPath })
      : null);
  const active = env.FABDESK_PYTHON || managed || host;
  const cli = await findKicadCli().catch(() => null);
  const resources = env.FABDESK_RESOURCES || resolve(dirname(process.execPath), "..");
  const pcb = join(resources, "pcb");
  let bundledJar: string | undefined;
  let bundledJava: string | undefined;
  try {
    const manifest = JSON.parse(readFileSync(join(pcb, "bundle.json"), "utf8"));
    if (manifest.freerouting?.jar) bundledJar = join(pcb, manifest.freerouting.jar);
    if (manifest.freerouting?.java) bundledJava = join(pcb, manifest.freerouting.java);
  } catch {
    /* Standalone core without desktop resources. */
  }
  const jar = file(env.FREEROUTING_JAR || bundledJar);
  const java =
    file(
      env.FABDESK_FREEROUTING_JAVA ||
        bundledJava ||
        join(pcb, "freerouting", "jre", "bin", process.platform === "win32" ? "java.exe" : "java"),
    ) || Bun.which("java");
  const jarVersion =
    jar && (await sha256File(jar).catch(() => null)) === FREEROUTING_SHA256
      ? FREEROUTING_VERSION
      : null;
  const registry = createRouterRegistry({
    home,
    ...(jar && jarVersion && !env.FREEROUTING_JAR
      ? { bundled: { freerouting: { path: jar, version: jarVersion } } }
      : {}),
  });
  const routers = registry.list().routers.map((r) => ({
    id: r.id,
    state: r.state,
    installed: r.ready,
    path: r.path ?? null,
    version: r.id === "freerouting" && jarVersion ? jarVersion : (r.versionInstalled ?? null),
  }));
  const tools = Object.fromEntries(
    ["bun", "rg", "git", "ngspice"].map((name) => {
      const path = Bun.which(name);
      const report = path
        ? output(path, name === "ngspice" ? ["-n", "--version"] : ["--version"])
        : null;
      return [name, path ? { path, version: report?.match(/\d+(?:[.-]\d+)*/)?.[0] ?? null } : null];
    }),
  );
  return {
    fabdesk: VERSION,
    platform: process.platform,
    arch: process.arch,
    python: pythonInfo(
      active,
      active && active === managed ? "managed" : env.FABDESK_PYTHON ? "custom" : "host",
    ),
    hostPython: host && host !== active ? pythonInfo(host, "host") : null,
    kicad: cli
      ? {
          path: cli.path,
          version: cli.version,
          apiServer: output(cli.path, ["api-server", "--help"])?.includes("api-server") ?? false,
        }
      : null,
    libraries: {
      symbols: directory(env.KICAD_SYMBOL_DIR || join(pcb, "libraries", "symbols")),
      footprints: directory(env.KICAD_FOOTPRINT_DIR || join(pcb, "libraries", "footprints")),
    },
    routers,
    java: java
      ? { path: java, version: output(java, ["--version"])?.match(/\d+(?:[.]\d+)*/)?.[0] ?? null }
      : null,
    tools,
    commands: {
      geometry: "inspect --geometry [--board FILE]",
      nativePython: "python --board FILE script.py",
    },
  };
}
