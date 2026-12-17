import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { measureGlb, type SavedFootprint, type GlbRootNode } from "./mechanical";
import { exportGlb } from "./render";
import type { KicadCli } from "./cli";
import type { PartVariant } from "./part-catalog";
import { vendorArchive } from "./vendor-archives";

type Placement = PartVariant["placement"];
type Candidate = { index: number; file: string; provider: string; url: string; id: string };
export type AlignmentOptions = { candidates?: Candidate[] };
const close = (a: number, b: number, t = 0.08) => Math.abs(a - b) <= t;
const round = (a: number) => Math.round(a * 1000) / 1000;
const passive = /^(?:Resistor_SMD:R|Capacitor_SMD:C)_\d{4}_(\d\d)(\d\d)Metric$/;
const button = "Button_Switch_THT:SW_PUSH_6mm";
const socket = /^Connector_PinSocket_2\.54mm:PinSocket_1x(\d+)_P2\.54mm_Vertical$/;

// KiCad model offsets invert Y relative to pad coordinates. The footprint's own
// rotation is applied by KiCad after these footprint-local transforms.
export function inferPlacement(
  fp: SavedFootprint,
  node: GlbRootNode,
  id: string,
): Placement | undefined {
  const pads = fp.alignmentPads,
    b = node.bounds;
  if (!pads?.length || !b || !node.vertices || fp.dnp || fp.side !== "top") return;
  const { x, y, z } = node.origin;
  const w = b.maxX - b.minX,
    h = b.maxY - b.minY,
    d = b.maxZ - b.minZ;
  const cx = (b.maxX + b.minX) / 2 - x,
    cy = (b.maxY + b.minY) / 2 - y;
  const first = pads[0]!,
    last = pads.at(-1)!;
  if (fp.footprint === button && pads.length === 4 && node.triangles) {
    // Non-polar pushbutton. Match the four lead tips, including the paired
    // contact rows. A simple bounding box cannot establish the hole pattern.
    if (!close(b.minZ - z, -3.5, 0.25) || !close(Math.min(w, h), 6, 0.15) || Math.max(w, h) > 8.6)
      return;
    const mx = pads.reduce((s, p) => s + p.x, 0) / 4,
      my = pads.reduce((s, p) => s + p.y, 0) / 4;
    if (
      pads.some(
        (p) =>
          p.kind !== "thru_hole" ||
          !close(Math.abs(p.x - mx), 3.25) ||
          !close(Math.abs(p.y - my), 2.25),
      )
    )
      return;
    if (
      new Set(pads.map((p) => Math.sign(p.x - mx) + "," + Math.sign(p.y - my))).size !== 4 ||
      pads.some((p) => p.n !== (p.y < my ? 1 : 2))
    )
      return;
    const rotate = w < h;
    const dx = mx - (rotate ? -cy : cx),
      dy = my - (rotate ? cx : cy);
    const tips = pads.map(() => ({ x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity }));
    for (let i = 0; i < node.triangles.length; i += 3) {
      if (node.triangles[i + 2]! > b.minZ + 0.1) continue;
      const a = node.triangles[i]! - x,
        c = node.triangles[i + 1]! - y;
      const px = dx + (rotate ? -c : a),
        py = dy + (rotate ? a : c);
      const tip = tips[pads.findIndex((p) => Math.hypot(px - p.x, py - p.y) < 0.6)];
      if (!tip) return;
      tip.x0 = Math.min(tip.x0, px);
      tip.x1 = Math.max(tip.x1, px);
      tip.y0 = Math.min(tip.y0, py);
      tip.y1 = Math.max(tip.y1, py);
    }
    if (
      tips.some(
        (t, i) => !close((t.x0 + t.x1) / 2, pads[i]!.x) || !close((t.y0 + t.y1) / 2, pads[i]!.y),
      )
    )
      return;
    return [round(dx), round(-dy), 0, rotate ? 90 : 0];
  }
  if (pads.some((p, i) => p.n !== i + 1)) return;
  const size = passive.exec(fp.footprint);
  if (size && pads.length === 2 && pads.every((p) => p.kind === "smd")) {
    const length = Number(size[1]) / 10,
      width = Number(size[2]) / 10;
    if (
      length <= width ||
      !close(Math.max(w, h), length, 0.12) ||
      !close(Math.min(w, h), width, 0.12) ||
      d < 0.1 ||
      d > width * 1.5
    )
      return;
    const dx = last.x - first.x,
      dy = last.y - first.y;
    if (
      Math.min(Math.abs(dx), Math.abs(dy)) > 0.01 ||
      !close(Math.hypot(dx, dy), length, length * 0.32)
    )
      return;
    const rotate = w > h !== Math.abs(dx) > Math.abs(dy);
    return [
      round((first.x + last.x) / 2 - (rotate ? -cy : cx)),
      round((rotate ? cx : cy) - (first.y + last.y) / 2),
      round(z - b.minZ),
      rotate ? 90 : 0,
    ];
  }
  const count = Number(socket.exec(fp.footprint)?.[1]);
  if (
    count >= 2 &&
    count === pads.length &&
    node.triangles &&
    close(h, 2.54, 0.24) &&
    close(w, 2.54 * count, 0.45) &&
    close(b.maxZ - z, 8.5, 0.2) &&
    close(b.minZ - z, -3.2, 0.4)
  ) {
    // The lower ends of all tails must form the same pin pattern as the holes.
    const pins = Array.from({ length: count }, () => ({
      lo: Infinity,
      hi: -Infinity,
      top: Infinity,
      bottom: -Infinity,
    }));
    const start = cx - (count - 1) * 1.27;
    for (let i = 0; i < node.triangles.length; i += 3) {
      if (node.triangles[i + 2]! > b.minZ + 0.35) continue;
      const px = node.triangles[i]! - x,
        py = node.triangles[i + 1]! - y;
      const pin = pins[Math.round((px - start) / 2.54)];
      if (!pin) return;
      pin.lo = Math.min(px, pin.lo);
      pin.hi = Math.max(px, pin.hi);
      pin.top = Math.min(py, pin.top);
      pin.bottom = Math.max(py, pin.bottom);
    }
    if (
      pads.some((p, i) => {
        const pin = pins[i]!;
        return (
          p.kind !== "thru_hole" ||
          !close(p.x, first.x) ||
          !close(p.y, first.y + i * 2.54) ||
          !close((pin.lo + pin.hi) / 2, start + i * 2.54) ||
          !close((pin.top + pin.bottom) / 2, cy) ||
          pin.hi - pin.lo > 0.85 ||
          pin.bottom - pin.top > 0.85
        );
      })
    )
      return;
    return [round(first.x + cy), round(start - first.y), 0, 90];
  }
  // Direct-solder modules only. Numbered perimeter rows run down the left
  // side then back up the right, pin 1 nearest the USB end.
  const name = vendorArchive(id)?.name;
  const grid =
    name === "Seeed Studio XIAO RP2040"
      ? [7, 15.24, 17.5, 22, 0.5]
      : name === "Raspberry Pi Pico 2"
        ? [20, 17.78, 21, 52.3, 0.65]
        : undefined;
  if (!grid) return;
  const [n, span, width, height, usb] = grid as [number, number, number, number, number];
  if (
    !close(w, width) ||
    !close(h, height) ||
    pads.length !== 2 * n ||
    pads.some(
      (p, i) =>
        p.kind !== "smd" ||
        !close(p.x, first.x + (i < n ? 0 : span)) ||
        !close(p.y, first.y + 2.54 * (i < n ? i : 2 * n - 1 - i)),
    )
  )
    return;
  return [
    round(first.x + span / 2 - cx),
    round(cy + usb - first.y - (n - 1) * 1.27),
    round(z - b.minZ),
    0,
  ];
}

