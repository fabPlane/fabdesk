import type { BlockDef } from "../../../src/index";
import { capacitor } from "./parts";

/** Two USB supplies OR-ed through Schottky diodes into VSYS, and a 3.3 V regulator for the logic rail. */
export const power: BlockDef = {
  id: "power-dual-usb-3v3",
  version: "1.0.0",
  title: "Dual USB input, 3.3 V rail",
  ports: {
    vbus_a: { kind: "power" },
    vbus_b: { kind: "power" },
    vsys: { kind: "power" },
    v3v3: { kind: "power" },
    gnd: { kind: "ground" },
  },
  parts: [
    { id: "DA", prefix: "D", value: "MBR0520", footprint: "Diode_SMD:D_SOD-123", libSource: { lib: "Device", part: "D_Schottky" }, at: { x: -4, y: -3 } },
    { id: "DB", prefix: "D", value: "MBR0520", footprint: "Diode_SMD:D_SOD-123", libSource: { lib: "Device", part: "D_Schottky" }, at: { x: -4, y: 3 } },
    { id: "U", prefix: "U", value: "AP2112K-3.3", footprint: "Package_TO_SOT_SMD:SOT-23-5", libSource: { lib: "Regulator_Linear", part: "AP2112K-3.3" }, at: { x: 2, y: 0 } },
    capacitor("CIN", "1uF", { x: 0, y: -3 }),
    capacitor("COUT", "1uF", { x: 4, y: 3 }),
  ],
  nets: [
    { name: "VBUS_A", port: "vbus_a", nodes: [["DA", "2"]] },
    { name: "VBUS_B", port: "vbus_b", nodes: [["DB", "2"]] },
    { name: "VSYS", port: "vsys", nodes: [["DA", "1"], ["DB", "1"], ["U", "1"], ["U", "3"], ["CIN", "1"]] },
    { name: "3V3", port: "v3v3", nodes: [["U", "5"], ["COUT", "1"]] },
    { name: "GND", port: "gnd", nodes: [["U", "2"], ["CIN", "2"], ["COUT", "2"]] },
  ],
  pinmap: { status: "verified", source: "kicad-symbols 9.0.0 Regulator_Linear:AP2112K-3.3, Device:D_Schottky" },
};
