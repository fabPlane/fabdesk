/**
 * Fabdesk v2 optional domain tools (loaded only when `?domains=cad,sim` is requested).
 * Re-scopes the fixed CAD and SPICE simulation tools under `core` with zero dynamic discovery.
 */
import type { ToolDef } from "../registry";
import { cad_export, cad_python, cad_status } from "../tools/cad";
import { cad_enclosure } from "../tools/cad-enclosure";
import { sim_run } from "../tools/sim";
import { camTools } from "../tools/cam";

function asCore(def: unknown): ToolDef {
  return { ...(def as ToolDef), toolset: "core" };
}

export const V2_CAD_TOOLS: readonly ToolDef[] = [
  asCore(cad_status),
  asCore(cad_python),
  asCore(cad_export),
  asCore(cad_enclosure),
];

export const V2_SIM_TOOLS: readonly ToolDef[] = [asCore(sim_run)];

/** 3-axis milling and PCB milling (`cam_*`); loaded with `?domains=cam`. G-code is written for review, never streamed. */
export const V2_CAM_TOOLS: readonly ToolDef[] = camTools.map(asCore);
