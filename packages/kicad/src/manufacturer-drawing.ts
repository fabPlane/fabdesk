import type { GlbRootNode, SavedFootprint } from "./mechanical";
import type { PartVariant } from "./part-catalog";

const origin = "https://www.tracopower.com";
export const drawingURL = (url: string) =>
  /^https:\/\/www\.tracopower\.com\/media\/\d{1,12}\/download\?attachment$/.test(url);
export type Dimensions = [number, number, number];
export function dimensions(raw: unknown): Dimensions | undefined {
  if (
    Array.isArray(raw) &&
    raw.length === 3 &&
    raw.every((n) => Number.isFinite(n) && n > 0.05 && n <= 150)
  )
    return raw as Dimensions;
}

export function nominalSize(fp: SavedFootprint) {
  const m = /(?:^|[,_: -])(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)mm(?:$|[,_ ])/i.exec(fp.footprint);
  if (
    m &&
    fp.alignmentPads?.length === 0 &&
    !fp.models.length &&
    !fp.manualDigest &&
    !fp.dnp &&
    fp.side === "top"
  )
    return [Number(m[1]), Number(m[2])] as const;
}

// Resolve only supplier-confirmed part identities. Never follow links to a
// different origin or accept a board-supplied path, redirect or archive.
export async function manufacturerDrawing(
  code: string,
  mpn: string,
  rows: unknown,
  html: (url: string) => Promise<string>,
) {
  if (!Array.isArray(rows) || !/^C[1-9]\d{2,10}$/.test(code) || !/^[-a-z0-9]{3,48}$/i.test(mpn))
    return;
  const exact = rows.filter((r) => r?.componentCode === code);
  if (
    exact.length !== 1 ||
    exact[0]?.componentModelEn?.trim().toUpperCase() !== mpn.toUpperCase() ||
    !/^TRACO\s*POWER$/i.test(exact[0].componentBrandEn)
  )
    return;
  const product = await html(origin + "/accessory/" + mpn.toLowerCase());
  if (/<h1>\s*([^<]+?)\s*<\/h1>/i.exec(product)?.[1]?.toUpperCase() !== mpn.toUpperCase()) return;
  const attrs = new Map(
    [...product.matchAll(/>(Length|Width|Height)<\/th>\s*<td[^>]*>([\d.]+)\s*mm<\/td>/g)].map(
      (m) => [m[1], Number(m[2])],
    ),
  );
  const size = dimensions(["Length", "Width", "Height"].map((k) => attrs.get(k)));
  const path = /href="(\/product-assets-field\/accessory\/\d{1,12}\/3d-drawing)"/.exec(
    product,
  )?.[1];
  if (!path || !size) return;
  const page = await html(origin + path);
  const links = new Set<string>();
  for (const m of page.matchAll(/<a\s[^>]{1,2048}>/gi)) {
    const name = /\btitle="([a-z0-9_-]+)_3d_drawing\.st(?:e)?p"/i.exec(m[0])?.[1];
    const url = origin + /\bhref="([^"]+)"/.exec(m[0])?.[1];
    if (name?.replaceAll("_", "-").toUpperCase() === mpn.toUpperCase() && drawingURL(url))
      links.add(url);
  }
  if (links.size === 1) return { url: [...links][0]!, registration: size };
}

// Exact page and file identity are required upstream. The body can include
// protruding contacts outside the catalogue outline. Require a base at the
// drawing origin and screen for swapped axes, scale errors and implausible height.
export function centreDrawing(
  fp: SavedFootprint,
  dims: Dimensions,
  node: GlbRootNode,
): { placement: PartVariant["placement"]; tiltX: number } | undefined {
  const size = nominalSize(fp),
    b = node.bounds;
  if (!b || !node.vertices || !size || !dimensions(dims)) return;
  if (size.some((v, i) => Math.abs(v - dims[i]!) > 0.05)) return;
  const w = b.maxX - b.minX,
    d = b.maxY - b.minY,
    h = b.maxZ - b.minZ;
  const close = (a: number, b: number) => Math.abs(a - b) <= Math.min(1.25, b * 0.2);
  const x = node.origin.x - (b.minX + b.maxX) / 2,
    y = (b.minY + b.maxY) / 2 - node.origin.y,
    z = node.origin.z - b.minZ;
  if (![x, y, z].every((v) => Number.isFinite(v) && Math.abs(v) < 150)) return;
  const swapped = (u: number, v: number) =>
    Math.abs(u - dims[1]) + Math.abs(v - dims[0]) < Math.abs(u - dims[0]) + Math.abs(v - dims[1]);
  const fits = (u: number, v: number) => close(u, dims[0]) && close(v, dims[1]);
  if (Math.abs(z) < 0.25 && close(h, dims[2])) {
    if (fits(w, d) && !swapped(w, d)) return { placement: [x, y, z, 0], tiltX: 0 };
    if (fits(d, w)) return { placement: [-y, x, z, 90], tiltX: 0 };
  }
  if (Math.abs(b.maxY - node.origin.y) < 0.25 && close(d, dims[2]) && (fits(w, h) || fits(h, w))) {
    const lift = b.maxY - node.origin.y;
    const offset = node.origin.z - (b.minZ + b.maxZ) / 2;
    return swapped(w, h)
      ? { placement: [offset, x, lift, 90], tiltX: -90 }
      : { placement: [x, -offset, lift, 0], tiltX: -90 };
  }
}
