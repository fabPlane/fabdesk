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

type Shape = {
  name: string;
  color: string;
  x: number;
  y: number;
  z: number;
  width: number;
  depth: number;
  height: number;
  round: boolean;
};
type Assembly = { label: string; x: number; y: number; angle: number; shapes: Shape[] };
type Preview = { assemblies: Assembly[]; warnings: string[]; thickness: number };

const metal = "#bcc5cc",
  dark = "#252932",
  gold = "#dda94b";
function solid(
  name: string,
  color: string,
  x: number,
  y: number,
  z: number,
  width: number,
  depth: number,
  height: number,
  round = false,
): Shape {
  return { name, color, x, y, z, width, depth, height, round };
}

// Coordinates in mm from socket pin 1, looking down on the component side.
// These illustrative bodies are never used to infer mechanical clearances.
function teensy() {
  const parts = [
    solid("Teensy 4.1", "#137761", 7.62, 29.21, 10.5, 17.78, 60.96, 1.6),
    solid("Micro-USB", metal, 7.62, 1.6, 12.1, 7.8, 6.5, 2.8),
    solid("USB opening", dark, 7.62, -1.68, 12.55, 6.6, 0.1, 1.7),
    solid("microSD", metal, 7.62, 52.6, 12.1, 12, 14.4, 1.9),
    solid("Card opening", dark, 7.62, 59.84, 12.35, 11, 0.1, 1.25),
    solid("MCU", dark, 7.62, 24, 12.1, 10, 10, 1.2),
    solid("Flash", dark, 7.62, 35, 12.1, 6, 5, 1),
    solid("Program", metal, 7.62, 42, 12.1, 4, 3, 1.5),
  ];
  for (const x of [0, 15.24])
    for (let i = 0; i < 24; i++)
      parts.push(solid("Header", gold, x, i * 2.54, 8.5, 1.25, 1.25, 3.8));
  return parts;
}

function amp() {
  const parts = [
    solid("MAX98357A", "#584395", 8, 7.62, 10.5, 19, 17.8, 1.6),
    solid("Amplifier", dark, 7, 7.62, 12.1, 4, 4, 1),
    solid("Speaker terminals", "#2774aa", 14, 7.62, 12.1, 7, 10, 7),
  ];
  for (const y of [5.12, 10.12]) parts.push(solid("Screw", metal, 14, y, 19.1, 3, 3, 0.3, true));
  for (let i = 0; i < 7; i++) parts.push(solid("Header", gold, 0, i * 2.54, 8.5, 1.25, 1.25, 3.8));
  return parts;
}

function speaker(d: number) {
  return [
    solid("Basket", dark, 0, 0, 0, d * 0.78, d * 0.78, 3, true),
    solid("Rim", metal, 0, 0, 3, d, d, 1.5, true),
    solid("Surround", "#17191d", 0, 0, 4.5, d * 0.91, d * 0.91, 0.6, true),
    solid("Cone", "#42474e", 0, 0, 5.1, d * 0.75, d * 0.75, 0.25, true),
    solid("Dust cap", dark, 0, 0, 5.35, d * 0.33, d * 0.33, 1, true),
  ];
}

export function assemblyPreview(text: string): Preview {
  const result: Preview = { assemblies: [], warnings: [], thickness: 1.6 };
  if (!/teensy|MAX98357|speaker|spk|ohm|Ω|breakout|devkit/i.test(text)) return result;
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
        shapes: speaker(Number(diameter[1])),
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
      result.assemblies.push({
        label: "Teensy 4.1 (" + a.ref + "/" + b.ref + ")",
        x: a.x,
        y: a.y,
        angle: a.rotationDeg,
        shapes: teensy(),
      });
    } else if (/^MAX98357A$/i.test(a.value) && a.pins === 7) {
      result.assemblies.push({
        label: "MAX98357A (" + a.ref + ")",
        x: a.x,
        y: a.y,
        angle: a.rotationDeg,
        shapes: amp(),
      });
    } else continue;
    used.add(a);
  }
  for (const s of sockets)
    if (!used.has(s))
      result.warnings.push(
        "Assembly model missing for " + s.ref + " (" + s.value + "). Only the socket is defined.",
      );
  // An unplaced wired speaker has no footprint. Require both a front legend
  // and a matching circular seat; never treat an arbitrary hole as a driver.
  const circles = children(root, "gr_circle");
  const labels = children(root, "gr_text").filter(
    (t) =>
      layerOf(t) === "F.SilkS" &&
      /^(?:speaker|spk|(?:4|8|16|32)\s*(?:ohms?|Ω))$/i.test(String(t[1]).trim()),
  );
  for (const t of labels) {
    const x = numberAt(child(t, "at"), 1),
      y = numberAt(child(t, "at"), 2);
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
    result.assemblies.push({
      label: "Speaker",
      x,
      y,
      angle: 0,
      shapes: speaker(2 * Math.min(...radii)),
    });
  }
  for (const part of result.assemblies)
    result.warnings.push(
      "Assembly model missing for " +
        part.label +
        ". Approximate preview only.",
    );
  return result;
}

