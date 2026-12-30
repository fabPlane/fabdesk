/**
 * Conservative chip-load tables for the materials cam_plan will pick speeds for.
 * Values are carbide baseline; HSS is scaled down in feeds.ts.
 */
import type { CamMaterialId } from "./types";

export type MaterialRow = {
  id: CamMaterialId;
  label: string;
  /** Surface speed, m/min, carbide. */
  vcCarbide: number;
  /** Surface speed, m/min, HSS. */
  vcHss: number;
  /** Chip load mm/tooth at 3 / 6 / 10 mm diameter. */
  chipLoadMm: { d3: number; d6: number; d10: number };
  /** Axial depth of cut as a fraction of diameter. */
  docFrac: number;
  /** Radial width of cut as a fraction of diameter (clearing). */
  wocFrac: number;
  finishWocFrac: number;
};

export const MATERIAL_TABLE: Record<CamMaterialId, MaterialRow> = {
  "6061": {
    id: "6061",
    label: "6061 aluminium",
    vcCarbide: 180,
    vcHss: 70,
    chipLoadMm: { d3: 0.03, d6: 0.05, d10: 0.08 },
    docFrac: 0.4,
    wocFrac: 0.4,
    finishWocFrac: 0.15,
  },
  mild_steel: {
    id: "mild_steel",
    label: "mild steel",
    vcCarbide: 70,
    vcHss: 25,
    chipLoadMm: { d3: 0.02, d6: 0.035, d10: 0.05 },
    docFrac: 0.2,
    wocFrac: 0.25,
    finishWocFrac: 0.1,
  },
  acrylic: {
    id: "acrylic",
    label: "acrylic",
    vcCarbide: 120,
    vcHss: 50,
    chipLoadMm: { d3: 0.05, d6: 0.08, d10: 0.12 },
    docFrac: 0.5,
    wocFrac: 0.45,
    finishWocFrac: 0.2,
  },
  wood: {
    id: "wood",
    label: "wood",
    vcCarbide: 250,
    vcHss: 100,
    chipLoadMm: { d3: 0.08, d6: 0.14, d10: 0.2 },
    docFrac: 0.6,
    wocFrac: 0.5,
    finishWocFrac: 0.25,
  },
  pom: {
    id: "pom",
    label: "POM",
    vcCarbide: 160,
    vcHss: 60,
    chipLoadMm: { d3: 0.04, d6: 0.07, d10: 0.1 },
    docFrac: 0.4,
    wocFrac: 0.4,
    finishWocFrac: 0.15,
  },
};

export function materialRow(id: CamMaterialId): MaterialRow {
  const row = MATERIAL_TABLE[id];
  if (!row) throw new Error(`unknown material ${id}`);
  return row;
}

/** Interpolate chip load for a cutter diameter (clamped to the table). */
export function chipLoadFor(row: MaterialRow, diameterMm: number): number {
  const d = Math.min(12, Math.max(2, diameterMm));
  if (d <= 3) return row.chipLoadMm.d3;
  if (d <= 6) {
    const t = (d - 3) / 3;
    return row.chipLoadMm.d3 + t * (row.chipLoadMm.d6 - row.chipLoadMm.d3);
  }
  const t = Math.min(1, (d - 6) / 4);
  return row.chipLoadMm.d6 + t * (row.chipLoadMm.d10 - row.chipLoadMm.d6);
}

export function parseMaterial(raw: string): CamMaterialId | null {
  const s = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (s === "6061" || s.includes("6061") || s.includes("aluminium") || s.includes("aluminum"))
    return "6061";
  if (s.includes("mild") || s === "steel" || s.includes("1018") || s.includes("a36"))
    return "mild_steel";
  if (s.includes("acrylic") || s.includes("pmma") || s.includes("plexiglass")) return "acrylic";
  if (s.includes("wood") || s.includes("plywood") || s.includes("mdf")) return "wood";
  if (s.includes("pom") || s.includes("delrin") || s.includes("acetal")) return "pom";
  return null;
}
