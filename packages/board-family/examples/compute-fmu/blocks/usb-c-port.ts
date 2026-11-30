import type { BlockDef } from "../../../src/index";
import { resistor } from "./parts";

/**
 * USB 2.0 Type-C receptacle wired as a device port: 5.1 k pull-downs on both CC pins, both D+/D- pin
 * pairs joined, shield tied to ground. The family uses this one block in two slots.
 */
export const usbCPort: BlockDef = {
  id: "usb-c-device-port",
  version: "1.0.0",
  title: "USB-C device port (USB 2.0)",
  ports: {
    vbus: { kind: "power" },
    gnd: { kind: "ground" },
    dp: { kind: "signal" },
    dm: { kind: "signal" },
  },
  parts: [
    {
      id: "J",
      prefix: "J",
      value: "USB4105-GF-A",
      footprint: "Connector_USB:USB_C_Receptacle_GCT_USB4105-xx-A_16P_TopMnt_Horizontal",
      libSource: { lib: "Connector", part: "USB_C_Receptacle_USB2.0_16P" },
      at: { x: 0, y: 0 },
    },
    resistor("RCC1", "5.1k", { x: 6, y: -2 }),
    resistor("RCC2", "5.1k", { x: 6, y: 2 }),
  ],
  nets: [
    { name: "VBUS", port: "vbus", nodes: [["J", "A4"], ["J", "A9"], ["J", "B4"], ["J", "B9"]] },
    { name: "GND", port: "gnd", nodes: [["J", "A1"], ["J", "A12"], ["J", "B1"], ["J", "B12"], ["J", "S1"], ["RCC1", "2"], ["RCC2", "2"]] },
    { name: "DP", port: "dp", nodes: [["J", "A6"], ["J", "B6"]] },
    { name: "DM", port: "dm", nodes: [["J", "A7"], ["J", "B7"]] },
    { name: "CC1", nodes: [["J", "A5"], ["RCC1", "1"]] },
    { name: "CC2", nodes: [["J", "B5"], ["RCC2", "1"]] },
  ],
  pinmap: { status: "verified", source: "kicad-symbols 9.0.0 Connector:USB_C_Receptacle_USB2.0_16P" },
};
