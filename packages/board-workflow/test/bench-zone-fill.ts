/** Reproducible, non-gating CPU and peak-RSS benchmark.
 * bun test/bench-zone-fill.ts --make /tmp/filled.kicad_pcb [points-per-zone]
 * bun test/bench-zone-fill.ts full /tmp/filled.kicad_pcb
 * bun test/bench-zone-fill.ts projected /tmp/filled.kicad_pcb
 * Run each measurement in a fresh Bun process, alternating modes.
 */
import { createHash } from "node:crypto";
import { parseBoard, readBoard } from "../src/board";
import { parseSexpr } from "../src/sexpr";

const [mode, filename, pointArg] = process.argv.slice(2);
if (!filename || !["--make", "full", "projected"].includes(mode ?? "")) {
  throw new Error("Usage: bench-zone-fill.ts --make|full|projected <file> [points-per-zone]");
}
if (mode === "--make") {
  const points = Number(pointArg ?? 20000);
  if (!Number.isSafeInteger(points) || points < 1 || points > 200000) throw new Error("Invalid point count");
  const writer = Bun.file(filename).writer();
  writer.write('(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (31 "B.Cu" signal))\n');
  for (let i = 0; i < 2500; i++) {
    writer.write(`(footprint "Test:R" (layer "F.Cu") (at ${i % 100} ${Math.floor(i / 100)}) (property "Reference" "R${i + 1}") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "N1")))\n`);
  }
  for (let i = 0; i < 20000; i++) {
    writer.write(`(segment (start ${i % 100} ${Math.floor(i / 100)}) (end ${(i + 1) % 100} ${Math.floor(i / 100)}) (width 0.2) (layer "F.Cu") (net "N1"))\n`);
  }
  for (let z = 0; z < 25; z++) {
    writer.write('(zone (layer "F.Cu") (net "GND") (polygon (pts (xy 0 0)(xy 0 100)(xy 100 100))) (filled_polygon (layer "F.Cu") (pts\n');
    for (let i = 0; i < points; i++) {
      writer.write(`(xy ${i % 100}.${String(i % 1000).padStart(3, "0")} ${Math.floor(i / 100) % 100}.${String((i * 37) % 1000).padStart(3, "0")})\n`);
    }
    writer.write(")))\n");
  }
  writer.write(")");
  await writer.end();
} else {
  const text = await Bun.file(filename).text();
  const start = performance.now();
  const usage = process.cpuUsage();
  const model = mode === "full" ? readBoard(parseSexpr(text)) : parseBoard(text);
  const cpu = process.cpuUsage(usage);
  const wallMs = performance.now() - start;
  const hash = createHash("sha256").update(JSON.stringify({ ...model, footprints: [...model.footprints] })).digest("hex");
  console.log(JSON.stringify({
    mode, bytes: Buffer.byteLength(text), wallMs, cpuMs: (cpu.user + cpu.system) / 1000,
    maxRSSKiB: process.resourceUsage().maxRSS, hash, footprints: model.footprints.size,
    segments: model.segments.length, zones: model.zones.length,
  }));
}
