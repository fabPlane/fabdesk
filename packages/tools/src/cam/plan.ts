/**
 * Deterministic 3-axis operation plan: face, pocket/slot clear, holes (drill vs helical), contour with tabs.
 */
import { classifyHole, slotAsPocket } from "./features";
import { speedsFor } from "./feeds";
import { pickDrill, pickEndmill, pickLargestEndmill, pickSmallerEndmill } from "./library";
import type {
  CamMaterialId,
  CamMissing,
  CamOperation,
  CamPlanResult,
  CamProfile,
  CamSolid,
  CamStock,
  CamTool,
} from "./types";

export function missingFromProfile(profile: CamProfile): CamMissing[] {
  const missing: CamMissing[] = [];
  if (!profile.controller) missing.push("controller");
  if (!profile.stock) missing.push("stock");
  if (!profile.workholding) missing.push("workholding");
  return missing;
}

export function questionsFor(missing: CamMissing[]): string[] {
  const q: string[] = [];
  if (missing.includes("controller"))
    q.push("Which machine or controller should I post for? (machine carvera_air, or controller grbl, linuxcnc, fanuc)");
  if (missing.includes("stock"))
    q.push("What is the stock (material and block size in mm)? Example: 6061, 82 × 62 × 10 mm.");
  if (missing.includes("workholding"))
    q.push("How is the part held? Example: 6 in vise on 4 mm parallels.");
  return q;
}

export function defaultStockFor(solid: CamSolid, material: CamMaterialId = "6061"): CamStock {
  const e = solid.envelope;
  // Leave room for a profile cutter (disk outside the finished wall).
  const pad = 12;
  return {
    material,
    xmin: e.xmin - pad,
    xmax: e.xmax + pad,
    ymin: e.ymin - pad,
    ymax: e.ymax + pad,
    zmin: e.zmin,
    zmax: e.zmax + 2,
  };
}

