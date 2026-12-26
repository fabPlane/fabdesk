import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function run(file: string, ...args: string[]) {
  const bytes = readFileSync(file);
  const result = Bun.spawnSync([
    process.execPath,
    "scripts/fabrication-drawing.ts",
    "--board",
    file,
    ...args,
  ]);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  const svg = result.stdout.toString();
  expect(svg.startsWith("<svg ")).toBeTrue();
  expect(svg.trimEnd().endsWith("</svg>")).toBeTrue();
  expect(svg).not.toMatch(/NaN|Infinity|undefined|<script|href=/);
  expect(svg).toContain(createHash("sha256").update(bytes).digest("hex"));
  expect(readFileSync(file)).toEqual(bytes);
  return svg;
}

function withFixture<T>(contents: string | Buffer, check: (file: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "fab-reference-"));
  try {
    const file = join(dir, "saved board.kicad_pcb");
    writeFileSync(file, contents);
    const result = check(file);
    expect(readdirSync(dir)).toEqual(["saved board.kicad_pcb"]);
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function draw(body: string, ...args: string[]) {
  return withFixture(`(kicad_pcb (version 20241229) (generator "pcbnew")\r\n${body})\r\n`, (file) =>
    run(file, ...args),
  );
}

const rect =
  '(gr_rect (start 0 0) (end 20 10) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts"))';
const layers =
  '(layers (0 "F.Cu" signal) (2 "In1.Cu" power) (4 "In2.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))';

test("saved board, closed line loops and drill evidence", () => {
  const svg = draw(`(title_block (title "A & <B>") (rev "A1"))
    ${layers}
    (setup (stackup (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "core") (thickness 0.9 locked) (material "M&X"))))
    ${rect}
    (gr_line (start 1 1) (end 3 1) (layer "Edge.Cuts"))
    (gr_line (start 1 2) (end 3 1) (layer "Edge.Cuts"))
    (gr_line (start 1 2) (end 1 1) (layer "Edge.Cuts"))
    (footprint "Test" (layer "F.Cu") (at 10 5 90)
      (pad "1" thru_hole circle (at 2 0 90) (size 2 2) (drill 1) (layers "*.Cu" "*.Mask"))
      (pad "" np_thru_hole circle (at 0 0) (size 1 1) (drill 1) (layers "*.Cu" "*.Mask"))
      (pad "" np_thru_hole oval (at 0 4 30) (size 2 1) (drill oval 2 1) (layers "*.Cu" "*.Mask")))
    (via blind (at 0 5) (size 0.6) (drill 0.3) (layers "F.Cu" "In1.Cu"))
    (via micro (at 4 4) (size 0.3) (drill 0.1) (layers "In2.Cu" "B.Cu"))`);
  for (const text of [
    "Engineering reference",
    "Not CAM",
    "A &amp; &lt;B&gt;",
    "Revision   A1",
    "20 × 10 mm",
    "F.Cu · In1.Cu · In2.Cu · B.Cu",
    "0.035 mm",
    "0.9 mm · M&amp;X",
    "5 drawn",
    "1 × PTH  Ø1",
    "1 × NPTH  Ø1",
    'cx="10" cy="3"',
    "translate(14 5) rotate(-30)",
    "NPTH  slot 2 × 1",
    "blind  Ø0.3 mm · span F.Cu → In1.Cu",
    "micro  Ø0.1 mm · span In2.Cu → B.Cu",
  ])
    expect(svg).toContain(text);
  expect(svg.match(/<line /g)).toHaveLength(3);
});

test("public boards, CLI revision, no inferred stackup", () => {
  const svg = run(
    "packages/kicad/test/fixtures/mini-two-layer.kicad_pcb",
    "--revision",
    '</text><script>&"',
  );
  expect(svg).toContain("&lt;/text&gt;&lt;script&gt;&amp;&quot;");
  expect(svg).toContain("15 × 15 mm");
  expect(svg).toContain("2 × PTH");
  expect(svg).toContain("through  Ø0.3");
  expect(svg).toContain("material   unknown");
  expect(svg).not.toMatch(/FR4|1\.6 mm/);
  const lines = run("apps/core/test/fixtures/reference-offline-board.kicad_pcb");
  expect(lines).toContain("30 × 20 mm");
  expect(lines).toContain("2 drawn");
});

test("empty, broken and unsupported contours suppress dimensions", () => {
  for (const body of [
    "",
    rect.replace("0 0", "bad 0"),
    rect.replace("0 0", "0"),
    rect.replace("0 0", '"" 0'),
    rect + '(gr_arc (start 0 0) (mid 1 1) (end 2 0) (layer "Edge.Cuts"))',
    rect + '(gr_poly (pts (xy 1 1) (arc (start 2 2)) (xy 2 1) (xy 1 3)) (layer "Edge.Cuts"))',
    rect + '(footprint "X" (fp_curve (layer "Edge.Cuts")))',
  ]) {
    const svg = draw(body);
    expect(svg).toContain("bounding box   unknown");
    expect(svg).not.toContain('id="dimensions"');
  }
  const open = draw(rect + '(gr_line (start 0 0) (end 0.000001 0) (layer "Edge.Cuts"))');
  expect(open).toContain("bounding box   unknown");
  expect(open).not.toContain('id="dimensions"');
  expect(open.match(/<line /g)).toHaveLength(1);
});

test("unsupported holes omitted, missing spans stay unknown, zero is a position", () => {
  const svg = draw(`${layers}
    (via blind (at 0 0) (drill 0.2))
    (via micro (at 1 0) (drill 0.1) (layers "F.Cu" "In3.Cu"))
    (via (drill 0.5)) (via (at bad 0) (drill 0.5)) (via (at 0 1) (drill 0))
    (footprint "X" (at 0 0)
      (pad "" thru_hole circle (at 0 0))
      (pad "" thru_hole circle (at 0) (drill 1))
      (pad "" thru_hole custom (at 1 2) (drill 1))
      (pad "" np_thru_hole oval (at 0 0) (drill oval 1 bad))
      (pad "" np_thru_hole circle (at 0 0) (drill 1 (offset 1 1))))
    (footprint "Y" (pad "" thru_hole circle (at 1 1) (drill 1)))`);
  expect(svg).toContain('cx="0" cy="0"');
  expect(svg).toContain("Incomplete drills · 9 omitted");
  expect(svg).toContain("blind  Ø0.2 mm · span unknown");
  expect(svg).toContain("micro  Ø0.1 mm · span unknown");
  expect(svg.match(/<circle /g)).toHaveLength(2);
});

test("native polygon and circular cutout, unknown rectangle modifiers", () => {
  const svg = draw(`(gr_poly (pts (xy -1 -1) (xy 9 -1) (xy 9 9) (xy -1 9)) (layer "Edge.Cuts"))
    (gr_circle (center 4 4) (end 5 4) (layer "Edge.Cuts"))`);
  expect(svg).toContain('<polygon points="-1,-1 9,-1 9,9 -1,9"');
  expect(svg).toContain('<circle cx="4" cy="4" r="1"');
  expect(svg).toContain("≈ 10 × 10 mm");
  expect(svg.match(/>≈ 10 mm<\/text>/g)).toHaveLength(2);
  expect(draw(rect.replace("(fill no)", "(corner_radius 2)"))).toContain("bounding box   unknown");
});

test("wrong file type fails without writing SVG", () => {
  const result = Bun.spawnSync([
    process.execPath,
    "scripts/fabrication-drawing.ts",
    "--board",
    "tsconfig.base.json",
  ]);
  expect(result.exitCode).toBe(1);
  expect(result.stdout.length).toBe(0);
  expect(result.stderr.length).toBeGreaterThan(0);
});

test("dimension rails follow outline extents while outlying drills fit in view", () => {
  const svg = draw(rect + '(via (at 39 5) (drill 2) (layers "F.Cu" "B.Cu"))');
  expect(svg).toContain('transform="translate(100 258.75) scale(21.25) translate(0 0)"');
  expect(svg).toContain('<rect x="0" y="0" width="20" height="10"');
  expect(svg).toContain('cx="39" cy="5" r="1"');
  expect(svg).toContain('id="dimensions"');
  expect(svg).toContain('M100 230.75 H525"');
  expect(svg).toContain('M72 258.75 V471.25"');
  expect(svg).toContain(">20 mm</text>");
  expect(svg).toContain('rotate(-90)">10 mm</text>');
  expect(svg).toContain("Topology and manufacturability unchecked");
});

test("rejects trailing content and malformed UTF-8 inside a quoted string before output", () => {
  for (const input of [
    "(kicad_pcb) trailing",
    "(kicad_pcb)\n(kicad_pcb)",
    Buffer.concat([
      Buffer.from('(kicad_pcb (title_block (title "'),
      Buffer.from([0xc3, 0x28]),
      Buffer.from('")))'),
    ]),
  ]) {
    withFixture(input, (file) => {
      const result = Bun.spawnSync([
        process.execPath,
        "scripts/fabrication-drawing.ts",
        "--board",
        file,
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.stdout.length).toBe(0);
      expect(result.stderr.length).toBeGreaterThan(0);
      expect(readFileSync(file)).toEqual(Buffer.from(input));
    });
  }
});

test("--help prints usage without requiring a board", () => {
  const result = Bun.spawnSync([process.execPath, "scripts/fabrication-drawing.ts", "--help"]);
  expect(result.exitCode).toBe(0);
  expect(result.stderr.length).toBe(0);
  expect(result.stdout.toString()).toContain(
    "Usage: bun scripts/fabrication-drawing.ts --board FILE [--revision LABEL] > drawing.svg",
  );
});

function arc(start: string, mid: string, end: string) {
  return `(gr_arc (start ${start}) (mid ${mid}) (end ${end}) (stroke (width 1)) (layer "Edge.Cuts"))`;
}
const quarter = arc("3 -4", "4 -3", "4 3");
const chord = '(gr_line (start 4 3) (end 3 -4) (layer "Edge.Cuts"))';

test("rotated quarter and major arcs select swept extrema and SVG flags in both directions", () => {
  // Radius 5 at (0,0). Only the quarter sweeps (5,0), distinct from mid.
  for (const [mid, flags, size] of [
    ["4 -3", "0 1", "2 × 7"],
    ["-5 0", "1 0", "9 × 10"],
  ] as const) {
    for (const reverse of [false, true]) {
      const [a, b] = reverse ? (["4 3", "3 -4"] as const) : (["3 -4", "4 3"] as const);
      const svg = draw(arc(a, mid, b) + chord);
      const expected = reverse ? (flags === "0 1" ? "0 0" : "1 1") : flags;
      expect(svg).toContain(
        `<path d="M${a.replace(" ", ",")} A5 5 0 ${expected} ${b.replace(" ", ",")}"/>`,
      );
      expect(svg).toContain(`bounding box   ≈ ${size} mm`);
      expect(svg).toContain("centerline excludes stroke");
      expect(svg).toContain('id="dimensions"');
    }
  }
});

test("complementary arcs close, repeated arcs and gaps remain unknown", () => {
  const full = draw(quarter + arc("4 3", "-5 0", "3 -4"));
  expect(full).toContain("≈ 10 × 10 mm");
  expect(full.match(/>≈ 10 mm</g)).toHaveLength(2);
  for (const body of [
    quarter,
    quarter + arc("4 3", "4 -3", "3 -4"),
    quarter + chord.replace("4 3", "4 3.000001"),
  ]) {
    const svg = draw(body);
    expect(svg).toContain("M3,-4 A5 5 0 0 1 4,3");
    expect(svg).toContain("bounding box   unknown");
    expect(svg).not.toContain('id="dimensions"');
  }
});

test("invalid three-point arcs are reported and omitted even beside a closed outline", () => {
  for (const bad of [
    quarter.replace("(mid 4 -3)", ""),
    quarter.replace("(mid 4 -3)", "(angle 90)"),
    quarter.replace("(mid 4 -3)", "(mid 4 -3) (mid 4 -3)"),
    arc("0 0", "1 1", "2 2"),
    arc("0 0", "1 1", "0 0"),
    arc("0 0", "0 0", "1 1"),
    arc("0 0", "1", "2 1"),
    arc("0 0", "NaN 1", "2 1"),
    arc("0 0", "1 Infinity", "2 1"),
    arc("0 0", "10 0.000001", "20 0"),
  ]) {
    const svg = draw(rect + bad);
    expect(svg).toContain("Invalid or unsupported gr_arc");
    expect(svg).toContain("bounding box   unknown");
    expect(svg).not.toMatch(/id="dimensions"|<path d="M/);
  }
});

test("unsupported curves and nested edges invalidate otherwise closed arc dimensions", () => {
  const svg = draw(
    quarter +
      chord +
      `
    (gr_curve (pts (xy 0 0) (xy 1 1) (xy 2 1) (xy 3 0)) (layer "Edge.Cuts"))
    (footprint "X" (fp_arc (start 0 1) (mid 1 0) (end 2 1) (layer "Edge.Cuts")))`,
  );
  expect(svg).toContain("Unsupported gr_curve");
  expect(svg).toContain("Unsupported nested Edge.Cuts");
  expect(svg).toContain("bounding box   unknown");
});

test("translated semicircle includes the unsampled top and closes through two lines", () => {
  const svg = draw(
    arc("899995 900000", "899997 899996", "900005 900000") +
      `
    (gr_line (start 900005 900000) (end 900000 900002) (layer "Edge.Cuts"))
    (gr_line (start 900000 900002) (end 899995 900000) (layer "Edge.Cuts"))`,
  );
  expect(svg).toContain("M899995,900000 A5 5 0 0 1 900005,900000");
  expect(svg).toContain("bounding box   ≈ 10 × 7 mm");
  expect(svg).toContain("translate(-899995 -899995)");
});
