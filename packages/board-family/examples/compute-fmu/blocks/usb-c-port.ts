import type { BlockDef } from "../../../src/index";
import { resistor } from "./parts";

/**
 * USB 2.0 Type-C receptacle wired as a device port: 5.1 k pull-downs on both CC pins, both D+/D- pin
 * pairs joined, shield tied to ground. The family uses this one block in two slots.
 *
 * The block's origin is the point where the connector's centre line meets the board edge, and the
 * receptacle opens towards +y (KiCad's orientation for this footprint, whose edge line is 3.675 mm from
 * its origin). A slot turns the block to face whichever edge it sits on.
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
      at: { x: 0, y: -3.675 },
    },
    resistor("RCC1", "5.1k", { x: -2, y: -9.5 }),
    resistor("RCC2", "5.1k", { x: 2, y: -9.5 }),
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
