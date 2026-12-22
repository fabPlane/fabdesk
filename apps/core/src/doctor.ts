/** `fabdesk-core doctor`: environment report (KiCad, ngspice, the FabPlane PCB bridge, agents, warnings). */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DoctorReport, Settings } from "@fabdesk/protocol";
import { fabCadBridgeToken, fabCadBridgeUrl, fpPcbBridgeUrl, type CoreConfig } from "./config";
import { FabCadBridgeClient } from "./fab-cad-bridge";
import { createRouterRegistry, withRouterRuntime } from "@fabdesk/tools";
import { FpPcbBridgeClient, probePcbBridge } from "./fp-pcb-bridge";
import { errMsg } from "./log";
import { userPathReady } from "./user-path";

const MINIMUM_FP_PCB_KICAD = [10, 99] as const;

/** True when a KiCad version string identifies a build older than the FabPlane API fork. */
export function isUnsupportedFpPcbKicad(version: string): boolean {
  const match = version.match(/^(\d+)\.(\d+)/);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major < MINIMUM_FP_PCB_KICAD[0] || (major === MINIMUM_FP_PCB_KICAD[0] && minor < MINIMUM_FP_PCB_KICAD[1]);
}

export async function runDoctor(o: { config: CoreConfig; settings: Settings }): Promise<DoctorReport> {
  const warnings: string[] = [];
  let kicadOverrideProblem: string | null = null;
  let bridgeCompatible = false;
  const kicad = await (async () => {
    try {
      const m = await import("@fabdesk/kicad");
      const res = await m.resolveKicadCliDetailed(o.settings.kicadCliPath ?? undefined, {
        home: o.config.home,
      });
      if (res.state === "failed" && res.override) {
        kicadOverrideProblem = `${res.override.name}=${res.override.value} is unusable: ${res.override.reason}`;
        warnings.push(
          `KiCad override broken (${kicadOverrideProblem}). Fix or clear ${res.override.name}; fabPlane will not silently replace a configured override.`,
        );
        return { found: false };
      }
      bridgeCompatible = res.capabilities.bridgeApi;
      const cli = res.cli;
      if (cli) {
        try {
          if (!(await m.supportsBoardStats(cli)))
            warnings.push(m.boardStatsUnavailableMessage(cli));
        } catch (e) {
          warnings.push(`board statistics capability probe failed: ${errMsg(e)}`);
        }
      }
      return cli ? { found: true, path: cli.path, version: cli.version } : { found: false };
    } catch (e) {
      warnings.push(`kicad probe failed: ${errMsg(e)}`);
      return { found: false };
    }
  })();
  const ngspice = await (async () => {
    try {
      const m = await import("@fabdesk/sim");
      const p = await m.findNgspice(o.settings.ngspicePath ?? undefined);
      return p ? { found: true, path: p } : { found: false };
    } catch (e) {
      warnings.push(`ngspice probe failed: ${errMsg(e)}`);
      return { found: false };
    }
  })();
  // The bridge runs the design server (compile + routing); reported in the `routers` slot the report has always had.
  const url = fpPcbBridgeUrl(o.settings.fpPcbBridgeUrl);
  const bridge = await probePcbBridge(new FpPcbBridgeClient({ url, timeoutMs: 3_000 }));
  const routers = [{
    id: "fp-pcb", present: !bridge.reason, ready: bridge.ok && bridge.kicadCliExists !== false,
    detail: bridge.reason ? `${url}: ${bridge.reason}` : bridge.kicadCliExists === false ? `${url} — kicad-cli missing on the bridge` : url,
  }];
  const registry = createRouterRegistry({ home: o.config.home, settings: () => o.settings });
  for (const router of withRouterRuntime(registry.list(), bridge).routers) {
    routers.push({
      id: router.id, present: router.ready || !!router.runtime?.ready, ready: !!router.runtime?.ready,
      detail: router.runtime?.reason ?? router.path ?? router.state,
    });
  }
  // FreeCAD (the `cad` toolset) is optional: reported, never a warning.
  routers.push(await (async () => {
    const url = fabCadBridgeUrl();
    try {
      const h = await new FabCadBridgeClient({ url, timeoutMs: 3_000, token: fabCadBridgeToken() }).health();
      const freecad = h.serverCommand?.join(" ");
      return { id: "fab-cad", present: true, ready: h.ok && Boolean(freecad), detail: `${url}${freecad ? ` (FreeCAD: ${freecad})` : " — no FreeCAD API server on the bridge"}` };
    } catch (e) {
      return { id: "fab-cad", present: false, ready: false, detail: `${url}: ${errMsg(e)}` };
    }
  })());
  const agents = await (async () => {
    try {
      const m = await import("@fabdesk/agents");
      await userPathReady();
      return await m.detectAgents(o.settings);
    } catch (e) {
      warnings.push(`agent detection failed: ${errMsg(e)}`);
      return [];
    }
  })();

  if (!kicad.found && !kicadOverrideProblem) {
    warnings.push(
      "KiCad not found: install the compatible pack (`fabdesk-core engine install kicad`), reinstall fabPlane, or set Settings.kicadCliPath / KICAD_CLI (DRC, render and export need it)",
    );
  } else if (kicad.version && !bridgeCompatible) {
    warnings.push(
      `KiCad ${kicad.version} at ${kicad.path ?? "the resolved path"} does not provide a compatible api-server; stock KiCad can run matching CLI checks, but native PCB bridge workflows require the fabPlane KiCad 10.99+ pack (\`fabdesk-core engine install kicad\`)`,
    );
  }
  if (!routers[0]?.present) warnings.push(`FabPlane PCB bridge not reachable at ${routers[0]?.detail ?? fpPcbBridgeUrl(o.settings.fpPcbBridgeUrl)}: start it (bun run --filter @fp-pcb/bridge start in a fab_pcb checkout) or set Settings.fpPcbBridgeUrl / FABDESK_FP_PCB_BRIDGE_URL; circuit_build and route_run need it`);
  if (!agents.some((a) => a.installed)) warnings.push("no agent CLI found (claude, codex, grok, cursor agent or agy); the app can still be used as an MCP server");
  const repoRoot = findRepoRoot();
  if (repoRoot && existsSync(join(repoRoot, "vendor", "fabplane", "node_modules"))) warnings.push("vendor/fabplane/node_modules exists: never run `bun install` inside vendor/fabplane (duplicate zod/hono instances)");
  if (o.config.authMode === "local") warnings.push("auth mode is local (FABDESK_AUTH_MODE=local)");

  return {
    version: o.config.version,
    channel: o.config.channel,
    bun: typeof Bun !== "undefined" ? Bun.version : "n/a",
    platform: `${process.platform}-${process.arch}`,
    kicad,
    ngspice,
    routers,
    agents,
    warnings,
  };
}

function findRepoRoot(): string | null {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, "bunfig.toml")) && existsSync(join(dir, "vendor"))) return dir;
    const parent = join(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function formatDoctor(r: DoctorReport): string {
  const lines = [
    `fabdesk-core ${r.version} (${r.channel}) on ${r.platform}, bun ${r.bun}`,
    `KiCad:   ${r.kicad.found ? `${r.kicad.path} (${r.kicad.version ?? "?"})` : "not found"}`,
    `ngspice: ${r.ngspice.found ? r.ngspice.path : "not found (spicey fallback)"}`,
    `Bridge:  ${r.routers.map((x) => `${x.id}${x.ready ? " ✓" : x.present ? " (not ready)" : " ✗"} ${x.detail}`).join("; ") || "none"}`,
    "Agents:",
    ...r.agents.map((a) => `  ${a.id.padEnd(7)} ${a.installed ? `${a.version ?? ""} ${a.path ?? ""}`.trim() : `not installed — ${a.installHint}`}`),
  ];
  if (r.warnings.length) lines.push("Warnings:", ...r.warnings.map((w) => `  - ${w}`));
  return lines.join("\n");
}
