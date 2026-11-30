/**
 * Placement sketch of one built variant as SVG: the board outline and one rectangle per part, coloured
 * by slot. Body sizes are rough figures per footprint, good enough to see what sits where. This is not
 * a render of a KiCad board: nothing here is compiled or routed.
 */
import type { VariantBuild } from "../../src/index";

/** Approximate body width x height in millimetres, unrotated. */
const BODY: Record<string, readonly [number, number]> = {
  "Connector_USB:USB_C_Receptacle_GCT_USB4105-xx-A_16P_TopMnt_Horizontal": [8.94, 7.35],
  "Resistor_SMD:R_0402_1005Metric": [1.6, 0.9],
  "Capacitor_SMD:C_0402_1005Metric": [1.6, 0.9],
  "Diode_SMD:D_SOD-123": [3.6, 1.8],
  "Package_TO_SOT_SMD:SOT-23-5": [3, 3],
  "Package_QFP:LQFP-100_14x14mm_P0.5mm": [16, 16],
  "Connector_PinHeader_1.27mm:PinHeader_2x05_P1.27mm_Vertical_SMD": [6.4, 5],
  "Package_SO:VSSOP-8_2.3x2mm_P0.5mm": [3.2, 2.3],
  "Connector_Hirose:Hirose_DF12_DF12C3.0-60DS-0.5V_2x30_P0.50mm_Vertical": [17, 5],
  "Connector_Hirose:Hirose_DF12_DF12E3.0-80DP-0.5V_2x40_P0.50mm_Vertical": [22, 5],
};

/** Distance from the footprint origin to the side that opens at the board edge, drawn as a yellow line. */
const OPENING_EDGE_MM: Record<string, number> = {
  "Connector_USB:USB_C_Receptacle_GCT_USB4105-xx-A_16P_TopMnt_Horizontal": 3.675,
};

const SLOT_COLOURS = ["#2f6f9f", "#3d8f6b", "#b07a2a", "#8a5aa8", "#b5534f", "#55707d"];
const escapeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function placementSketchSvg(build: VariantBuild, title: string): string {
  const board = build.netlistFile.board;
  const width = board?.widthMm ?? 0;
  const height = board?.heightMm ?? 0;
  const slots = Object.keys(build.lock.slots);
  const colourOf = (slot: string) => SLOT_COLOURS[slots.indexOf(slot) % SLOT_COLOURS.length] ?? "#55707d";
  const placements = new Map((board?.placements ?? []).map(p => [p.ref, p]));
  const scale = 12;
  const margin = 2;
  const legendRows = Math.ceil(slots.length / 3);
  const legendHeight = 2 + legendRows * 2.6;
  const viewHeight = height + margin * 2 + 4 + legendHeight;
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-margin} ${-margin - 4} ${width + margin * 2} ${viewHeight}" width="${(width + margin * 2) * scale}" height="${viewHeight * scale}" font-family="system-ui, sans-serif">`,
    `<rect x="${-margin}" y="${-margin - 4}" width="${width + margin * 2}" height="${viewHeight}" fill="#f6f4ee"/>`,
    `<text x="0" y="-2.4" font-size="1.7" fill="#1d2a30">${escapeXml(title)}: ${width} x ${height} mm, placement sketch</text>`,
    `<rect x="0" y="0" width="${width}" height="${height}" rx="1" fill="#1f4d3a" stroke="#12301f" stroke-width="0.3"/>`,
  ];
  for (const component of build.netlistFile.netlist.components) {
    const placed = placements.get(component.ref);
    if (!placed) continue;
    const at = placed.position;
    const [w, h] = BODY[component.footprint] ?? [2, 2];
    const colour = colourOf(component.fields?.Slot ?? "");
    // KiCad rotation is counter-clockwise on screen; SVG's rotate() is clockwise.
    const turn = placed.rotationDeg ? ` transform="rotate(${-placed.rotationDeg} ${at.x} ${at.y})"` : "";
    out.push(`<rect x="${at.x - w / 2}" y="${at.y - h / 2}" width="${w}" height="${h}" rx="0.2" fill="${colour}" stroke="#f6f4ee" stroke-width="0.12"${turn}/>`);
    const edge = OPENING_EDGE_MM[component.footprint];
    if (edge !== undefined) {
      // The side that faces the board edge at 0 degrees is +y.
      out.push(`<line x1="${at.x - w / 2}" y1="${at.y + edge}" x2="${at.x + w / 2}" y2="${at.y + edge}" stroke="#ffd866" stroke-width="0.35"${turn}/>`);
    }
    if (w >= 3) {
      out.push(`<text x="${at.x}" y="${at.y + 0.5}" font-size="1.3" text-anchor="middle" fill="#ffffff">${escapeXml(component.ref)}</text>`);
      if (h >= 5 && w >= 9) out.push(`<text x="${at.x}" y="${at.y + 2.2}" font-size="1" text-anchor="middle" fill="#ffffff">${escapeXml(component.value)}</text>`);
    }
  }
  slots.forEach((slot, index) => {
    const x = (index % 3) * (width / 3);
    const y = height + 2 + Math.floor(index / 3) * 2.6;
    out.push(`<rect x="${x}" y="${y}" width="1.6" height="1.6" fill="${colourOf(slot)}"/>`);
    out.push(`<text x="${x + 2.1}" y="${y + 1.3}" font-size="1.4" fill="#1d2a30">${escapeXml(slot)}: ${escapeXml(build.lock.slots[slot]?.option ?? "")}</text>`);
  });
  out.push("</svg>");
  return `${out.join("\n")}\n`;
}
