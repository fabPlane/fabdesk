import { join } from "node:path";
import assert from "node:assert/strict";
import { findKicadCli } from "../../packages/kicad/src/cli";
import { prepareBoardModels } from "../../packages/kicad/src/prepare-models";
const root = process.argv[2]!;
const cli = await findKicadCli();
if (!cli) throw Error("KiCad CLI required");
let text = "";
for (let i = 0; i < 100; i += 10) {
  const s = (await Bun.file(join(root, "board" + i, "board.kicad_pcb")).text()).trim();
  const first = s.indexOf("(footprint ");
  assert(first > 0);
  if (!i) text = s.slice(0, first).replace("(end 250 100)", "(end 250 1000)");
  text += s
    .slice(first, -1)
    .replaceAll(
      /\(layer "F.Cu"\)\(at (\d+) (\d+)\)\(property "Reference"/g,
      (_, x, y) => '(layer "F.Cu")(at ' + x + " " + (+y + 10 * i) + ')(property "Reference"',
    );
}
const board = join(root, "timing.kicad_pcb");
assert.equal(text.match(/\(footprint /g)?.length, 100);
await Bun.write(board, text + ")");
let network = 0;
const quick = performance.now();
const first = await prepareBoardModels(cli, {
  board,
  preview: true,
  localOnly: true,
  deferAlignment: true,
  fetch: async () => {
    network++;
    throw Error("Unexpected network");
  },
});
console.log(
  "initial preparation",
  Math.round(performance.now() - quick),
  "ms",
  first.pendingModels,
  "pending",
);
assert(first.pendingModels > 0);
const records = [];
for (let pass = 0; pass < 4; pass++) {
  const start = performance.now();
  const result = await prepareBoardModels(cli, {
    board,
    preview: true,
    localOnly: true,
    deferAlignment: pass > 0,
    fetch: async () => {
      network++;
      throw Error("Unexpected network");
    },
  });
  const duration = Math.round(performance.now() - start);
  const bodies = [...(result.partModels?.values() ?? [])]
    .map(({ ref, path, placement, tiltX, kind }) => [ref, path, placement, tiltX ?? 0, kind])
    .sort();
  if (pass) assert.deepEqual(bodies, records[0]!.bodies);
  assert(bodies.length > 0);
  records.push({ duration, bodies });
  console.log(pass ? "warm" : "first", duration, "ms", bodies.length, "STEP bodies");
}
assert.equal(network, 0);
console.log(
  "Median warm preparation",
  records
    .slice(1)
    .map((r) => r.duration)
    .sort((a, b) => a - b)[1],
  "ms",
);
