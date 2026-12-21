import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import parts from "./parts.json";
import { findKicadCli } from "../../packages/kicad/src/cli";
import { prepareBoardModels } from "../../packages/kicad/src/prepare-models";
import { measureGlb } from "../../packages/kicad/src/mechanical";
import { exportGlb } from "../../packages/kicad/src/render";
import { assemblyGlb, assemblyPreview } from "../../packages/kicad/src/assembly-preview";
import { partModelNotes } from "../../packages/tools/src/part-models";

const root = process.argv[2]!;
const cli = await findKicadCli();
if (!cli) throw Error("KiCad CLI required");
const results = [];
let nextRequest = 0;
async function pacedFetch(url: string, init: RequestInit) {
  if (offline) throw Error("Unexpected offline request");
  const now = Date.now();
  const start = Math.max(now, nextRequest);
  nextRequest = start + (new URL(url).hostname === "easyeda.com" ? 2800 : 450);
  await Bun.sleep(start - now);
  const response = await fetch(url, init);
  if ([403, 429].includes(response.status)) console.error("Provider paused", new URL(url).hostname);
  return response;
}
const offline = process.argv.includes("--offline");
const q = JSON.stringify;
type Pad = { x: number; y: number; w: number; h: number; n: string; angle: number; hole: number };
for (let start = 0; start < parts.length; start += 10) {
  const dir = join(root, "board" + start);
  await mkdir(dir, { recursive: true });
  const board = join(dir, "board.kicad_pcb"),
    output = join(dir, "model.glb");
  let text =
    '(kicad_pcb (version 20240108)(generator pcbnew)(general (thickness 1.6))(paper "A4")(layers (0 "F.Cu" signal)(31 "B.Cu" signal)(44 "Edge.Cuts" user))(gr_rect(start 0 0)(end 250 100)(stroke(width 0.1)(type default))(fill none)(layer "Edge.Cuts"))';
  const rows = [];
  for (let i = start; i < start + 10; i++) {
    const { code, mpn, pkg, keyword } = parts[i]!;
    const ref = "X" + (i + 1),
      x = 25 + 50 * (i % 5),
      y = 25 + 50 * (Math.floor(i / 5) % 2);
    const pads: Pad[] = await Bun.file(join(root, "pads", code + ".json")).json();
    const cx = pads.reduce((s, p) => s + p.x, 0) / pads.length,
      cy = pads.reduce((s, p) => s + p.y, 0) / pads.length;
    const angle = (i % 4) * 90;
    const r = (angle * Math.PI) / 180;
    // A different local origin and orientation from the supplier's.
    const move = (p: Pad) => [
      (p.x - cx) * Math.cos(r) - (p.y - cy) * Math.sin(r) + 0.35,
      (p.x - cx) * Math.sin(r) + (p.y - cy) * Math.cos(r) - 0.4,
    ];
    text +=
      "(footprint " +
      q("Imported:" + pkg) +
      '(layer "F.Cu")(at ' +
      x +
      " " +
      y +
      ')(property "Reference" ' +
      q(ref) +
      ')(property "Value" ' +
      q(mpn) +
      ')(property "LCSC" ' +
      q(code) +
      ')(property "MPN" ' +
      q(mpn) +
      ")";
    for (const p of pads) {
      const [a, b] = move(p);
      text +=
        "(pad " +
        q(p.n) +
        " " +
        (p.hole ? "thru_hole oval" : "smd rect") +
        "(at " +
        a!.toFixed(4) +
        " " +
        b!.toFixed(4) +
        " " +
        (p.angle - angle) +
        ")(size " +
        p.w.toFixed(4) +
        " " +
        p.h.toFixed(4) +
        ")" +
        (p.hole
          ? "(drill " + p.hole.toFixed(4) + ')(layers "*.Cu" "*.Mask")'
          : '(layers "F.Cu" "F.Mask")') +
        ")";
    }
    text += ")";
    rows.push({ ref, x, y, code, keyword, pads: pads.length, angle });
  }
  text += ")";
  await Bun.write(board, text);
  const events: string[] = [];
  const prepare = () =>
    prepareBoardModels(cli, {
      board,
      preview: true,
      fetch: pacedFetch,
      localOnly: offline,
      allowOffline: true,
      reportModel: (refs, _, __, stage) => {
        if (stage) events.push(stage + " " + refs);
      },
    });
  let prep = await prepare();
  // Honor a provider pause before retrying this batch. Never swap out entries.
  if (
    !offline &&
    process.argv.includes("--resume") &&
    prep.warnings.some((w) => w.includes("catalog paused"))
  ) {
    console.log("Cooling down before retry", start);
    await Bun.sleep(65000);
    prep = await prepare();
  }
  const native = await exportGlb(cli, {
    board,
    output,
    mechanical: true,
    ...(prep.partModels ? { partModels: prep.partModels } : {}),
  });
  const bytes = await Bun.file(output).bytes();
  const { loaded, warnings } = partModelNotes(prep.partModels, measureGlb(bytes).roots, text);
  const overlay = assemblyPreview(
    text,
    [...prep.warnings, ...native.warnings, ...warnings],
    loaded,
  );
  const out = await assemblyGlb(bytes, overlay, prep.partModels);
  await Bun.write(join(dir, offline ? "replay.glb" : "assembled.glb"), out);
  const roots = measureGlb(out).roots;
  await Bun.write(
    join(dir, offline ? "replay-notes.json" : "notes.json"),
    q({
      events,
      warnings: [...prep.warnings, ...native.warnings, ...warnings, ...overlay.warnings],
    }),
  );
  for (const row of rows) {
    const meshes = roots.filter(
      (n) => [row.ref, "Approximate " + row.ref].includes(n.name) && n.vertices && n.bounds,
    );
    const node = meshes[0],
      b = node?.bounds;
    const valid =
      meshes.length === 1 &&
      b &&
      b.maxZ > 1.6 &&
      b.maxX > b.minX &&
      b.maxY > b.minY &&
      b.minX <= row.x + 1 &&
      b.maxX >= row.x - 1 &&
      b.minY <= row.y + 1 &&
      b.maxY >= row.y - 1;
    const status = !node
      ? "missing"
      : !valid
        ? "review"
        : loaded.has(row.ref)
          ? [...(prep.partModels?.values() ?? [])].find((v) => v.ref === row.ref)?.kind ===
            "Illustration"
            ? "illustration"
            : "cad"
          : "generated";
    results.push({ ...row, status, vertices: node?.vertices ?? 0 });
  }
  console.log(
    start,
    results
      .slice(-10)
      .map((r) => r.status)
      .join(" "),
  );
  await Bun.write(
    join(root, offline ? "offline.json" : "report.json"),
    JSON.stringify(results, null, 2),
  );
}
console.log(
  Object.fromEntries(
    ["cad", "illustration", "generated", "review", "missing"].map((k) => [
      k,
      results.filter((r) => r.status === k).length,
    ]),
  ),
);