export function planOperations(
  solid: CamSolid,
  profile: CamProfile,
  tools: CamTool[],
): CamPlanResult {
  const missing = missingFromProfile(profile);
  const stock = profile.stock ?? defaultStockFor(solid);
  const material = stock.material;
  const operations: CamOperation[] = [];
  const used = new Map<number, CamTool>();
  const faceMill = pickLargestEndmill(tools);
  const clearMill = pickEndmill(tools, 4, 8) ?? pickLargestEndmill(tools);
  const slotMill = pickEndmill(tools, 2, 4) ?? pickSmallerEndmill(tools, clearMill?.diameterMm ?? 10);
  const drills = tools.filter((t) => t.kind === "drill");
  const largestDrill = drills.reduce((m, t) => Math.max(m, t.diameterMm), 0);

  if (faceMill && stock.zmax - solid.topZ > 0.05) {
    const speeds = speedsFor(material, faceMill);
    used.set(faceMill.number, faceMill);
    operations.push({
      id: "op-face",
      kind: "face",
      title: "Face stock to part top",
      toolNumber: faceMill.number,
      speeds,
      featureIds: ["top"],
      notes: [
        `Face ${round3(stock.zmax - solid.topZ)} mm of stock with T${faceMill.number} (${faceMill.diameterMm} mm).`,
        speedsNote(speeds, faceMill),
      ],
      estimatedMin: 0,
    });
  }

  if (clearMill) {
    for (const pocket of solid.pockets) {
      const mill =
        pocket.xmax - pocket.xmin < clearMill.diameterMm * 1.2 ||
        pocket.ymax - pocket.ymin < clearMill.diameterMm * 1.2
          ? (slotMill ?? clearMill)
          : clearMill;
      const speeds = speedsFor(material, mill);
      used.set(mill.number, mill);
      operations.push({
        id: `op-pocket-${pocket.id}`,
        kind: "pocket",
        title: `Pocket ${pocket.id}`,
        toolNumber: mill.number,
        speeds,
        featureIds: [pocket.id],
        notes: [
          `Clear ${round3(pocket.xmax - pocket.xmin)} × ${round3(pocket.ymax - pocket.ymin)} × ${pocket.depthMm} mm.`,
          speedsNote(speeds, mill),
        ],
        estimatedMin: 0,
      });
    }
    for (const slot of solid.slots) {
      const mill =
        slot.widthMm + 0.05 >= (slotMill ?? clearMill).diameterMm
          ? (slotMill && slotMill.diameterMm <= slot.widthMm - 0.1 ? slotMill : clearMill)
          : (slotMill ?? clearMill);
      if (mill.diameterMm > slot.widthMm - 0.05) continue;
      const speeds = speedsFor(material, mill);
      used.set(mill.number, mill);
      operations.push({
        id: `op-slot-${slot.id}`,
        kind: "slot",
        title: `Slot ${slot.id}`,
        toolNumber: mill.number,
        speeds,
        featureIds: [slot.id],
        notes: [
          `Slot ${round3(Math.hypot(slot.x1 - slot.x0, slot.y1 - slot.y0))} mm long × ${slot.widthMm} mm, ${slot.depthMm} mm deep.`,
          speedsNote(speeds, mill),
        ],
        estimatedMin: 0,
      });
    }
  }

  const drillGroups = new Map<string, { tool: CamTool; kind: "drill" | "helical"; ids: string[] }>();
  for (const hole of solid.holes) {
    const method = classifyHole(hole.diameterMm, largestDrill);
    if (method === "drill") {
      const tool = pickDrill(tools, hole.diameterMm) ?? pickDrill(tools, hole.diameterMm, 0.35);
      if (!tool) continue;
      const key = `drill-${tool.number}`;
      const g = drillGroups.get(key) ?? { tool, kind: "drill", ids: [] };
      g.ids.push(hole.id);
      drillGroups.set(key, g);
    } else if (clearMill) {
      const mill = pickEndmill(tools, 2, hole.diameterMm * 0.7) ?? pickSmallerEndmill(tools, hole.diameterMm);
      if (!mill) continue;
      const key = `helical-${mill.number}-${hole.diameterMm}`;
      const g = drillGroups.get(key) ?? { tool: mill, kind: "helical", ids: [] };
      g.ids.push(hole.id);
      drillGroups.set(key, g);
    }
  }
  for (const [key, g] of drillGroups) {
    const speeds = speedsFor(material, g.tool, { finish: g.kind === "helical" });
    used.set(g.tool.number, g.tool);
    operations.push({
      id: `op-${key}`,
      kind: g.kind,
      title: g.kind === "drill" ? `Drill ${g.ids.join(", ")}` : `Helical bore ${g.ids.join(", ")}`,
      toolNumber: g.tool.number,
      speeds,
      featureIds: g.ids,
      notes: [
        g.kind === "drill"
          ? `Peck drill ${g.ids.length} hole(s) with T${g.tool.number} (${g.tool.diameterMm} mm).`
          : `Helical mill ${g.ids.length} hole(s) with T${g.tool.number}.`,
        speedsNote(speeds, g.tool),
      ],
      estimatedMin: 0,
    });
  }

  const profileMill = pickEndmill(tools, 3, 8) ?? clearMill ?? faceMill;
  if (profileMill) {
    const speeds = speedsFor(material, profileMill, { finish: true });
    used.set(profileMill.number, profileMill);
    const tabs = profile.tabs.enabled;
    operations.push({
      id: "op-contour",
      kind: "contour",
      title: tabs ? "Outer profile with tabs" : "Outer profile",
      toolNumber: profileMill.number,
      speeds,
      featureIds: ["profile"],
      notes: [
        tabs
          ? `${profile.tabs.count} tabs, ${profile.tabs.widthMm} mm wide × ${profile.tabs.thicknessMm} mm thick.`
          : "No tabs — part will drop free; hold the scrap.",
        speedsNote(speeds, profileMill),
      ],
      estimatedMin: 0,
    });
  }

  return {
    part: solid,
    stock,
    operations,
    toolsUsed: [...used.values()].sort((a, b) => a.number - b.number),
    missing,
    questions: questionsFor(missing),
    stale: false,
    partHash: "",
  };
}

export function planKinds(plan: CamPlanResult): string[] {
  return plan.operations.map((o) => o.kind);
}

export function pocketForFeature(solid: CamSolid, id: string) {
  return solid.pockets.find((p) => p.id === id) ?? (solid.slots.find((s) => s.id === id) ? slotAsPocket(solid.slots.find((s) => s.id === id)!) : undefined);
}

function speedsNote(s: { rpm: number; feedMmMin: number; surfaceMMin: number; chipLoadMm: number }, tool: CamTool): string {
  return `T${tool.number}: ${s.rpm} rpm, ${s.feedMmMin} mm/min (${s.surfaceMMin} m/min, fz ${s.chipLoadMm} mm).`;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
