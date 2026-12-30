/** Default editable tool library written to `cam/tools.json` on first use. */
import { CamTool } from "./types";
import type { CamTool as CamToolT } from "./types";

export const DEFAULT_TOOLS: CamToolT[] = [
  {
    number: 1,
    name: "10 mm 3-flute carbide flat",
    kind: "flat_endmill",
    diameterMm: 10,
    flutes: 3,
    stickoutMm: 25,
    substrate: "carbide",
  },
  {
    number: 2,
    name: "6 mm 3-flute carbide flat",
    kind: "flat_endmill",
    diameterMm: 6,
    flutes: 3,
    stickoutMm: 20,
    substrate: "carbide",
  },
  {
    number: 3,
    name: "3 mm 2-flute carbide flat",
    kind: "flat_endmill",
    diameterMm: 3,
    flutes: 2,
    stickoutMm: 12,
    substrate: "carbide",
  },
  {
    number: 4,
    name: "4.2 mm carbide drill",
    kind: "drill",
    diameterMm: 4.2,
    flutes: 2,
    stickoutMm: 22,
    substrate: "carbide",
  },
  {
    number: 5,
    name: "3.3 mm carbide drill",
    kind: "drill",
    diameterMm: 3.3,
    flutes: 2,
    stickoutMm: 20,
    substrate: "carbide",
  },
  {
    number: 6,
    name: "8 mm carbide drill",
    kind: "drill",
    diameterMm: 8,
    flutes: 2,
    stickoutMm: 28,
    substrate: "carbide",
  },
];

export function parseToolLibrary(raw: unknown): CamToolT[] {
  if (!raw || typeof raw !== "object") return DEFAULT_TOOLS.map((t) => ({ ...t }));
  const tools = (raw as { tools?: unknown }).tools;
  if (!Array.isArray(tools) || tools.length === 0) return DEFAULT_TOOLS.map((t) => ({ ...t }));
  const parsed = tools.map((t) => CamTool.safeParse(t)).filter((r) => r.success);
  return parsed.length ? parsed.map((r) => r.data) : DEFAULT_TOOLS.map((t) => ({ ...t }));
}

export function pickEndmill(tools: CamToolT[], minDia: number, maxDia: number): CamToolT | null {
  const mills = tools
    .filter((t) => t.kind === "flat_endmill" && t.diameterMm >= minDia && t.diameterMm <= maxDia)
    .sort((a, b) => b.diameterMm - a.diameterMm);
  return mills[0] ?? null;
}

export function pickLargestEndmill(tools: CamToolT[]): CamToolT | null {
  const mills = tools.filter((t) => t.kind === "flat_endmill").sort((a, b) => b.diameterMm - a.diameterMm);
  return mills[0] ?? null;
}

export function pickDrill(tools: CamToolT[], diameterMm: number, tol = 0.15): CamToolT | null {
  let best: CamToolT | null = null;
  let bestErr = Infinity;
  for (const t of tools) {
    if (t.kind !== "drill") continue;
    const err = Math.abs(t.diameterMm - diameterMm);
    if (err <= tol && err < bestErr) {
      best = t;
      bestErr = err;
    }
  }
  return best;
}

export function pickSmallerEndmill(tools: CamToolT[], thanMm: number): CamToolT | null {
  const mills = tools
    .filter((t) => t.kind === "flat_endmill" && t.diameterMm < thanMm - 0.05)
    .sort((a, b) => b.diameterMm - a.diameterMm);
  return mills[0] ?? null;
}
