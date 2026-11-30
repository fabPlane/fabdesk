import type { BlockDef, BlockNet } from "../../../src/index";
import { capacitor, resistor } from "./parts";

export type FmuMcu = "STM32H743VITx" | "STM32H753VITx" | "STM32F765VITx";

const LIBRARY: Record<FmuMcu, string> = {
  STM32H743VITx: "MCU_ST_STM32H7",
  STM32H753VITx: "MCU_ST_STM32H7",
  STM32F765VITx: "MCU_ST_STM32F7",
};

const VDD_PINS = ["11", "27", "50", "75", "100"];
const VSS_PINS = ["10", "26", "49", "74", "99"];

/**
 * Flight-controller core on an LQFP-100 STM32: supplies, VCAP capacitors, reset, BOOT0 pull-down, SWD
 * header, USB full speed on PA11/PA12 and the companion-computer UART on USART1 (PA9/PA10).
 * The three supported parts use the same pin numbers for everything wired here.
 */
export function fmu(mcu: FmuMcu): BlockDef {
  const decoupling = VDD_PINS.map((_, i) => capacitor(`CVDD${i + 1}`, "100nF", { x: -9 + i * 2, y: 10 }));
  const nets: BlockNet[] = [
    {
      name: "3V3",
      port: "v3v3",
      nodes: [
        ...VDD_PINS.map(pin => ["U", pin] as const),
        ["U", "21"], // VDDA
        ["U", "20"], // VREF+
        ["U", "6"], // VBAT
        ...decoupling.map(c => [c.id, "1"] as const),
        ["CBULK", "1"],
        ["JSWD", "1"],
      ],
    },
    {
      name: "GND",
      port: "gnd",
      nodes: [
        ...VSS_PINS.map(pin => ["U", pin] as const),
        ["U", "19"], // VSSA
        ...decoupling.map(c => [c.id, "2"] as const),
        ["CBULK", "2"],
        ["CVCAP1", "2"],
        ["CVCAP2", "2"],
        ["CNRST", "2"],
        ["RBOOT", "2"],
        ["JSWD", "3"],
        ["JSWD", "5"],
        ["JSWD", "9"],
      ],
    },
    { name: "VCAP1", nodes: [["U", "48"], ["CVCAP1", "1"]] },
    { name: "VCAP2", nodes: [["U", "73"], ["CVCAP2", "1"]] },
    { name: "NRST", nodes: [["U", "14"], ["CNRST", "1"], ["JSWD", "10"]] },
    { name: "BOOT0", nodes: [["U", "94"], ["RBOOT", "1"]] },
    { name: "SWDIO", nodes: [["U", "72"], ["JSWD", "2"]] },
    { name: "SWCLK", nodes: [["U", "76"], ["JSWD", "4"]] },
    { name: "USB_DM", port: "usb_dm", nodes: [["U", "70"]] },
    { name: "USB_DP", port: "usb_dp", nodes: [["U", "71"]] },
    { name: "UART_TX", port: "uart_tx", nodes: [["U", "68"]] },
    { name: "UART_RX", port: "uart_rx", nodes: [["U", "69"]] },
  ];
  return {
    id: `fmu-${mcu.toLowerCase()}`,
    version: "1.0.0",
    title: `Flight controller core (${mcu})`,
    implements: "fmu/1",
    ports: {
      v3v3: { kind: "power" },
      gnd: { kind: "ground" },
      usb_dp: { kind: "signal" },
      usb_dm: { kind: "signal" },
      uart_tx: { kind: "signal", levelV: 3.3 },
      uart_rx: { kind: "signal", levelV: 3.3 },
    },
    parts: [
      { id: "U", prefix: "U", value: mcu, footprint: "Package_QFP:LQFP-100_14x14mm_P0.5mm", libSource: { lib: LIBRARY[mcu], part: mcu }, at: { x: 0, y: 0 } },
      ...decoupling,
      capacitor("CBULK", "4.7uF", { x: 3, y: 10 }),
      capacitor("CVCAP1", "2.2uF", { x: -10, y: -6 }),
      capacitor("CVCAP2", "2.2uF", { x: 10, y: -6 }),
      capacitor("CNRST", "100nF", { x: -10, y: 2 }),
      resistor("RBOOT", "10k", { x: 10, y: 2 }),
      { id: "JSWD", prefix: "J", value: "SWD", footprint: "Connector_PinHeader_1.27mm:PinHeader_2x05_P1.27mm_Vertical_SMD", libSource: { lib: "Connector", part: "Conn_ARM_JTAG_SWD_10" }, at: { x: 0, y: -12.5 } },
    ],
    nets,
    pinmap: { status: "verified", source: `kicad-symbols 9.0.0 ${LIBRARY[mcu]}:${mcu}, Connector:Conn_ARM_JTAG_SWD_10` },
  };
}
