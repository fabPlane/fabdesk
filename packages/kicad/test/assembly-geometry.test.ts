import { expect, test } from "bun:test";
import { amp, batches, referenceDriver, speaker, teensy } from "../src/assembly-geometry";
import { switchModels } from "../src/switch-geometry";

const models = new Map([
  ...switchModels,
  ["Teensy 4.1", teensy],
  ["MAX98357A", amp],
  ["Reference driver", referenceDriver],
  ["Small speaker", () => speaker(10)],
  ["Large speaker", () => speaker(150)],
] as const);

for (const [name, build] of models) {
  test(name + " has finite vertices, normals and valid GLB triangle indices", () => {
    const parts = batches(build());
    expect(parts.length).toBeGreaterThan(0);
    for (const { geometry: g } of parts) {
      expect(g.positions.length).toBeGreaterThan(0);
      expect(g.positions.length % 3).toBe(0);
      expect(g.normals.length).toBe(g.positions.length);
      expect(g.positions.every(Number.isFinite)).toBe(true);
      expect(g.normals.every(Number.isFinite)).toBe(true);
      expect(g.indices.length).toBeGreaterThan(0);
      expect(g.indices.length % 3).toBe(0);
      expect(g.indices.every(i => Number.isInteger(i) && i >= 0 && i < 65536 && 3 * i < g.positions.length)).toBe(true);
    }
  });
}
