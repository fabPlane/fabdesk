import { expect, test } from "bun:test";
import { inspectPins, pinLines } from "../src/v2/pin-checks";

const pad = (id: string, net: string) =>
  `(pad "${id}" smd rect (at 2 1) (layers "F.Cu") (net ${net}))`;
const fp = (
  ref: string,
  pads: string,
  extra = "",
) => `(footprint "Lib:x" (layer "F.Cu") (at 10 20 90)
  (property "Reference" "${ref}") (property "Value" "4k7") ${extra} ${pads})`;
const pin = fp("U1", pad("3", "1"));
const r = fp("R1", pad("1", '"SDA"') + pad("2", '"+3V3"'));
const board = (items: string) => `(kicad_pcb (net 1 "SDA") ${items})`;
const direct = { pad: "U1.3", net: "+3V3" };
const pull = { ...direct, through: ["R1"] };

test("a pull-up is distinct from a short to supply, and an edit changes the result", () => {
  const rows = inspectPins(board(pin + r), [direct, pull]);
  expect(rows.map((row) => row.status)).toEqual(["mismatch", "match"]);
  expect(pinLines(rows)[0]).toContain("resistor links to target: R1");
  expect(rows[1]?.path).toEqual([{ ref: "R1", value: "4k7", from: "SDA", to: "+3V3" }]);
  expect(inspectPins(board(pin + r.replace('"SDA"', '"SCL"')), [pull])[0]?.status).toBe("mismatch");
  const r2 = fp("R2", pad("1", '"VCC"') + pad("2", '"+3V3"'));
  expect(
    inspectPins(board(pin + r + r2), [{ ...pull, net: "VCC", through: ["R1", "R2"] }])[0]?.status,
  ).toBe("match");
});

test("unfitted, duplicate, missing and cyclic paths do not silently pass", () => {
  for (const parts of [
    pin,
    pin + pin + r,
    pin + r + r,
    pin + r.replace("(at 10", "(dnp yes) (at 10"),
    pin + r.replace("(at 10", "(attr smd dnp) (at 10"),
    fp("U1", pad("3", "1") + pad("3", '"VCC"')) + r,
    pin.replace("(net 1)", "(net 999)") + r,
  ]) {
    expect(inspectPins(board(parts), [pull])[0]?.status).toBe("unknown");
  }
  expect(inspectPins(board(pin + r), [{ ...pull, through: ["R1", "R1"] }])[0]?.status).toBe(
    "unknown",
  );
  expect(inspectPins(board(fp("U1", pad("3", '"1"'))), [{ ...direct, net: "1" }])[0]?.status).toBe(
    "match",
  );
});

test("mechanical expectations check rotation, side, offset and saved back-side coordinates", () => {
  const position = { x: 11, y: 18, toleranceMm: 0.01, side: "F.Cu" as const };
  const check = { pad: "U1.3", net: "SDA", position };
  const rows = inspectPins(board(pin), [check, { ...check, position: { ...position, x: 11.02 } }]);
  expect(rows.map((r) => r.status)).toEqual(["match", "mismatch"]);
  expect(pinLines(rows)[1]).toContain("offset 0.0200 mm");
  const back = pin
    .replace("F.Cu", "B.Cu")
    .replace("(at 10 20 90)", "(transform (translate 10 20) (rotate 90))");
  expect(inspectPins(board(back), [check])[0]?.status).toBe("mismatch");
  expect(
    inspectPins(board(back), [{ ...check, position: { ...position, side: "B.Cu" } }])[0]?.status,
  ).toBe("match");
  expect(inspectPins(board(pin.replace("(at 10 20 90)", "")), [check])[0]?.status).toBe("unknown");
});

test("shared pins require consistent nets and a unique position when requested", () => {
  const pcb = board(fp("U1", pad("3", "1") + pad("3", "1").replace("2 1", "4 1")) + r);
  const check = { ...direct, net: "SDA" };
  const position = { x: 11, y: 18, side: "F.Cu" as const, toleranceMm: 0.01 };
  expect(inspectPins(pcb, [check, direct, pull, { ...check, position },
    { ...check, position: { ...position, toleranceMm: 3 } }]).map(x => x.status))
    .toEqual(["match", "mismatch", "match", "match", "unknown"]);
});
