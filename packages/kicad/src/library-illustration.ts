import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readSavedBoardModels, type SavedFootprint } from "./mechanical";
import { libraryModel } from "./library-resolver";
import type { PartVariant } from "./part-catalog";

// A padless catalog import has no land pattern to register. A representative
// library body is only an illustration, never placement or procurement evidence.
function describe(fp: SavedFootprint) {
  const pkg = fp.footprint.split(":").pop() ?? "";
  const text = [pkg, fp.value, fp.description, fp.mpn].join(" ").slice(0, 2048);
  const th = /through[ -]?hole|\bTHT?\b|[-_]TH[_-]|\bplug[ -]?in\b/i.test(text);
  const chip = /^([RCL])(\d{4})$/i.exec(pkg);
  const size = /(\d+(?:\.\d+)?)(?:[x×*]|-W)(\d+(?:\.\d+)?)(?:[x×*](\d+(?:\.\d+)?))?/i.exec(pkg);
  const metric = /SMD[-_ ]?(\d\d)(\d\d)(?!\d)/i.exec(pkg);
  const w = size ? Number(size[1]) : metric ? Number(metric[1]) / 10 : 0;
  const d = size ? Number(size[2]) : metric ? Number(metric[2]) / 10 : 0;
  const h = Number(size?.[3] ?? 0);
  const pitch = Number(/(?:\bTHT\s+|[-_]P)(\d+(?:\.\d+)?)(?:mm|\b)/i.exec(text)?.[1] ?? 0);
  const count = Number(/(?:^|[-_ ])(\d{1,3})P(?:in)?(?:$|[-_ ])/i.exec(pkg)?.[1] ?? 0);
  if (!th && !chip && !size && !metric && !/\bSMD/i.test(pkg)) return;
  const family = chip
    ? ({ R: "Resistor", C: "Capacitor", L: "Inductor" } as Record<string, string>)[
        chip[1]!.toUpperCase()
      ]
    : /tactile\s*switch|push\s*button/i.test(text)
      ? "Button_Switch"
      : /\bcrystal\b/i.test(text)
        ? "Crystal"
        : /ceramic.*capacitor|capacitor.*ceramic/i.test(text)
          ? "Capacitor"
          : /\binductor\b/i.test(text)
            ? "Inductor"
            : undefined;
  if (!family || (th && chip) || (family === "Capacitor" && th && !pitch)) return;
  const lib = family === "Crystal" ? family : family + (th ? "_THT" : "_SMD");
  if (![w, d, h, pitch].every((x) => Number.isFinite(x) && x >= 0 && x <= 150)) return;
  const unknownMount =
    family === "Button_Switch" &&
    w &&
    d &&
    h &&
    !th &&
    !/SMD|SMT|surface[ -]?mount|angled|horizontal|right[ -]?angle/i.test(text);
  const libraries = unknownMount ? [lib, family + "_THT"] : [lib];
  return { family, libraries, chip: chip?.[2], th, w, d, h, pitch, count };
}

export async function illustration(
  fp: SavedFootprint,
  roots: string[],
  signal?: AbortSignal,
  listings = new Map<string, string[]>(),
): Promise<PartVariant | undefined> {
  if (
    !fp.ref ||
    fp.side !== "top" ||
    fp.dnp ||
    fp.excludeBom ||
    fp.manualDigest ||
    fp.models.length ||
    fp.alignmentPads?.length !== 0 ||
    !fp.lcsc
  )
    return;
  const spec = describe(fp);
  if (!spec) return;
  const { libraries, family, th, w, d, h, count, chip, pitch } = spec;
  for (const lib of libraries) {
    const throughHole = th || lib.endsWith("_THT");
    for (const root of roots) {
      signal?.throwIfAborted();
      const dir = join(dirname(root), "footprints", lib + ".pretty");
      let files = listings.get(dir);
      if (!files) {
        files = (await readdir(dir).catch(() => []))
          .filter((f) => f.endsWith(".kicad_mod"))
          .sort((a, b) => a.length - b.length || a.localeCompare(b, "en"));
        listings.set(dir, files);
      }
      let reads = 0;
      for (const file of files) {
        signal?.throwIfAborted();
        const name = file.slice(0, -10);
        if (
          !/^[\w+() -][\w+.,() -]{0,179}$/.test(name) ||
          name.includes("..") ||
          /Horizontal|Angled|HandSolder/i.test(name)
        )
          continue;
        if (chip && !name.split("_").includes(chip)) continue;
        if (family === "Crystal" && (th === /SMD/i.test(name) || (th && !/Vertical/i.test(name))))
          continue;
        if (family === "Capacitor" && th && !/Disc/i.test(name)) continue;
        if (pitch && Number(/_P([\d.]+)mm/i.exec(name)?.[1]) !== pitch) continue;
        if (w && d) {
          const pair = /_(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)mm/i.exec(name);
          const square = Number(/_(\d+(?:\.\d+)?)mm(?:_|$)/i.exec(name)?.[1]);
          if (pair ? Number(pair[1]) !== w || Number(pair[2]) !== d : square !== w || square !== d)
            continue;
        }
        if (h && Number(/_H(\d+(?:\.\d+)?)(?:mm|_|$)/i.exec(name)?.[1]) !== h) continue;
        if (++reads > 100) break;
        try {
          const path = join(dir, file);
          if ((await stat(path)).size > 1_000_000) continue;
          const raw = await readFile(path, "utf8");
          if (
            family === "Button_Switch" &&
            !/push|tactile/i.test(name + " " + (/\(descr "([^"]*)"/.exec(raw)?.[1] ?? ""))
          )
            continue;
          const original = readSavedBoardModels("(kicad_pcb " + raw + ")", true)[0];
          const pads = original?.alignmentPads?.filter((p) => p.id);
          if (
            !original ||
            !pads?.length ||
            pads.length > 256 ||
            (count && pads.length !== count) ||
            pads.some((p) => p.kind !== (throughHole ? "thru_hole" : "smd"))
          )
            continue;
          const model = await libraryModel(
            { ...fp, alignmentPads: original.alignmentPads!, footprint: lib + ":" + name },
            [root],
          );
          if (!model) continue;
          const mid = (axis: "x" | "y") =>
            (Math.min(...pads.map((p) => p[axis])) + Math.max(...pads.map((p) => p[axis]))) / 2;
          const [x, y, z, r] = model.placement;
          return {
            ...model,
            kind: "Illustration",
            provider: "KiCad example",
            placement: [x - mid("x"), y + mid("y"), z, r],
            url:
              model.url.replace("/-/tree/", "/-/blob/") +
              "/" +
              encodeURIComponent(model.path.split(/[\\/]/).pop()!),
          };
        } catch {
          continue;
        }
      }
    }
  }
}
