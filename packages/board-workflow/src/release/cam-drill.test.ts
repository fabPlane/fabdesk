import { describe, expect, test } from "bun:test";
import { readDrills } from "./cam-drill";

const G85_PTH = `M48
; DRILL file
FMAT,2
METRIC
T1C0.300
T2C0.600
%
G90
G05
T1
X10.0Y10.0
X12.0Y10.0
X14.0Y10.0
X16.0Y10.0
X18.0Y10.0
X20.0Y10.0
T2
X60.68Y-57.875G85X60.68Y-58.475
X65.00Y-57.875G85X65.00Y-58.475
X60.68Y-62.000G85X60.68Y-62.600
X65.00Y-62.000G85X65.00Y-62.600
T0
M30
`;

const ROUTED_PTH = `M48
; DRILL file
FMAT,2
METRIC
T1C0.300
T2C0.600
%
G90
G05
T1
X10.0Y10.0
X12.0Y10.0
X14.0Y10.0
X16.0Y10.0
X18.0Y10.0
X20.0Y10.0
T2
G00X60.68Y-57.875
M15
G01X60.68Y-58.475
M16
G00X65.00Y-57.875
M15
G01X65.00Y-58.475
M16
G00X60.68Y-62.000
M15
G01X60.68Y-62.600
M16
G00X65.00Y-62.000
M15
G01X65.00Y-62.600
M16
T0
M30
`;

const NPTH = `M48
FMAT,2
METRIC
T1C2.200
%
G90
G05
T1
X5.0Y5.0
X25.0Y5.0
T0
M30
`;

describe("#188: Excellon drill reader supports both G85 and routed plated slots", () => {
  test("G85 and routed encodings produce identical geometry for 6 round holes + 4 slots + 2 NPTH", () => {
    const g85 = readDrills(G85_PTH);
    const routed = readDrills(ROUTED_PTH);
    const npth = readDrills(NPTH);
    expect(g85).toHaveLength(10);
    expect(routed).toHaveLength(10);
    expect(npth).toHaveLength(2);
    expect(g85).toEqual(routed);
  });

  test("rejects malformed commands and undefined tools with line number and command", () => {
    const badTool = `M48\nFMAT,2\nMETRIC\n%\nG90\nX1.0Y1.0G85X2.0Y1.0\nM30\n`;
    expect(() => readDrills(badTool)).toThrow(/line 6.*X1\.0Y1\.0G85X2\.0Y1\.0/);

    const badCmd = `M48\nFMAT,2\nMETRIC\nT1C0.3\n%\nG90\nT1\nG99BADCMD\nM30\n`;
    expect(() => readDrills(badCmd)).toThrow(/line 8.*G99BADCMD/);
  });
});
