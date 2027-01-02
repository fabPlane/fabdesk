/** Routes a board with fab_router, then times its own single-layer path search re-routing every connection, and
 *  writes the same queries to a binary file for the two ports. Measurement only.
 *  bun dump.ts <fab_router checkout> <board.dsn> <out.bin> [route seconds] [repetitions]
 *  Left out of all three versions: board edge, keepouts, hole clearance, vias. */
import { resolve } from "node:path";
const [root, board, out, secs = "20", repsArg = "5"] = process.argv.slice(2);
const src = (p: string) => import(resolve(root!, "src", p));
const api = await src("api.ts"), { buildLattice } = await src("lattice/index.ts"), { resolveProfile } = await src("route/profile.ts");
const { createQuilt } = await src("route/quilt.ts"), { aStar, DIRS_8 } = await src("route/search.ts"), { sweepClearOk, ignoreOf } = await src("route/clear.ts");
const { coreOf } = await src("geom/distance.ts"), { resolveSettings } = await src("pipeline/index.ts");
const read = api.readDsn(await Bun.file(board!).text()); if (!read.ok) throw new Error("bad dsn");
const layout = read.layout as any;
const conns = api.requiredConnections(layout);
api.route(layout, { timeBudgetMs: Number(secs) * 1000, seed: 1 });
layout.rim = null; layout.fences = []; layout.pours = [];
const settings = resolveSettings({ holeClearanceUm: 0 }, layout.settingsFromFile, layout.angleMode);
const lattice = buildLattice(layout);
const pads = new Map(layout.pads.map((p: any) => [p.id, p]));
const at = (p: any) => p.at ?? p.placement?.at ?? p.c;
const queries: any[] = [];
for (const c of conns) {
  const a: any = pads.get(c.from), b: any = pads.get(c.to); if (!a || !b) continue;
  const prof = resolveProfile(layout, c.net, settings);
  const sheet = prof.sheets.find((s: number) => a.sheets.includes(s) && b.sheets.includes(s)); if (sheet === undefined) continue;
  const from = at(a), to = at(b);
  const span = Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y)); if (span < 4) continue;
  const step = Math.max(1, Math.floor(Math.min(prof.width + prof.maxSpacing, Math.floor(span / 2)) / 2));
  const inf = Math.max(12 * step, Math.round(0.4 * span));
  const region = { gx0: Math.floor((Math.min(from.x, to.x) - inf - from.x) / step), gy0: Math.floor((Math.min(from.y, to.y) - inf - from.y) / step), gx1: Math.ceil((Math.max(from.x, to.x) + inf - from.x) / step), gy1: Math.ceil((Math.max(from.y, to.y) + inf - from.y) / step) };
  if ((region.gx1 - region.gx0 + 1) * (region.gy1 - region.gy0 + 1) > 400_000) continue;
  queries.push({ prof, sheet, net: c.net, from, to, step, region, bend: settings.bendCost * Math.max(1, (prof.width + prof.maxSpacing) / 8) });
}
const MAXPOPS = 60_000, MOD = 4294967291;
function run(): string {
  let pops = 0, ok = 0, hash = 7;
  for (const q of queries) {
    const ignore = ignoreOf(q.net), quilt = createQuilt(layout, lattice, q.sheet, q.prof, q.from, q.step, { ignore });
    const clear = (a: any, b: any) => sweepClearOk(layout, lattice, q.sheet, { a, b }, q.prof, ignore, q.prof.width);
    const FREE = { blocked: false, extra: 0, rip: [] }, SHUT = { blocked: true, extra: 0, rip: [] };
    const r = aStar({ step: q.step, pointOf: quilt.pointOf, nodeFree: quilt.isFree, edgeCost: (a: any, b: any) => clear(a, b) ? FREE : SHUT } as any, {
      start: { gx: 0, gy: 0 }, goal: quilt.cellOf(q.to), region: q.region, dirs: DIRS_8, stepCost: () => 1, minCost: 1, bendCost: q.bend,
      reachGoal: (gx: number, gy: number) => clear(quilt.pointOf(gx, gy), q.to), hWeight: 1.08, maxPops: MAXPOPS });
    pops += r.pops; if (r.ok) ok++;
    for (const p of r.path) { hash = (hash * 31 + p.x + 67108864) % MOD; hash = (hash * 31 + p.y + 67108864) % MOD; }
  }
  return `queries ${queries.length} found ${ok} pops ${pops} hash ${hash}`;
}
// ---- binary input ----
const parts: number[] = []; const u = (n: number) => parts.push(n); // everything is f64 for simplicity
const flat = (s: any): any[] => s.kind === "pieces" ? s.parts.flatMap(flat) : [coreOf(s)];
const sheets = [...new Set(queries.map((q) => q.sheet))]; const kinds = layout.spacing.kinds.length;
const slots: any[] = [];
const add = (sheet: number, item: any, leg?: number) => { const shapes = lattice.shapesOf(item.id, sheet, leg).flatMap(flat); if (shapes.length) slots.push({ sheet, net: item.net ?? -1, kind: item.kind, shapes }); };
for (const s of sheets) { for (const p of layout.pads) add(s, p); for (const b of layout.barrels) add(s, b); for (const t of layout.tracks) if (t.sheet === s) for (let i = 0; i < (t.path ?? t.pts ?? t.points).length - 1; i++) add(s, t, i); }
u(slots.length); u(queries.length); u(kinds); u(lattice.cellSize); u(MAXPOPS);
for (const s of slots) { u(s.sheet); u(s.net); u(s.kind); u(s.shapes.length); for (const c of s.shapes) { u(c.r); u(c.pts.length); for (const p of c.pts) { u(p.x); u(p.y); } } }
for (const q of queries) {
  u(q.sheet); u(q.net); u(q.prof.width / 2); u(q.prof.width / 2 + Math.max(layout.spacing.max(q.prof.trackKind), q.prof.maxSpacing));
  u(q.from.x); u(q.from.y); u(q.to.x); u(q.to.y); u(q.step); u(q.bend); u(q.region.gx0); u(q.region.gy0); u(q.region.gx1); u(q.region.gy1);
  for (let k = 0; k < kinds; k++) u(k === 0 || q.prof.trackKind === 0 ? 0 : layout.spacing.get(q.prof.trackKind, k, q.sheet));
}
await Bun.write(out!, new Float64Array(parts));
const ms: number[] = []; let line = "";
for (let i = 0; i < Number(repsArg); i++) { const t = performance.now(); line = run(); ms.push(performance.now() - t); }
console.log("current ", line, "ms", ms.map((m) => m.toFixed(0)).join(" "), "rssMB", (process.memoryUsage().rss / 1e6) | 0, "slots", slots.length);
