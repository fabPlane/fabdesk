// Fast path for the native KiCad/OpenCascade GLB layout only.
// Fold consecutive triangle lists without reordering faces, materials or nodes.
// The worker owns a copy. Unsupported layouts always use the original GLB.
type Accessor = {
  bufferView: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  type: string;
  min?: number[];
  max?: number[];
};
type Face = {
  attributes: { POSITION: number; NORMAL: number };
  indices: number;
  material: number;
  mode?: number;
};
type Layout = {
  asset: { extras?: { generator?: string } };
  buffers: { byteLength: number; uri?: string }[];
  bufferViews: { buffer: number; byteLength: number; byteOffset?: number; byteStride?: number }[];
  accessors: Accessor[];
  meshes: { primitives: Face[] }[];
  materials: { alphaMode?: string }[];
};
const only = (o: object, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
export function compactPreview(bytes: ArrayBuffer): ArrayBuffer | null {
  try {
    const words = new Uint32Array(bytes);
    if (
      words[0] !== 0x46546c67 ||
      words[1] !== 2 ||
      words[2] !== bytes.byteLength ||
      words[4] !== 0x4e4f534a ||
      words[3]! > 24000000
    )
      return null;
    const start = 28 + words[3]!;
    if (
      start % 4 ||
      words[start / 4 - 1] !== 0x004e4942 ||
      words[start / 4 - 2] !== bytes.byteLength - start
    )
      return null;
    const doc: Layout = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, words[3])));
    if (
      !doc.asset.extras?.generator?.startsWith("KiCad ") ||
      !only(doc, [
        "asset",
        "buffers",
        "bufferViews",
        "accessors",
        "materials",
        "meshes",
        "nodes",
        "scene",
        "scenes",
      ]) ||
      doc.buffers.length !== 1 ||
      "uri" in doc.buffers[0]! ||
      doc.buffers[0]!.byteLength !== bytes.byteLength - start ||
      doc.accessors.length < 3000
    )
      return null;
    // Assembly overlays interleave position and normal per face. Split the
    // two streams once so the same range checks and batching work for both.
    if (doc.bufferViews.length !== 3 && !splitStreams(doc, bytes, start)) return null;
    const [pos, norm, idx] = doc.bufferViews;
    if (
      !pos ||
      !norm ||
      !idx ||
      pos.byteStride !== 12 ||
      norm.byteStride !== 12 ||
      idx.byteStride !== undefined ||
      pos.byteLength !== norm.byteLength ||
      doc.bufferViews.some(
        (v) => v.buffer !== 0 || !Number.isSafeInteger(v.byteLength) || v.byteLength <= 0,
      ) ||
      (pos.byteOffset ?? 0) !== 0 ||
      norm.byteOffset !== pos.byteLength ||
      idx.byteOffset !== 2 * pos.byteLength ||
      idx.byteOffset + idx.byteLength !== bytes.byteLength - start
    )
      return null;
    const indices = new Uint16Array(bytes, start + idx.byteOffset, idx.byteLength / 2);
    let vertex = 0,
      index = 0,
      write = 0;
    const out: Accessor[] = [];
    const shared = new Map<string, Face[]>();
    for (const mesh of doc.meshes) {
      const key = JSON.stringify(mesh.primitives);
      const existing = shared.get(key);
      if (existing) {
        mesh.primitives = existing;
        continue;
      }
      let previous: Face | undefined;
      const faces: Face[] = [];
      for (const f of mesh.primitives) {
        const p = doc.accessors[f.attributes.POSITION]!,
          n = doc.accessors[f.attributes.NORMAL]!,
          i = doc.accessors[f.indices]!;
        if (
          !only(f, ["attributes", "indices", "material", "mode"]) ||
          !only(f.attributes, ["POSITION", "NORMAL"]) ||
          (f.mode ?? 4) !== 4 ||
          !doc.materials[f.material] ||
          [p, n, i].some(
            (a) =>
              !only(a, [
                "bufferView",
                "byteOffset",
                "componentType",
                "count",
                "type",
                "min",
                "max",
              ]) ||
              !Number.isSafeInteger(a.count) ||
              a.count < 1,
          ) ||
          p.bufferView !== 0 ||
          n.bufferView !== 1 ||
          i.bufferView !== 2 ||
          p.type !== "VEC3" ||
          n.type !== "VEC3" ||
          i.type !== "SCALAR" ||
          p.componentType !== 5126 ||
          n.componentType !== 5126 ||
          i.componentType !== 5123 ||
          (p.byteOffset ?? 0) !== vertex * 12 ||
          (n.byteOffset ?? 0) !== vertex * 12 ||
          (i.byteOffset ?? 0) !== index * 2 ||
          n.count !== p.count ||
          i.count % 3 ||
          index + i.count > indices.length ||
          !p.min ||
          !p.max ||
          p.min.length !== 3 ||
          p.max.length !== 3 ||
          n.min ||
          n.max ||
          i.min ||
          i.max
        )
          return null;
        const prior =
          previous &&
          previous.material === f.material &&
          (doc.materials[f.material]!.alphaMode ?? "OPAQUE") === "OPAQUE"
            ? out[previous.attributes.POSITION]
            : undefined;
        const merge = prior && prior.count + p.count <= 65535;
        const offset = merge ? prior.count : 0;
        if (!merge && write % 2) write++;
        i.byteOffset = write * 2;
        for (let j = index; j < index + i.count; j++) {
          if (indices[j]! >= p.count) return null;
          indices[write++] = indices[j]! + offset;
        }
        vertex += p.count;
        index += i.count + (i.count % 2);
        if (merge && previous) {
          prior.count += p.count;
          out[previous.attributes.NORMAL]!.count += n.count;
          out[previous.indices]!.count += i.count;
          for (let axis = 0; axis < 3; axis++) {
            prior.min![axis] = Math.min(prior.min![axis]!, p.min[axis]!);
            prior.max![axis] = Math.max(prior.max![axis]!, p.max[axis]!);
          }
        } else {
          previous = {
            ...f,
            attributes: { POSITION: out.length, NORMAL: out.length + 1 },
            indices: out.length + 2,
          };
          out.push(p, n, i);
          faces.push(previous);
        }
      }
      shared.set(key, faces);
      mesh.primitives = faces;
    }
    if (
      vertex * 12 !== pos.byteLength ||
      index !== indices.length ||
      out.length > doc.accessors.length / 2
    )
      return null;
    doc.accessors = out;
    const json = new TextEncoder().encode(JSON.stringify(doc)),
      length = Math.ceil(json.byteLength / 4) * 4;
    const result = new Uint8Array(28 + length + bytes.byteLength - start);
    new Uint32Array(result.buffer, 0, 5).set([words[0], 2, result.length, length, words[4]]);
    result.fill(32, 20, 20 + length);
    result.set(json, 20);
    result.set(new Uint8Array(bytes, start - 8), 20 + length);
    return result.buffer;
  } catch {
    return null;
  }
}

