import type { SavedFootprint } from "./mechanical";
import type { PartVariant, PartVariants } from "./part-catalog";
import {
  cachedModel,
  downloadModel,
  officialStockModel,
  stockModelUrl,
  type ModelFetch,
} from "./stock-model-cache";

const commit = "126e054a2a02426f455ef2397ee5f6cb1ae80057";
const digest = "ddeb4842cf124eed5259bbba3e134e5ca3f571866903bcc4f7e99bf206a64524";
const url =
  "https://raw.githubusercontent.com/XenGi/teensy.pretty/" + commit + "/Teensy_4.1_Assembly.STEP";
const teensy = { commit, path: digest, pinned: { url, digest } };
const header = (count: number) =>
  "Connector_PinHeader_2.54mm.3dshapes/PinHeader_1x" +
  String(count).padStart(2, "0") +
  "_P2.54mm_Vertical.step";
const terminal =
  "TerminalBlock_Phoenix.3dshapes/TerminalBlock_Phoenix_PT-1,5-2-3.5-H_1x02_P3.50mm_Horizontal.step";

function socket(fp: SavedFootprint, count: number) {
  const pads = fp.alignmentPads;
  return (
    fp.footprint ===
      "Connector_PinSocket_2.54mm:PinSocket_1x" +
        String(count).padStart(2, "0") +
        "_P2.54mm_Vertical" &&
    fp.placement &&
    pads?.length === count &&
    pads.every(
      (p, i) =>
        p.kind === "thru_hole" &&
        p.n === i + 1 &&
        Math.abs(p.x) < 0.01 &&
        Math.abs(p.y - i * 2.54) < 0.01,
    )
  );
}
export function pairedSockets(fps: SavedFootprint[], left: SavedFootprint) {
  if (!socket(left, 24) || !/^Teensy\s*4\.1 L$/i.test(left.value ?? "")) return;
  const a = left.placement!,
    theta = (a.rotationDeg * Math.PI) / 180;
  const matches = fps.filter((right) => {
    if (!socket(right, 24) || !/^Teensy\s*4\.1 R$/i.test(right.value ?? "")) return false;
    const b = right.placement!;
    return (
      a.rotationDeg === b.rotationDeg &&
      Math.hypot(b.x - a.x - 15.24 * Math.cos(theta), b.y - a.y + 15.24 * Math.sin(theta)) < 0.05
    );
  });
  return matches.length === 1 ? matches[0] : undefined;
}

type Options = {
  signal?: AbortSignal;
  localOnly?: boolean;
  fetch?: ModelFetch;
  reportModel?: (
    ref: string,
    part?: string,
    source?: string,
    stage?: "Searching" | "Downloading" | "Aligning",
  ) => void;
};
export async function plugInModels(
  fps: SavedFootprint[],
  variants: PartVariants,
  root: string,
  options: Options,
  resolveStock: (name: string) => string | undefined,
  eligible: (fp: SavedFootprint) => boolean,
) {
  const warnings: string[] = [];
  let pending = 0;
  const sockets = fps.filter(
    (fp) =>
      eligible(fp) &&
      !!fp.ref &&
      fp.side === "top" &&
      !fp.dnp &&
      fp.footprint.startsWith("Connector_PinSocket_"),
  );
  const used = new Set([...fps.map((fp) => fp.ref), ...[...variants.values()].map((p) => p.ref)]);
  const add = (part: PartVariant) => {
    // Negative indices are additional modules in the temporary export, never replacements.
    variants.set(-1 - variants.size, part);
    used.add(part.ref);
  };
  async function asset(ref: string, name: string, stock?: string) {
    const declared = stock ? "$" + "{KICAD9_3DMODEL_DIR}/" + stock : "";
    const model = stock ? officialStockModel(declared)! : teensy;
    const provider = stock ? "KiCad" : "XenGi";
    let path = (stock ? resolveStock(declared) : undefined) ?? cachedModel(model, root);
    if (!path && options.localOnly) {
      pending++;
      return;
    }
    if (!path)
      try {
        options.reportModel?.(ref, name, provider, "Downloading");
        path = await downloadModel(model, root, options);
      } catch {
        options.signal?.throwIfAborted();
        pending++;
      } finally {
        options.reportModel?.(ref);
      }
    if (!path) {
      warnings.push(ref + ": " + name + " CAD unavailable. Check the assembly fit.");
      return;
    }
    return {
      provider,
      path,
      url: stock ? stockModelUrl(model) : url,
      declared: "",
      kind: stock ? ("Family" as const) : ("Community" as const),
    };
  }
  // Mate a 2.54 mm insulator with an 8.5 mm socket. The long pins go down.
  const z = 11.04;
  for (const left of sockets) {
    const right = pairedSockets(sockets, left);
    if (!right || sockets.filter((a) => pairedSockets(sockets, a) === right).length !== 1) continue;
    const ref = left.ref + "_MODULE";
    if ([ref, left.ref + "_HEADER", right.ref + "_HEADER"].some((r) => used.has(r))) continue;
    const board = await asset(ref, "Teensy 4.1");
    if (!board) continue;
    const pins = await asset(left.ref + ", " + right.ref, "24-pin headers", header(24));
    if (!pins) continue;
    // XenGi R1 is centred between the rows. USB is on -X, pin 1 is at (-29.21,7.62).
    add({ ...board, socket: left.placement!, ref, placement: [7.62, -29.21, z, 90] });
    for (const row of [left, right])
      add({
        ...pins,
        socket: row.placement!,
        ref: row.ref + "_HEADER",
        flipY: true,
        placement: [0, 0, z, 0],
      });
  }
  for (const fp of sockets) {
    if (!socket(fp, 7) || fp.value !== "MAX98357A") continue;
    const amp = variants.get(fps.indexOf(fp));
    if (
      !amp?.socket ||
      amp.ref !== fp.ref + "_MODULE" ||
      amp.provider !== "Adafruit" ||
      used.has(fp.ref + "_HEADER") ||
      used.has(fp.ref + "_TERMINAL")
    )
      continue;
    const pins = await asset(fp.ref!, "7-pin header", header(7));
    const block = await asset(fp.ref!, "3.5 mm terminal block", terminal);
    if (!pins || !block) continue;
    amp.placement = [-2.54, 1.27, z, 90];
    add({
      ...pins,
      socket: fp.placement!,
      ref: fp.ref + "_HEADER",
      flipY: true,
      placement: [0, 0, z, 0],
    });
    // Adafruit 3006 X1, 3.50 mm pitch. Entry faces away from the header.
    add({
      ...block,
      socket: fp.placement!,
      ref: fp.ref + "_TERMINAL",
      placement: [12.954, -9.32, z + 1.615, -90],
    });
  }
  return { warnings, pending };
}
