import type { BlockDef, InterfaceDef } from "../../../src/index";
import { capacitor } from "./parts";

/**
 * What the board offers a companion computer, whichever one is fitted: 5 V in, the board's 3.3 V rail,
 * one USB 2.0 device port, and a UART to the flight controller at 3.3 V logic.
 */
export const computeSlot: InterfaceDef = {
  id: "compute-slot/1",
  ports: {
    vsys: { kind: "power" },
    v3v3: { kind: "power" },
    gnd: { kind: "ground" },
    usb_dp: { kind: "signal" },
    usb_dm: { kind: "signal" },
    uart_tx: { kind: "signal", levelV: 3.3 },
    uart_rx: { kind: "signal", levelV: 3.3 },
  },
};

/**
 * Rockchip RK3566 system-on-module with 3.3 V I/O, on a 60-pin board-to-board connector. The connector
 * and its pin numbers are a stand-in: replace both from the chosen module's datasheet.
 */
export const computeRockchip: BlockDef = {
  id: "compute-rockchip-rk3566-som",
  version: "0.1.0",
  title: "Rockchip RK3566 module socket",
  implements: "compute-slot/1",
  ports: computeSlot.ports,
  // 3.3 V I/O: the module needs nothing from the board's 3.3 V rail.
  unusedPorts: ["v3v3"],
  parts: [
    {
      id: "J",
      prefix: "J",
      value: "RK3566 SoM",
      footprint: "Connector_Hirose:Hirose_DF12_DF12C3.0-60DS-0.5V_2x30_P0.50mm_Vertical",
      libSource: { lib: "Connector_Generic", part: "Conn_02x30_Odd_Even" },
      at: { x: 9, y: 0 },
    },
    capacitor("CIN", "10uF", { x: 2, y: -5 }),
  ],
  nets: [
    { name: "VSYS", port: "vsys", nodes: [["J", "1"], ["J", "3"], ["J", "5"], ["CIN", "1"]] },
    { name: "GND", port: "gnd", nodes: [["J", "2"], ["J", "4"], ["J", "6"], ["J", "59"], ["J", "60"], ["CIN", "2"]] },
    { name: "USB_DP", port: "usb_dp", nodes: [["J", "11"]] },
    { name: "USB_DM", port: "usb_dm", nodes: [["J", "13"]] },
    { name: "UART_TX", port: "uart_tx", nodes: [["J", "21"]] },
    { name: "UART_RX", port: "uart_rx", nodes: [["J", "23"]] },
  ],
  pinmap: { status: "placeholder", source: "stand-in connector; no module datasheet applied" },
};

/**
 * Qualcomm QCS6490 system-on-module with 1.8 V I/O, on an 80-pin board-to-board connector. The block
 * carries its own level shifter so it still offers the slot's 3.3 V UART. Connector and pin numbers are
 * a stand-in, as for the Rockchip block; the TXS0102 pins are from KiCad's symbol.
 */
export const computeQualcomm: BlockDef = {
  id: "compute-qualcomm-qcs6490-som",
  version: "0.1.0",
  title: "Qualcomm QCS6490 module socket",
  implements: "compute-slot/1",
  ports: computeSlot.ports,
  parts: [
    {
      id: "J",
      prefix: "J",
      value: "QCS6490 SoM",
      footprint: "Connector_Hirose:Hirose_DF12_DF12E3.0-80DP-0.5V_2x40_P0.50mm_Vertical",
      libSource: { lib: "Connector_Generic", part: "Conn_02x40_Odd_Even" },
      at: { x: 11.5, y: 0 },
    },
    capacitor("CIN", "10uF", { x: 14, y: -5 }),
    {
      id: "ULVL",
      prefix: "U",
      value: "TXS0102DCU",
      footprint: "Package_SO:VSSOP-8_2.3x2mm_P0.5mm",
      libSource: { lib: "Logic_LevelTranslator", part: "TXS0102DCU" },
      at: { x: 5, y: -6 },
    },
    capacitor("CVCCA", "100nF", { x: 1.5, y: -6 }),
    capacitor("CVCCB", "100nF", { x: 8.5, y: -6 }),
  ],
  nets: [
    { name: "VSYS", port: "vsys", nodes: [["J", "1"], ["J", "3"], ["J", "5"], ["J", "7"], ["CIN", "1"]] },
    { name: "GND", port: "gnd", nodes: [["J", "2"], ["J", "4"], ["J", "6"], ["J", "8"], ["J", "79"], ["J", "80"], ["CIN", "2"], ["ULVL", "2"], ["CVCCA", "2"], ["CVCCB", "2"]] },
    { name: "3V3", port: "v3v3", nodes: [["ULVL", "7"], ["CVCCB", "1"]] },
    { name: "1V8", nodes: [["J", "41"], ["ULVL", "3"], ["ULVL", "6"], ["CVCCA", "1"]] },
    { name: "USB_DP", port: "usb_dp", nodes: [["J", "15"]] },
    { name: "USB_DM", port: "usb_dm", nodes: [["J", "17"]] },
    { name: "UART_TX_1V8", nodes: [["J", "31"], ["ULVL", "5"]] },
    { name: "UART_RX_1V8", nodes: [["J", "33"], ["ULVL", "4"]] },
    { name: "UART_TX", port: "uart_tx", nodes: [["ULVL", "8"]] },
    { name: "UART_RX", port: "uart_rx", nodes: [["ULVL", "1"]] },
  ],
  pinmap: { status: "placeholder", source: "stand-in connector; no module datasheet applied" },
};
