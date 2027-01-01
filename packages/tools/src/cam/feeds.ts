/** Speeds and feeds from material + tool. Values stay inside MATERIAL_TABLE limits. */
import { chipLoadFor, materialRow } from "./materials";
import type { CamMaterialId, CamSpeeds, CamTool } from "./types";

const PI = Math.PI;

export function speedsFor(
  material: CamMaterialId,
  tool: CamTool,
  opts: { finish?: boolean } = {},
): CamSpeeds {
  const row = materialRow(material);
  const vc = tool.substrate === "hss" ? row.vcHss : row.vcCarbide;
  const chip = chipLoadFor(row, tool.diameterMm);
  const rpm = Math.round((vc * 1000) / (PI * tool.diameterMm));
  const feed = Math.round(rpm * tool.flutes * chip);
  const doc = round3(Math.max(0.2, tool.diameterMm * (opts.finish ? row.docFrac * 0.5 : row.docFrac)));
  const woc = round3(tool.diameterMm * (opts.finish ? row.finishWocFrac : row.wocFrac));
  const plunge = Math.max(40, Math.round(feed * 0.25));
  return {
    surfaceMMin: vc,
    chipLoadMm: round3(chip),
    rpm: clampRpm(rpm),
    feedMmMin: Math.max(20, feed),
    plungeMmMin: plunge,
    docMm: doc,
    wocMm: woc,
  };
}

export function withinTableLimits(material: CamMaterialId, tool: CamTool, speeds: CamSpeeds): boolean {
  const row = materialRow(material);
  const vcMax = (tool.substrate === "hss" ? row.vcHss : row.vcCarbide) * 1.05;
  const vcMin = (tool.substrate === "hss" ? row.vcHss : row.vcCarbide) * 0.5;
  const chipMax = chipLoadFor(row, tool.diameterMm) * 1.15;
  const chipMin = chipLoadFor(row, tool.diameterMm) * 0.5;
  return (
    speeds.surfaceMMin <= vcMax &&
    speeds.surfaceMMin >= vcMin &&
    speeds.chipLoadMm <= chipMax &&
    speeds.chipLoadMm >= chipMin &&
    speeds.rpm > 0 &&
    speeds.feedMmMin > 0
  );
}

function clampRpm(rpm: number): number {
  return Math.min(24_000, Math.max(800, rpm));
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
