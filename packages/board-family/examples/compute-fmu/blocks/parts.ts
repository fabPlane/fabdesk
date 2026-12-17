import type { BlockPart } from "../../../src/index";

type At = { x: number; y: number };

export const capacitor = (id: string, value: string, at: At): BlockPart => ({
  id,
  prefix: "C",
  value,
  footprint: "Capacitor_SMD:C_0402_1005Metric",
  libSource: { lib: "Device", part: "C" },
  at,
});

export const resistor = (id: string, value: string, at: At): BlockPart => ({
  id,
  prefix: "R",
  value,
  footprint: "Resistor_SMD:R_0402_1005Metric",
  libSource: { lib: "Device", part: "R" },
  at,
});
