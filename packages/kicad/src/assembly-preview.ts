import { envelope } from "./footprint-envelope";
import {
  child,
  children,
  footprintPlacement,
  footprintRef,
  footprintValue,
  layerOf,
  numberAt,
  parseSexpr,
} from "./board-features";

import { amp, teensy, speaker, referenceDriver, batches, type Shape } from "./assembly-geometry";

import { finishDriver, finishModules, moduleRefs } from "./module-finish";
import { switchModels } from "./switch-geometry";

type Accessories = readonly { name: string; ref: string; kind?: string | undefined; qty?: number | undefined }[];
type Assembly = {
  reference?: boolean;
  label: string;
  x: number;
  y: number;
  angle: number;
  shapes: Shape[];
};
type Preview = { mates: Map<string, string>; assemblies: Assembly[]; warnings: string[]; thickness: number };

// Export at the PCB origin whenever a fallback could be needed. A declared model
// is replaced only after KiCad explicitly reports that it could not load this ref.
export function hasSwitchFootprints(text: string) {
  return [...switchModels.keys()].some((id) => text.includes('"' + id + '"'));
}

export function assemblyPreview(
  text: string,
  exportWarnings: readonly string[] = [],
  loaded?: ReadonlySet<string>,
  accessories: Accessories = [],
): Preview {
  const missing = new Set(
    exportWarnings.flatMap((line) => {
      const ref = /^Could not add 3D model for ([A-Za-z][A-Za-z0-9_-]*)\.$/.exec(line)?.[1];
      return ref ? [ref] : [];
    }),
  );
  const unresolved = new Set(exportWarnings.flatMap(line => {
    const ref = /^([\w-]+): no 3D model is assigned/.exec(line)?.[1];
    return ref ? [ref] : [];
  }));
  const { assemblies, warnings, thickness, mates } = detectAssemblies(text, missing, loaded, accessories, unresolved);
  return {
    mates,
    assemblies: assemblies.map(({ build, ...placement }) => ({ ...placement, shapes: build() })),
    warnings,
    thickness,
  };
}

/** Hints only. A socket or silk seat cannot prove procurement of the item it holds.
 * Keep this independent of geometry generation and never add inferred BOM lines. */
export function assemblySourcingHints(text: string): string[] {
  return detectAssemblies(text).separate;
}

export function speakerSeats(text: string, accessories: Accessories = []) {
  return detectAssemblies(text, undefined, undefined, accessories).assemblies
    .filter(a => /^Speaker \([\w-]+\)$/.test(a.label))
    .map(a => ({ ref: a.label.slice(9, -1), x: a.x, y: a.y }));
}

