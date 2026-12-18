import { speakerSeats } from "./assembly-preview";
import type { SavedFootprint } from "./mechanical";
import { eligible, type PartVariants } from "./part-catalog";
import { cachedModel, downloadModel, type ModelFetch } from "./stock-model-cache";

const url = "https://3dcadfiles.3dexchange.net/step_ap214/205/8077060/Same_Sky_CMS-28588N-L152.zip";
const zip = {
  archive: "1f0b73b977619f07309a26a52175165257ad28cf0f0be26cfc357243c4feafed",
  offset: 241, length: 247338,
  digest: "bb654672ff923909695fef8c01d62419cc2a088b728e7e2b8fc1805d7311fb2e",
};
const source = { commit: zip.archive.slice(0, 40), path: zip.digest, discovered: { url, zip } };
const model = "Same Sky CMS-28588N-L152";

// Match units independently of word order, and reject ranges, multiple
// diameters, connector variants and peak-only ratings.
export function matchesDriver(value: string) {
  const one = (unit: RegExp, target: number) => {
    const values = [...value.matchAll(unit)];
    return values.length === 1 && Number(values[0]![1]) === target;
  };
  return value.length <= 180 && !/[-/]|\bpeak|\bmax\b|jst|molex|connector|socket|terminal/i.test(value) &&
    /\b(?:wired|wires?|leads?)\b/i.test(value) &&
    one(/\b(\d+(?:\.\d+)?)\s*mm\b/gi, 28) &&
    one(/\b(\d+(?:\.\d+)?)\s*(?:R\b|Ω|ohms?\b)/gi, 8) &&
    one(/\b(\d+(?:\.\d+)?)\s*(?:W|watts?)\b/gi, 2);
}

type Options = {
  accessories?: Parameters<typeof speakerSeats>[1];
  localOnly: boolean;
  fetch?: ModelFetch;
  signal?: AbortSignal;
  reportModel?: (ref: string, part?: string, source?: string, stage?: "Downloading") => void;
};

// Match a catalog candidate only when all four specifications agree. Wire
// terminals give the local transform, never the acoustic centre.
export async function prepareSpeakers(text: string, fps: SavedFootprint[], variants: PartVariants,
  root: string, opts: Options, warnings: string[]) {
  if (!fps.some(fp => fp.footprint.startsWith("Connector_Wire:SolderWire-"))) return 0;
  let pending = 0;
  for (const { ref, x, y } of speakerSeats(text, opts.accessories)) {
    const i = fps.findIndex(fp => fp.ref === ref);
    const fp = fps[i];
    if (!fp?.placement || !eligible(fp) || variants.has(i) || fp.manualDigest || fp.lcsc ||
        (fp.mpn && fp.mpn.toUpperCase() !== "CMS-28588N-L152") ||
        !fp.footprint.startsWith("Connector_Wire:SolderWire-")) continue;
    const item = opts.accessories?.find(a => a.ref === ref && a.kind === "accessory");
    if (!matchesDriver(fp.value ?? "") || (item && !matchesDriver(item.name))) continue;
    let path = cachedModel(source, root);
    if (!path && opts.localOnly) { pending++; continue; }
    if (!path) {
      try {
        opts.reportModel?.(ref, "CMS-28588N-L152", "Same Sky", "Downloading");
        path = await downloadModel(source, root, opts);
      } catch {
        opts.signal?.throwIfAborted();
      } finally { opts.reportModel?.(ref); }
    }
    if (!path) {
      warnings.push(ref + ": Could not verify Same Sky speaker CAD. Kept the estimated body.");
      pending++;
      continue;
    }
    const { x: u, y: v, rotationDeg } = fp.placement;
    const a = rotationDeg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    const dx = x - u, dy = v - y;
    // Rotate the short illustrative leads toward the lower left. Their
    // free ends are not a routing solution for the physical harness.
    variants.set(i, {
      path, ref, declared: fp.models[0]?.declared ?? "", kind: "Candidate", provider: model, url,
      placement: [dx*c + dy*s, dy*c - dx*s, 0, rotationDeg - 142],
    });
    warnings.push("Speaker placement inferred for " + ref + " at (" + x + ", " + y +
      ") mm. Same Sky CMS-28588N-L152 matches 28 mm, 8 Ω, 2 W and wire leads. Verify enclosure height and wire routing.");
  }
  return pending;
}