export async function alignCandidates(
  cli: KicadCli,
  fps: SavedFootprint[],
  candidates: Candidate[],
  signal?: AbortSignal,
) {
  const result = new Map<number, Placement>();
  const files = [...new Set(candidates.map((c) => c.file))];
  for (let start = 0; start < files.length; start += 6) {
    signal?.throwIfAborted();
    const batch = files.slice(start, start + 6);
    const dir = await mkdtemp(join(tmpdir(), "fabplane-align-"));
    try {
      const board = join(dir, "probe.kicad_pcb"),
        output = join(dir, "measure.glb");
      const fixtures = batch.map(
        (path, i) =>
          `(footprint "Probe:Body" (layer "F.Cu")(at ${40 + i * 80} 40)(property "Reference" "P${i}")(model ${JSON.stringify(path.replaceAll("\\", "/"))}))`,
      );
      await writeFile(
        board,
        `(kicad_pcb (version 20240108) (generator pcbnew)(general (thickness 1.6))(paper "A4")(layers (0 "F.Cu" signal)(31 "B.Cu" signal)(44 "Edge.Cuts" user))(gr_rect(start 0 0)(end 500 80)(stroke(width 0.1)(type default))(fill none)(layer "Edge.Cuts"))${fixtures.join("\n")})`,
      );
      await exportGlb(cli, { board, output, mechanical: true, ...(signal ? { signal } : {}) });
      const inBatch = candidates.filter((c) => batch.includes(c.file));
      const { roots } = measureGlb(await readFile(output), {
        triangles: inBatch.some(
          (c) => socket.test(fps[c.index]!.footprint) || fps[c.index]!.footprint === button,
        ),
      });
      for (const item of inBatch) {
        const matches = roots.filter((r) => r.name === "P" + batch.indexOf(item.file));
        if (matches.length !== 1) continue;
        const placement = inferPlacement(fps[item.index]!, matches[0]!, item.id);
        if (placement) result.set(item.index, placement);
      }
    } catch {
      signal?.throwIfAborted();
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  }
  return result;
}
export function canMeasure(fp: SavedFootprint, id: string) {
  return (
    !!fp.alignmentPads?.length &&
    (fp.footprint === button ||
      passive.test(fp.footprint) ||
      socket.test(fp.footprint) ||
      ["Raspberry Pi Pico 2", "Seeed Studio XIAO RP2040"].includes(id))
  );
}
