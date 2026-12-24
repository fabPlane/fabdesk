import { bundledEngines } from "./bundled-engines";
/**
 * `fabdesk-core engine <list|plan|install|verify|rollback>` CLI commands.
 *
 * Keeps setup and diagnostics separate from MCP stdout, reuses existing router provisioning
 * and offline settings, enforces signed provenance, shows what will download and why, and runs
 * actual backend probes (never relying on a health response or bundled assumption alone).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RouterCatalogId, Settings } from "@fabdesk/protocol";
import * as kicad from "@fabdesk/kicad";
import {
  DEFAULT_ENGINE_MANIFEST_URL,
  EngineInstaller,
  EnginePackIdSchema,
  detectHostTarget,
  parseEnginePackManifest,
  readEnginePackState,
  resolveManagedEngineDir,
  type EnginePackId,
  type EnginePackManifest,
} from "@fabdesk/kicad/engines";
import { freeroutingJava, installFreeroutingJava, createRouterRegistry, defaultRouterCatalog, withRouterRuntime } from "@fabdesk/tools";
import { VERSION, fpPcbBridgeUrl } from "./config";
import { FpPcbBridgeClient, probePcbBridge } from "./fp-pcb-bridge";
import { errMsg } from "./log";

const ROUTER_PACK_IDS = new Set<RouterCatalogId>(["freerouting", "tracemaker", "krt", "atlc"]);
const VALID_VERIFY_TARGETS = new Set([
  "kicad",
  "kicad-libraries",
  "fab_router",
  "freerouting",
  "tracemaker",
  "krt",
  "atlc",
]);

/** Minimal valid 2-pad Specctra DSN used to verify a real route execution on fab_router. */
const MINIMAL_PROBE_DSN = `(pcb "probe.dsn"
  (parser (string_quote ") (space_in_quoted_tokens on) (host_cad "KiCad") (host_version "10.0"))
  (resolution um 10)
  (unit um)
  (structure
    (layer F.Cu (type signal))
    (boundary (path pcb 0 0 0 20000 0 20000 20000 0 20000 0 0))
    (via "Via[0-1]_800:400_um")
    (rule (width 250) (clearance 200))
  )
  (placement
    (component "R1" (place R1 5000 10000 front 0))
    (component "R2" (place R2 15000 10000 front 0))
  )
  (library
    (image "R1" (pin "P" 1 0 0))
    (image "R2" (pin "P" 1 0 0))
    (padstack "P" (shape (circle F.Cu 1000 0 0)) (attach off))
    (padstack "Via[0-1]_800:400_um" (shape (circle F.Cu 800 0 0)) (attach off))
  )
  (network
    (net "SIG" (pins R1-1 R2-1))
    (class kicad_default "SIG" (circuit (use_via "Via[0-1]_800:400_um")) (rule (width 250) (clearance 200)))
  )
  (wiring)
)`;

export interface EngineVerifyEntry {
  engine: string;
  ok: boolean;
  probe: string;
  detail: string;
}

type FabRouterProbeResult = {
  ok?: boolean;
  ses?: string;
  report?: {
    completed?: number;
    incompleteAfter?: number;
    violationsAdded?: number;
  };
  error?: unknown;
};

/**
 * Probes `fab_router` by actually loading the module and running a minimal 2-pad DSN route.
 * Requires meaningful routed output (non-empty wire/path in SES and clean completion report).
 */
