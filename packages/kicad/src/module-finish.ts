import type { Document, Mesh, Primitive } from "@gltf-transform/core";
import type { PartVariants } from "./part-catalog";

// The pinned XenGi AP203 file is a single unpainted solid. KiCad writes one
// primitive per face. Group its faces by illustrative finish in local mm.
// Keep all positions, normals, winding and indices. Never color user CAD.
const finishes = {
  mask: [0.006, 0.13, 0.075, 0.05, 0.62],
  edge: [0.038, 0.1, 0.065, 0.06, 0.7],
  chip: [0.016, 0.019, 0.024, 0.06, 0.62],
  contact: [0.83, 0.5, 0.105, 0.76, 0.31],
  shell: [0.57, 0.62, 0.7, 0.74, 0.29],
  ceramic: [0.4, 0.28, 0.17, 0.04, 0.65],
  button: [0.91, 0.86, 0.78, 0.08, 0.5],
} as const;
function finish(face: Primitive): keyof typeof finishes {
  const pos = face.getAttribute("POSITION")!;
  const [x, y, z] = pos.getMin([]).map((n) => n * 1000) as [number, number, number];
  const [u, v, w] = pos.getMax([]).map((n) => n * 1000) as [number, number, number];
  const cx = (x + u) / 2,
    cz = Math.abs((w + z) / 2);
  if (v <= 1.61 && y >= -0.01) {
    if (u - x > 60 && w - z > 17) return "mask";
    if (u - x > 60 || w - z > 17) return "edge";
    return "contact";
  }
  if (cx > 18.7 && cz < 6.2) return cx > 30.4 && v < 2.4 ? "chip" : "shell";
  if (cx < -25 && cz < 4) return cx > -31.8 && v < 3.7 && y > 1.84 ? "chip" : "shell";
  if (cx >= -7.05 && cx <= 4.97 && cz < 6.05 && y >= 1.59) return "chip";
  if (cx > 10.8 && cx < 14.5 && cz < 1.8 && y > 3.15) return "button";
  if (cx > 10.8 && cx < 14.5 && cz < 1.8) return "shell";
  if (v < 1.68) return "contact";
  if (u - x > 1.8 || w - z > 1.8 || v > 2.45) return "chip";
  return v < 2.15 ? "shell" : "ceramic";
}

function paint(doc: Document, mesh: Mesh) {
  const faces = mesh.listPrimitives();
  const buffer = doc.getRoot().listBuffers()[0];
  if (
    !buffer ||
    !faces.length ||
    faces.some(
      (p) =>
        p.getMaterial() ||
        p.getMode() !== 4 ||
        p.listSemantics().length !== 2 ||
        !p.getAttribute("POSITION")?.getArray() ||
        !p.getAttribute("NORMAL")?.getArray() ||
        !p.getIndices()?.getArray(),
    )
  )
    return;
  const groups = new Map<keyof typeof finishes, Primitive[]>();
  for (const face of faces) {
    const key = finish(face),
      list = groups.get(key) ?? [];
    list.push(face);
    groups.set(key, list);
  }
  if (!groups.has("mask")) return;
  for (const [key, group] of groups) {
    const [r, g, b, metal, rough] = finishes[key];
    const material = doc
      .createMaterial("Module " + key)
      .setBaseColorFactor([r, g, b, 1])
      .setMetallicFactor(metal)
      .setRoughnessFactor(rough);
    const merged = doc.createPrimitive().setMaterial(material);
    const indices: number[] = [];
    let offset = 0;
    for (const p of group) {
      for (const i of p.getIndices()!.getArray()!) indices.push(i + offset);
      offset += p.getAttribute("POSITION")!.getCount();
    }
    for (const name of ["POSITION", "NORMAL"]) {
      const values = new Float32Array(offset * 3);
      let at = 0;
      for (const p of group) {
        const array = p.getAttribute(name)!.getArray()!;
        values.set(array, at);
        at += array.length;
      }
      merged.setAttribute(
        name,
        doc.createAccessor().setBuffer(buffer).setType("VEC3").setArray(values),
      );
    }
    mesh.addPrimitive(
      merged.setIndices(
        doc.createAccessor().setBuffer(buffer).setType("SCALAR").setArray(new Uint32Array(indices)),
      ),
    );
  }
  for (const face of faces) {
    const data = [face.getIndices()!, ...face.listAttributes()];
    face.dispose();
    for (const a of data) if (a.listParents().length === 1) a.dispose();
  }
}
export function moduleRefs(parts?: PartVariants) {
  return new Set(
    [...(parts?.values() ?? [])]
      .filter((p) => p.provider === "XenGi" && p.kind === "Community" && p.socket)
      .map((p) => p.ref),
  );
}
export function finishModules(doc: Document, refs: Set<string>) {
  for (const root of doc.getRoot().listNodes()) {
    if (!refs.has(root.getName())) continue;
    root.traverse((node) => {
      const mesh = node.getMesh();
      if (mesh) paint(doc, mesh);
    });
  }
}

// Illustrative finishes for the single-colour, checksum-pinned Same Sky
// solid. Classify in STEP-local space, before the wire terminal transform.
export function finishDriver(doc: Document, node: import("@gltf-transform/core").Node) {
  const material = (name: string, r: number, g: number, b: number, metal = 0.04) =>
    doc.createMaterial(name).setBaseColorFactor([r, g, b, 1]).setMetallicFactor(metal).setRoughnessFactor(.46);
  const shell = material("Speaker basket", .24, .25, .28, .75);
  const rim = material("Speaker gasket", .012, .014, .017);
  const cone = material("Speaker cone", .055, .061, .073, .18);
  const cap = material("Speaker centre", .022, .024, .03);
  const lead = material("Red lead", .58, .012, .008);
  node.traverse(child => {
    for (const face of child.getMesh()?.listPrimitives() ?? []) {
      const pos = face.getAttribute("POSITION");
      if (!pos) continue;
      const [x, y, z] = pos.getMin([]).map(n => n * 1000) as [number, number, number];
      const [u, v] = pos.getMax([]).map(n => n * 1000) as [number, number];
      if (z < -14) face.setMaterial(x > 0 ? lead : rim);
      else if (v >= 5.49) face.setMaterial(rim);
      else if (y >= 2.97) face.setMaterial(v > 4.9 && u - x < 14 ? cap : cone);
      else face.setMaterial(shell);
    }
  });
}
