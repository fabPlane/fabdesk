import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseBoard, readBoard } from "../src/board";
import { kid, kids, parseSexpr, quotedAtom } from "../src/sexpr";

const board = String.raw`(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (31 "B.Cu" signal))
  (footprint "Test:Footprint" (layer "F.Cu") (at 10 20 90)
    (property "Reference" "U1") (property "Value" "demo")
    (pad "1" smd rect (at 1 2) (size 1 2) (layers "F.Cu") (net 1 "GND")))
  (segment (start 1 2) (end 3 4) (width 0.3) (layer "F.Cu") (net 1 "GND"))
  (via (at 3 4) (size 0.6) (layers "F.Cu" "B.Cu") (net "GND"))
  (zone (net 1) (net_name "GND") (layer "F.Cu")
    (polygon (pts (xy 0 0) (xy 1 1)))
    (filled_polygon (layer "F.Cu") (island) (pts (xy 1 1) (xy 2 2)) (text "escaped \" ( )"))
    (fill_segments (pts (xy 1 1) (xy 2 2)))
    (filled_polygon_extra (pts (xy 1 1)))
    (layer "B.Cu"))
  (zone (net "VCC") (layers "F.Cu" "B.Cu") ( filled_polygon (pts (xy 3 5))))
  (zone (keepout (tracks not_allowed)) (layer "F.Cu"))
  (gr_rect (start 0 0) (end 30 40) (layer "Edge.Cuts")))`;

test("board model projection keeps the complete board facts", () => {
  const full = readBoard(parseSexpr(board));
  expect(parseBoard(board)).toEqual(full);
  expect(full.zones).toEqual([{ net: "GND", layers: ["F.Cu"] }, { net: "VCC", layers: ["F.Cu", "B.Cu"] }]);
  expect(full.outline).toEqual({ minX: 0, minY: 0, maxX: 30, maxY: 40 });
  expect(full.footprints.get("U1")?.pins).toEqual({ "1": "GND" });
  expect(full.routedItems).toBe(2);
});

test("large board-model path matches the full parser", () => {
  const points = "(xy 1.123 2.345)".repeat(150_000);
  const large = board.replace("(xy 1 1) (xy 2 2)) (text", points + ") (text");
  expect(large.length).toBeGreaterThan(2 * 1024 * 1024);
  expect(parseBoard(large)).toEqual(readBoard(parseSexpr(large)));
});

test("projection skips only named cached fill under a top-level zone", () => {
  const plain = parseSexpr(board);
  const fullZone = kids(plain, "zone")[0]!;
  expect(kid(fullZone, "filled_polygon")).toBeDefined();
  expect(kid(fullZone, "fill_segments")).toBeDefined();
  const projectedZone = kids(parseSexpr(board, { omitCachedZoneFill: true }), "zone")[0]!;
  expect(kid(projectedZone, "filled_polygon")).toBeUndefined();
  expect(kid(projectedZone, "fill_segments")).toBeUndefined();
  expect(kid(fullZone, "polygon")).toBeDefined();
  expect(kid(projectedZone, "polygon")!).toEqual(kid(fullZone, "polygon")!);
  expect(kid(projectedZone, "filled_polygon_extra")).toBeDefined();
  expect(quotedAtom(kid(projectedZone, "net_name")!, 1)).toBe(true);
  const nonZone = "(kicad_pcb (other (filled_polygon (pts (xy 1 2)))))";
  expect(parseSexpr(nonZone, { omitCachedZoneFill: true })).toEqual(parseSexpr(nonZone));
});

test("skip path still rejects truncated cached geometry and preserves later siblings", () => {
  for (const invalid of [
    "(kicad_pcb (zone (filled_polygon (pts (xy 1 2))",
    '(kicad_pcb (zone (filled_polygon (text "unterminated)))',
    "(kicad_pcb (zone (fill_segments (pts (xy 1 2))))",
  ]) {
    expect(() => parseSexpr(invalid)).toThrow();
    expect(() => parseSexpr(invalid, { omitCachedZoneFill: true })).toThrow();
  }
  expect(parseBoard("(kicad_pcb (zone (filled_polygon) (net n) (layer l)))").zones).toEqual([{ net: "n", layers: ["l"] }]);
});

test("projection matches full parse for tracked fixture boards", () => {
  for (const filename of ["krt-smoke.kicad_pcb", "replay-dangling-components.kicad_pcb", "padstack.kicad_pcb", "route-blockers/wall-keepout.kicad_pcb"]) {
    const text = readFileSync(new URL(`./fixtures/${filename}`, import.meta.url), "utf8");
    expect(parseBoard(text)).toEqual(readBoard(parseSexpr(text)));
  }
});
