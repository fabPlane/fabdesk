/** Real CoreServices: wires the sibling packages and the FabPlane PCB and CAD bridges into the interface `@fabdesk/tools` expects. */
import { createRunChild } from "./child-runner";
import * as kicad from "@fabdesk/kicad";
import { resolveManagedEngineDir } from "@fabdesk/kicad/engines";
import {
  availableLoopbackPort,
  buildCombinedBridgeCommand,
  PcbSupervisor,
  resolvePcbBackend,
} from "@fabdesk/kicad/pcb-supervisor";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

declare const FABDESK_COMPILED: boolean | undefined;
import * as sim from "@fabdesk/sim";
import type { Principal, Settings } from "@fabdesk/protocol";
import {
  ToolError,
  createRouterRegistry,
  freeroutingJava,
  formatTooNew,
  type CoreServices,
  type KicadCli,
  type RouteRunStore,
  type SimService,
} from "@fabdesk/tools";
import type { Channel } from "./config";
import { fabCadBridgeToken, fabCadBridgeUrl, fpPcbBridgeUrl } from "./config";
import type { EventBus } from "./bus";
import type { ProjectStore } from "./projects";
import { AppBridgeClient } from "./app-bridge";
import { createFabCad } from "./fab-cad";
import { FabCadBridgeClient } from "./fab-cad-bridge";
import { createEngineeringPythonService } from "./engineering-python";
import { FpPcbBridgeClient } from "./fp-pcb-bridge";
import { createFpPcbDesign } from "./fp-pcb-design";
import { FpPcbSessions } from "./fp-pcb-session";
import { logger } from "./log";
import { adoptBoard } from "./workflow-adopt";
import { KicadLibraryCatalog } from "./kicad-library-catalog";
import type { RunTelemetry } from "./run-telemetry";
import { RouteTaskQueue } from "./route-tasks";

export type ServiceDeps = {
  version: string;
  runtimeId?: string | null;
  runtimeMode?: "daemon" | "standalone";
  channel: Channel;
  settings: () => Settings;
  projects: ProjectStore;
  bus: EventBus;
  routeRuns: RouteRunStore;
  principal: () => Principal | null;
  /** Directory for scratch files etc. */
  home: string;
  /** Daemon token; with `appBridgeFile` enables the desktop app automation bridge (`app` toolset). */
  token?: string;
  /** Path of app-bridge.json written by the desktop app (see app-bridge.ts). */
  appBridgeFile?: string;
  telemetry?: Pick<RunTelemetry, "traceKicadCli">;
};

function simService(settings: () => Settings): SimService {
  const toSimAnalysis = (
    a: Parameters<SimService["runSpiceSimulation"]>[0]["analysis"],
  ): sim.SimAnalysis => {
    switch (a.type) {
      case "op":
        return { kind: "op" };
      case "tran":
        return { kind: "tran", stopS: a.stopS, stepS: a.stepS ?? a.stopS / 1000 };
      case "ac":
        return {
          kind: "ac",
          startHz: a.startHz,
          stopHz: a.stopHz,
          pointsPerDecade: a.points ?? 10,
        };
    }
  };
  return {
    runSpiceSimulation: async (o) => {
      const t0 = Date.now();
      const analysis = toSimAnalysis(o.analysis);
      const engine = o.engine ?? "spicey";
      const r =
        engine === "ngspice"
          ? await sim.runNgspice(o.ngspicePath ?? "ngspice", o.netlist, analysis, o.signal)
          : sim.runSpicey(o.netlist, analysis);
      return {
        engine: r.engine,
        analysis: r.analysis,
        columns: r.columns,
        rows: r.rows,
        ...(r.log ? { notes: [r.log] } : {}),
        durationMs: Date.now() - t0,
      };
    },
    findNgspice: (explicit) => sim.findNgspice(explicit ?? settings().ngspicePath ?? undefined),
  };
}

