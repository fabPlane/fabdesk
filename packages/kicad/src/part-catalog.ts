import { libraryModel } from "./library-resolver";
import { discoverModels } from "./part-discovery";
import { createHash } from "node:crypto";
import type { SavedFootprint } from "./mechanical";
import {
  cachedModel,
  downloadModel,
  officialStockModel,
  type ModelFetch,
} from "./stock-model-cache";

type Placement = readonly [x: number, y: number, z: number, angle: number];
type Entry = {
  footprint: string;
  parts: Readonly<Record<string, string>>;
  kind: "Manufacturer" | "Supplier" | "Family";
  provider: string;
  url: string;
  digest: string;
  placement: Placement;
};

// Keep downloaded CAD out of the repository. Only reviewed, byte-pinned assets
// can reach KiCad. Neither URLs nor placement transforms come from PCB properties.
const supplier = (
  footprint: string,
  parts: Entry["parts"],
  uuid: string,
  digest: string,
  placement: Placement,
): Entry => ({
  footprint,
  parts,
  kind: "Supplier",
  provider: "EasyEDA",
  url: "https://modules.easyeda.com/qAxj6KHrDKw4blvCG8QJPs7Y/" + uuid,
  digest,
  placement,
});
// Vendor origins are at the lower left, whereas these KiCad footprints
// are centered. The "U" variants have shorter bodies with a coax connector.
function espressif(name: string, digest: string, placement: Placement): Entry {
  const parts: Record<string, string> = { [name]: "" };
  if (name === "ESP32-S3-WROOM-1") parts[name + "-N8"] = "C2913198";
  return {
    footprint: "RF_Module:" + name,
    parts,
    kind: "Manufacturer",
    provider: "Espressif",
    url: "https://www.espressif.com/sites/default/files/3dmodel/" + name + "%203D%20Model.STEP",
    digest,
    placement,
  };
}

// Both LCSC listings point to the same Molex 47219-2001 body. Its eight
// solder tails run in reverse order relative to the centered KiCad footprint.
const molexMicroSD = supplier(
  "Connector_Card:microSD_HC_Molex_47219-2001",
  { "47219-2001": "C164170", "472192001": "C164170", "0472192001": "C5468087" },
  "317a26d631154cd7bdb03c9d93c02471",
  "c81deec7ad2ee32f7e731ea6a5fc0360e8ee69885939044473dffdf77bf6c69d",
  [0, 0, 0, 180],
);