// SVG uses native KiCad millimetres. Keep copper and silk visible through the overlay.
export function assemblySvg(svg: string, preview: Preview) {
  if (!preview.assemblies.length || !svg.includes("data-fabplane-coordinate-system")) return svg;
  const groups = preview.assemblies.map((a) => {
    const pieces = a.shapes.map((s) => {
      const common = `fill="${s.color}" stroke="${s.color}"`;
      return s.round
        ? `<circle cx="${s.x}" cy="${s.y}" r="${s.width / 2}" ${common}/>`
        : `<rect x="${s.x - s.width / 2}" y="${s.y - s.depth / 2}" width="${s.width}" height="${s.depth}" ${common}/>`;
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

// Flat-shaded unit prism, with the vertical axis along glTF Y.
function prism(round: boolean) {
  const data: number[] = [],
    normals: number[] = [];
  const count = round ? 48 : 4;
  const point = (i: number, y: number) => {
    const a = ((i + (round ? 0 : 0.5)) * 2 * Math.PI) / count,
      r = round ? 0.5 : Math.SQRT1_2;
    return [Math.cos(a) * r, y, Math.sin(a) * r];
  };
  for (let i = 0; i < count; i++) {
    const a = point(i, 0),
      b = point(i + 1, 0),
      c = point(i, 1),
      d = point(i + 1, 1);
    data.push(...a, ...c, ...b, ...b, ...c, ...d, 0, 1, 0, ...d, ...c, 0, 0, 0, ...a, ...b);
    const normal = point(i + 0.5, 0);
    const length = Math.hypot(...normal);
    for (let j = 0; j < 6; j++) normals.push(...normal.map((x) => x / length));
    for (const y of [1, -1]) for (let j = 0; j < 3; j++) normals.push(0, y, 0);
  }
  return { data, normals };
}

/** Display exports only. Do not pass this geometry to measurement or fit checks. */
export async function assemblyGlb(bytes: Uint8Array, preview: Preview): Promise<Uint8Array> {
  if (!preview.assemblies.length) return bytes;
  const { WebIO } = await import("@gltf-transform/core");
  const io = new WebIO();
  const input = await io.binaryToJSON(bytes);
  if (input.json.extensionsUsed?.length) {
    preview.warnings = preview.warnings.map(w => w.replace(". Approximate preview only.", "."));
    preview.warnings.push("Skipped estimated assembly geometry to preserve GLB extensions.");
    return bytes;
  }
  const doc = await io.readJSON(input);
  const root = doc.getRoot(),
    scene = root.getDefaultScene() ?? root.listScenes()[0];
  if (!scene || root.listExtensionsRequired().length) throw new Error("Unsupported assembly scene");
  const buffer = root.listBuffers()[0] ?? doc.createBuffer();
  const vec = (v: number[]) =>
    doc.createAccessor().setType("VEC3").setArray(new Float32Array(v)).setBuffer(buffer);
  const geometry = [false, true].map((round) => {
    const { data, normals } = prism(round);
    return { pos: vec(data), normal: vec(normals) };
  });
  const meshes = new Map<string, ReturnType<typeof doc.createMesh>>();
  for (const a of preview.assemblies) {
    const angle = (a.angle * Math.PI) / 360;
    const group = doc
      .createNode("Approximate " + a.label)
      .setExtras({ approximate: true })
      .setTranslation([a.x / 1000, preview.thickness / 1000, a.y / 1000])
      .setRotation([0, Math.sin(angle), 0, Math.cos(angle)]);
    scene.addChild(group);
    for (const s of a.shapes) {
      const key = s.color + String(s.round);
      let mesh = meshes.get(key);
      if (!mesh) {
        const rgb = (i: number) => Math.pow(parseInt(s.color.slice(i, i + 2), 16) / 255, 2.2);
        const mat = doc
          .createMaterial()
          .setBaseColorFactor([rgb(1), rgb(3), rgb(5), 1])
          .setMetallicFactor(0.15)
          .setRoughnessFactor(0.65);
        const g = geometry[Number(s.round)]!;
        mesh = doc
          .createMesh()
          .addPrimitive(
            doc
              .createPrimitive()
              .setAttribute("POSITION", g.pos)
              .setAttribute("NORMAL", g.normal)
              .setMaterial(mat),
          );
        meshes.set(key, mesh);
      }
      group.addChild(
        doc
          .createNode(s.name)
          .setMesh(mesh)
          .setTranslation([s.x / 1000, s.z / 1000, s.y / 1000])
          .setScale([s.width / 1000, s.height / 1000, s.depth / 1000]),
      );
    }
  }
  return io.writeBinary(doc);
}