function splitStreams(doc: Layout, bytes: ArrayBuffer, start: number) {
  const count = doc.bufferViews.length - 1;
  const index = doc.bufferViews[count];
  if (
    !index ||
    !index.byteOffset ||
    index.byteOffset % 24 ||
    index.byteOffset + index.byteLength !== bytes.byteLength - start ||
    doc.accessors.length !== count * 3
  )
    return false;
  const length = index.byteOffset / 2;
  const data = new Uint32Array(bytes, start, index.byteOffset / 4);
  const copy = data.slice();
  let offset = 0;
  for (let j = 0; j < count; j++) {
    const v = doc.bufferViews[j]!,
      p = doc.accessors[j * 2]!,
      n = doc.accessors[j * 2 + 1]!,
      i = doc.accessors[count * 2 + j]!;
    if (
      v.buffer !== 0 ||
      v.byteStride !== 24 ||
      v.byteOffset !== offset ||
      v.byteLength !== 24 * p.count ||
      p.bufferView !== j ||
      n.bufferView !== j ||
      i.bufferView !== count ||
      (p.byteOffset ?? 0) !== 0 ||
      n.byteOffset !== 12
    )
      return false;
    p.bufferView = 0;
    n.bufferView = 1;
    i.bufferView = 2;
    p.byteOffset = n.byteOffset = offset / 2;
    offset += v.byteLength;
  }
  if (offset !== index.byteOffset) return false;
  for (let j = 0; j < data.length; j += 6) {
    for (let k = 0; k < 3; k++) {
      data[j / 2 + k] = copy[j + k]!;
      data[length / 4 + j / 2 + k] = copy[j + 3 + k]!;
    }
  }
  const first = { buffer: 0, byteLength: length, byteStride: 12, byteOffset: 0, target: 34962 };
  doc.bufferViews = [first, { ...first, byteOffset: length }, index];
  return true;
}
