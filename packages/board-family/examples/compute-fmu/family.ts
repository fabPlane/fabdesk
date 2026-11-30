import type { FamilyDef } from "../../src/index";
import { computeQualcomm, computeRockchip, computeSlot } from "./blocks/compute";
import { fmu } from "./blocks/fmu";
import { power } from "./blocks/power";
import { usbCPort } from "./blocks/usb-c-port";

/**
 * A companion computer plus flight controller on one 62 x 40 mm board: one USB-C port to each, a shared
 * 3.3 V rail, and a MAVLink UART between them. The compute module and the STM32 are the two things a
 * variant may change; everything else is the same block at the same position in every variant.
 */
export const computeFmuFamily: FamilyDef = {
  id: "compute-fmu",
  title: "Companion computer + flight controller board family",
  interfaces: {
    [computeSlot.id]: computeSlot,
    "fmu/1": {
      id: "fmu/1",
      ports: {
        v3v3: { kind: "power" },
        gnd: { kind: "ground" },
        usb_dp: { kind: "signal" },
        usb_dm: { kind: "signal" },
        uart_tx: { kind: "signal", levelV: 3.3 },
        uart_rx: { kind: "signal", levelV: 3.3 },
      },
    },
  },
  slots: {
    // Both ports sit on the left edge (x = 0), turned so the receptacles open to the left.
    usb_compute: { refBase: 100, origin: { x: 0, y: 10 }, rotation: 270, options: { default: usbCPort } },
    usb_fmu: { refBase: 200, origin: { x: 0, y: 30 }, rotation: 270, options: { default: usbCPort } },
    power: { refBase: 300, origin: { x: 16, y: 20 }, options: { default: power } },
    fmu: {
      refBase: 400,
      origin: { x: 32, y: 21 },
      interface: "fmu/1",
      options: { h743: fmu("STM32H743VITx"), h753: fmu("STM32H753VITx"), f765: fmu("STM32F765VITx") },
    },
    compute: {
      refBase: 500,
      origin: { x: 44, y: 22 },
      interface: computeSlot.id,
      options: { rk3566: computeRockchip, qcs6490: computeQualcomm },
    },
  },
  nets: {
    GND: ["usb_compute.gnd", "usb_fmu.gnd", "power.gnd", "fmu.gnd", "compute.gnd"],
    VBUS_COMPUTE: ["usb_compute.vbus", "power.vbus_a"],
    VBUS_FMU: ["usb_fmu.vbus", "power.vbus_b"],
    VSYS: ["power.vsys", "compute.vsys"],
    "+3V3": ["power.v3v3", "fmu.v3v3", "compute.v3v3"],
    USB_COMPUTE_DP: ["usb_compute.dp", "compute.usb_dp"],
    USB_COMPUTE_DM: ["usb_compute.dm", "compute.usb_dm"],
    USB_FMU_DP: ["usb_fmu.dp", "fmu.usb_dp"],
    USB_FMU_DM: ["usb_fmu.dm", "fmu.usb_dm"],
    MAVLINK_TO_FMU: ["compute.uart_tx", "fmu.uart_rx"],
    MAVLINK_TO_COMPUTE: ["fmu.uart_tx", "compute.uart_rx"],
  },
  board: { widthMm: 62, heightMm: 40, copperLayers: 4 },
  variants: {
    "rk3566-h743": { title: "Rockchip RK3566 + STM32H743", select: { compute: "rk3566", fmu: "h743" } },
    // The 80-pin module connector is 5 mm longer than the 60-pin one, so this board is wider.
    "qcs6490-h743": { title: "Qualcomm QCS6490 + STM32H743", select: { compute: "qcs6490", fmu: "h743" }, board: { widthMm: 67 } },
    "rk3566-h753": { title: "Rockchip RK3566 + STM32H753", select: { compute: "rk3566", fmu: "h753" } },
  },
};
