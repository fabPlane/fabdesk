import { expect, test } from "bun:test";
import { readBoard, parseSexpr } from "../src";
import { auditPlots } from "../src/release/cam-audit";
import { electricalScreen } from "../src/release/electrical-screen";
import { readDrills } from "../src/release/cam-drill";
import { loadNetlist } from "../src/review/netlist";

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
const pad = (n: string, x: number, net: string, type = "smd", extra = "") =>
  `(pad "${n}" ${type} circle (at ${x} 1)(size 0.5 0.5)(layers "${type === "smd" ? "F" : "*"}.Cu")(net "${net}")${extra})`;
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

test("contact follows physical copper even with false X2 net labels", async () => {
  const ok = await auditPlots(board, files(top + route));
  expect(ok.opens).toEqual([]);
  expect(ok.shorts).toEqual([]);
  expect((await auditPlots(board, files(top))).opens).toEqual(["DATA_P"]);
  expect((await auditPlots(board, files(top + route + "X5000000Y-1000000D01*"))).shorts).toEqual([["DATA_P", "DATA_N"]]);
  expect((await auditPlots(board, files(route))).missing).toContain("U1.3 L1");
});

test("plated drill bridges layers and its absence is visible", async () => {
  const plated = readBoard(
    pcb(`(footprint "jack" (property "Reference" "P1") ${pad("1", 1, "DATA_P", "thru_hole")})`),
    { includeAllLands: true },
  );
  const back = "X1000000Y-1000000D03*";
  expect((await auditPlots(plated, files(top + route, back))).missing).toContain("P1.1 drill");
  expect((await auditPlots(plated, files(top + route, back, "X1.0Y-1.0"))).opens).toEqual([]);
  expect(readDrills(drills("G00X3.0Y-1.0\nM15\nG01X3.0Y-2.0\nM16"))[0]?.pts).toHaveLength(2);
});

test("sample actual neighboring plane, NPTH wall clearance, LPC clear polarity, and curved regions", async () => {
  const f = files(top + route, "%TO.N,VCC*%G36*X0Y0D02*X4000000Y0D01*X4000000Y-2000000D01*X0Y-2000000D01*X0Y0D01*G37*");
  f.nonplated = drills("X2.0Y-2.35");
  const result = await auditPlots(board, f, true);
  expect(result.referenceExceptions[0]?.under).toBe("VCC");
  expect(result.referenceExceptions[0]?.mm).toBeCloseTo(2);
  expect(result.gaps.find((g) => g.rule === "npthOuter")).toMatchObject({ below: 1 });
  expect((await auditPlots(board, f)).gaps[0]?.below).toBeNull();
  await expect(auditPlots(board, { ...f, copper: [artwork(1, top)] })).rejects.toThrow("Missing");
  await expect(
    auditPlots(board, { ...f, copper: [`%TF.FilePolarity,Negative*%\n${artwork(1, top)}`, artwork(2, "")] }),
  ).rejects.toThrow("polarity");

  // Clear polarity (LPC) subtracts copper and breaks the 0.5 mm route between U1.1 and U1.2.
  const cleared = await auditPlots(
    board,
    files(top + route + "%ADD12C,0.6*%D12*%LPC*%X2000000Y-1000000D03*%LPD*%"),
  );
  expect(cleared.opens).toEqual(["DATA_P"]);

  // Curved G36 region (G02/G03 arc) is tessellated cleanly without throwing.
  const curvedPad =
    "G36*X500000Y-1000000D02*G03*X1500000Y-1000000I500000J0D01*X500000Y-1000000I-500000J0D01*G01*G37*";
  const curved = await auditPlots(
    board,
    files(curvedPad + "X3000000Y-1000000D03*X5000000Y-1000000D03*" + route),
  );
  expect(curved.opens).toEqual([]);
  expect(curved.missingCount).toBe(0);
});

