/** Manual public QA regression for the empty --layers pair-stage failure. */
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layout } from "../src/index";



import { onboard, readRequirements } from "./native-fixture";
import { identifyEditPairs } from "../src/edit/pairs";
if (!process.env.KICAD_QA_DIR || !process.env.FABDESK_KRT_DIR)
  throw new Error("Set KICAD_QA_DIR and FABDESK_KRT_DIR for this manual public-board probe");
const source = join(process.env.KICAD_QA_DIR, "diff_pair_uncoupled_tuning_drc.kicad_pcb");
const dir = await mkdtemp(join(tmpdir(), "keep-pair-layers-"));
let text = await readFile(source, "utf8");
const names = new Map(
  [...text.matchAll(/\(net (\d+) ("(?:[^"\\]|\\.)*")\)/g)].map((m) => [m[1], m[2]]),
);
text = text.replace(
  /\(net (\d+)(?: ("(?:[^"\\]|\\.)*"))?\)/g,
  (_m, id, name) => `(net ${name ?? names.get(id) ?? '""'})`,
);
await writeFile(join(dir, "board.kicad_pcb"), text);
await onboard(dir, { name: "public QA edit pair layer probe", pcb: "board.kicad_pcb" });
const req = (await readRequirements(dir))!;
// Identify without a declared pair class, just like the overnight synthesized edit_pair_N.
const pairs = identifyEditPairs(text);
if (!pairs.some((p) => p.w > 0 && p.gap > 0))
  throw new Error("Public QA fixture has no measurable pair");
await mkdir(join(dir, "before"));
await writeFile(join(dir, "before", "board.kicad_pcb"), text);
// Exercise migration of an old ledger, as well as current identification.
const legacy = pairs.map(({ layers: _layers, ...p }) => p);
await writeFile(
  join(dir, "edit.json"),
  JSON.stringify({
    plan: { id: "pair-layers" },
    scope: { nets: pairs.flatMap((p) => [p.p, p.n]), pairs: legacy },
  }),
);
const host: layout.LayoutHost = {
  tools: { krt: process.env.FABDESK_KRT_DIR, tracemaker: null, kicadCli: "kicad-cli" },
  spawn: layout.nodeRun,
  courtyardDrc: async () => [],
  scoreDrc: async () => ({ violations: [], unconnected: 0, parity: 0 }),
  memAvailableGiB: async () => 20,
  diskFreeGiB: async () => 100,
};
const plan: layout.KrtPlan = {
  common: ["--escalation", "off", "--no-fix-drc-settings"],
  merge: "replace",
  stages: [
    {
      name: "pairs",
      tool: "route_diff",
      each_pair_class: true,
      args: [
        "--force-reroute",
      "--nets",
        "@pairs={class}",
        "--layers",
        "@pair-layers",
        "--layer-costs",
        "@pair-costs=20",
        "--track-width",
        "@pair-width",
        "--diff-pair-gap",
        "@pair-gap",
        "--grid-step",
        "0.1",
      ],
    },
  ],
};
const record = await layout.routeKrt(host, {
  placed: dir,
  out: join(dir, "out"),
  stem: "board",
  req,
  plan,
  score: false,
  budgetMs: 90000,
});
console.log(
  JSON.stringify(
    { source, dir, pairs: pairs.map((p) => ({ p: p.p, n: p.n, layers: p.layers })), record },
    null,
    2,
  ),
);
if (record.error || record.stages.some((s) => s.exit !== 0))
  throw new Error("Public QA pair stage failed; inspect its retained log");
