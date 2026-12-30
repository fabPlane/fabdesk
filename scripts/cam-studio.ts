/**
 * Local CAM-tab stand-in: plans the fixture plate, writes G-code / preview / setup sheet,
 * and serves an HTML toolpath view. For screenshots and manual checks; not in the app bundle.
 *
 *   bun run scripts/cam-studio.ts
 */
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CAM_SAFETY_BANNER,
  DEFAULT_TOOLS,
  buildToolpaths,
  checkSanity,
  defaultStockFor,
  fixturePlate,
  planOperations,
  postGcode,
  previewPng,
  previewSvg,
  previewModel,
  setupMarkdown,
} from "../packages/tools/src/cam/index";

const PORT = Number(process.env["CAM_STUDIO_PORT"] ?? 4178);
const OUT = process.env["CAM_STUDIO_DIR"] ?? "/tmp/cam-studio";

const plate = fixturePlate();
const profile = {
  schema: 1 as const,
  controller: "grbl" as const,
  stock: defaultStockFor(plate, "6061"),
  workholding: { kind: "vise" as const, viseWidthMm: 152, parallelsMm: 4, note: "6 in vise on 4 mm parallels" },
  workZero: "stock_top_min_xy" as const,
  tabs: { enabled: true, widthMm: 3, thicknessMm: 1, count: 4 },
  safeZMm: 8,
  rapidFeedMmMin: 3000,
  updatedAt: new Date().toISOString(),
};
const plan = planOperations(plate, profile, DEFAULT_TOOLS);
const paths = buildToolpaths(plate, plan.stock, profile, plan.operations, DEFAULT_TOOLS);
const sanity = checkSanity(plate, plan.stock, profile, paths);
const nc = postGcode({
  controller: "grbl",
  partName: plate.name,
  workZero: profile.workZero,
  operations: plan.operations,
  paths,
  tools: plan.toolsUsed,
  safeZMm: 8,
});
const model = previewModel(plate, plan.stock, plan.operations, paths);
const svg = previewSvg(model);
const png = previewPng(model);
const md = setupMarkdown({
  solid: plate,
  stock: plan.stock,
  profile,
  operations: plan.operations,
  tools: plan.toolsUsed,
  job: {
    controller: "grbl",
    engine: "builtin",
    cycleMin: 1.2,
    gcodeRel: "cam/jobs/fixture-plate/fixture-plate.nc",
    stale: false,
  },
});

await mkdir(OUT, { recursive: true });
await writeFile(join(OUT, "preview.svg"), svg);
await writeFile(join(OUT, "preview.png"), png);
await writeFile(join(OUT, "setup.md"), md);
await writeFile(join(OUT, "fixture-plate.nc"), nc);

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>fabPlane 3-axis CAM</title>
<style>
body{font-family:ui-sans-serif,system-ui,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:28px}
h1{font-size:22px;margin:0 0 8px}
.note{color:#fbbf24;font-size:13px;max-width:720px}
.ops{display:flex;flex-wrap:wrap;gap:8px;margin:16px 0}
.ops span{background:#1e293b;border:1px solid #334155;border-radius:8px;padding:6px 10px;font-size:13px}
.grid{display:grid;grid-template-columns:1.2fr 1fr;gap:16px}
.card{background:#1e293b;border:1px solid #334155;border-radius:14px;padding:16px}
pre{font:12px/1.4 ui-monospace,monospace;overflow:auto;max-height:320px;background:#020617;padding:12px;border-radius:8px}
.ok{color:#86efac}
</style></head><body>
<h1>3-axis CAM</h1>
<p class="note">${CAM_SAFETY_BANNER}</p>
<p class="ok">Sanity: stock ${sanity.insideStock ? "ok" : "fail"}, gouge ${sanity.noGouge ? "ok" : "fail"} (${sanity.sampled} samples)</p>
<div class="ops">${plan.operations.map((o) => `<span>${o.title} · T${o.toolNumber} · ${o.speeds.rpm} rpm · ${o.speeds.feedMmMin} mm/min</span>`).join("")}</div>
<div class="grid">
  <div class="card">${svg}</div>
  <div class="card"><pre>${nc.slice(0, 2200).replace(/&/g, "&amp;").replace(/</g, "&lt;")}\n…</pre></div>
</div>
</body></html>`;
await writeFile(join(OUT, "index.html"), html);

createServer(async (req, res) => {
  const url = req.url ?? "/";
  if (url === "/preview.png") {
    res.writeHead(200, { "content-type": "image/png" });
    res.end(png);
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
}).listen(PORT, "127.0.0.1", () => {
  console.log(`CAM studio http://127.0.0.1:${PORT}  (files in ${OUT})`);
});
