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

const DF12_60 = "Connector_Hirose:Hirose_DF12_DF12C3.0-60DS-0.5V_2x30_P0.50mm_Vertical";
const DF12_80 = "Connector_Hirose:Hirose_DF12_DF12E3.0-80DP-0.5V_2x40_P0.50mm_Vertical";

/** The two module connectors sit this far above and below the slot origin, so the module is held at both ends. */
const CONNECTOR_ROW_MM = 10;

/**
 * Rockchip RK3566 system-on-module with 3.3 V I/O, on a pair of 60-pin board-to-board connectors:
 * JA carries power and USB, JB the UART. The connectors and their pin numbers are a stand-in: replace
 * them from the chosen module's datasheet.
 */
export const computeRockchip: BlockDef = {
  id: "compute-rockchip-rk3566-som",
  version: "0.2.0",
  title: "Rockchip RK3566 module socket",
  implements: "compute-slot/1",
  ports: computeSlot.ports,
  // 3.3 V I/O: the module needs nothing from the board's 3.3 V rail.
  unusedPorts: ["v3v3"],
  parts: [
    { id: "JA", prefix: "J", value: "RK3566 SoM A", footprint: DF12_60, libSource: { lib: "Connector_Generic", part: "Conn_02x30_Odd_Even" }, at: { x: 9, y: -CONNECTOR_ROW_MM } },
    { id: "JB", prefix: "J", value: "RK3566 SoM B", footprint: DF12_60, libSource: { lib: "Connector_Generic", part: "Conn_02x30_Odd_Even" }, at: { x: 9, y: CONNECTOR_ROW_MM } },
    capacitor("CIN", "10uF", { x: 2, y: -5 }),
  ],
  nets: [
    { name: "VSYS", port: "vsys", nodes: [["JA", "1"], ["JA", "3"], ["JA", "5"], ["CIN", "1"]] },
    {
      name: "GND",
      port: "gnd",
      nodes: [["JA", "2"], ["JA", "4"], ["JA", "6"], ["JA", "59"], ["JA", "60"], ["JB", "1"], ["JB", "2"], ["JB", "59"], ["JB", "60"], ["CIN", "2"]],
    },
    { name: "USB_DP", port: "usb_dp", nodes: [["JA", "11"]] },
    { name: "USB_DM", port: "usb_dm", nodes: [["JA", "13"]] },
    { name: "UART_TX", port: "uart_tx", nodes: [["JB", "21"]] },
    { name: "UART_RX", port: "uart_rx", nodes: [["JB", "23"]] },
  ],
  pinmap: { status: "placeholder", source: "stand-in connectors; no module datasheet applied" },
};

/**
 * Qualcomm QCS6490 system-on-module with 1.8 V I/O, on a pair of 80-pin board-to-board connectors:
 * JA carries power and USB, JB the UART and the module's 1.8 V output. The block carries its own level
 * shifter, placed between the connectors, so it still offers the slot's 3.3 V UART. Connectors and pin
 * numbers are a stand-in, as for the Rockchip block; the TXS0102 pins are from KiCad's symbol.
 */
export const computeQualcomm: BlockDef = {
  id: "compute-qualcomm-qcs6490-som",
  version: "0.2.0",
  title: "Qualcomm QCS6490 module socket",
  implements: "compute-slot/1",
  ports: computeSlot.ports,
  parts: [
    { id: "JA", prefix: "J", value: "QCS6490 SoM A", footprint: DF12_80, libSource: { lib: "Connector_Generic", part: "Conn_02x40_Odd_Even" }, at: { x: 11.5, y: -CONNECTOR_ROW_MM } },
    { id: "JB", prefix: "J", value: "QCS6490 SoM B", footprint: DF12_80, libSource: { lib: "Connector_Generic", part: "Conn_02x40_Odd_Even" }, at: { x: 11.5, y: CONNECTOR_ROW_MM } },
    capacitor("CIN", "10uF", { x: 2, y: -5 }),
    {
      id: "ULVL",
      prefix: "U",
      value: "TXS0102DCU",
      footprint: "Package_SO:VSSOP-8_2.3x2mm_P0.5mm",
      libSource: { lib: "Logic_LevelTranslator", part: "TXS0102DCU" },
      at: { x: 8, y: 3 },
    },
    capacitor("CVCCA", "100nF", { x: 4.5, y: 3 }),
    capacitor("CVCCB", "100nF", { x: 11.5, y: 3 }),
  ],
  nets: [
    { name: "VSYS", port: "vsys", nodes: [["JA", "1"], ["JA", "3"], ["JA", "5"], ["JA", "7"], ["CIN", "1"]] },
    {
      name: "GND",
      port: "gnd",
      nodes: [
        ["JA", "2"], ["JA", "4"], ["JA", "6"], ["JA", "8"], ["JA", "79"], ["JA", "80"],
        ["JB", "1"], ["JB", "2"], ["JB", "79"], ["JB", "80"],
        ["CIN", "2"], ["ULVL", "2"], ["CVCCA", "2"], ["CVCCB", "2"],
      ],
    },
    { name: "3V3", port: "v3v3", nodes: [["ULVL", "7"], ["CVCCB", "1"]] },
    { name: "1V8", nodes: [["JB", "41"], ["ULVL", "3"], ["ULVL", "6"], ["CVCCA", "1"]] },
    { name: "USB_DP", port: "usb_dp", nodes: [["JA", "15"]] },
    { name: "USB_DM", port: "usb_dm", nodes: [["JA", "17"]] },
    { name: "UART_TX_1V8", nodes: [["JB", "31"], ["ULVL", "5"]] },
    { name: "UART_RX_1V8", nodes: [["JB", "33"], ["ULVL", "4"]] },
    { name: "UART_TX", port: "uart_tx", nodes: [["ULVL", "8"]] },
    { name: "UART_RX", port: "uart_rx", nodes: [["ULVL", "1"]] },
  ],
  pinmap: { status: "placeholder", source: "stand-in connectors; no module datasheet applied" },
};
