import { registerPads } from "./pad-registration";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readSavedBoardModels, type SavedFootprint } from "./mechanical";
import { officialStockModel } from "./stock-model-cache";
import type { PartVariant } from "./part-catalog";

// Recover an omitted STEP link only from an installed library, never from
// a project-provided URL. Require the same pad identities and local origin.
export function sameLandPattern(fp: SavedFootprint, original: SavedFootprint) {
  const a = fp.alignmentPads,
    b = original.alignmentPads;
  if (!a?.length || a.length > 1024 || a.length !== b?.length) return false;
  const used = new Set<number>();
  for (const p of a) {
    const i = b.findIndex(
      (q, j) =>
        !used.has(j) &&
        q.id === p.id &&
        q.kind === p.kind &&
        q.width === p.width &&
        q.depth === p.depth &&
        Math.hypot(p.x - q.x, p.y - q.y) < 0.001,
    );
    if (i < 0) return false;
    used.add(i);
  }
  return true;
}

export async function libraryModel(
  fp: SavedFootprint,
  roots: string[],
): Promise<PartVariant | undefined> {
  if (
    !fp.ref ||
    fp.models.length ||
    fp.dnp ||
    fp.manualDigest ||
    fp.side !== "top" ||
    !/^[A-Za-z0-9_+-]+(?:\.[\w+-]+)*:[\w+()-][\w+.,() -]{0,179}$/.test(fp.footprint)
  )
    return;
  const [lib, name] = fp.footprint.split(":");
  if (!name || name.includes("..") || /^(?:CON|PRN|AUX|NUL|COM\d|LPT\d)(?:\.|$)/i.test(name))
    return;
  for (const root of roots) {
    const mod = join(dirname(root), "footprints", lib + ".pretty", name + ".kicad_mod");
    try {
      const info = await stat(mod);
      if (!info.isFile() || info.size > 2_000_000) continue;
      const [original] = readSavedBoardModels(
        "(kicad_pcb " + (await readFile(mod, "utf8")) + ")",
        true,
      );
      if (
        !original ||
        original.footprint !== name ||
        !sameLandPattern(fp, original) ||
        original.models.length !== 1
      )
        continue;
      const m = original.models[0]!,
        stock = officialStockModel(m.declared);
      if (
        !stock ||
        !stock.path.startsWith(lib + ".3dshapes/") ||
        m.hidden ||
        m.issues.length ||
        !m.offset ||
        !m.rotate ||
        !m.scale ||
        m.rotate.x ||
        m.rotate.y ||
        Object.values(m.scale).some((n) => n !== 1) ||
        ![...Object.values(m.offset), m.rotate.z].every(
          (n) => Number.isFinite(n) && Math.abs(n) <= 360,
        )
      )
        continue;
      const path = join(root, stock.path);
      if (!(await stat(path)).isFile()) continue;
      return {
        ref: fp.ref,
        declared: "",
        path,
        provider: "KiCad library",
        kind: "Family",
        placement: [m.offset.x, m.offset.y, m.offset.z, m.rotate.z],
        url:
          "https://gitlab.com/kicad/libraries/kicad-packages3D/-/tree/" +
          stock.commit +
          "/" +
          encodeURIComponent(lib + ".3dshapes"),
      };
    } catch {
      /* Missing or unreadable library. Continue to other sources. */
    }
  }
}

// Secondary offline lookup for imported package names. Family and pin count
// narrow the index, then numbered pads must identify a single rigid fit.
const indexCache = new Map<string, { expires: number; files: Promise<Map<string, string[]>> }>();
function familyKey(name: string) {
  const header = /^PinHeader_(\d+)x(\d+)_P[\d.]+mm_Vertical$/i.exec(name);
  if (header) return "header-" + Number(header[1]) * Number(header[2]);
  const m = /^([A-Z]{2,12})[-_]?(\d{1,3})(?=[-_(., ]|$)/i.exec(name);
  return m ? m[1]!.toUpperCase() + m[2] : undefined;
}
async function indexLibrary(root: string) {
  const index = new Map<string, string[]>();
  for (const dir of await readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || !dir.name.endsWith(".3dshapes")) continue;
    for (const file of await readdir(join(root, dir.name)).catch(() => [])) {
      if (!file.endsWith(".step")) continue;
      const name = file.slice(0, -5),
        key = familyKey(name);
      if (!key) continue;
      const list = index.get(key) ?? [];
      list.push(dir.name.slice(0, -9) + ":" + name);
      index.set(key, list);
    }
  }
  return index;
}
function libraryIndex(root: string) {
  const prior = indexCache.get(root);
  if (prior && prior.expires > Date.now()) return prior.files;
  if (indexCache.size > 16) indexCache.clear();
  const files = indexLibrary(root).catch(() => new Map<string, string[]>());
  indexCache.set(root, { expires: Date.now() + 300000, files });
  return files;
}

export async function familyModel(
  fp: SavedFootprint,
  roots: string[],
): Promise<PartVariant | undefined> {
  const description = [fp.footprint, fp.value, fp.description].join(" ");
  const header =
    /(?:\bhdr-th\b|pin[ _-]*header)/i.test(description) &&
    !/socket|female|angled|horizontal|right[ -]?angle/i.test(description) &&
    fp.alignmentPads?.every((p) => p.kind === "thru_hole");
  const key = header
    ? "header-" + fp.alignmentPads!.length
    : familyKey(fp.footprint.split(":").pop() ?? "");
  if (
    !key ||
    !fp.ref ||
    fp.models.length ||
    fp.manualDigest ||
    fp.dnp ||
    fp.side !== "top" ||
    !fp.alignmentPads ||
    fp.alignmentPads.length < 2 ||
    fp.alignmentPads.length > 256
  )
    return;
  for (const root of roots) {
    const choices = (await libraryIndex(root)).get(key) ?? [];
    if (choices.length > 32) continue;
    let match: PartVariant | undefined;
    for (const full of choices) {
      const [lib, name] = full.split(":");
      if (full === fp.footprint || !name) continue;
      try {
        const path = join(dirname(root), "footprints", lib + ".pretty", name + ".kicad_mod");
        if ((await stat(path)).size > 2_000_000) continue;
        const original = readSavedBoardModels(
          "(kicad_pcb " + (await readFile(path, "utf8")) + ")",
          true,
        )[0];
        if (!original || original.footprint !== name || original.models.length !== 1) continue;
        const m = original.models[0]!,
          stock = officialStockModel(m.declared);
        if (
          stock?.path !== lib + ".3dshapes/" + name + ".step" ||
          m.issues.length ||
          m.hidden ||
          !m.offset ||
          !m.rotate ||
          !m.scale ||
          [...Object.values(m.offset), ...Object.values(m.rotate)].some((n) => n !== 0) ||
          Object.values(m.scale).some((n) => n !== 1)
        )
          continue;
        const pads = original
          .alignmentPads!.filter((p) => p.id)
          .map((p) => ({ id: p.id!, x: p.x, y: p.y, drilled: p.kind === "thru_hole" }));
        const placement = registerPads(fp, { angle: 0, bottom: 0, pads });
        if (!placement) continue;
        if (match) return;
        match = {
          ref: fp.ref,
          declared: "",
          path: join(root, stock.path),
          provider: "KiCad library",
          kind: "Candidate",
          placement: [placement.dx, -placement.dy, 0, placement.angle],
          url:
            "https://gitlab.com/kicad/libraries/kicad-packages3D/-/tree/" +
            stock.commit +
            "/" +
            encodeURIComponent(lib + ".3dshapes"),
        };
      } catch {
        continue;
      }
    }
    if (match) return match;
  }
}