/**
 * When adopting a board locally alongside the bundled PCB bridge, avoid using a newer external
 * `kicad-cli` (e.g. KiCad nightly) that would silently upgrade a compatible board past the file
 * format the bundled bridge can open. Older explicit CLIs (e.g. stable 10.0.x) stay untouched, and
 * boards already saved in a newer format fall back to `input.cli` on `formatTooNew`.
 */
export async function adoptBoardPreferringBridgeCli(
  input: Parameters<typeof adoptBoard>[0],
  deps: {
    findBundledCli: (signal?: AbortSignal) => Promise<KicadCli | null>;
    adopt: typeof adoptBoard;
    useBundledBridge: boolean;
  },
) {
  if (deps.useBundledBridge) {
    const bundled = await deps.findBundledCli(input.signal).catch(() => null);
    if (
      bundled &&
      bundled.path !== input.cli.path &&
      kicad.kicadVersionAtLeast(input.cli.version, bundled.version)
    ) {
      try {
        return await deps.adopt({ ...input, cli: bundled });
      } catch (error) {
        if (!formatTooNew(error)) throw error;
      }
    }
  }
  return deps.adopt(input);
}

export async function createServices(
  deps: ServiceDeps,
): Promise<CoreServices & { dispose(): Promise<void> }> {
  const resolveCliDetailed = async (signal?: AbortSignal): Promise<kicad.KicadResolution> => {
    const explicit = deps.settings().kicadCliPath ?? undefined;
    const trace = deps.telemetry
      ? (input: kicad.KicadInvocation, invoke: () => Promise<kicad.RunResult>) =>
          deps.telemetry!.traceKicadCli(input, invoke)
      : undefined;
    return kicad.resolveKicadCliDetailed(explicit, {
      home: deps.home,
      ...(trace ? { trace } : {}),
      ...(signal ? { signal } : {}),
    });
  };
  const resolveCli = async (signal?: AbortSignal): Promise<KicadCli | null> => {
    const res = await resolveCliDetailed(signal);
    return res.cli;
  };

  // Discover bundled PCB backend (from explicit env or sibling installed `resources/pcb/bundle.json`)
  // and optional managed KiCad library pack when env vars are unset.
  const compiledBinary = typeof FABDESK_COMPILED === "boolean" && FABDESK_COMPILED;
  const siblingResourcesPath = compiledBinary ? resolve(dirname(process.execPath), "..") : null;
  const siblingBundlePath =
    siblingResourcesPath && existsSync(join(siblingResourcesPath, "pcb", "bundle.json"))
      ? join(siblingResourcesPath, "pcb", "bundle.json")
      : null;
  const bundleManifestPath = process.env["FABDESK_FP_PCB_BUNDLE"] || siblingBundlePath;
  let bundleFootprintDir: string | undefined;
  let bundleSymbolDir: string | undefined;
  if (bundleManifestPath && existsSync(bundleManifestPath)) {
    try {
      const parsed = JSON.parse(readFileSync(bundleManifestPath, "utf8")) as {
        footprints?: string;
        symbols?: string;
      };
      const bundleDir = dirname(resolve(bundleManifestPath));
      if (parsed.footprints) {
        const fp = resolve(bundleDir, parsed.footprints);
        if (existsSync(fp)) bundleFootprintDir = fp;
      }
      if (parsed.symbols) {
        const sym = resolve(bundleDir, parsed.symbols);
        if (existsSync(sym)) bundleSymbolDir = sym;
      }
    } catch {
      // Ignore malformed bundle manifest; resolvePcbBackend reports detailed errors on startup.
    }
  }
  const managedLibDir = resolveManagedEngineDir(deps.home, "kicad-libraries");
  const resolvedFootprintDir =
    process.env["KICAD_FOOTPRINT_DIR"] ||
    bundleFootprintDir ||
    (managedLibDir && existsSync(join(managedLibDir, "footprints"))
      ? join(managedLibDir, "footprints")
      : undefined);
  const resolvedSymbolDir =
    process.env["KICAD_SYMBOL_DIR"] ||
    bundleSymbolDir ||
    (managedLibDir && existsSync(join(managedLibDir, "symbols"))
      ? join(managedLibDir, "symbols")
      : undefined);
  const catalogRoots: { footprints?: string | undefined; symbols?: string | undefined } = {
    footprints: resolvedFootprintDir,
    symbols: resolvedSymbolDir,
  };

  const routers = createRouterRegistry({
    home: deps.home,
    settings: () => deps.settings(),
    requireConsent: true,
  });
  const engineeringPython = createEngineeringPythonService({ home: deps.home });

  // One bridge client per configured URL; re-created when the setting changes.
  let lazyBridgeUrl: string | null = null;
  let lazySupervisor: PcbSupervisor | null = null;
  let lazyBridgePromise: Promise<void> | null = null;
  let lazyBridgeFreeroutingJar: string | null = null;
  let pendingEngineRestartReason: string | null = null;

  const explicitBridgeUrl = (): string | null =>
    deps.settings().fpPcbBridgeUrl?.trim() || process.env["FABDESK_FP_PCB_BRIDGE_URL"]?.trim() || null;

  const resolveFreeroutingRuntime = (): { jar: string | null; java: string | null } => {
    const jar = routers.executable("freerouting") ?? process.env["FREEROUTING_JAR"]?.trim() ?? null;
    const java = freeroutingJava(deps.home, process.env);
    return { jar, java };
  };

  const hasLiveBridgeSessions = async (): Promise<boolean> => {
    if (sessions.hasActiveSessions()) return true;
    if (!lazyBridgeUrl) return false;
    try {
      const remote = await bridgeClient().sessions();
      return remote.some(
        (s) => s.state !== "failed" && s.state !== "stopped" && s.state !== "exited",
      );
    } catch {
      // If we cannot confirm sessions are idle, fail safe and assume active.
      return true;
    }
  };

  const ensureLazyBridge = async (): Promise<void> => {
    if (deps.runtimeMode !== "standalone") return;
    if (process.env["FABDESK_LAZY_BRIDGE"] === "0") return;
    if (process.env["FABDESK_BRIDGE_SUPERVISED_BY"] === "desktop") return;
    // Respect an explicit bridge URL override (e.g. pointing to an external bridge or deliberately disabled).
    if (explicitBridgeUrl()) return;

    const currentFreerouting = resolveFreeroutingRuntime();
    if (lazyBridgeUrl && lazySupervisor) {
      if (currentFreerouting.jar === lazyBridgeFreeroutingJar) {
        pendingEngineRestartReason = null;
        return;
      }
      // Never restart a bridge with active sessions (could discard unsaved PCB/schematic edits).
      if (await hasLiveBridgeSessions()) {
        pendingEngineRestartReason =
          "Freerouting engine updated; bridge restart is deferred until active KiCad sessions close";
        logger.info("deferring standalone PCB bridge restart while sessions are active", {
          previous: lazyBridgeFreeroutingJar,
          next: currentFreerouting.jar,
        });
        return;
      }
      logger.info("restarting standalone PCB bridge at safe boundary to pick up updated Freerouting JAR", {
        previous: lazyBridgeFreeroutingJar,
        next: currentFreerouting.jar,
      });
      await sessions.dispose().catch(() => undefined);
      await lazySupervisor.stop().catch(() => undefined);
      lazySupervisor = null;
      lazyBridgeUrl = null;
      lazyBridgeFreeroutingJar = null;
      pendingEngineRestartReason = null;
      bridge = null;
    }
    if (lazyBridgePromise) return lazyBridgePromise;

    lazyBridgePromise = (async () => {
      try {
        const compiled = compiledBinary;
        const coreMainPath = resolve(fileURLToPath(new URL("./main.ts", import.meta.url)));
        let cmd = null;
        if (process.env["FABDESK_FP_PCB_BUNDLE"] || siblingBundlePath) {
          cmd = resolvePcbBackend({
            packaged: compiled,
            resourcesPath: siblingResourcesPath ?? deps.home,
            ...(compiled ? { coreExecutable: process.execPath } : {}),
            keepStdoutClean: true,
            supervisedBy: "core",
          });
          // Allocate a dedicated loopback port for standalone sessions unless an explicit URL was set.
          if (cmd && !cmd.fixedUrl) {
            const port = await availableLoopbackPort();
            cmd.url = `http://127.0.0.1:${port}`;
            cmd.env.FP_PCB_PORT = String(port);
            cmd.env.PORT = String(port);
            cmd.env.FABDESK_FP_PCB_BRIDGE_URL = cmd.url;
          }
          // If the bundle lacked Freerouting, propagate a managed/installed Freerouting JAR + Java.
          if (cmd && currentFreerouting.jar && (!cmd.env.FREEROUTING_JAR || !existsSync(cmd.env.FREEROUTING_JAR))) {
            cmd.env.FREEROUTING_JAR = currentFreerouting.jar;
            if (currentFreerouting.java) cmd.env.FP_PCB_JAVA = currentFreerouting.java;
          }
        }
        if (!cmd) {
          const cliRes = await resolveCliDetailed().catch(() => null);
          const cli = cliRes?.cli ?? null;
          if (!cli || !cliRes?.capabilities.bridgeApi) return;
          // Allocate a dedicated loopback port so independent standalone sessions never collide on 4020.
          const port = await availableLoopbackPort();
          const extraEnv: Record<string, string> = {};
          if (process.env["LD_LIBRARY_PATH"]) extraEnv["LD_LIBRARY_PATH"] = process.env["LD_LIBRARY_PATH"];
          if (currentFreerouting.jar) extraEnv["FREEROUTING_JAR"] = currentFreerouting.jar;
          if (currentFreerouting.java) extraEnv["FP_PCB_JAVA"] = currentFreerouting.java;
          if (process.env["FAB_ROUTER_MODULE"]?.trim()) {
            extraEnv["FAB_ROUTER_MODULE"] = process.env["FAB_ROUTER_MODULE"].trim();
          }
          cmd = buildCombinedBridgeCommand({
            executable: process.execPath,
            ...(compiled ? {} : { executableArgs: ["run", coreMainPath] }),
            cwd: deps.home,
            kicadCli: cli.path,
            workspaceRoot: process.env["FABDESK_PROJECTS_DIR"] ?? deps.home,
            url: `http://127.0.0.1:${port}`,
            fixedUrl: false,
            ...(deps.runtimeId ? { runtimeId: deps.runtimeId } : {}),
            ownerPid: process.pid,
            ...(process.env["KICAD_STOCK_DATA_HOME"] ? { stockDataHome: process.env["KICAD_STOCK_DATA_HOME"] } : {}),
            ...(resolvedFootprintDir ? { footprintDir: resolvedFootprintDir } : {}),
            ...(resolvedSymbolDir ? { symbolDir: resolvedSymbolDir } : {}),
            ...(Object.keys(extraEnv).length > 0 ? { extraEnv } : {}),
          });
        }
        const supervisor = new PcbSupervisor(cmd);
        lazySupervisor = supervisor;
        const started = await supervisor.start({ timeoutMs: 30_000 });
        lazyBridgeUrl = started.FABDESK_FP_PCB_BRIDGE_URL ?? supervisor.url;
        lazyBridgeFreeroutingJar = currentFreerouting.jar;
        if (started.KICAD_FOOTPRINT_DIR) {
          if (!process.env["KICAD_FOOTPRINT_DIR"]) process.env["KICAD_FOOTPRINT_DIR"] = started.KICAD_FOOTPRINT_DIR;
          if (!catalogRoots.footprints) catalogRoots.footprints = started.KICAD_FOOTPRINT_DIR;
        }
        if (started.KICAD_SYMBOL_DIR) {
          if (!process.env["KICAD_SYMBOL_DIR"]) process.env["KICAD_SYMBOL_DIR"] = started.KICAD_SYMBOL_DIR;
          if (!catalogRoots.symbols) catalogRoots.symbols = started.KICAD_SYMBOL_DIR;
        }
      } catch (error) {
        logger.warn("standalone lazy PCB bridge startup failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        await lazySupervisor?.stop().catch(() => undefined);
        lazySupervisor = null;
        lazyBridgeUrl = null;
        lazyBridgeFreeroutingJar = null;
      } finally {
        lazyBridgePromise = null;
      }
    })();
    return lazyBridgePromise;
  };

  let bridge: { url: string; client: FpPcbBridgeClient } | null = null;
  const bridgeClient = (): FpPcbBridgeClient => {
    const configured = explicitBridgeUrl();
    const url =
      deps.runtimeMode === "standalone"
        ? (lazyBridgeUrl ?? configured)
        : fpPcbBridgeUrl(deps.settings().fpPcbBridgeUrl);
    if (!url) {
      throw new Error("PCB bridge unavailable: no compatible bridge is running for this standalone session");
    }
    if (!bridge || bridge.url !== url) bridge = { url, client: new FpPcbBridgeClient({ url }) };
    return bridge.client;
  };
  const sessions = new FpPcbSessions(bridgeClient, {
    clientName: `fabdesk/core/${process.pid}`,
    log: (m) => logger.info(m),
  });
  const baseDesign = createFpPcbDesign({
    bridge: bridgeClient,
    sessions,
    catalog: new KicadLibraryCatalog(catalogRoots),
  });
  const design =
    deps.runtimeMode === "standalone"
      ? new Proxy(baseDesign, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            // Entering an inspection scope must not start a bridge for a file-only read.
            if (prop === "withBoardInspection") return value;
            if (prop === "unsavedDocuments") {
              return async (dir: string) => {
                // Inspect only already-open live sessions without ever spawning the engineering bridge.
                if (!sessions.hasActiveSessions()) return [];
                return target.unsavedDocuments ? target.unsavedDocuments(dir) : [];
              };
            }
            if (prop === "release" || prop === "prepareSavedWrite") {
              return async (dir: string) => {
                // Releasing a staging or project session when no bridge session is active is a no-op.
                if (!sessions.hasActiveSessions()) return;
                return prop === "release" ? target.release(dir) : target.prepareSavedWrite?.(dir);
              };
            }
            if (prop === "status") {
              return async () => {
                // Never probe the default port 4020 in standalone mode when no owned or explicit bridge exists.
                if (!lazyBridgeUrl && !explicitBridgeUrl()) {
                  return { url: "", ok: false, reason: "PCB bridge is not running" };
                }
                const st = await target.status();
                if (pendingEngineRestartReason && st.ok) {
                  return {
                    ...st,
                    routers: {
                      ...st.routers,
                      freerouting: {
                        ok: st.routers?.freerouting?.ok ?? false,
                        reason: pendingEngineRestartReason,
                      },
                    },
                  };
                }
                return st;
              };
            }
            if (typeof value !== "function") return value;
            return async (...args: unknown[]) => {
              await ensureLazyBridge();
              if (!lazyBridgeUrl && !explicitBridgeUrl()) {
                throw new Error(
                  "PCB bridge unavailable: no compatible bridge is running for this standalone session",
                );
              }
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          },
        })
      : baseDesign;
  const routeTasks = new RouteTaskQueue();
  let cadBridge: FabCadBridgeClient | null = null;
  const cadBridgeClient = (): FabCadBridgeClient => {
    const url = fabCadBridgeUrl();
    const token = fabCadBridgeToken();
    if (!cadBridge || cadBridge.url !== url || cadBridge.token !== token)
      cadBridge = new FabCadBridgeClient({ url, token });
    return cadBridge;
  };
  const cad = createFabCad({
    bridge: cadBridgeClient,
    clientName: `fabdesk/core/${process.pid}`,
    log: (m) => logger.info(m),
  });

  const services: CoreServices & { dispose(): Promise<void> } = {
    version: deps.version,
    runtimeId: deps.runtimeId ?? null,
    runtimeMode: deps.runtimeMode ?? "daemon",
    channel: deps.channel,
    settings: deps.settings,
    projects: deps.projects,
    bus: deps.bus,
    routeRuns: deps.routeRuns,
    routeTasks,
    principal: deps.principal,
    design,
    kicad: {
      resolveCli,
      resolveCliDetailed,
      runDrc: (cli, o) => kicad.runDrc(cli, o),
      runErc: (cli, o) => kicad.runErc(cli, o),
      inspectSchematicHierarchy: (cli, o) => kicad.inspectSchematicHierarchy(cli, o),
      gate: (drc, erc, allowed) =>
        kicad.gate(drc as kicad.DrcReport, erc as kicad.ErcReport | undefined, allowed),
      renderPng: (cli, o) => kicad.renderPng(cli, o),
      rasterizeSvg: (svg, o) => kicad.rasterizeSvg(svg, o),
      exportGlb: (cli, o) => kicad.exportGlb(cli, o),
      prepareModels: (cli, o) => kicad.prepareBoardModels(cli, o),
      measureMechanical: (cli, o) => kicad.collectMechanical(cli, o),
      boardStats: async (cli, o) => {
        try {
          return (await kicad.boardStats(cli, o.board, o.scratchFile)) as unknown as Record<string, unknown>;
        } catch (error) {
          if (error instanceof kicad.BoardStatsUnavailableError)
            throw new ToolError(error.message, "unavailable");
          throw error;
        }
      },
      exportGerbers: (cli, o) => kicad.exportGerbers(cli, o),
      exportDrill: (cli, o) => kicad.exportDrill(cli, o),
      exportDxf: (cli, o) => kicad.exportDxf(cli, o),
      exportPos: (cli, o) => kicad.exportPos(cli, o),
      exportBom: (cli, o) => kicad.exportBom(cli, o),
      exportNetlist: (cli, o) => kicad.exportNetlist(cli, o),
      exportOwnedSchematicPage: (cli, o) => kicad.exportOwnedSchematicPage(cli, o),
      exportOwnedSchematicSvg: (cli, o) => kicad.exportOwnedSchematicSvg(cli, o),
      exportOwnedSchematicBom: (cli, o) => kicad.exportOwnedSchematicBom(cli, o),
      exportSchematicSvg: (cli, o) => kicad.exportSchematicSvg(cli, o),
      exportSchematicPdf: (cli, o) => kicad.exportSchematicPdf(cli, o),
      exportPcbSvg: (cli, o) => kicad.exportPcbSvg(cli, o),
      exportStencil: (o) => kicad.exportStencil(o),
      exportLaserStencil: (o) => kicad.exportLaserStencil(o),
    },
    sim: simService(deps.settings),
    ...(deps.token && deps.appBridgeFile
      ? { appBridge: new AppBridgeClient({ file: deps.appBridgeFile, token: deps.token }) }
      : {}),
    routers,
    engineeringPython,
    cad,
    boardAdopt: {
      adopt: (input) =>
        adoptBoardPreferringBridgeCli(input, {
          findBundledCli: (signal) => {
            const trace = deps.telemetry
              ? (invocation: kicad.KicadInvocation, invoke: () => Promise<kicad.RunResult>) =>
                  deps.telemetry!.traceKicadCli(invocation, invoke)
              : undefined;
            return kicad.findBundledKicadCli({ ...(trace ? { trace } : {}), ...(signal ? { signal } : {}) });
          },
          adopt: adoptBoard,
          useBundledBridge: !deps.settings().fpPcbBridgeUrl,
        }),
    },
    runChild: createRunChild(),
    dispose: async () => {
      await Promise.all([sessions.dispose(), cad.dispose()]);
      if (lazySupervisor) {
        await lazySupervisor.stop();
        lazySupervisor = null;
        lazyBridgeUrl = null;
      }
    },
  };
  return services;
}
