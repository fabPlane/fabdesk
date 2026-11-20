import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layout, parseBoard } from "../src/index";



import { onboard, readRequirements } from "./native-fixture";
import { topLevelSpans, removeSpans } from "../src/sexpr";
import { recordRepairWidths, widthViolations } from "../src/edit/repair-width";
const dir = await mkdtemp(join(tmpdir(), "keep-real-"));
// Manual integration probe: KICAD_QA_DIR=/path/to/kicad/qa/data/pcbnew FABDESK_KRT_DIR=/path/to/krt bun packages/board-workflow/test/manual-keep-record-krt.ts
if (!process.env.KICAD_QA_DIR || !process.env.FABDESK_KRT_DIR)
  throw new Error("Set KICAD_QA_DIR and FABDESK_KRT_DIR for this manual public-board probe");
const source = join(process.env.KICAD_QA_DIR, "issue22318", "issue22318.kicad_pcb");
let text = await readFile(source, "utf8");
const names = new Map(
  [...text.matchAll(/\(net (\d+) ("(?:[^"\\]|\\.)*")\)/g)].map((m) => [m[1], m[2]]),
);
text = text.replace(
  /\(net (\d+)(?: ("(?:[^"\\]|\\.)*"))?\)/g,
  (_m, id, name) => `(net ${name ?? names.get(id) ?? '""'})`,
);
// The QA fixture intentionally places test circuits outside its outline; enclose them for routing.
const edges = ["gr_line", "gr_arc", "gr_rect", "gr_poly", "gr_circle"]
  .flatMap((kind) => topLevelSpans(text, kind))
  .filter((span) => text.slice(span.start, span.end).includes('"Edge.Cuts"'));
text = removeSpans(text, edges);
text = text.replace(
  /\)\s*$/,
  '(gr_rect (start 40 80) (end 120 120) (stroke (width 0.05) (type default)) (fill none) (layer "Edge.Cuts") (uuid "22345678-1234-1234-1234-123456789012")))',
);
// A fixed ground barrier crosses the straight connection between the public board's power terminals.
text = text.replace(
  /\)\s*$/,
  '(segment (start 90 101) (end 90 107) (width 2) (layer "F.Cu") (net "GND") (uuid "12345678-1234-1234-1234-123456789012")))',
);
await writeFile(join(dir, "board.kicad_pcb"), text);
await onboard(dir, { name: "public QA keep probe", pcb: "board.kicad_pcb" });
const req = (await readRequirements(dir))!;
// Seed a connected pre-edit power route around the barrier, then cut its copper.
const path = [
  [60.245, 103.76],
  [60.445, 103.76],
  [60.445, 109],
  [104.5375, 109],
  [104.5375, 104],
];
let seed = "";
for (let i = 1; i < path.length; i++)
  seed += `(segment (start ${path[i - 1]!.join(" ")}) (end ${path[i]!.join(" ")}) (width ${i === 1 ? 0.3 : 0.5}) (layer "F.Cu") (net "+24V"))`;
for (const x of [67.855, 75.465])
  seed += `(segment (start ${x} 103.76) (end ${x} 109) (width .5) (layer "F.Cu") (net "+24V"))`;
const before = text.replace(/\)\s*$/, seed + ")");
await writeFile(join(dir, "before-cut.kicad_pcb"), before);
const widths = recordRepairWidths(before, text, ["+24V"], 0.9);
console.log(JSON.stringify({ recordedWidths: widths }));
await writeFile(
  join(dir, "edit.json"),
  JSON.stringify({
    plan: { id: "qa" },
    scope: { version: 1, nets: ["+24V"], repair_widths: widths, neck_allowance_mm: 0.9 },
  }),
);
const host: layout.LayoutHost = {
  tools: { krt: process.env.FABDESK_KRT_DIR!, tracemaker: null, kicadCli: "kicad-cli" },
  spawn: layout.nodeRun,
  courtyardDrc: async () => [],
  scoreDrc: async () => ({ violations: [], unconnected: 0, parity: 0 }),
  memAvailableGiB: async () => 20,
  diskFreeGiB: async () => 100,
};
console.log(JSON.stringify({ dir, source }));
const rec = await layout.routeKrt(host, {
  placed: dir,
  out: join(dir, "out"),
  stem: "board",
  req,
  score: false,
  budgetMs: 90000,
  plan: {
    merge: "replace",
    common: ["--escalation", "off", "--no-fix-drc-settings"],
    stages: [
      {
        name: "power-cut",
        tool: "route",
        args: ["--nets", "+24V", "--layers", "F.Cu", "--grid-step", "0.1", "--keep-input-copper"],
      },
    ],
  },
});
const after = await readFile(join(dir, "out", "routed-native-names.kicad_pcb"), "utf8");
const segs = parseBoard(after).segments.filter((s) => s.net === "+24V");
console.log(
  JSON.stringify(
    {
      rec,
      segments: segs.length,
      widths: [...new Set(segs.map((s) => s.w))],
      widthViolations: widthViolations(before, after, widths, 0.9),
      choices:
        'If the floor blocks a route: board_edit mode proof draw {tracks:[{net,layer,points,width}]}, or allow_narrower {nets:["+24V"],reason:"..."} with the original plan and candidate.',
    },
    null,
    2,
  ),
);

const bad = widthViolations(before, after, widths, 0.9);
if (rec.error || !segs.length || bad.length || segs.some((s) => s.w < 0.3))
  throw new Error(
    "KRT power-cut probe failed: " +
      JSON.stringify({ error: rec.error, segments: segs.length, bad }),
  );