// The +T ordering suffix denotes tape and reel. The supplier STEP has a
// 1.50 mm exposed pad. Correct the disposable preview copy in correctT1633.
const max98357: Entry = {
  ...supplier(
    "Package_DFN_QFN:TQFN-16-1EP_3x3mm_P0.5mm_EP1.23x1.23mm",
    { "MAX98357AETE+": "C910544", "MAX98357AETE+T": "C910544" },
    "edc2f28e721b49ee8c25b04b981b88c3",
    "28160c80f36cc6db18e6d073c1167cfd79da711a4a7d3d680689c4a913f545ff",
    [0, 0, 0.01, 90],
  ),
  kind: "Family",
};
const mxPcb: Entry = {
  footprint: "Button_Switch_Keyboard:SW_Cherry_MX_1.00u_PCB",
  parts: {},
  kind: "Family",
  provider: "KiSwitch MX PCB",
  url: "https://raw.githubusercontent.com/kiswitch/keyswitch-kicad-library/9edbd5ea3f5f4e36cbdfaefdf3d8b5c28277a416/library/3dmodels/3d-library.3dshapes/SW_Cherry_MX_PCB.stp",
  digest: "ddf0fb3a776faa6105303efb98e39645e044c43b3ac03cbfe75d8eda28e297f4",
  placement: [-2.533, -5.073, -0.243, 0],
};
const catalog: Entry[] = [
  max98357,
  mxPcb,
  molexMicroSD,
  espressif(
    "ESP32-S3-WROOM-1",
    "02e192087a1a2268ccbe7bf667ef04884370fc76c994484bf85654dfa7407ef6",
    [-9, -12.75, 0, 0],
  ),
  espressif(
    "ESP32-S3-WROOM-1U",
    "7be82bdafece2891b297546eb0643ff254e3d8161074ebdc972e0d78e79a4bdb",
    [-9, -9.6, 0, 0],
  ),
  espressif(
    "ESP32-WROOM-32E",
    "61d2387d13ad6bb6889a490e8c7e621853620a148d3fdaec9d6de667b060e863",
    [-9, -12.75, -0.099, 0],
  ),
  espressif(
    "ESP32-WROOM-32UE",
    "831f0313c8c5c96c1eef71fb35d307b6790c781b29bdf7d49c81c803dbca5a1e",
    [-9, -9.6, -0.035, 0],
  ),
  supplier(
    "Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12",
    { "TYPE-C-31-M-12": "C165948" },
    "617b05f9bba7410b96c001093d8189e4",
    "b083e67ce4d06850a2c3835a6366f4012b2def64f8f2781636381ebcaa33e9a0",
    [0, -1.05, 0, 180],
  ),
  supplier(
    "Button_Switch_SMD:SW_Push_1P1T_XKB_TS-1187A",
    { "TS-1187A-B-A-B": "C318884" },
    "91b67c1735f643ffb2e7226c23dd3492",
    "2b1a5886304dd712e477739b62a80c5f568d59d1771f5a236c6ebefee5b2f5b1",
    [0, 0, 0.05, 0],
  ),
  supplier(
    "Resistor_SMD:R_0603_1608Metric",
    {
      "0603WAF2201T5E": "C4190",
      "0603WAF5101T5E": "C23186",
      "0603WAF220JT5E": "C23345",
      "0603WAF1002T5E": "C25804",
    },
    "6bd5cd867e9542ebae21caaf5d2d4c4d",
    "e52f17888a8c6c2cb8d56dccf25e2ed131a12a241311657622543c405e42826c",
    [0, 0, 0.01, 90],
  ),
  supplier(
    "Capacitor_SMD:C_0603_1608Metric",
    { CL10A105KB8NNNC: "C15849", CC0603KRX7R9BB104: "C14663" },
    "ac9b32e974bc448eab36b1293f859dcb",
    "f9918dd3888f5ca8b9c906b8cb10b9d8e335f6855513b3e235a18123ae353a78",
    [0, 0, 0.4, 0],
  ),
  supplier(
    "Capacitor_SMD:C_0805_2012Metric",
    { CL21A106KAYNNNE: "C15850" },
    "b87ab0c5465a48b3a1c9a6dac8d30bc5",
    "99acc6b12df8e17000d6e7529bddac9ea44e1240f5635482742aae256f49b5df",
    [0, 0, 0.65, 0],
  ),
  supplier(
    "LED_SMD:LED_0805_2012Metric",
    { "KT-0805Y": "C2296" },
    "695f4abe86624a1eb9bf94cea2804287",
    "89d580ddc53ffa44f7228a06e4f387af3aec4fd8d97aba082caee27cd20eb8e9",
    [0, 0, 0.01, 0],
  ),
  supplier(
    "Package_TO_SOT_SMD:SOT-23-5",
    { "AP2112K-3.3TRG1": "C51118" },
    "6d166d1d6c064b99aa79465714e989c1",
    "b62c7f540156fc3f53a49e7d688515117affede125777c7d99f5a6a6ae61c7ca",
    [0, 0, 0.15, 90],
  ),
  {
    footprint: "Button_Switch_Keyboard:SW_Cherry_MX_1.00u_PCB",
    parts: { CPG151101D05: "C49234236" },
    kind: "Family",
    provider: "KiSwitch MX plate",
    url: "https://raw.githubusercontent.com/kiswitch/keyswitch-kicad-library/9edbd5ea3f5f4e36cbdfaefdf3d8b5c28277a416/library/3dmodels/3d-library.3dshapes/SW_Cherry_MX_Plate.stp",
    digest: "9cfc2322ab26bd304066fde2c3373a80951a32e9bffe52388589b9a5e6ac9182",
    placement: [-2.54, -5.08, -0.243, 0],
  },
];