type Placement = Omit<Assembly, "shapes"> & { build: () => Shape[] };
function detectAssemblies(
  text: string,
  missing?: Set<string>,
  loaded?: ReadonlySet<string>,
  accessories: Accessories = [],
  unresolved?: Set<string>,
) {
  const result = {
    mates: new Map<string, string>(),
    assemblies: [] as Placement[],
    separate: [] as string[],
    warnings: [] as string[],
    thickness: 1.6,
  };
  if (
    !unresolved?.size && !missing?.size &&
    !accessories.some(a => a.kind === "accessory" && /speaker/i.test(a.name)) &&
    !(missing && hasSwitchFootprints(text)) &&
    !/teensy|MAX98357|speaker|spk|SolderWire|ohm|Ω|breakout|devkit/i.test(text)
  )
    return result;
  let root;
  try {
    root = children(parseSexpr(text), "kicad_pcb")[0];
  } catch {
    return result;
  }
  if (!root) return result;
  const general = child(root, "general");
  if (general) result.thickness = numberAt(child(general, "thickness"), 1) ?? 1.6;
  const fps = children(root, "footprint");
  const sockets = fps.flatMap((fp) => {
    const place = footprintPlacement(fp);
    const value = footprintValue(fp).trim();
    if (!place || child(fp, "attr")?.includes("dnp") || child(fp, "dnp")?.[1] === "yes") return [];
    const models = children(fp, "model");
    const id = String(fp[1]);
    const build = missing && switchModels.get(id);
    if (build) {
      const ref = footprintRef(fp);
      if (!ref || loaded?.has(ref) || layerOf(fp) !== "F.Cu" || models.length > 1) return [];
      const model = models[0];
      if (model) {
        const declared = String(model[1]);
        const suffix = id.replace(":", ".3dshapes/") + ".step";
        if (
          !missing.has(ref) ||
          child(model, "hide") ||
          declared.replace(/^\$\{KICAD\d+_3DMODEL_DIR\}\//, "") !== suffix ||
          !declared.startsWith("${KICAD")
        )
          return [];
        for (const key of ["offset", "rotate", "scale", "at"]) {
          const transform = child(model, key);
          if (!transform) continue;
          const xyz = child(transform, "xyz");
          if (!xyz || ![1, 2, 3].every((i) => numberAt(xyz, i) === (key === "scale" ? 1 : 0)))
            return [];
        }
      }
      result.assemblies.push({
        label: ref,
        x: place.x,
        y: place.y,
        angle: place.rotationDeg,
        build,
      });
      return [];
    }
    // Only use an explicit diameter on a centered round speaker footprint.
    const diameter = /^Speaker_(?:Round_)?D(\d+(?:\.\d+)?)mm$/i.exec(id.split(":").pop() ?? "");
    if (
      !models.length &&
      diameter &&
      layerOf(fp) === "F.Cu" &&
      +diameter[1]! >= 10 &&
      +diameter[1]! <= 150
    ) {
      result.assemblies.push({
        label: "Speaker (" + (footprintRef(fp) ?? id) + ")",
        x: place.x,
        y: place.y,
        angle: 0,
        build: () => speaker(Number(diameter[1])),
      });
      return [];
    }
    const socket = /(?:^|:)PinSocket_1x(\d+)_P2\.54mm_Vertical$/i.exec(id);
    // A custom model can already include the entire module.
    const stock = id.split(":").pop();
    if (
      !socket ||
      models.some((m) => {
        const file = String(m[1]).split(/[\\/]/).pop()!;
        return file.replace(/\.(step|stp|wrl)$/i, "") !== stock || !!child(m, "hide");
      })
    ) {
      if (!models.length && /speaker|teensy|MAX98357|breakout|devkit/i.test(value + " " + id))
        result.warnings.push("Could not add 3D model for " + (footprintRef(fp) ?? id) + ".");
      return [];
    }
    if (!/teensy|MAX98357|breakout|devkit/i.test(value)) return [];
    return [
      {
        ...place,
        value,
        ref: footprintRef(fp) ?? id,
        pins: Number(socket[1]),
        front: layerOf(fp) === "F.Cu",
      },
    ];
  });
  const used = new Set<(typeof sockets)[number]>();
  for (const a of sockets) {
    if (!a.front || used.has(a)) continue;
    if (/^Teensy\s*4\.1\s+L$/i.test(a.value) && a.pins === 24) {
      const rad = (a.rotationDeg * Math.PI) / 180;
      const matches = sockets.filter(
        (b) =>
          b.front &&
          !used.has(b) &&
          b.pins === 24 &&
          /^Teensy\s*4\.1\s+R$/i.test(b.value) &&
          b.rotationDeg === a.rotationDeg &&
          Math.hypot(b.x - a.x - 15.24 * Math.cos(rad), b.y - a.y + 15.24 * Math.sin(rad)) < 0.1,
      );
      if (matches.length !== 1) continue;
      const b = matches[0]!;
      used.add(b);
      result.separate.push("Teensy 4.1 (" + a.ref + "/" + b.ref + ")");
      if (loaded?.has(a.ref + "_MODULE")) {
        used.add(a);
        result.mates.set(a.ref + "_MODULE", b.ref);
        if (!loaded.has(a.ref + "_HEADER") || !loaded.has(b.ref + "_HEADER"))
          result.warnings.push("Check both Teensy header rows. Header CAD is incomplete.");
        continue;
      }
      result.assemblies.push({
        label: "Teensy 4.1 (" + a.ref + "/" + b.ref + ")",
        x: a.x,
        y: a.y,
        angle: a.rotationDeg,
        build: teensy,
      });
    } else if (/^MAX98357A$/i.test(a.value) && a.pins === 7) {
      result.separate.push("MAX98357A (" + a.ref + ")");
      if (
        loaded?.has(a.ref + "_MODULE") &&
        loaded.has(a.ref + "_HEADER") &&
        loaded.has(a.ref + "_TERMINAL")
      ) {
        used.add(a);
        continue;
      }
      result.assemblies.push({
        label: loaded?.has(a.ref + "_MODULE")
          ? "Header and terminals (" + a.ref + ")"
          : "MAX98357A (" + a.ref + ")",
        x: a.x,
        y: a.y,
        angle: a.rotationDeg,
        build: loaded?.has(a.ref + "_MODULE")
          ? () =>
              amp().filter((s) =>
                [
                  "Insulator",
                  "Plated pad",
                  "Solder",
                  "Pin",
                  "Speaker terminals",
                  "Divider",
                  "Recess",
                  "Screw",
                  "Slot",
                  "Wire entry",
                  "Clamp",
                ].includes(s.name),
              )
          : amp,
      });
    } else continue;
    used.add(a);
  }
  for (const s of sockets)
    if (!used.has(s))
      result.warnings.push(
        "Assembly model missing for " + s.ref + " (" + s.value + "). Only the socket is defined.",
      );
  // A wire termination and its speaker body can have different origins.
  const circles = children(root, "gr_circle");
  const labels = children(root, "gr_text").filter(
    (t) =>
      layerOf(t) === "F.SilkS" &&
      /^(?:speaker|spk|(?:4|8|16|32)\s*(?:ohms?|Ω))$/i.test(String(t[1]).trim()),
  );
  const drivers = accessories.filter(a => a.kind === "accessory" && /\bspeaker\b/i.test(a.name));
  // Match an offset "LS1 28 mm 8R" legend to the adjacent silk rim.
  // Never place a driver at its solder pads, a drill or an arbitrary empty area.
  const wires = fps.filter(f => /^Connector_Wire:SolderWire-/i.test(String(f[1])));
  const wired = new Set(wires.map(footprintRef));
  // Letter-spaced legends may list ratings in place of the diameter.
  const legends = children(root, "gr_text").filter(t => layerOf(t) === "F.SilkS" && /^(?:L\s*S|S\s*P\s*K)\s*\d/i.test(String(t[1]).trim()));
  const located = new Set<string>();
  const claims: { ref: string; x: number; y: number; diameter: number }[] = [];
  if (legends.length * (circles.length + fps.length + drivers.length) <= 500000) {
    for (const legend of legends) {
      const text = String(legend[1]).trim();
      const match = /^((?:LS|SPK)\d+)\s+(\d+(?:\.\d+)?)\s*mm(?:\s+\d+\s*(?:R|Ω|ohms?))?$/i.exec(text);
      const rating = /^((?:LS|SPK)\d+)\/(\d+)(?:R|Ω|ohms?)\/(\d+(?:\.\d+)?)W$/i.exec(text.replace(/\s/g, ""));
      const ref = match?.[1] ?? rating?.[1];
      if (!ref) continue;
      const at = child(legend, "at"), lx = numberAt(at, 1), ly = numberAt(at, 2);
      if (lx === null || ly === null) continue;
      const items = drivers.filter(d => d.ref === ref);
      const pads = fps.filter(f => footprintRef(f) === ref);
      const pad = pads[0];
      if (items.length > 1 || (items[0] && items[0].qty !== 1) || pads.length > 1) continue;
      if (pad && (!wired.has(ref) || child(pad, "attr")?.includes("dnp") || child(pad, "dnp")?.[1] === "yes" ||
          children(pad, "model").some(m => !String(m[1]).includes("/Connector_Wire.3dshapes/SolderWire-")))) continue;
      const value = pad ? footprintValue(pad) : "";
      if (!items.length && !/speaker|wired|(?:\d\s*(?:R|Ω|ohms?))\b/i.test(value)) continue;
      const sizes = [value, items[0]?.name ?? ""].map(v => /(\d+(?:\.\d+)?)\s*mm\b/i.exec(v)?.[1]);
      const diameter = Number(match?.[2] ?? sizes.find(Boolean));
      if (!(diameter >= 10 && diameter <= 150) || !sizes.some(Boolean) || sizes.some(n => n && Number(n) !== diameter)) continue;
      if (rating) {
        const specs = [value, items[0]?.name ?? ""];
        const agrees = (pattern: RegExp, expected: number) => {
          const values = specs.flatMap(v => pattern.exec(v)?.[1] ?? []);
          return values.length > 0 && values.every(n => Number(n) === expected);
        };
        if (!agrees(/(\d+)\s*(?:R\b|Ω|ohms?\b)/i, Number(rating[2])) ||
            !agrees(/(\d+(?:\.\d+)?)\s*W\b/i, Number(rating[3]))) continue;
      }
      for (const circle of circles) {
        if (layerOf(circle) !== "F.SilkS") continue;
        const c = child(circle, "center"), e = child(circle, "end");
        const x = numberAt(c, 1), y = numberAt(c, 2), u = numberAt(e, 1), v = numberAt(e, 2);
        if (x === null || y === null || u === null || v === null) continue;
        const r = Math.hypot(u - x, v - y);
        if (2*r < diameter - .05 || 2*r > diameter + 1.5 || Math.abs(Math.hypot(lx-x, ly-y) - r) > (rating ? 5 : 4)) continue;
        claims.push({ ref, x, y, diameter });
      }
    }
  }
  const seen = new Set<string>(), ambiguous = new Set<string>();
  for (const { ref, x, y } of claims) {
    for (const key of [ref, x + "," + y]) {
      if (seen.has(key)) ambiguous.add(key);
      seen.add(key);
    }
  }
  for (const seat of claims) {
    const { ref, x, y, diameter } = seat;
    if (ambiguous.has(ref) || ambiguous.has(x + "," + y)) continue;
    located.add(ref);
    if (loaded?.has(ref)) continue;
    const label = wired.has(ref) ? "Speaker (" + ref + ")" : "Speaker";
    result.assemblies.push({ label, x, y, angle: 0, build: () => speaker(diameter) });
    result.warnings.push("Speaker placement inferred for " + ref + " from the " + diameter +
      " mm silkscreen circle at (" + x + ", " + y + ") mm. Estimated at PCB height. Check enclosure height and lead clearance.");
  }
  const candidate = drivers[0];
  const seats = labels.map(t => child(t, "at"));
  // An unlabelled cutout is not a placement. Require an explicit accessory,
  // matching diameter and a unique grille of parallel, centred silk strokes.
  if (!claims.length && !labels.length && drivers.length === 1 && candidate?.qty === 1) {
    const diameter = Number(/\b(\d+(?:\.\d+)?)\s*mm\b/i.exec(candidate.name)?.[1]);
    const strokes = children(root, "gr_line").filter(l => layerOf(l) === "F.SilkS");
    const grilles = circles.length * strokes.length > 250000 ? [] : circles.filter(circle => {
      if (layerOf(circle) !== "F.SilkS" || !(diameter >= 10 && diameter <= 150)) return false;
      const at = child(circle, "center"), end = child(circle, "end");
      const x = numberAt(at, 1), y = numberAt(at, 2), u = numberAt(end, 1), v = numberAt(end, 2);
      if (x === null || y === null || u === null || v === null) return false;
      const r = Math.hypot(u - x, v - y);
      if (2 * r < diameter || 2 * r > diameter + 1.5) return false;
      const offsets = [new Set<number>(), new Set<number>()];
      for (const line of strokes) {
        const a = child(line, "start"), b = child(line, "end");
        const ax = numberAt(a, 1), ay = numberAt(a, 2), bx = numberAt(b, 1), by = numberAt(b, 2);
        if (ax === null || ay === null || bx === null || by === null ||
            Math.max(Math.hypot(ax-x, ay-y), Math.hypot(bx-x, by-y)) > r ||
            Math.hypot(ax-bx, ay-by) < r * .45) continue;
        if (ax === bx && Math.abs((ay+by)/2-y) < .15) offsets[0]!.add(ax-x);
        if (ay === by && Math.abs((ax+bx)/2-x) < .15) offsets[1]!.add(ay-y);
      }
      return offsets.some(set => set.size >= 5 && [...set].some(n => n < -r*.25) && [...set].some(n => n > r*.25));
    });
    if (grilles.length === 1) seats.push(child(grilles[0]!, "center"));
  }
  for (const at of seats) {
    const x = numberAt(at, 1), y = numberAt(at, 2);
    if (x === null || y === null) continue;
    if (result.assemblies.some((a) => a.x === x && a.y === y)) continue;
    const radii: number[] = [];
    for (const circle of circles) {
      if (layerOf(circle) !== "F.SilkS") continue;
      const center = child(circle, "center"),
        end = child(circle, "end");
      if (numberAt(center, 1) !== x || numberAt(center, 2) !== y) continue;
      const radius = Math.hypot((numberAt(end, 1) ?? NaN) - x, (numberAt(end, 2) ?? NaN) - y);
      if (radius >= 5 && radius <= 75) radii.push(radius);
    }
    if (
      !radii.length ||
      fps.some((fp) => {
        const p = footprintPlacement(fp);
        return p && Math.hypot(p.x - x, p.y - y) < 1;
      })
    )
      continue;
    if (!labels.length && candidate && fps.some(f => footprintRef(f) === candidate.ref)) continue;
    result.separate.push("Speaker (silkscreen seat)");
    if (!labels.length) result.warnings.push("Speaker placement inferred from grille. Verify location and mounting clearance.");
    // Only offer a reference for a single unassigned driver and a single
    // matching seat. A generic description cannot establish the ordered SKU.
    const diameter = 2 * Math.min(...radii);
    if (
      candidate &&
      drivers.length === 1 &&
      candidate.qty === 1 &&
      seats.length === 1 &&
      diameter >= 28 &&
      diameter <= 29.5 &&
      /^[a-z][\w-]*$/i.test(candidate.ref) &&
      !fps.some((f) => footprintRef(f) === candidate.ref) &&
      /^28\s*mm\s+8\s*(?:ohms?|\u03a9)\s+2\s*w\s+(?:dynamic\s+)?speaker with leads$/i.test(
        candidate.name.trim(),
      )
    ) {
      result.assemblies.push({
        reference: true,
        label: "Speaker " + candidate.ref,
        x,
        y,
        angle: 0,
        build: referenceDriver,
      });
      result.warnings.push(
        "Preview drawing | Candidate | Same Sky CLS0281MAE-L152 | https://www.sameskydevices.com/product/resource/cls0281mae-l152.pdf | " +
          candidate.ref,
        candidate.ref +
          " has no exact speaker model. Check the candidate's 37.6 mm mounting span, 5.2 mm depth and lead routing against your part.",
      );
      continue;
    }
    result.assemblies.push({
      label: "Speaker",
      x,
      y,
      angle: 0,
      build: () => speaker(2 * Math.min(...radii)),
    });
  }
  for (const driver of drivers) {
    if ((wired.has(driver.ref) || !fps.some(f => footprintRef(f) === driver.ref)) &&
        !located.has(driver.ref) && !result.assemblies.some(a => a.label === "Speaker " + driver.ref || (a.label === "Speaker" && seats.length === 1 && drivers.length === 1 && driver.qty === 1)))
      result.warnings.push("Speaker placement missing for " + driver.ref + ". No unique mounting position. Confirm the speaker location.");
  }
  if (unresolved?.size || missing?.size) {
    const occupied = new Set(result.assemblies.map(a=>a.label));
    const seen=new Set<string>(), duplicates=new Set<string>();
    for(const fp of fps){
      const ref=footprintRef(fp);
      if(!ref)continue;
      if(seen.has(ref))duplicates.add(ref);
      seen.add(ref);
    }
    let budget=4096;
    for (const fp of fps) {
      const ref=footprintRef(fp), place=footprintPlacement(fp);
      if (!ref || !place || loaded?.has(ref) || occupied.has(ref) || duplicates.has(ref) ||
          !/^[a-z][\w-]*$/i.test(ref) || layerOf(fp)!=="F.Cu" || child(fp,"attr")?.includes("dnp") ||
          child(fp,"dnp")?.[1]==="yes" || switchModels.has(String(fp[1]))) continue;
      const models=children(fp,"model");
      if (models.length) {
        const m=models[0]!;
        if(!missing?.has(ref) || models.length!==1 || child(m,"hide") ||
          !/^\$\{KICAD\d+_3DMODEL_DIR\}\//.test(String(m[1])) ||
          String(m[1]).split("/").slice(1).join("/")!==String(fp[1]).replace(":",".3dshapes/")+".step" ||
          ["offset","at","rotate","scale"].some(k=>{
            const t=child(m,k);
            return t && [1,2,3].some(i=>numberAt(child(t,"xyz"),i)!==(k==="scale"?1:0));
          })) continue;
      } else if (!unresolved?.has(ref)) continue;
      const shapes=envelope(fp);
      if(!shapes.length)continue;
      if((budget-=shapes.length)<0){result.warnings.push("Generated preview limit reached.");break;}
      result.assemblies.push({label:ref,x:place.x,y:place.y,angle:place.rotationDeg,build:()=>shapes});
    }
  }
  for (const part of result.assemblies)
    if (!part.reference)
      result.warnings.push(
        "Assembly model missing for " + part.label + ". Approximate preview only.",
      );
  return result;
}

// SVG uses native KiCad millimetres. Keep copper and silk visible through the overlay.
export function assemblySvg(svg: string, preview: Preview) {
  if (!preview.assemblies.length || !svg.includes("data-fabplane-coordinate-system")) return svg;
  const groups = preview.assemblies.map((a) => {
    const pieces = a.shapes.map((s) => {
      if (s.text)
        return `<text x="${s.x}" y="${s.y}" text-anchor="middle" font-size="${s.depth}" fill="${s.color}">${s.text}</text>`;
      const common = `fill="${s.color}" stroke="${s.color}"`;
      return s.round
        ? `<circle cx="${s.x}" cy="${s.y}" r="${s.width / 2}" ${common}/>`
        : `<rect rx="${s.radius ?? 0}" x="${s.x - s.width / 2}" y="${s.y - s.depth / 2}" width="${s.width}" height="${s.depth}" ${common}/>`;
    });
    return `<g transform="translate(${a.x} ${a.y}) rotate(${-a.angle})"><title>Approximate assembly</title>${pieces.join("")}</g>`;
  });
  return svg.replace(
    "</svg>",
    '<g id="assembly-estimates" stroke-width="0.18" fill-opacity="0.24" pointer-events="none">' +
      groups.join("") +
      "</g></svg>",
  );
}

/** Display exports only. Do not pass this geometry to measurement or fit checks. */
export async function assemblyGlb(
  bytes: Uint8Array,
  preview: Preview,
  parts?: import("./part-catalog").PartVariants,
): Promise<Uint8Array> {
  const refs = moduleRefs(parts);
  const speakers = new Set([...(parts?.values() ?? [])]
    .filter(p => p.kind === "Candidate" && p.provider === "Same Sky CMS-28588N-L152").map(p => p.ref));
  if (!preview.assemblies.length && !refs.size && !preview.mates.size && !speakers.size) return bytes;
  const { WebIO } = await import("@gltf-transform/core");
  const io = new WebIO();
  const input = await io.binaryToJSON(bytes);
  if (input.json.extensionsUsed?.length) {
    preview.warnings = preview.warnings
      .filter((w) => !w.startsWith("Preview drawing |"))
      .map((w) => w.replace(". Approximate preview only.", "."));
    preview.warnings.push("Skipped estimated assembly geometry to preserve GLB extensions.");
    return bytes;
  }
  const doc = await io.readJSON(input);
  if (refs.size) finishModules(doc, refs);
  for (const node of doc.getRoot().listNodes()) {
    if (speakers.has(node.getName())) finishDriver(doc, node);
    const mate = preview.mates.get(node.getName());
    if (mate) node.setExtras({ ...node.getExtras(), fabplaneMate: mate });
  }
  const root = doc.getRoot(),
    scene = root.getDefaultScene() ?? root.listScenes()[0];
  if (!scene || root.listExtensionsRequired().length) throw new Error("Unsupported assembly scene");
  const buffer = root.listBuffers()[0] ?? doc.createBuffer();
  const vec = (v: number[]) =>
    doc.createAccessor().setType("VEC3").setArray(new Float32Array(v)).setBuffer(buffer);
  const models = new Map<string, { name: string; mesh: ReturnType<typeof doc.createMesh> }[]>();
  for (const a of preview.assemblies) {
    const angle = (a.angle * Math.PI) / 360;
    const group = doc
      .createNode((a.reference ? "Reference " : "Approximate ") + a.label)
      .setExtras({ approximate: true })
      .setTranslation([a.x / 1000, preview.thickness / 1000, a.y / 1000])
      .setRotation([0, Math.sin(angle), 0, Math.cos(angle)]);
    scene.addChild(group);
    // Instances of the same module share buffers. Speakers may have different diameters.
    const key = a.shapes[0]!.name === "Estimated body" ? "Envelope:"+a.label : a.shapes[0]!.name + ":" + a.shapes[0]!.width;
    let meshes = models.get(key);
    if (!meshes) {
      meshes = batches(a.shapes).map(({ name, color, polished, geometry }) => {
        const rgb = (i: number) => Math.pow(parseInt(color.slice(i, i + 2), 16) / 255, 2.2);
        const mat = doc
          .createMaterial(name)
          .setBaseColorFactor([rgb(1), rgb(3), rgb(5), 1])
          .setMetallicFactor(polished ? 0.74 : 0.04)
          .setRoughnessFactor(polished ? 0.32 : 0.62);
        const index = doc
          .createAccessor()
          .setType("SCALAR")
          .setArray(new Uint16Array(geometry.indices))
          .setBuffer(buffer);
        const mesh = doc
          .createMesh()
          .addPrimitive(
            doc
              .createPrimitive()
              .setAttribute("POSITION", vec(geometry.positions))
              .setAttribute("NORMAL", vec(geometry.normals))
              .setIndices(index)
              .setMaterial(mat),
          );
        return { name, mesh };
      });
      models.set(key, meshes);
    }
    for (const { name, mesh } of meshes) group.addChild(doc.createNode(name).setMesh(mesh));
  }
  return io.writeBinary(doc);
}
