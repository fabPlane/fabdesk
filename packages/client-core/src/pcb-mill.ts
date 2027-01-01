/**
 * PCB milling job data for clients: the preview model `cam_pcb_mill` writes to
 * `cam/pcb/<board>/toolpaths.json` (mirrors `packages/tools/src/cam/pcb/preview.ts`), the saved job
 * settings in `job.json`, and the settings form the desktop panel edits. No DOM here; drawing the
 * preview lives in `@fabdesk/ui` (`board/pcb-mill-model.ts`).
 */
export type PcbXY = [number, number];
export type PcbOpKind = "registration" | "isolation" | "drill" | "hole_mill" | "cutout";
export type PcbPreviewHole = { x: number; y: number; d: number; kind: "via" | "component" | "mounting" | "registration"; rivet: boolean };
export type PcbPreviewOp = { id: string; kind: PcbOpKind; title: string; toolNumber: number; cuts: PcbXY[][]; holes: PcbPreviewHole[]; tabs?: PcbXY[][] };
export type PcbPreviewModel = {
  schema: 1;
  kind: "pcb_mill";
  name: string;
  machine: { id: string; label: string; workAreaMm: { x: number; y: number; z: number } };
  stock: { w: number; h: number; thicknessMm: number };
  flip: { axis: "x" | "y"; at: number };
  board: PcbXY[][];
  sides: Array<{ side: "top" | "bottom"; copper: PcbXY[][]; ops: PcbPreviewOp[] }>;
  files: Array<{ name: string; title: string; side: "top" | "bottom"; opIds: string[] }>;
  tools: Array<{ number: number; name: string }>;
  warnings: string[];
};

/** Folder of the project's PCB milling job (`cam/pcb/<board>/`), or null when there is none. */
export function pcbJobPrefix(files: ReadonlyArray<{ path: string }>): string | null {
  const job = files
    .map((f) => f.path)
    .filter((p) => /^cam\/pcb\/[^/]+\/toolpaths\.json$/.test(p))
    .sort()[0];
  return job ? job.slice(0, job.length - "toolpaths.json".length) : null;
}

export function parsePcbMillModel(raw: string | null | undefined): PcbPreviewModel | null {
  if (!raw) return null;
  try {
    const json = JSON.parse(raw) as { model?: PcbPreviewModel };
    const m = json.model;
    if (!m || m.kind !== "pcb_mill" || !Array.isArray(m.sides)) return null;
    return m;
  } catch {
    return null;
  }
}

/** The machine id and settings saved in a job's `job.json`; null when unreadable. */
export function parsePcbMillJob(raw: string | null | undefined): { machine: string | null; settings: Record<string, unknown> } | null {
  if (!raw) return null;
  try {
    const json = JSON.parse(raw) as { machine?: unknown; settings?: unknown };
    if (!isObj(json.settings)) return null;
    return { machine: typeof json.machine === "string" ? json.machine : null, settings: json.settings };
  } catch {
    return null;
  }
}

/** Settings the panel edits; sent to `cam_pcb_mill` as a partial `settings` update. */
export type PcbMillForm = {
  toolKind: "vbit" | "endmill";
  vbitAngleDeg: number;
  vbitTipMm: number;
  endmillMm: number;
  depthMm: number;
  passes: number;
  overlapPct: number;
  rivetOdMm: number;
  flipAxis: "x" | "y";
  autoLevel: "off" | "controller" | "in_file";
  tabs: number;
};

export const DEFAULT_PCB_MILL_FORM: PcbMillForm = {
  toolKind: "vbit",
  vbitAngleDeg: 30,
  vbitTipMm: 0.1,
  endmillMm: 0.4,
  depthMm: 0.1,
  passes: 2,
  overlapPct: 40,
  rivetOdMm: 1.0,
  flipAxis: "x",
  autoLevel: "controller",
  tabs: 4,
};

/**
 * Only the fields the form shows. `cam_pcb_mill` merges this over the job's saved settings, so
 * everything else (blank thickness, drill bits, feeds, cutout tool) keeps its saved value.
 */
export function settingsFromForm(f: PcbMillForm): Record<string, unknown> {
  return {
    isolation: {
      tool: f.toolKind === "vbit" ? { kind: "vbit", angleDeg: f.vbitAngleDeg, tipMm: f.vbitTipMm } : { kind: "endmill", diameterMm: f.endmillMm },
      depthMm: f.depthMm,
      passes: f.passes,
      overlap: f.overlapPct / 100,
    },
    rivets: { outerDiameterMm: f.rivetOdMm },
    flipAxis: f.flipAxis,
    autoLevel: { mode: f.autoLevel },
    cutout: { tabs: { count: f.tabs } },
  };
}

/** The form as a saved job left it, so regenerating starts from the job's values, not the defaults. */
export function formFromSettings(settings: unknown, base: PcbMillForm = DEFAULT_PCB_MILL_FORM): PcbMillForm {
  const s = isObj(settings) ? settings : {};
  const iso = isObj(s.isolation) ? s.isolation : {};
  const tool = isObj(iso.tool) ? iso.tool : {};
  const rivets = isObj(s.rivets) ? s.rivets : {};
  const auto = isObj(s.autoLevel) ? s.autoLevel : {};
  const cutout = isObj(s.cutout) ? s.cutout : {};
  const tabs = isObj(cutout.tabs) ? cutout.tabs : {};
  const kind = tool.kind === "vbit" || tool.kind === "endmill" ? tool.kind : base.toolKind;
  return {
    toolKind: kind,
    vbitAngleDeg: kind === "vbit" ? num(tool.angleDeg, base.vbitAngleDeg) : base.vbitAngleDeg,
    vbitTipMm: kind === "vbit" ? num(tool.tipMm, base.vbitTipMm) : base.vbitTipMm,
    endmillMm: kind === "endmill" ? num(tool.diameterMm, base.endmillMm) : base.endmillMm,
    depthMm: num(iso.depthMm, base.depthMm),
    passes: num(iso.passes, base.passes),
    overlapPct: typeof iso.overlap === "number" ? Math.round(iso.overlap * 1000) / 10 : base.overlapPct,
    rivetOdMm: num(rivets.outerDiameterMm, base.rivetOdMm),
    flipAxis: s.flipAxis === "x" || s.flipAxis === "y" ? s.flipAxis : base.flipAxis,
    autoLevel: auto.mode === "off" || auto.mode === "controller" || auto.mode === "in_file" ? auto.mode : base.autoLevel,
    tabs: num(tabs.count, base.tabs),
  };
}

/** V-bit cut width at depth (matches the tool side) so the form can show it live. */
export function formCutWidth(f: PcbMillForm): number {
  if (f.toolKind === "endmill") return f.endmillMm;
  return f.vbitTipMm + 2 * f.depthMm * Math.tan(((f.vbitAngleDeg / 2) * Math.PI) / 180);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}
