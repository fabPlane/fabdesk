/**
 * Stock-remaining / gouge check: sampled toolpath stays inside the stock and
 * the cutter does not enter the interior of the finished part solid.
 */
import { heightAt } from "./features";
import { workOrigin } from "./path";
import type { CamProfile, CamSanity, CamSolid, CamStock, CamToolpath } from "./types";

export function checkSanity(
  solid: CamSolid,
  stock: CamStock,
  profile: CamProfile,
  paths: CamToolpath[],
): CamSanity {
  const origin = workOrigin(stock, profile);
  const issues: string[] = [];
  let sampled = 0;
  let insideStock = true;
  let noGouge = true;
  for (const path of paths) {
    const r = path.toolDiameterMm / 2;
    let px: number | undefined;
    let py: number | undefined;
    let pz: number | undefined;
    for (const seg of path.segs) {
      const samples = interpolate(px, py, pz, seg.x, seg.y, seg.z);
      for (const s of samples) {
        sampled++;
        const mx = s.x + origin.x;
        const my = s.y + origin.y;
        const mz = s.z + origin.z;
        if (!inStock(stock, mx, my, mz, r)) {
          insideStock = false;
          if (issues.length < 8)
            issues.push(`outside stock at ${fmt(mx)},${fmt(my)},${fmt(mz)} (T${path.toolNumber})`);
        }
        if (seg.motion !== "rapid" && gouges(solid, mx, my, mz, r)) {
          noGouge = false;
          if (issues.length < 8)
            issues.push(`enters finished part at ${fmt(mx)},${fmt(my)},${fmt(mz)} (T${path.toolNumber})`);
        }
      }
      px = seg.x;
      py = seg.y;
      pz = seg.z;
    }
  }
  return { ok: insideStock && noGouge, insideStock, noGouge, issues, sampled };
}

function inStock(stock: CamStock, x: number, y: number, z: number, r: number): boolean {
  const pad = 0.15;
  return (
    x - r >= stock.xmin - pad &&
    x + r <= stock.xmax + pad &&
    y - r >= stock.ymin - pad &&
    y + r <= stock.ymax + pad &&
    z >= stock.zmin - 0.6 &&
    z <= stock.zmax + 20
  );
}

/**
 * Gouge if the tool tip is below the finished surface over a disk of radius r,
 * with a small allowance for cutting to the surface.
 */
function gouges(solid: CamSolid, x: number, y: number, z: number, r: number): boolean {
  const allow = 0.12;
  // Shrink the disk so the cutting skin (tool touching the finished wall) is not a gouge.
  const cr = Math.max(0, r - 0.2);
  const ring: Array<[number, number]> = [[0, 0]];
  if (cr > 0.05) {
    ring.push([cr, 0], [-cr, 0], [0, cr], [0, -cr], [cr * 0.7, cr * 0.7], [-cr * 0.7, cr * 0.7]);
  }
  for (const [dx, dy] of ring) {
    const remain = heightAt(solid, x + dx, y + dy);
    if (z + allow < remain) return true;
  }
  return false;
}

function interpolate(
  x0: number | undefined,
  y0: number | undefined,
  z0: number | undefined,
  x1: number,
  y1: number,
  z1: number,
): Array<{ x: number; y: number; z: number }> {
  if (x0 === undefined || y0 === undefined || z0 === undefined) return [{ x: x1, y: y1, z: z1 }];
  const dist = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
  const n = Math.max(1, Math.min(24, Math.ceil(dist / 1.2)));
  const out = [];
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    out.push({ x: x0 + (x1 - x0) * t, y: y0 + (y1 - y0) * t, z: z0 + (z1 - z0) * t });
  }
  return out;
}

function fmt(n: number): string {
  return n.toFixed(2);
}
