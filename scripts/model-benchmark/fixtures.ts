import parts from "./parts.json";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";

// Use only the 2D land pattern. Never store model IDs, URLs or transforms in the fixture.
const root = process.argv[2]!;
await mkdir(join(root, "pads"), { recursive: true });
const queue = parts.entries();
async function worker() {
  for (const [i, part] of queue) {
    const path = join(root, "pads", part.code + ".json");
    if (await Bun.file(path).exists()) continue;
    const res = await fetch(
      "https://easyeda.com/api/products/" + part.code + "/components?version=6.4.19.5",
      { signal: AbortSignal.timeout(20000) },
    );
    if (!res.ok) throw Error("catalog " + res.status);
    const shapes: string[] = (await res.json()).result?.packageDetail?.dataStr?.shape ?? [];
    const rows = shapes.filter((s) => s.startsWith("PAD~")).map((s) => s.split("~"));
    const point = (s: string | undefined) => Number(s) * 0.254;
    const pads = rows.map((f) => ({
      x: point(f[2]),
      y: point(f[3]),
      w: point(f[4]),
      h: point(f[5]),
      angle: Number(f[11]),
      hole: point(f[9]) * 2,
      n: f[8],
    }));
    if (!pads.length) console.log("no pads", i, part.code);
    await Bun.write(path, JSON.stringify(pads));
    await Bun.sleep(220);
  }
}
await Promise.all([worker(), worker(), worker()]);