export async function probeFabRouterBackend(
  env: NodeJS.ProcessEnv = process.env,
): Promise<EngineVerifyEntry> {
  const modSpec = env["FAB_ROUTER_MODULE"]?.trim();
  if (!modSpec) {
    return {
      engine: "fab_router",
      ok: false,
      probe: "module_and_route",
      detail: "FAB_ROUTER_MODULE is not set; fab_router is not present in this runtime",
    };
  }
  if (!existsSync(modSpec)) {
    return {
      engine: "fab_router",
      ok: false,
      probe: "module_and_route",
      detail: `FAB_ROUTER_MODULE points to missing file: ${modSpec}`,
    };
  }
  try {
    const loaded = (await import(modSpec)) as {
      routeDsn?: (dsn: string, settings?: Record<string, unknown>) => FabRouterProbeResult;
      default?: { routeDsn?: (dsn: string, settings?: Record<string, unknown>) => FabRouterProbeResult };
    };
    const routeDsn = loaded.routeDsn ?? loaded.default?.routeDsn;
    if (typeof routeDsn !== "function") {
      return {
        engine: "fab_router",
        ok: false,
        probe: "module_and_route",
        detail: `module at ${modSpec} does not export routeDsn()`,
      };
    }
    const res = routeDsn(MINIMAL_PROBE_DSN, { maxPasses: 1, timeBudgetMs: 3_000 });
    if (!res?.ok) {
      return {
        engine: "fab_router",
        ok: false,
        probe: "module_and_route",
        detail: `real route probe failed: ${typeof res?.error === "string" ? res.error : JSON.stringify(res?.error ?? "unknown")}`,
      };
    }
    const ses = typeof res.ses === "string" ? res.ses : "";
    const hasRoutedCopper = /\((?:wire|path)\b/.test(ses);
    const completed = res.report?.completed ?? 0;
    const incompleteAfter = res.report?.incompleteAfter ?? 0;
    const violationsAdded = res.report?.violationsAdded ?? 0;
    if (!hasRoutedCopper || completed < 1 || incompleteAfter > 0 || violationsAdded > 0) {
      return {
        engine: "fab_router",
        ok: false,
        probe: "module_and_route",
        detail: `route probe did not produce a clean routed connection (copper=${hasRoutedCopper}, completed=${completed}, incompleteAfter=${incompleteAfter}, violationsAdded=${violationsAdded})`,
      };
    }
    return {
      engine: "fab_router",
      ok: true,
      probe: "module_and_route",
      detail: `verified real 2-pad DSN route via ${modSpec} (completed=${completed}, incompleteAfter=${incompleteAfter}, violationsAdded=${violationsAdded})`,
    };
  } catch (error) {
    return {
      engine: "fab_router",
      ok: false,
      probe: "module_and_route",
      detail: `failed to load or execute ${modSpec}: ${errMsg(error)}`,
    };
  }
}

function verifyKicadLibraries(home: string, env: NodeJS.ProcessEnv): EngineVerifyEntry {
  const managedDir = resolveManagedEngineDir(home, "kicad-libraries");
  const fpDir =
    env["KICAD_FOOTPRINT_DIR"]?.trim() ||
    (managedDir && existsSync(join(managedDir, "footprints")) ? join(managedDir, "footprints") : null);
  const symDir =
    env["KICAD_SYMBOL_DIR"]?.trim() ||
    (managedDir && existsSync(join(managedDir, "symbols")) ? join(managedDir, "symbols") : null);

  let fpCount = 0;
  let symCount = 0;
  if (fpDir && existsSync(fpDir)) {
    try {
      fpCount = readdirSync(fpDir).filter((e) => e.endsWith(".pretty")).length;
    } catch {
      fpCount = 0;
    }
  }
  if (symDir && existsSync(symDir)) {
    try {
      symCount = readdirSync(symDir).filter((e) => e.endsWith(".kicad_sym")).length;
    } catch {
      symCount = 0;
    }
  }
  if (fpCount > 0 || symCount > 0) {
    return {
      engine: "kicad-libraries",
      ok: true,
      probe: "library_assets",
      detail: `found ${fpCount} footprint libraries (.pretty) and ${symCount} symbol libraries (.kicad_sym)`,
    };
  }
  return {
    engine: "kicad-libraries",
    ok: false,
    probe: "library_assets",
    detail: "KiCad footprint/symbol libraries not found; install with `fabdesk-core engine install kicad-libraries` or set KICAD_FOOTPRINT_DIR / KICAD_SYMBOL_DIR",
  };
}

async function loadManifest(
  source: string,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<EnginePackManifest> {
  if (/^https?:\/\//i.test(source)) {
    if (env["FABDESK_OFFLINE"] === "1") {
      throw new Error(
        `offline mode (FABDESK_OFFLINE=1): refusing to fetch remote engine manifest from ${source}`,
      );
    }
    const res = await fetchImpl(source);
    if (!res.ok) {
      const hint =
        res.status === 404 && source === DEFAULT_ENGINE_MANIFEST_URL
          ? " (hosted engine packs are not yet published at the default URL; pass --manifest <path-or-url> or set FABDESK_ENGINE_MANIFEST_URL with FABDESK_ENGINE_PUBLIC_KEY)"
          : "";
      throw new Error(`failed to fetch engine manifest (${res.status}) from ${source}${hint}`);
    }
    return parseEnginePackManifest(await res.json());
  }
  const full = resolve(source);
  return parseEnginePackManifest(JSON.parse(readFileSync(full, "utf8")));
}

async function runQuickCommand(
  cmd: string[],
  timeoutMs = 5_000,
): Promise<{ exitCode: number; output: string }> {
  const proc = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, output: `${stdout}\n${stderr}`.trim() };
}

async function probeRouterExecution(
  id: "freerouting" | "tracemaker" | "krt" | "atlc",
  snap: {
    ready: boolean;
    path?: string | undefined;
    displayName: string;
    notice?: string | undefined;
    error?: string | undefined;
    installHint: string;
  },
  env: NodeJS.ProcessEnv,
): Promise<EngineVerifyEntry> {
  if (!snap.ready || !snap.path) {
    return {
      engine: id,
      ok: false,
      probe: "backend_execution",
      detail: snap.notice ?? snap.error ?? snap.installHint,
    };
  }
  if (id === "freerouting") {
    // Reject obviously corrupt / non-ZIP JAR files before spawning Java.
    try {
      const header = readFileSync(snap.path).subarray(0, 4);
      const isZipMagic =
        header.length >= 4 && header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04;
      if (!isZipMagic) {
        return {
          engine: id,
          ok: false,
          probe: "java_and_jar",
          detail: `Freerouting JAR at ${snap.path} is invalid or corrupt (missing ZIP/JAR header)`,
        };
      }
    } catch (error) {
      return {
        engine: id,
        ok: false,
        probe: "java_and_jar",
        detail: `cannot read Freerouting JAR at ${snap.path}: ${errMsg(error)}`,
      };
    }
    const java =
      env["FP_PCB_JAVA"]?.trim() ||
      env["FABDESK_FREEROUTING_JAVA"]?.trim() ||
      Bun.which("java", { PATH: env["PATH"] ?? "" });
    if (!java || !existsSync(java)) {
      return {
        engine: id,
        ok: false,
        probe: "java_and_jar",
        detail: `Freerouting JAR found at ${snap.path}, but no Java runtime was found (set FP_PCB_JAVA or install Java)`,
      };
    }
    try {
      const res = await runQuickCommand([java, "-Djava.awt.headless=true", "-jar", snap.path, "-h"], 8_000);
      const fatalJavaError =
        /invalid or corrupt jarfile|unable to access jarfile|noclassdeffounderror|exception in thread|could not find or load main class/i.test(
          res.output,
        );
      if (res.exitCode !== 0 || fatalJavaError) {
        return {
          engine: id,
          ok: false,
          probe: "java_and_jar",
          detail: `Java failed to launch Freerouting JAR (${snap.path}, exit ${res.exitCode}): ${res.output.slice(0, 160)}`,
        };
      }
      return {
        engine: id,
        ok: true,
        probe: "java_and_jar",
        detail: `verified Freerouting JAR (${snap.path}) with Java (${java})`,
      };
    } catch (error) {
      return {
        engine: id,
        ok: false,
        probe: "java_and_jar",
        detail: `Freerouting Java probe failed: ${errMsg(error)}`,
      };
    }
  }
  if (id === "tracemaker") {
    try {
      const res = await runQuickCommand([snap.path, "version"], 5_000);
      if (res.exitCode === 0 && /\d+\.\d+/.test(res.output)) {
        return {
          engine: id,
          ok: true,
          probe: "cli_version",
          detail: `verified TraceMaker at ${snap.path} (${res.output.split("\n")[0]})`,
        };
      }
      return {
        engine: id,
        ok: false,
        probe: "cli_version",
        detail: `TraceMaker at ${snap.path} did not respond with a valid version (exit ${res.exitCode})`,
      };
    } catch (error) {
      return {
        engine: id,
        ok: false,
        probe: "cli_version",
        detail: `TraceMaker probe failed: ${errMsg(error)}`,
      };
    }
  }
  if (id === "krt") {
    const pyCandidates = [
      join(snap.path, ".venv", "bin", "python"),
      join(snap.path, "venv", "bin", "python"),
      join(snap.path, ".venv", "Scripts", "python.exe"),
      join(snap.path, "venv", "Scripts", "python.exe"),
    ];
    const python = pyCandidates.find((p) => existsSync(p));
    if (!python) {
      return {
        engine: id,
        ok: false,
        probe: "python_venv",
        detail: `KRT directory at ${snap.path} has no runnable Python virtualenv`,
      };
    }
    try {
      const res = await runQuickCommand([python, "-c", "import numpy, scipy, shapely; print('ok')"], 8_000);
      if (res.exitCode === 0 && res.output.includes("ok")) {
        return {
          engine: id,
          ok: true,
          probe: "python_venv",
          detail: `verified KRT Python runtime at ${python}`,
        };
      }
      return {
        engine: id,
        ok: false,
        probe: "python_venv",
        detail: `KRT Python import check failed (exit ${res.exitCode}): ${res.output.slice(0, 160)}`,
      };
    } catch (error) {
      return {
        engine: id,
        ok: false,
        probe: "python_venv",
        detail: `KRT probe failed: ${errMsg(error)}`,
      };
    }
  }
  // atlc
  try {
    const res = await runQuickCommand([snap.path, "-v"], 5_000);
    if (res.exitCode === 0 || /atlc|version/i.test(res.output)) {
      return {
        engine: id,
        ok: true,
        probe: "cli_exec",
        detail: `verified atlc binary at ${snap.path}`,
      };
    }
    return {
      engine: id,
      ok: false,
      probe: "cli_exec",
      detail: `atlc binary at ${snap.path} failed execution check (exit ${res.exitCode})`,
    };
  } catch (error) {
    return {
      engine: id,
      ok: false,
      probe: "cli_exec",
      detail: `atlc probe failed: ${errMsg(error)}`,
    };
  }
}

export async function runEngineCommand(opts: {
  action: string;
  packArg?: string;
  manifest?: string;
  force?: boolean;
  withJava?: boolean;
  allowUnsigned?: boolean;
  trustedPublicKeys?: string[];
  json?: boolean;
  home: string;
  settings: Settings;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}): Promise<number> {
  const source = opts.env ?? process.env;
  const env = { ...source, ...bundledEngines(source).defaults };
  const writeOut = opts.stdout ?? ((s) => process.stdout.write(s));
  const writeErr = opts.stderr ?? ((s) => process.stderr.write(s));
  const routers = createRouterRegistry({
    home: opts.home,
    env,
    settings: () => opts.settings,
  });
  const installer = new EngineInstaller({
    home: opts.home,
    env,
    host: detectHostTarget(VERSION),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.trustedPublicKeys ? { trustedPublicKeys: opts.trustedPublicKeys } : {}),
    ...(opts.allowUnsigned ? { allowUnsigned: true } : {}),
  });

  const emit = (payload: unknown, text: string) => {
    writeOut(opts.json ? `${JSON.stringify(payload, null, 2)}\n` : `${text}\n`);
  };

  switch (opts.action) {
    case "list":
    case "status": {
      const kicadRes = await kicad.resolveKicadCliDetailed(opts.settings.kicadCliPath ?? undefined, {
        home: opts.home,
        env,
      });
      const managedPacks = {
        kicad: readEnginePackState(opts.home, "kicad"),
        "kicad-libraries": readEnginePackState(opts.home, "kicad-libraries"),
      };
      const bridge = opts.settings.fpPcbBridgeUrl || env["FABDESK_FP_PCB_BRIDGE_URL"]
        ? await probePcbBridge(new FpPcbBridgeClient({
            url: fpPcbBridgeUrl(opts.settings.fpPcbBridgeUrl, env), timeoutMs: 1500,
          }))
        : undefined;
      const routerList = withRouterRuntime(routers.list(), bridge);
      const payload = {
        kicad: kicadRes,
        managedPacks,
        routers: routerList.routers,
      };
      const lines = [
        `KiCad CLI: ${kicadRes.state}${kicadRes.cli ? ` (${kicadRes.cli.version}, source=${kicadRes.source}, bridgeCompatible=${kicadRes.bridgeCompatible})` : kicadRes.override ? ` (broken override ${kicadRes.override.name}: ${kicadRes.override.reason})` : ""}`,
        `Managed packs:`,
        `  kicad: ${managedPacks.kicad.current ? `${managedPacks.kicad.current.version} (${managedPacks.kicad.current.dir})` : "not installed"}`,
        `  kicad-libraries: ${managedPacks["kicad-libraries"].current ? `${managedPacks["kicad-libraries"].current.version} (${managedPacks["kicad-libraries"].current.dir})` : "not installed"}`,
        `Routers:`,
        ...routerList.routers.map(
          (r) => `  ${r.id}: ${r.state} (installed=${r.ready}, runtime=${r.runtime?.ready ? "ready" : r.runtime?.reason ?? "unknown"}${r.path ? `, path=${r.path}` : ""}${r.notice ? `, notice=${r.notice}` : ""})`,
        ),
      ];
      emit(payload, lines.join("\n"));
      return 0;
    }

    case "plan": {
      if (!opts.packArg) {
        writeErr("Usage: fabdesk-core engine plan <kicad|kicad-libraries|freerouting|tracemaker|krt|atlc> [--manifest <url|path>] [--json]\n");
        return 2;
      }
      const parsedId = EnginePackIdSchema.safeParse(opts.packArg);
      if (!parsedId.success) {
        writeErr(`Unknown engine pack "${opts.packArg}". Valid packs: kicad, kicad-libraries, freerouting, tracemaker, krt, atlc\n`);
        return 2;
      }
      const packId: EnginePackId = parsedId.data;
      const explicitManifest = opts.manifest ?? env["FABDESK_ENGINE_MANIFEST_URL"]?.trim();
      if (!explicitManifest && ROUTER_PACK_IDS.has(packId as RouterCatalogId)) {
        const entry = defaultRouterCatalog(env).find((e) => e.id === packId);
        if (!entry?.artifact) {
          writeErr(`No downloadable artifact configured for ${packId}\n`);
          return 1;
        }
        const plan = {
          id: entry.id,
          displayName: entry.displayName,
          version: entry.version,
          url: entry.artifact.url,
          bytes: entry.artifact.bytes ?? null,
          sha256: entry.artifact.sha256,
          license: entry.license,
          setupCommand: `fabdesk-core engine install ${entry.id}`,
        };
        emit(
          plan,
          [
            `Plan for ${plan.displayName} ${plan.version}`,
            `  URL: ${plan.url}`,
            ...(plan.bytes ? [`  Size: ${plan.bytes} bytes`] : []),
            `  SHA-256: ${plan.sha256}`,
            `  License: ${plan.license}`,
            `  Run: ${plan.setupCommand}`,
          ].join("\n"),
        );
        return 0;
      }
      const manifestSource = explicitManifest || DEFAULT_ENGINE_MANIFEST_URL;
      const manifest = await loadManifest(manifestSource, env, opts.fetchImpl);
      const plan = installer.plan(manifest, packId);
      emit(
        plan,
        [
          `Plan for ${plan.displayName} ${plan.version} (${plan.artifactId})`,
          `  URL: ${plan.url}`,
          `  Size: ${plan.bytes} bytes`,
          `  SHA-256: ${plan.sha256}`,
          `  Signed: ${plan.signed ? "yes" : "no"}`,
          `  License: ${plan.license.spdx} (${plan.license.sourceUrl})`,
          `  Dependencies: ${plan.dependencies.length ? plan.dependencies.join(", ") : "none"}`,
          `  Install dir: ${plan.installDir}`,
          `  Run: ${plan.setupCommand}`,
        ].join("\n"),
      );
      return 0;
    }

    case "install": {
      if (!opts.packArg) {
        writeErr("Usage: fabdesk-core engine install <kicad|kicad-libraries|freerouting|tracemaker|krt|atlc> [--with-java] [--manifest <url|path>] [--force] [--allow-unsigned] [--json]\n");
        return 2;
      }
      const parsedId = EnginePackIdSchema.safeParse(opts.packArg);
      if (!parsedId.success) {
        writeErr(`Unknown engine pack "${opts.packArg}". Valid packs: kicad, kicad-libraries, freerouting, tracemaker, krt, atlc\n`);
        return 2;
      }
      const packId: EnginePackId = parsedId.data;
      const explicitManifest = opts.manifest ?? env["FABDESK_ENGINE_MANIFEST_URL"]?.trim();
      if (!explicitManifest && ROUTER_PACK_IDS.has(packId as RouterCatalogId)) {
        if (opts.withJava && packId === "freerouting") {
          await installFreeroutingJava(opts.home, env, undefined, opts.fetchImpl);
        }
        const snap = await routers.install(packId as RouterCatalogId, {
          replace: opts.force === true,
          onLine: (line) => {
            if (!opts.json) writeErr(`[engine:${packId}] ${line}\n`);
          },
        });
        emit(
          snap,
          snap.ready
            ? `Installed ${snap.displayName} ${snap.versionInstalled ?? snap.version} at ${snap.path ?? ""}`.trim()
            : `Failed to install ${snap.displayName}: ${snap.error ?? snap.notice ?? snap.installHint}`,
        );
        return snap.ready ? 0 : 1;
      }
      const manifestSource = explicitManifest || DEFAULT_ENGINE_MANIFEST_URL;
      const manifest = await loadManifest(manifestSource, env, opts.fetchImpl);
      const state = await installer.install(manifest, packId, {
        force: opts.force === true,
        onProgress: (phase, detail) => {
          if (!opts.json) writeErr(`[engine:${packId}] ${phase}: ${detail}\n`);
        },
      });
      emit(
        state,
        `Installed ${packId} ${state.current?.version ?? ""} at ${state.current?.dir ?? ""}`.trim(),
      );
      return 0;
    }

    case "rollback": {
      if (!opts.packArg) {
        writeErr("Usage: fabdesk-core engine rollback <pack> [--json]\n");
        return 2;
      }
      const parsedId = EnginePackIdSchema.safeParse(opts.packArg);
      if (!parsedId.success) {
        writeErr(`Unknown engine pack "${opts.packArg}"\n`);
        return 2;
      }
      const state = await installer.rollback(parsedId.data);
      emit(
        state,
        `Rolled back ${parsedId.data} to ${state.current?.version ?? "unknown"} (${state.current?.dir ?? ""})`,
      );
      return 0;
    }

    case "verify": {
      const target = opts.packArg?.trim();
      if (target && !VALID_VERIFY_TARGETS.has(target)) {
        writeErr(
          `Unknown verification target "${target}". Valid targets: ${[...VALID_VERIFY_TARGETS].join(", ")}\n`,
        );
        return 2;
      }
      const results: EngineVerifyEntry[] = [];

      if (!target || target === "kicad") {
        const res = await kicad.resolveKicadCliDetailed(opts.settings.kicadCliPath ?? undefined, {
          home: opts.home,
          env,
        });
        if (res.state === "ready" && res.cli) {
          results.push({
            engine: "kicad",
            ok: true,
            probe: "cli_identity_and_version",
            detail: `KiCad ${res.cli.version} at ${res.cli.path} (source=${res.source}, bridgeCompatible=${res.bridgeCompatible})`,
          });
        } else if (res.state === "failed" && res.override) {
          results.push({
            engine: "kicad",
            ok: false,
            probe: "override_check",
            detail: `broken override ${res.override.name}=${res.override.value}: ${res.override.reason}`,
          });
        } else {
          results.push({
            engine: "kicad",
            ok: false,
            probe: "cli_identity_and_version",
            detail: "KiCad CLI not found",
          });
        }
      }

      if (!target || target === "kicad-libraries") {
        results.push(verifyKicadLibraries(opts.home, env));
      }

      if (!target || target === "fab_router") {
        results.push(await probeFabRouterBackend(env));
      }

      for (const id of ["freerouting", "tracemaker", "krt", "atlc"] as const) {
        if (target && target !== id) continue;
        const snap = routers.get(id);
        const java = id === "freerouting" && freeroutingJava(opts.home, env);
        results.push(await probeRouterExecution(id, snap, java ? { ...env, FP_PCB_JAVA: java } : env));
      }

      const allOk = results.length > 0 && results.every((r) => r.ok);
      emit(
        { ok: allOk, results },
        results.map((r) => `${r.ok ? "OK  " : "FAIL"} ${r.engine} (${r.probe}): ${r.detail}`).join("\n"),
      );
      return allOk ? 0 : 1;
    }

    default:
      writeErr("Usage: fabdesk-core engine <list|plan|install|verify|rollback> [pack] [--manifest <url|path>] [--force] [--allow-unsigned] [--json]\n");
      return 2;
  }
}