test("GEOS CAM catches SMD pad-to-pad and slotted hole-to-hole violations", async () => {
  // Two SMD pads 0.5 mm wide at x=1.0 and x=1.64 -> 0.14 mm gap (< 0.15 mm JLCPCB limit).
  const tightPcb = parseSexpr(`(kicad_pcb(layers (0 "F.Cu" signal)(31 "B.Cu" signal))
(footprint "Q" (at 0 0)(property "Reference" "U1")
  ${pad("1", 1.0, "NET_A")}
  ${pad("2", 1.64, "NET_B")}
  (pad "S1" thru_hole oval (at 10 5)(size 1.0 1.6)(drill oval 0.5 1.1)(layers "*.Cu")(net "GND"))
  (pad "" np_thru_hole circle (at 11.01 5)(size 0.65 0.65)(drill 0.65)(layers "*.Cu")))
)`);
  const tightBoard = readBoard(tightPcb, { includeAllLands: true });
  const tightTop =
    "%TO.P,U1,1*%X1000000Y-1000000D03*%TO.P,U1,2*%X1640000Y-1000000D03*%ADD11O,1.0X1.6*%D11*X10000000Y-5000000D03*";
  const tightBot = "%ADD11O,1.0X1.6*%D11*X10000000Y-5000000D03*";
  const slotPth = `M48\nMETRIC\nT1C0.500\n%\nG90\nT1\nG00X10.0Y-4.7\nM15\nG01X10.0Y-5.3\nM16\nM30`;
  const pegNpth = `M48\nMETRIC\nT1C0.650\n%\nG90\nT1\nX11.01Y-5.0\nM30`;
  const res = await auditPlots(
    tightBoard,
    { copper: [artwork(1, tightTop), artwork(2, tightBot)], plated: slotPth, nonplated: pegNpth },
    true,
  );
  expect(res.smdPadToPad).toMatchObject({ below: 1, limitMm: 0.15 });
  expect(res.smdPadToPad!.minimumMm).toBeCloseTo(0.14, 2);
  expect(res.holeGaps.find((g) => g.rule === "padHoleInvolved")).toMatchObject({ below: 1, limitMm: 0.45 });
});

test("electricalScreen uses schematic/pad pin semantics, chains series pairs, and degrades honestly", () => {
  const r = pcb(`(setup(stackup(layer "F.Cu"(type "copper")(thickness 0.035))))
 (footprint "chip" (property "Reference" "U2")
   ${pad("1", 1, "V33", "smd", `(pinfunction "VDD")(pintype "power_in")`)}
   ${pad("2", 2, "GND", "smd", `(pinfunction "GND")(pintype "power_in")`)}
   ${pad("3", 3, "SIG1", "smd", `(pinfunction "IO1")(pintype "bidirectional")`)}
   ${pad("4", 4, "SIG2", "smd", `(pinfunction "IO2")(pintype "bidirectional")`)})
 (footprint "c" (property "Reference" "C1")(attr dnp) ${pad("1", 1, "V33")}${pad("2", 2, "GND")})
 (footprint "c" (property "Reference" "C2") ${pad("1", 4, "V33")}${pad("2", 5, "GND")})
 (segment(start 1 1)(end 4 1)(net "V33")(width 0.1)(layer "F.Cu"))`);
  const result = electricalScreen(r, { V33: 2 });
  expect(result.pinSemanticsSource).toBe("pcb_pads");
  expect(result.power.find((p) => p.net === "V33")?.layers[0]?.fullCurrentWidthMm).toBeGreaterThan(0.1);
  expect(electricalScreen(r).power.find((p) => p.net === "V33")?.layers[0]?.fullCurrentWidthMm).toBeNull();
  expect(result.decoupling[0]?.nearest).toEqual({ ref: "C2", mm: 3 });
  expect(result.pairs[0]?.asymmetric).toBe(true);

  // PCB-only without pin semantics reports unavailable instead of silent 0s.
  const bare = electricalScreen(pcb(""));
  expect(bare.pinSemanticsSource).toBe("unavailable");
  expect(bare.scope).toContain("Schematic pin semantics unavailable");

  // Schematic XML netlist classifies non-standard rail names (C1OUT) via pinfunction even on passive pins.
  const xml = `<export><components>
    <comp ref="U5"><value>BUCK</value><libsource lib="Custom" part="BUCK"/></comp>
  </components><nets>
    <net code="1" name="C1OUT"><node ref="U5" pin="1" pinfunction="VOUT" pintype="passive"/><node ref="C5" pin="1" pinfunction="1" pintype="passive"/></net>
    <net code="2" name="GND"><node ref="U5" pin="2" pinfunction="GND" pintype="passive"/><node ref="C5" pin="2" pinfunction="2" pintype="passive"/></net>
    <net code="3" name="A"><node ref="U5" pin="3" pinfunction="FB" pintype="passive"/></net>
    <net code="4" name="B"><node ref="U5" pin="4" pinfunction="EN" pintype="passive"/></net>
  </nets></export>`;
  const comps = loadNetlist(xml);
  const customPcb = pcb(`(footprint "buck" (property "Reference" "U5")
    ${pad("1", 10, "C1OUT")}${pad("2", 11, "GND")}${pad("3", 12, "A")}${pad("4", 13, "B")})
    (footprint "cap" (property "Reference" "C5") ${pad("1", 12, "C1OUT")}${pad("2", 13, "GND")})`);
  const withXml = electricalScreen(customPcb, {}, { comps });
  expect(withXml.pinSemanticsSource).toBe("netlist");
  expect(withXml.power.map((p) => p.net)).toContain("C1OUT");
  expect(withXml.decoupling.find((d) => d.pin === "U5.1")?.nearest).toEqual({ ref: "C5", mm: 2 });
});
