import { compareNativeFindings } from "../src/native-diff";
import { test, expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  runMeasurement,
  readMeasurementState,
  compareMeasurement,
  nativeProof,
} from "../src/measurement";
import { targetOf } from "../src/review/impedance";
import { boardPageHtml } from "../src/review/page";
const empty = () => ({ violations: [], unconnected_items: [], schematic_parity: [] });
const finding = (description: string) => ({
  type: "footprint_symbol_field_mismatch",
  severity: "error",
  description,
  items: [{ uuid: "C1", pos: { x: 1, y: 2 } }],
});
async function fixture(fn: (dir: string) => Promise<void>) {
  const d = await mkdtemp(join(tmpdir(), "measurement-fix-"));
  try {
    await mkdir(join(d, "sub"));
    await writeFile(join(d, "sub/board.kicad_pcb"), "(kicad_pcb)");
    await fn(d);
  } finally {
    await rm(d, { recursive: true, force: true });
  }
}
test("B1 nested PCB and adjacent rules invalidate evidence, including mid-run edits", () =>
  fixture(async (d) => {
    const pcb = "sub/board.kicad_pcb";
    await runMeasurement(d, { pcb, drc: async () => empty() });
    await writeFile(join(d, pcb), "(kicad_pcb)\n");
    expect((await readMeasurementState(d, pcb)).pass).toBe(false);
    await runMeasurement(d, { pcb, drc: async () => empty() });
    await writeFile(join(d, "sub/board.kicad_dru"), "rule");
    expect((await readMeasurementState(d, pcb)).state).toBe("stale");
    const m = await runMeasurement(d, {
      pcb,
      drc: async () => {
        await writeFile(join(d, "sub/board.kicad_pro"), "{}");
        return empty();
      },
    });
    expect(m.changedDuringRun).toBe(true);
  }));
test("B2 history cache cannot borrow another PCB or old project context", () =>
  fixture(async (d) => {
    const text = "(kicad_pcb)";
    await writeFile(join(d, "other.kicad_pcb"), text);
    await runMeasurement(d, {
      pcb: "other.kicad_pcb",
      drc: async () => ({ ...empty(), violations: [finding("OTHER")] }),
    });
    await mkdir(join(d, ".fabdesk/board-history"), { recursive: true });
    await writeFile(
      join(d, ".fabdesk/board-history/a.json"),
      JSON.stringify({
        path: "sub/board.kicad_pcb",
        date: "now",
        sha256: createHash("sha256").update(text).digest("hex"),
        kicadPcb: text,
      }),
    );
    const m = await runMeasurement(d, { pcb: "sub/board.kicad_pcb", drc: async () => empty() });
    expect(m.before.violations).toEqual([]);
    await writeFile(join(d, "sub/board.kicad_pro"), "{}");
    const n = await runMeasurement(d, {
      pcb: "sub/board.kicad_pcb",
      drc: async () => ({ ...empty(), violations: [finding("CURRENT")] }),
    });
    expect(n.before.violations).toEqual([finding("CURRENT")]);
  }));
test("B3 replacement parity message is new and blocks verification", () =>
  fixture(async (d) => {
    const a = { ...empty(), schematic_parity: [finding("Missing LCSC")] },
      b = { ...empty(), schematic_parity: [finding("Missing Manufacturer")] };
    expect(compareMeasurement(a, b).parity.added).toHaveLength(1);
    expect(compareMeasurement(a, b).parity.gone).toHaveLength(1);
    await runMeasurement(d, { pcb: "sub/board.kicad_pcb", drc: async () => a });
    await runMeasurement(d, { pcb: "sub/board.kicad_pcb", drc: async () => b });
    expect((await readMeasurementState(d, "sub/board.kicad_pcb")).pass).toBe(false);
  }));
test("B4 incomplete categories never establish native proof or verification", () =>
  fixture(async (d) => {
    for (const raw of [{}, { violations: [] }, { violations: [], unconnected_items: [] }]) {
      expect(nativeProof(raw, raw).pass).toBe(false);
      await expect(
        runMeasurement(d, { pcb: "sub/board.kicad_pcb", drc: async () => raw }),
      ).rejects.toThrow(/evidence|report/);
    }
    expect(nativeProof(empty(), empty()).pass).toBe(true);
  }));
