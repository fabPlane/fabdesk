import { afterAll, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastmile as L, readOperationInputs } from "../src";
const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
const board = (detour = false) => `(kicad_pcb (layers (0 "F.Cu" signal) (2 "B.Cu" signal))
${[0, 10].map((x, i) => `(footprint "x" (layer "F.Cu") (at ${x} 0) (property "Reference" "J${i}") ${["USB_DP", "USB_DN"].map((n, y) => `(pad "${y + 1}" smd circle (at 0 ${y * 2}) (size 0.2 0.2) (layers "F.Cu") (net "${n}"))`).join("")})`).join("")}
${(detour
  ? [
      [0, 0, 0, -3],
      [0, -3, 10, -3],
      [10, -3, 10, 0],
    ]
  : [[0, 0, 10, 0]]
)
  .map(
    ([x, y, a, b]) =>
      `(segment (start ${x} ${y}) (end ${a} ${b}) (width 0.2) (layer "F.Cu") (net "USB_DP"))`,
  )
  .join("")}
(segment (start 0 2) (end 10 2) (width 0.2) (layer "F.Cu") (net "USB_DN")))`;
test("candidate, validate, status and accept expose total track and comparable pad-to-pad facts without changing choice", async () => {
  const d = await mkdtemp(join(tmpdir(), "route-pair-facts-"));
  dirs.push(d);
  const src = join(d, "project");
  await mkdir(src);
  await writeFile(join(src, "b.kicad_pcb"), board());
  await writeFile(
    join(src, "b.kicad_pro"),
    JSON.stringify({
      net_settings: { classes: [{ name: "Default", diff_pair_width: 0.2, diff_pair_gap: 0.2 }] },
    }),
  );
  const req = await readOperationInputs(src, "b.kicad_pcb");
  const scorer = L.createScorer(req, async () => ({ violations: [], unconnected: [], parity: 0 }));
  let detour = true;
  const { bench } = await L.Bench.create(join(d, "ws"), src, "b.kicad_pcb", {
    scorer,
    engine: {
      async run(_s, i) {
        await L.copyBoardFolder(i.cur, i.out);
        await writeFile(join(i.out, i.pcb), board(detour));
        return { dir: i.out };
      },
    },
  });
  const r = await bench.try(["fill:tracemaker"], { noScoped: true, noAvoid: true });
  expect(r.lines.join("\n")).toContain("Pair USB_DP / USB_DN length difference 0 → 6 mm");
  expect(r.candidates[0]).toMatchObject({
    pair_lengths: [{ before: [10, 10], after: [16, 10], difference: [0, 6] }],
  });
  expect(r.accepted).toBeNull(); // equal native score, irrespective of the pair facts
  await bench.acceptDir(r.candidates[0]!.dir!);
  expect((await bench.validate()).figures).toMatchObject({
    pairs: {
      "USB_DP / USB_DN": { p_mm: 16, n_mm: 10, difference_mm: 6, limit_source: "none set" },
    },
  });
  expect(bench.statusLines(await bench.pairChanges()).join("\n")).toContain(
    "Pair USB_DP / USB_DN length difference 0 → 6 mm",
  );
  expect((await bench.acceptDir(r.candidates[0]!.dir!)).lines.join("\n")).toContain(
    "Pair USB_DP / USB_DN length difference 0 → 6 mm",
  );
  // Each try compares with the accepted board; status keeps the immutable project baseline.
  detour = false;
  const next = await bench.try(["fill:freerouting"], { noScoped: true, noAvoid: true });
  expect(next.lines.join("\n")).toContain("Pair USB_DP / USB_DN length difference 6 → 0 mm");
  await writeFile(join(src, "b.kicad_pcb"), board(true));
  expect(bench.statusLines().join("\n")).toContain(
    "Pair USB_DP / USB_DN length difference 0 → 6 mm",
  );
});

