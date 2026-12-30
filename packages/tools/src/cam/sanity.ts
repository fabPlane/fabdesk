/**
 * Stock-remaining / gouge check: sampled toolpath stays inside the stock, the cutter does not
 * enter the interior of the finished part solid, and no rapid move runs into stock that earlier
 * cuts have not removed yet (a height map of the stock is cut down as the program runs).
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
  const rapid = rapidsIntoStock(stock, origin, paths);
  issues.push(...rapid.slice(0, Math.max(0, 8 - issues.length)));
  const rapidsClear = rapid.length === 0;
  return { ok: insideStock && noGouge && rapidsClear, insideStock, noGouge, rapidsClear, issues, sampled };
}

/** Allowance before a rapid counts as entering stock (tool touching a just-cut surface is fine). */
const RAPID_ALLOW_MM = 0.05;

/**
 * Simulates material removal on a height map of the stock, in program order. Feed and plunge
 * moves lower every cell under the cutter to the tool tip (a flat-bottomed cutter, so pointed
 * drills count as removing a little more than they do). A rapid sample whose cutter footprint
 * covers a cell still standing above the tip is reported.
 */
export function rapidsIntoStock(
  stock: CamStock,
  origin: { x: number; y: number; z: number },
  paths: CamToolpath[],
): string[] {
  const spanX = stock.xmax - stock.xmin;
  const spanY = stock.ymax - stock.ymin;
  const cell = Math.max(0.25, Math.sqrt((spanX * spanY) / 400_000));
  const nx = Math.max(1, Math.ceil(spanX / cell));
  const ny = Math.max(1, Math.ceil(spanY / cell));
  const height = new Float64Array(nx * ny).fill(stock.zmax);
  const issues: string[] = [];
  const cellsUnder = (x: number, y: number, r: number, visit: (i: number) => boolean | void): void => {
    const ix0 = Math.max(0, Math.floor((x - r - stock.xmin) / cell));
    const ix1 = Math.min(nx - 1, Math.floor((x + r - stock.xmin) / cell));
    const iy0 = Math.max(0, Math.floor((y - r - stock.ymin) / cell));
    const iy1 = Math.min(ny - 1, Math.floor((y + r - stock.ymin) / cell));
    for (let iy = iy0; iy <= iy1; iy++) {
      const cy = stock.ymin + (iy + 0.5) * cell;
      for (let ix = ix0; ix <= ix1; ix++) {
        const cx = stock.xmin + (ix + 0.5) * cell;
        if (Math.hypot(cx - x, cy - y) <= r && visit(iy * nx + ix) === true) return;
      }
    }
  };
  for (const path of paths) {
    const r = path.toolDiameterMm / 2;
    // Rapids are checked over the footprint less one cell, so cells the cutter only grazed are not flagged.
    const checkR = Math.max(cell * 0.5, r - cell);
    const step = Math.max(0.05, Math.min(cell, r));
    let reported = false;
    let prev: { x: number; y: number; z: number } | undefined;
    for (const seg of path.segs) {
      const to = { x: seg.x + origin.x, y: seg.y + origin.y, z: seg.z + origin.z };
      const from = prev ?? to;
      const dist = Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z);
      const n = Math.max(1, Math.min(20_000, Math.ceil(dist / step)));
      for (let k = prev ? 1 : 0; k <= n; k++) {
        const t = k / n;
        const x = from.x + (to.x - from.x) * t;
        const y = from.y + (to.y - from.y) * t;
        const z = from.z + (to.z - from.z) * t;
        if (seg.motion === "rapid") {
          if (reported) continue;
          cellsUnder(x, y, checkR, (i) => {
            if (height[i]! > z + RAPID_ALLOW_MM) {
              reported = true;
              issues.push(`rapid into uncut stock at ${fmt(x)},${fmt(y)},${fmt(z)} (T${path.toolNumber}, ${fmt(height[i]! - z)} mm below the surface)`);
              return true;
            }
          });
        } else {
          cellsUnder(x, y, r, (i) => {
            if (height[i]! > z) height[i] = z;
          });
        }
      }
      prev = to;
    }
  }
  return issues;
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
