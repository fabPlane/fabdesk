import { placementGeometry } from "@fabdesk/kicad";
import { glyphBits } from "@fabdesk/product-video";
import type { DrcViolation } from "../services";
import { z } from "zod/v4";

export const pcbOverlays = z
  .array(z.enum(["courtyards", "ratsnest", "refdes"]))
  .max(3)
  .optional()
  .describe(
    "2D PCB only. Add native courtyard layers, open KiCad DRC airwires, or reference labels above pad bounds.",
  );

/** Vector glyphs avoid host font dependencies in the WASM rasterizer. */
export function referenceLabels(board: string, layers: string[] = ["F.SilkS", "B.SilkS"]) {
  const labels = placementGeometry(board).footprints
    .filter(fp => !fp.referenceLayer || !layers.includes(fp.referenceLayer))
    .map(({ ref, x, y, padBbox }) => {
    const pixels: string[] = [];
    Array.from(ref).forEach((ch, i) => {
      glyphBits(ch).forEach((row, j) => {
        for (let k = 0; k < 5; k++) if (row & (1 << k)) pixels.push(`M${i * 6 + k} ${j}h1v1h-1Z`);
      });
    });
    const w = Array.from(ref).length * 6 - 1;
    return `<g transform="translate(${x} ${padBbox ? padBbox.minY - 1 : y}) scale(0.16) translate(${-w / 2} -3.5)">
      <rect x="-1.5" y="-1.5" width="${w + 3}" height="10" rx="1" fill="#101625" opacity=".88"/>
      <path fill="#ffffff" d="${pixels.join("")}"/></g>`;
  });
  return `<g id="fabdesk-refdes">${labels.join("\n")}</g>`;
}

export function airwires(opens: Pick<DrcViolation, "coordinates">[]) {
  const paths = opens.flatMap(({ coordinates: [a, b] }) =>
    a && b && [a.x, a.y, b.x, b.y].every(Number.isFinite) ? [`M${a.x} ${a.y}L${b.x} ${b.y}`] : [],
  );
  return paths.length
    ? `<path id="fabdesk-ratsnest" d="${paths.join("")}" fill="none" stroke="#f02ba4" stroke-width="0.14" stroke-linecap="round"/>`
    : "";
}
