import { expect, test } from "bun:test";
import { readBoard, parseSexpr } from "../src";
import { auditPlots } from "../src/release/cam-audit";
import { electricalScreen } from "../src/release/electrical-screen";
import { readDrills } from "../src/release/cam-drill";

const artwork = (i: number, body: string) => `%TF.FileFunction,Copper,L${i},Top*%
%FSLAX46Y46*%
%MOMM*%
%ADD10C,0.5*%
D10*
${body}
M02*`;
const drills = (body = "") => `M48
METRIC
T1C0.400
%
G90
T1
${body}
M30`;
const pad = (n: string, x: number, net: string, type = "smd") =>
  `(pad "${n}" ${type} circle (at ${x} 1)(size 0.5 0.5)(layers "${type === "smd" ? "F" : "*"}.Cu")(net "${net}"))`;
const pcb = (body: string) =>
  parseSexpr(`(kicad_pcb(layers (0 "F.Cu" signal)(31 "B.Cu" signal))
(footprint "Q" (at 0 0)(property "Reference" "U1")${pad("1", 1, "DATA_P")}${pad("2", 3, "DATA_P")}${pad("3", 5, "DATA_N")})
(segment (start 1 1)(end 3 1)(layer "F.Cu")(width 0.2)(net "DATA_P"))
${body})`);
const top = "%TO.N,deliberately-wrong*%X1000000Y-1000000D03*X3000000Y-1000000D03*X5000000Y-1000000D03*";
const route = "X1000000Y-1000000D02*X3000000Y-1000000D01*";
const files = (a: string, b = "", d = "") => ({
  copper: [artwork(1, a), artwork(2, b)],
  plated: drills(d),
  nonplated: drills(),
});
const board = readBoard(pcb(""), { includeAllLands: true });

test("contact follows physical copper even with false X2 net labels", () => {
  const ok = auditPlots(board, files(top + route));
  expect(ok.opens).toEqual([]);
  expect(ok.shorts).toEqual([]);
  expect(auditPlots(board, files(top)).opens).toEqual(["DATA_P"]);
  expect(auditPlots(board, files(top + route + "X5000000Y-1000000D01*")).shorts).toEqual([["DATA_P", "DATA_N"]]);
  expect(auditPlots(board, files(route)).missing).toContain("U1.3 L1");
});

test("plated drill bridges layers and its absence is visible", () => {
  const plated = readBoard(
    pcb(`(footprint "jack" (property "Reference" "P1") ${pad("1", 1, "DATA_P", "thru_hole")})`),
    { includeAllLands: true },
  );
  const back = "X1000000Y-1000000D03*";
  expect(auditPlots(plated, files(top + route, back)).missing).toContain("P1.1 drill");
  expect(auditPlots(plated, files(top + route, back, "X1.0Y-1.0")).opens).toEqual([]);
  expect(readDrills(drills("G00X3.0Y-1.0\nM15\nG01X3.0Y-2.0\nM16"))[0]?.pts).toHaveLength(2);
});

test("sample actual neighboring plane and measure NPTH wall clearance", () => {
  const f = files(top + route, "%TO.N,VCC*%G36*X0Y0D02*X4000000Y0D01*X4000000Y-2000000D01*X0Y-2000000D01*X0Y0D01*G37*");
  f.nonplated = drills("X2.0Y-2.35");
  const result = auditPlots(board, f, true);
  expect(result.referenceExceptions[0]?.under).toBe("VCC");
  expect(result.referenceExceptions[0]?.mm).toBeCloseTo(2);
  expect(result.gaps.find((g) => g.rule === "npthOuter")).toMatchObject({ below: 1 });
  expect(auditPlots(board, f).gaps[0]?.below).toBeNull();
  expect(() => auditPlots(board, { ...f, copper: [artwork(1, top)] })).toThrow("Missing");
  expect(() => auditPlots(board, files("%LPC*%" + top))).toThrow("polarity");
});

test("rail width uses declared load and saved thickness, DNP caps excluded", () => {
  const r = pcb(`(setup(stackup(layer "F.Cu"(type "copper")(thickness 0.035))))
 (footprint "chip" (property "Reference" "U2") ${pad("1", 1, "VDD")})
 (footprint "c" (property "Reference" "C1")(attr dnp) ${pad("1", 1, "VDD")}${pad("2", 2, "GND")})
 (footprint "c" (property "Reference" "C2") ${pad("1", 4, "VDD")}${pad("2", 5, "GND")})
 (segment(start 1 1)(end 4 1)(net "VDD")(width 0.1)(layer "F.Cu"))`);
  const result = electricalScreen(r, { VDD: 2 });
  expect(result.power[0]?.layers[0]?.fullCurrentWidthMm).toBeGreaterThan(0.1);
  expect(electricalScreen(r).power[0]?.layers[0]?.fullCurrentWidthMm).toBeNull();
  expect(result.decoupling[0]?.nearest).toEqual({ ref: "C2", mm: 3 });
  expect(result.pairs[0]?.asymmetric).toBe(true);
});