test("B5 names and profiles cannot supply impedance targets", () => {
  expect(
    targetOf("PAIR_USB90", {}, { usb: { match: "USB", zdiff: 90, tol_pct: 10 } } as never)[0],
  ).toBeNull();
});
test("B6 page does not render acceptance verdicts or prefer score opens", () => {
  const html = boardPageHtml([
    {
      label: "legacy",
      path: "x",
      vb: [0, 0, 1, 1],
      layers: [],
      r3: {},
      opens: [],
      viol: [],
      score: { open: 99, summary: { A1_connectivity: false } },
      notes: [],
    },
  ] as never);
  expect(html).not.toContain("'A1_connectivity'");
  expect(html).not.toContain("b.score.open");
  expect(html).toContain("unavailable");
});

test("B5 generated pair requirements cannot gate a measured native pair; explicit target retains source", () =>
  fixture(async (d) => {
    const { checkImpedance } = await import("../src/review/checks");
    const { parseBoard } = await import("../src/board");
    const pcb = `(kicad_pcb (layers (0 "F.Cu" signal) (2 "B.Cu" signal))
 (setup (stackup (layer "F.Cu" (type "copper") (thickness 0.035))
(layer "dielectric 1" (type "core") (thickness 0.2) (epsilon_r 4.5))
(layer "B.Cu" (type "copper") (thickness 0.035))))
 (zone (layer "B.Cu") (net_name "GND"))
 (footprint "X" (layer "F.Cu") (at 0 0) (property "Reference" "J5")
 (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "USB_DP"))
 (pad "2" smd rect (at 0 0.4) (size 1 1) (layers "F.Cu") (net "USB_DN")))
 (segment (start 0 0) (end 20 0) (width 0.2) (layer "F.Cu") (net "USB_DP"))
 (segment (start 0 0.4) (end 20 0.4) (width 0.2) (layer "F.Cu") (net "USB_DN")))`;
    await writeFile(join(d, "sub/board.kicad_pcb"), pcb);
    const ctx = {
      project: { dir: d, pcb: join(d, "sub/board.kicad_pcb"), cfg: {} },
      pcbText: pcb,
      board: parseBoard(pcb),
      acceptance: {
        net_classes: {
          classes: {
            PAIR_USB90: {
              target: "90 ohm",
              pairs: [["USB_DP", "USB_DN"]],
              diff_pair_width: 0.01,
              diff_pair_gap: 0.01,
            },
          },
        },
      },
    } as any;
    const r = await checkImpedance(ctx);
    expect(r.findings.some((f) => f.claim.includes("no impedance target set"))).toBe(true);
    expect(r.findings.every((f) => f.severity === "note")).toBe(true);
    ctx.project.cfg = {
      impedance: { targets: { "USB_DP/USB_DN": { ohm: 5, source: "owner datasheet" } } },
    };
    const explicit = await checkImpedance(ctx);
    expect(
      explicit.findings.some(
        (f) =>
          f.severity === "question" && f.evidence.some((e) => e.source.includes("owner datasheet")),
      ),
    ).toBe(true);
  }));

test("a finding of a type KiCad did not report before is new, even with weak item identity", () => {
  const weak = { type: "unconnected_items", severity: "error", items: [{ description: "Pad 1 [GND]" }, { description: "Pad 2 [GND]" }] };
  const other = { type: "clearance", severity: "error", items: [{ description: "Track [X]", pos: { x: 1, y: 1 } }] };
  expect(compareNativeFindings([], [weak] as never)).toEqual({ added: [weak], uncertain: [] } as never);
  expect(compareNativeFindings([other] as never, [weak] as never).added).toHaveLength(1);
  // a weak finding of a type that was reported before still cannot be told apart
  expect(compareNativeFindings([weak] as never, [{ ...weak, items: [{ description: "Pad 1 [VIN]" }] }] as never).uncertain).toHaveLength(1);
});