export function eligible(fp: SavedFootprint) {
  if (
    fp.dnp ||
    fp.side !== "top" ||
    !fp.ref ||
    !/^[a-z][a-z0-9_-]*$/i.test(fp.ref) ||
    fp.models.length > 1
  )
    return;
  const model = fp.models[0];
  if (model) {
    const standard = fp.footprint.replace(":", ".3dshapes/") + ".step";
    if (
      model.hidden ||
      officialStockModel(model.declared)?.path !== standard ||
      !model.offset ||
      !model.scale ||
      !model.rotate ||
      model.issues.length ||
      [...Object.values(model.offset), ...Object.values(model.rotate)].some((v) => v !== 0) ||
      Object.values(model.scale).some((v) => v !== 1)
    )
      return;
  }
  return true;
}
// Extract one identifier locally. Never use a whole description, URL,
// project name, or a package designation as the search query.
const known = new Set(catalog.flatMap(entry => Object.keys(entry.parts)));
const family = /^(?:MAX|STM32|ATMEGA|ATTINY|TPS|MCP|TLV|LM|SN74|CH|CP|RP|W25Q|NE|BME|BMP|AP|ESP32|INA|DRV|TUSB|FT|ADS|LTC|AD|MP|TS|PCA|NCP|AMS|ISL|LD|BQ|SI|TP)(?:[-_]?\d|[A-Z]\d)/;
const orderingCode = /^C[1-9]\d{3,9}$/;
function identify(fp: SavedFootprint): SavedFootprint | null {
  if (fp.mpn?.trim() || fp.lcsc?.trim()) return fp;
  const candidates = new Set<string>();
  const descriptions = Object.entries(fp.properties ?? {})
    .filter(([key]) => /^description$/i.test(key)).map(([, value]) => value);
  for (const field of [fp.value, fp.description, ...descriptions]) {
    if (!field || field.length > 2048) continue;
    const words = field.toUpperCase().split(/[\s,;:=()[\]{}"']+/);
    for (const [i, word] of words.entries()) {
      const id = word.replace(/\.$/, "");
      const prefix = words[i - 1];
      const marked = prefix === "MPN" || prefix === "MFR" || prefix === "P/N";
      const plausible = /^[A-Z][A-Z0-9]{1,11}[-_]?\d{2,}[A-Z0-9+.-]{0,20}$/.test(id);
      if (known.has(id) || (plausible && (marked || (id.length >= 5 && !/^TP\d+$/.test(id) && family.test(id)))) ||
          (orderingCode.test(id) && (prefix === "LCSC" || field.trim() === word))) candidates.add(id);
    }
  }
  const [id] = candidates;
  if (candidates.size > 1) return null;
  if (!id) return fp;
  return orderingCode.test(id) ? { ...fp, lcsc: id } : { ...fp, mpn: id };
}

export function matchPartModel(fp: SavedFootprint) {
  const identified = identify(fp);
  return identified ? matchIdentified(identified) : undefined;
}
function matchIdentified(fp: SavedFootprint) {
  if (!eligible(fp)) return;
  const part = (fp.mpn || fp.value || "").trim().toUpperCase();
  const code = fp.lcsc?.trim().toUpperCase();
  return catalog.find((entry) => {
    if (fp.footprint !== entry.footprint) return false;
    if (entry === mxPcb) return !fp.mpn && !code && !/\d{3}|KAILH|GATERON|LOW.PROFILE/i.test(part);
    if (!fp.mpn && !code && entry.parts["TYPE-C-31-M-12"] && /^(?:USB[ _-]?(?:TYPE[ _-]?)?C)?$/.test(part)) return true;
    if (entry === molexMicroSD) {
      // A generic socket label is sufficient only on this exact footprint.
      if (code && !Object.values(entry.parts).includes(code)) return false;
      return Object.hasOwn(entry.parts, part) ||
        (!fp.mpn && /^(?:MICRO[ _-]?SD(?:[ _-]?CARD)?)?$/.test(part));
    }
    if (Object.hasOwn(entry.parts, part)) return !code || entry.parts[part] === code;
    // Explicit MPNs cannot be overridden by a conflicting ordering code.
    return !fp.mpn && !!code && Object.values(entry.parts).includes(code);
  });
}

export type PartVariant = {
  lens?:string|undefined;
  tiltX?:number;
  flipY?:boolean;
  socket?: { x: number; y: number; rotationDeg: number };
  path: string;
  declared: string;
  placement: Placement;
  ref: string;
  kind: Entry["kind"] | "Community" | "Candidate" | "Illustration";
  t1633?: boolean;
  provider: string;
  url: string;
};
export type PartVariants = Map<number, PartVariant>;

export async function preparePartModels(
  footprints: SavedFootprint[],
  root: string,
  opts: {
    libraryRoots?: string[];
    candidates?: NonNullable<import("./model-alignment").AlignmentOptions["candidates"]>;
    reportModel?: (
      ref: string,
      part?: string,
      source?: string,
      stage?: "Searching" | "Downloading" | "Aligning",
    ) => void;
    accessories?: readonly { name: string; notes?: string | undefined; ref: string }[];
    localOnly?: boolean;
    signal?: AbortSignal;
    fetch?: ModelFetch;
  },
  available: (path: string) => boolean,
) {
  const ambiguous = new Set<SavedFootprint>();
  footprints = footprints.map(fp => {
    if (!eligible(fp) || (fp.models[0] && available(fp.models[0].declared))) return fp;
    const identified = identify(fp);
    if (!identified) ambiguous.add(fp);
    return identified ?? fp;
  });
  const groups = new Map<Entry, number[]>(),
    variants: PartVariants = new Map();
  const warnings: string[] = [];
  const seen = new Set<string>(),
    duplicate = new Set<string>();
  for (const { ref } of footprints) {
    if (!ref) continue;
    if (seen.has(ref)) duplicate.add(ref);
    seen.add(ref);
  }
  const local = new Set<SavedFootprint>();
  let pending = 0;
  for (const [index, fp] of footprints.entries()) {
    if (ambiguous.has(fp)) {
      warnings.push(fp.ref + ": multiple part numbers found. Set the MPN to choose a model.");
      continue;
    }
    const entry = matchIdentified(fp);
    if (duplicate.has(fp.ref!)) continue;
    if (!entry) {
      if (opts.libraryRoots && eligible(fp)) {
        opts.signal?.throwIfAborted();
        const stock = await libraryModel(fp, opts.libraryRoots);
        if (stock) {
          variants.set(index, stock);
          local.add(fp);
        }
      }
      continue;
    }
    // Only manufacturer CAD upgrades an already available standard library body.
    if (entry.kind !== "Manufacturer" && fp.models[0] && available(fp.models[0].declared)) continue;
    const indices = groups.get(entry) ?? [];
    indices.push(index);
    groups.set(entry, indices);
  }
  const queue = groups.entries();
  async function worker() {
    for (const [entry, indices] of queue) {
      opts.signal?.throwIfAborted();
      const model = {
        commit: createHash("sha256")
          .update("catalog:" + entry.url)
          .digest("hex")
          .slice(0, 40),
        path: entry.digest,
        pinned: { url: entry.url, digest: entry.digest },
      };
      let path = cachedModel(model, root);
      const refs = indices.map((i) => footprints[i]!.ref).join(", ");
      try {
        if (!path && !opts.localOnly) {
          opts.reportModel?.(
            refs,
            footprints[indices[0]!]!.mpn || entry.footprint.split(":").pop()!,
            entry.provider,
            "Downloading",
          );
          path = await downloadModel(model, root, opts);
        }
      } catch {
        opts.signal?.throwIfAborted();
        pending++;
        warnings.push(
          indices.map((i) => footprints[i]!.ref).join(", ") +
            ": could not verify or download the " +
            entry.provider +
            " STEP model. Kept the standard preview.",
        );
        continue;
      } finally {
        opts.reportModel?.(refs);
      }
      if (!path) {
        if (opts.localOnly) pending++;
        continue;
      }
      if (entry === max98357)
        warnings.push(refs + ": Preview uses nominal T1633+4 exposed metal (1.10 mm) per ADI 21-0136. Recommended PCB land is 1.23 mm per 90-0031.");
      for (const index of indices) {
        const fp = footprints[index]!;
        variants.set(index, {
          path,
          declared: fp.models[0]?.declared ?? "",
          placement: entry.placement,
          ...(entry === max98357 ? { t1633: true } : {}),
          ref: fp.ref!,
          kind: entry.kind,
          provider: entry.provider,
          url: entry.url,
        });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, groups.size) }, worker));
  const extra = await discoverModels(
    footprints,
    root,
    opts,
    (fp) =>
      !!eligible(fp) &&
      !ambiguous.has(fp) && !local.has(fp) &&
      !(fp.models[0] && available(fp.models[0].declared) && !fp.manualDigest) &&
      !duplicate.has(fp.ref!) &&
      !catalog.some(
        (entry) =>
          Object.hasOwn(entry.parts, (fp.mpn || fp.value || "").trim().toUpperCase()) ||
          (fp.lcsc && Object.values(entry.parts).includes(fp.lcsc)),
      ),
    variants,
    (fp, digest) =>
      fp.models[0] && available(fp.models[0].declared)
        ? undefined
        : catalog.find(
            (entry) =>
              entry.kind === "Supplier" &&
              entry.footprint === fp.footprint &&
              entry.digest === digest,
          )?.placement,
  );
  return { variants, pending: pending + extra.pending, warnings: [...warnings, ...extra.warnings] };
}

// ADI T1633+4, drawing 21-0136. Nominal 1.10 mm exposed metal with
// a 0.35 mm pin-one chamfer. The PCB land is separately defined by 90-0031.
export function correctT1633(data: Buffer) {
  if (createHash("sha256").update(data).digest("hex") !== max98357.digest)
    throw new Error("Unexpected T1633 model revision");
  let changed = 0;
  const preview = data.toString("latin1").replace(
    /CARTESIAN_POINT \( 'NONE',  \( ([-.0-9]+), ([-.0-9]+), ([-.0-9]+) \) \)/g,
    (line, a, b, z) => {
      const x = Math.round(Number(a) * 1000), y = Math.round(Number(b) * 1000);
      if (Math.max(Math.abs(x), Math.abs(y)) !== 750 ||
          ![500, 750].includes(Math.min(Math.abs(x), Math.abs(y))) ||
          Number(z) < -0.011 || Number(z) > 0.001) return line;
      const edge = (n: number) => Math.sign(n) * (Math.abs(n) === 750 ? 0.55 : 0.20);
      changed++;
      return "CARTESIAN_POINT ( 'NONE',  ( " + edge(x) + ", " + edge(y) + ", " + z + " ) )";
    },
  );
  if (changed !== 30) throw new Error("Unexpected T1633 pad topology");
  return Buffer.from(preview, "latin1");
}
