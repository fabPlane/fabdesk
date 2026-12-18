import names from "./library.json";
import { join, dirname } from "node:path";
import { mkdir } from "node:fs/promises";
import { children, parseSexpr } from "../../packages/kicad/src/board-features";
import { prepareBoardModels } from "../../packages/kicad/src/prepare-models";
import { findKicadCli } from "../../packages/kicad/src/cli";
import { measureGlb } from "../../packages/kicad/src/mechanical";
import { exportGlb } from "../../packages/kicad/src/render";
import { assemblyGlb, assemblyPreview } from "../../packages/kicad/src/assembly-preview";
import { partModelNotes } from "../../packages/tools/src/part-models";
const cli = await findKicadCli();
if (!cli) throw Error("KiCad CLI required");
const root = process.argv[2]!,
  lib = dirname(process.env.FABDESK_KICAD_MODELS!);
const results = [];
function sexp(xs: any[]): string {
  return (
    "(" +
    xs
      .map((v, i) =>
        Array.isArray(v)
          ? sexp(v)
          : !i ||
              /^-?[\d.]+$/.test(v) ||
              [
                "smd",
                "thru_hole",
                "np_thru_hole",
                "rect",
                "circle",
                "oval",
                "roundrect",
                "yes",
                "no",
              ].includes(v)
            ? v
            : JSON.stringify(v),
      )
      .join(" ") +
    ")"
  );
}
for (let start = 0; start < names.length; start += 5) {
  const dir = join(root, "library" + start);
  await mkdir(dir, { recursive: true });
  const board = join(dir, "board.kicad_pcb"),
    output = join(dir, "model.glb");
  const base =
    '(kicad_pcb (version 20240108)(generator pcbnew)(general (thickness 1.6))(paper "A4")(layers (0 "F.Cu" signal)(31 "B.Cu" signal)(44 "Edge.Cuts" user))(gr_rect(start 0 0)(end 500 100)(stroke(width 0.1)(type default))(fill none)(layer "Edge.Cuts"))';
  const batch = names.slice(start, start + 5);
  const fixtures = await Promise.all(
    batch.map(async (name, i) => {
      const [family, id] = name.split(":");
      const source = await Bun.file(
        join(lib, "footprints", family + ".pretty", id + ".kicad_mod"),
      ).text();
      const fp = parseSexpr(source)[0] as any[];
      const fab = ["fp_line", "fp_rect"]
        .flatMap((kind) => children(fp, kind))
        .filter((shape) =>
          shape.some((t) => Array.isArray(t) && t[0] === "layer" && t[1] === "F.Fab"),
        )
        .map((shape) =>
          sexp([
            shape[0],
            ...shape.filter(
              (t) => Array.isArray(t) && ["start", "end", "layer"].includes(String(t[0])),
            ),
          ] as any[]),
        )
        .join("");
      const pads = children(fp, "pad")
        .map((p) => {
          const attr = (key: string) =>
            p.find((a: any) => Array.isArray(a) && a[0] === key) as any[];
          const at = attr("at"),
            size = attr("size");
          const through = p[2] === "thru_hole" || p[2] === "np_thru_hole";
          return (
            "(pad " +
            JSON.stringify(p[1]) +
            " " +
            (through ? p[2] + " oval" : "smd rect") +
            " " +
            sexp(at) +
            " " +
            sexp(size) +
            (through
              ? " " + sexp(attr("drill")) + '(layers "*.Cu" "*.Mask")'
              : '(layers "F.Cu" "F.Mask")') +
            ")"
          );
        })
        .join("");
      return {
        body:
          "(footprint " +
          JSON.stringify(name) +
          ' (layer "F.Cu")(at ' +
          (50 + i * 100) +
          ' 50)(property "Reference" "X' +
          i +
          '")' +
          pads +
          fab,
        models: children(fp, "model").map(sexp).join(""),
      };
    }),
  );
  const snapshot = (links: boolean) =>
    base + fixtures.map((f) => f.body + (links ? f.models : "") + ")").join("") + ")";
  const text = snapshot(false);
  await Bun.write(board, text);
  const prep = await prepareBoardModels(cli, { board, preview: true, localOnly: true });
  await exportGlb(cli, {
    board,
    output,
    mechanical: true,
    ...(prep.partModels ? { partModels: prep.partModels } : {}),
  });
  const native = await Bun.file(output).bytes();
  const { loaded } = partModelNotes(prep.partModels, measureGlb(native).roots, text);
  const preview = assemblyPreview(text, prep.warnings, loaded);
  const assembled = await assemblyGlb(native, preview, prep.partModels);
  await Bun.write(join(dir, "assembled.glb"), assembled);
  const found = measureGlb(assembled).roots;
  const control = join(dir, "control.kicad_pcb");
  await Bun.write(control, snapshot(true));
  await exportGlb(cli, { board: control, output: join(dir, "control.glb"), mechanical: true });
  const expected = measureGlb(await Bun.file(join(dir, "control.glb")).bytes()).roots;
  for (const [i, name] of batch.entries()) {
    const ref = "X" + i;
    const n = found.find((r) => r.name === ref && r.vertices),
      b = n?.bounds;
    const actual = expected.find((r) => r.name === ref && r.vertices);
    const expectedBounds = actual?.bounds;
    const verified =
      b &&
      expectedBounds &&
      n.vertices === actual.vertices &&
      Object.keys(b).every((k) => Math.abs((b as any)[k] - (expectedBounds as any)[k]) < 0.02);
    const generated = found.some((r) => r.name === "Approximate " + ref && r.bounds && r.vertices);
    results.push({
      name,
      control: !!actual,
      status: verified ? "verified" : n ? "review" : generated ? "generated" : "missing",
    });
  }
  console.log(
    start,
    results
      .slice(-5)
      .map((r) => r.status)
      .join(" "),
  );
  await Bun.write(join(root, "stock.json"), JSON.stringify(results, null, 2));
}
