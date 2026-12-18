/**
 * Shared pin-semantics and power-rail classifiers used across `review/` (`checks.ts`, `power-stack.ts`)
 * and `release/` (`electrical-screen.ts`).
 */
import * as P from "./pinsense";

export const IC_REF = /(?:^|_)(U|IC)\d+$/i;
export const CAP_REF = /(?:^|_)C\d+$/i;
export const CONNECTOR_REF = /^(J|USB|CN|BT|P|X)\d/i;
export const POWER_STAGE_REF = /^(?:[A-Z]+\d*_)?(L|F|FB|VR|PS)\d/i;
export const ESD_PART = /USBLC|TPD\d|ESD|PESD|TVS|SRV05|RCLAMP|PRTR/i;

/** Canonical supply pinfunction names (after `P.stripNum(P.norm(name))`). */
export const SUPPLY_PIN_NAME =
  /^(VCC|VDD|AVDD|DVDD|VDDIO|IOVDD|VDDA|VDDD|VIN|PVIN|VBAT|VSYS|AVCC|VCCIO|VCCA|VCCB|VDD\d+\w*|VCC\d+\w*|VD\d\d\w*|V\d?P\d\w*|VDD_\w+|VCC_\w+|VREG\w*|VBUS[A-Z0-9]*|VOUT\w*|V\d+(?:V\d+)?)$/;

/** Control/sense pinfunction suffixes that are not power supplies (e.g. VBUS_DET, VCC_EN, VOUT_SNS). */
const SUPPLY_CONTROL_PIN = /(_DET|_EN|_SNS|_SENSE|_MON|_PG|_PGOOD|_FLT|_FAULT|_SEL|_CTL|_CTRL|_STAT|_OK|_DIS|_SW|DET|SENSE)$/i;

/** Bulk / input supply pins that tolerate a slightly larger decoupling radius than core/IO supply pins. */
export const BULK_SUPPLY_PIN = new Set(["VIN", "PVIN", "VBUS", "VBAT", "VSYS"]);

export const GND_PIN_NAME = /^(GND|VSS|AGND|PGND|DGND|EP|EPAD|DAP|PAD|VSS\d*|GND\d*)(\/|$)/;

/** Normalize a schematic/PCB pinfunction name for supply classification. */
export function normalizedPinName(name: string | undefined): string {
  return P.stripNum(P.norm(name));
}

export function isSupplyPinType(pintype: string | undefined): boolean {
  const t = (pintype ?? "").split("+")[0]!.toLowerCase();
  return t === "power_in" || t === "power_out";
}

export function isSupplyPinName(name: string | undefined): boolean {
  const nm = normalizedPinName(name);
  return !!nm && SUPPLY_PIN_NAME.test(nm) && !SUPPLY_CONTROL_PIN.test(nm);
}

export function isBulkSupplyPin(name: string | undefined): boolean {
  return BULK_SUPPLY_PIN.has(normalizedPinName(name));
}

export function isGndPinName(name: string | undefined): boolean {
  const nm = normalizedPinName(name);
  return !!nm && GND_PIN_NAME.test(nm);
}

export function isActiveIc(ref: string, pinCount: number, value: string | null | undefined): boolean {
  return IC_REF.test(ref) && pinCount >= 4 && !ESD_PART.test(value || "");
}
