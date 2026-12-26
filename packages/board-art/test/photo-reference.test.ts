import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { encodePng } from "../src/png";

const data = new Uint8Array(64 * 48 * 4).fill(255);
for (const [x, y] of [
  [4, 4],
  [44, 4],
  [4, 24],
] as const)
  data[(64 * y + x) * 4] = 0;
const png = encodePng({ width: 64, height: 48, data });
const first = { imagePx: [4, 4], boardMm: [18, 32] };
const second = { imagePx: [44, 4], boardMm: [18, 52] };
const third = { imagePx: [4, 24], boardMm: [8, 32] };
const spec = { side: "front", mirrorX: false, toleranceMm: 0.1, landmarks: [first, second] };
const cli = join(import.meta.dir, "../src/photo-reference-cli.ts");

function run(input: unknown, photo = png, status = 0, omit?: "photo" | "spec" | "args") {
  const dir = mkdtempSync(join(tmpdir(), "photo-reference-"));
  try {
    const json = typeof input === "string" ? input : JSON.stringify(input);
    if (omit !== "photo") writeFileSync(join(dir, "photo.png"), photo);
    if (omit !== "spec") writeFileSync(join(dir, "spec.json"), json);
    const before = readdirSync(dir);
    const args = omit === "args" ? [] : ["photo.png", "spec.json"];
    const result = Bun.spawnSync([process.execPath, cli, ...args], { cwd: dir });
    expect(result.stderr.toString()).toBe("");
    const report = JSON.parse(result.stdout.toString());
    expect(result.exitCode).toBe(status);
    if (status) expect(report.error).toBeString();
    expect(readdirSync(dir)).toEqual(before);
    if (omit !== "photo") expect(readFileSync(join(dir, "photo.png")).equals(photo)).toBe(true);
    if (omit !== "spec") expect(readFileSync(join(dir, "spec.json"), "utf8")).toBe(json);
    return report;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("CLI binds exact PNG and maps a rotated, translated two-point reference both ways", () => {
  const report = run({ ...spec, imageQueries: [[10, 12]], boardQueries: [[14, 35]] });
  expect(report.source).toEqual({
    width: 64,
    height: 48,
    sha256: createHash("sha256").update(png).digest("hex"),
    pixelsDecoded: false,
  });
  expect(report.transform).toEqual({ mmPerPixel: 0.5, rotationDeg: 90, translationMm: [20, 30] });
  expect(report.imageToBoard).toEqual([{ imagePx: [10, 12], boardMm: [14, 35] }]);
  expect(report.boardToImage).toEqual(report.imageToBoard);
  expect(report.warnings.join(" ")).toContain("no independent check");
});

test("explicit back mirror with off-axis check and round trip", () => {
  const back = { ...spec, side: "back", mirrorX: true, landmarks: [first, { ...second, boardMm: [18, 12] }, third] };
  const report = run({ ...back, imageQueries: [[16, 16]] });
  const [u, v] = report.imageToBoard[0].boardMm;
  expect(u).toBeCloseTo(12, 10);
  expect(v).toBeCloseTo(26, 10);
  const [x, y] = run({ ...back, boardQueries: [[u, v]] }).boardToImage[0].imagePx;
  expect(x).toBeCloseTo(16, 10);
  expect(y).toBeCloseTo(16, 10);
  expect(run({ ...back, mirrorX: false }, png, 1).error).toContain("residual");
});

test("least squares uses every measurement and gates on maximum residual", () => {
  const noisy = { ...spec, landmarks: [first, second, { ...third, boardMm: [8.1, 32] }] };
  const { fit } = run(noisy);
  expect(fit.residualsMm).toHaveLength(3);
  expect(Math.min(...fit.residualsMm)).toBeGreaterThan(0);
  expect(fit.maxMm).toBeGreaterThan(fit.rmsMm);
  expect(run({ ...noisy, toleranceMm: (fit.maxMm + fit.rmsMm) / 2 }, png, 1).error).toContain("residual");
});

test("rejects ambiguous inputs, tiny or repeated baselines and invalid queries", () => {
  for (const patch of [
    { side: undefined },
    { side: "auto" },
    { mirrorX: undefined },
    { mirrorX: "false" },
    { toleranceMm: 0 },
    { toleranceMm: undefined },
    { landmarks: [first] },
    { landmarks: [first, second, first] },
    ...[
      { imagePx: [4.1, 4] },
      { boardMm: [18, 32] },
      { boardMm: [18.001, 32] },
      { imagePx: [64, 4] },
      { imagePx: ["4", 4] },
    ].map((change) => ({ landmarks: [first, { ...second, ...change }] })),
    { imageQueries: [[-1, 0]] },
    { imageQueries: [[0, 48]] },
    { boardQueries: [[200, 200]] },
    { imageQueries: Array(1025).fill([0, 0]) },
    { landmarks: Array(129).fill(first) },
  ])
    run({ ...spec, ...patch }, png, 1);
  run(JSON.stringify(spec).replace("32", "1e999"), png, 1);
});

test("missing, malformed, excessive or corrupt files", () => {
  for (const omit of ["args", "spec", "photo"] as const) run(spec, png, 1, omit);
  for (const bad of ["", "{", "null", " ".repeat(65537)]) run(bad, png, 1);
  const corrupt = png.slice();
  corrupt[20] = 1;
  const huge = Buffer.from(png);
  huge.writeUInt32BE(65536, 16);
  huge.writeUInt32BE(crc32(huge.subarray(12, 29)), 29);
  for (const bad of [png.slice(8), png.slice(0, -1), corrupt, huge, Buffer.concat([png, png])]) run(spec, bad, 1);
});
