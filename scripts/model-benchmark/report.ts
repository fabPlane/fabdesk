import { measureGlb } from "../../packages/kicad/src/mechanical";
import assert from "node:assert/strict";
import { join } from "node:path";
import parts from "./parts.json";
import names from "./library.json";

const root = process.argv[2];
assert(root, "Supply the benchmark scratch directory");
type Row = { code: string; status: string; pads: number; vertices: number };
type LibraryRow = { name: string; control: boolean; status: string };
const stock: LibraryRow[] = await Bun.file(join(root, "stock.json")).json();
const live: Row[] = await Bun.file(join(root, "report.json")).json();
const replay: Row[] = await Bun.file(join(root, "offline.json")).json();

assert.equal(new Set(names).size, 100);
assert.equal(new Set(parts.map((p) => p.code)).size, 100);
assert.equal(parts.length, 100);
assert.equal(names.length, 100);
assert.deepEqual(
  stock.map((r) => r.name),
  names,
);
for (const sample of [live, replay]) {
  assert.deepEqual(
    sample.map((r) => r.code),
    parts.map((p) => p.code),
  );
  for (const row of sample) {
    assert(["cad", "illustration", "generated", "review", "missing"].includes(row.status));
    if (["cad", "illustration", "generated"].includes(row.status)) assert(row.vertices > 0);
  }
}
const lines = ["sample,identifier,control_rendered,pads,status,offline_status"];
for (const row of stock) {
  assert(["verified", "generated", "review", "missing"].includes(row.status));
  lines.push(
    ["library", JSON.stringify(row.name), row.control, "", row.status, row.status].join(","),
  );
}
for (const [i, row] of live.entries()) {
  lines.push(["supplier", row.code, "", row.pads, row.status, replay[i]!.status].join(","));
}
await Bun.write(join(root, "results.csv"), lines.join("\n") + "\n");
for (const sample of [stock, live, replay]) {
  const counts: Record<string, number> = {};
  for (const { status } of sample) counts[status] = (counts[status] ?? 0) + 1;
  console.log(counts);
}
assert(
  !stock.some((r) => r.control && r.status !== "verified"),
  "A renderable library control did not match",
);
assert.deepEqual(replay, live, "Offline recovery differs from live export");

for (let i = 0; i < 100; i += 10) {
  async function geometry(file: string) {
    const bytes = await Bun.file(join(root!, "board" + i, file)).bytes();
    return measureGlb(bytes)
      .roots.filter((n) => /^(Approximate )?X\d+$/.test(n.name) && n.vertices)
      .map(({ name, bounds, vertices }) => ({ name, bounds, vertices }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  const before = await geometry("assembled.glb");
  assert.equal(before.length, live.slice(i, i + 10).filter((r) => r.status !== "missing").length);
  const after = await geometry("replay.glb");
  assert.equal(after.length, before.length);
  for (const [j, body] of before.entries()) {
    const copy = after[j]!;
    assert.equal(copy.name, body.name);
    assert.equal(copy.vertices, body.vertices);
    assert(body.bounds && copy.bounds);
    // Allow only floating-point roundoff in transformed millimetre coordinates.
    for (const axis of ["minX", "minY", "minZ", "maxX", "maxY", "maxZ"] as const) {
      assert(
        Math.abs(body.bounds[axis] - copy.bounds[axis]) <= 1e-10,
        body.name + " changed " + axis,
      );
    }
  }
}
console.log("All ten batches agree on mesh counts and bounds");
