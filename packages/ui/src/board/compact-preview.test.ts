import { test, expect } from "bun:test";
import { compactPreview } from "./compact-preview";
function fixture(step = 3) {
  const count = 1000;
  const mesh = (base: number) => ({
    primitives: Array.from({ length: 500 }, (_, j) => {
      const i = base + j;
      return {
        material: j < 250 ? 0 : 1,
        indices: i * 3 + 2,
        attributes: { POSITION: i * 3, NORMAL: i * 3 + 1 },
      };
    }),
  });
  const doc = {
    asset: { extras: { generator: "KiCad test" } },
    buffers: [{ byteLength: 80 * count }],
    bufferViews: [
      { buffer: 0, byteStride: 12, byteLength: 36 * count },
      { buffer: 0, byteStride: 12, byteLength: 36 * count, byteOffset: 36 * count },
      { buffer: 0, byteOffset: 72 * count, byteLength: 8 * count },
    ],
    meshes: [mesh(0), mesh(500)],
    materials: [{}, {}],
    accessors: Array.from({ length: count }, (_, i) => [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        byteOffset: i * 36,
        type: "VEC3",
        min: [i, 0, 0],
        max: [i, 1, 1],
      },
      { bufferView: 1, componentType: 5126, count: 3, byteOffset: i * 36, type: "VEC3" },
      { bufferView: 2, componentType: 5123, count: 3, byteOffset: i * 8, type: "SCALAR" },
    ]).flat(),
  };
  const json = new TextEncoder().encode(JSON.stringify(doc)),
    len = Math.ceil(json.length / 4) * 4;
  const bytes = new Uint8Array(len + 28 + 80 * count);
  bytes.fill(32, 20, 20 + len);
  bytes.set(json, 20);
  new Uint32Array(bytes.buffer, 0, 5).set([0x46546c67, 2, bytes.length, len, 0x4e4f534a]);
  new Uint32Array(bytes.buffer, 20 + len, 2).set([80 * count, 0x004e4942]);
  const idx = new Uint16Array(bytes.buffer, 28 + len + 72 * count);
  for (let i = 0; i < count; i++) idx.set([0, 1, step - 1, 0], 4 * i);
  return bytes.buffer;
}
test("rebase padded triangle indices within each mesh and material only", () => {
  const result = compactPreview(fixture())!;
  const len = new Uint32Array(result)[3]!;
  const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(result, 20, len)));
  expect(doc.meshes.map((m: { primitives: unknown[] }) => m.primitives.length)).toEqual([2, 2]);
  const indices = new Uint16Array(result, 28 + len + 72000);
  for (let i = 0; i < 4; i++) {
    expect(doc.accessors[3 * i].max).toEqual([(i + 1) * 250 - 1, 1, 1]);
    expect([...indices.slice(750 * i, 750 * i + 750)]).toEqual(
      Array.from({ length: 750 }, (_, j) => j),
    );
  }
});
test("invalid indices and unsupported files fall back", () => {
  expect(compactPreview(fixture(4))).toBeNull();
  expect(compactPreview(new ArrayBuffer(16))).toBeNull();
});

test("interleaved overlays preserve normals and repeated components", () => {
  const bytes = fixture();
  const len = new Uint32Array(bytes)[3]!;
  const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, len)));
  const views = [],
    attrs = [],
    indices = [];
  for (let j = 0; j < 1000; j++) {
    views.push({ buffer: 0, byteStride: 24, byteLength: 72, byteOffset: 72 * j });
    attrs.push(
      { ...doc.accessors[j * 3], bufferView: j, byteOffset: 0 },
      { ...doc.accessors[j * 3 + 1], bufferView: j, byteOffset: 12 },
    );
    indices.push({ ...doc.accessors[j * 3 + 2], bufferView: 1000 });
    const face = doc.meshes[Math.floor(j / 500)].primitives[j % 500];
    face.attributes = { POSITION: 2 * j, NORMAL: 2 * j + 1 };
    face.indices = 2000 + j;
  }
  doc.meshes.push(doc.meshes[0]);
  doc.accessors = attrs.concat(indices);
  doc.bufferViews = [...views, doc.bufferViews[2]];
  const json = new TextEncoder().encode(JSON.stringify(doc)),
    padded = Math.ceil(json.length / 4) * 4;
  const buffer = new Uint8Array(bytes.byteLength - len + padded);
  buffer.fill(32, 20, 20 + padded);
  buffer.set(json, 20);
  buffer.set(new Uint8Array(bytes, 20 + len), 20 + padded);
  new Uint32Array(buffer.buffer, 0, 5).set([0x46546c67, 2, buffer.length, padded, 0x4e4f534a]);
  new Float32Array(buffer.buffer, 28 + padded, 12).set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  const result = compactPreview(buffer.buffer)!;
  const size = new Uint32Array(result)[3]!;
  const merged = JSON.parse(new TextDecoder().decode(new Uint8Array(result, 20, size)));
  expect(merged.meshes[2]).toEqual(merged.meshes[0]);
  expect([...new Float32Array(result, 28 + size, 6)]).toEqual([1, 2, 3, 7, 8, 9]);
  expect([...new Float32Array(result, 28 + size + 36000, 6)]).toEqual([4, 5, 6, 10, 11, 12]);
});