test("limits distinguish project rules, target_mm and no limit; disconnected paths stay unknown", async () => {
  const d = await mkdtemp(join(tmpdir(), "route-pair-limit-"));
  dirs.push(d);
  await writeFile(join(d, "b.kicad_pcb"), board(true));
  await writeFile(
    join(d, "b.kicad_pro"),
    JSON.stringify({
      net_settings: { classes: [{ name: "Default", diff_pair_width: 0.2, diff_pair_gap: 0.2 }] },
    }),
  );
  await writeFile(
    join(d, "b.kicad_dru"),
    '(version 1) (rule "pair skew" (constraint skew (max 2mm)))',
  );
  const native = await L.projectPairFigures(d, "b.kicad_pcb", board(true));
  expect(native["USB_DP / USB_DN"]).toMatchObject({
    difference_mm: 6,
    limit_mm: 2,
    limit_source: "project rule",
  });
  const explicit = await L.projectPairFigures(d, "b.kicad_pcb", board(true), { target_mm: 7 });
  expect(explicit["USB_DP / USB_DN"]).toMatchObject({ limit_mm: 7, limit_source: "target_mm" });
  const disconnected = L.pairLengthFigures(board().replace("(end 10 0)", "(end 5 0)"), [
    { p: "USB_DP", n: "USB_DN" },
  ]);
  expect(disconnected["USB_DP / USB_DN"]!.difference_mm).toBe(5);
  expect(disconnected["USB_DP / USB_DN"]!.pad_to_pad.difference_mm).toBeNull();
});

test("flow-through ESD branches cannot replace total routed length with a terminal span", async () => {
  const extra = [0, 1]
    .map(
      (i) => `(footprint "ESD" (layer "F.Cu") (at 4 ${i * 2}) (property "Reference" "U${i}")
    (pad "1" smd circle (at 0 0) (size 0.2 0.2) (layers "F.Cu") (net "${i ? "USB_DN" : "USB_DP"}"))
    (pad "2" smd circle (at 0 ${i ? 5 : -2}) (size 0.2 0.2) (layers "F.Cu") (net "${i ? "USB_DN" : "USB_DP"}")))
    (segment (start 4 ${i * 2}) (end 4 ${i ? 7 : -2}) (width 0.2) (layer "F.Cu") (net "${i ? "USB_DN" : "USB_DP"}"))`,
    )
    .join("");
  const branched = board().slice(0, -1) + extra + ")";
  const pairs = [{ p: "USB_DP", n: "USB_DN" }];
  const b = L.pairLengthFigures(board(), pairs),
    a = L.pairLengthFigures(branched, pairs);
  expect(a["USB_DP / USB_DN"]).toMatchObject({
    p_mm: 12,
    n_mm: 15,
    difference_mm: 3,
    pad_to_pad: { difference_mm: null },
  });
  const lines = L.pairLengthLines(L.pairLengthChanges(board(), branched, b, a)).join("\n");
  expect(lines).toContain("total track length (KiCad skew basis");
  expect(lines).toContain("length difference 0 → 3 mm");
  expect(lines).toContain("pad-to-pad not comparable: branches");
  expect(lines).toMatch(/U[01]\.2/);
  const simple = L.pairLengthLines(
    L.pairLengthChanges(board(), board(true), b, L.pairLengthFigures(board(true), pairs)),
  ).join("\n");
  expect(simple).toContain("pad-to-pad length difference 0 → 6 mm");
  const dir = await mkdtemp(join(tmpdir(), "r8-branch-limit-"));
  dirs.push(dir);
  await writeFile(join(dir, "b.kicad_pcb"), branched);
  await writeFile(
    join(dir, "b.kicad_pro"),
    JSON.stringify({
      net_settings: { classes: [{ name: "Default", diff_pair_width: 0.2, diff_pair_gap: 0.2 }] },
    }),
  );
  await writeFile(
    join(dir, "b.kicad_dru"),
    '(version 1) (rule "skew" (constraint skew (max 2mm)))',
  );
  const scorer = L.createScorer(await readOperationInputs(dir, "b.kicad_pcb"), async () => ({
    violations: [],
    unconnected: [],
    parity: 0,
  }));
  expect((await scorer.score(dir, "b.kicad_pcb", { parity: false })).pairsOverSkewLimit).toBe(1);
});
