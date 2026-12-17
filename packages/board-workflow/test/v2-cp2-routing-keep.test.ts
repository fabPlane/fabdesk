import { describe, expect, test } from "bun:test";
import { adaptRoutingKeep, type RoutingKeep } from "../src/edit/routing-keep";
import type { EditLedger } from "../src/edit/measurements";
import type { OperationInputs } from "../src/operation-input-types";

function minimalReq(schema = "legacy-minimal"): OperationInputs {
  return {
    acceptance: {
      schema,
      net_classes: { classes: {} },
    },
  } as unknown as OperationInputs;
}

describe("v2 CP2: routing-keep copper width preservation", () => {
  test("preserves measured_widths and baselineWidths even without KiCad project inputs schema", () => {
    const keep: RoutingKeep = {
      ledger: {
        plan: {},
        scope: {
          version: 1,
          nets: ["/LED_A", "VBUS_5V"],
          measured_widths: {
            "/LED_A": { width: 0.25, minimum: 0.25, source: "pre_edit_copper", method: "length_weighted_mode" },
          },
          pairs: [],
        },
      } as unknown as EditLedger,
      rules: {},
      baselineWidths: {
        VBUS_5V: { width: 0.5, minimum: 0.3, source: "pre_edit_copper", method: "length_weighted_mode" },
      },
    };

    const adapted = adaptRoutingKeep(keep, "freerouting", minimalReq("custom"), undefined, undefined, ["/LED_A", "VBUS_5V"]);
    expect(adapted.perNet).toContainEqual({ net: "/LED_A", widthMm: 0.25 });
    expect(adapted.perNet).toContainEqual({ net: "VBUS_5V", widthMm: 0.5 });
  });

  test("forwards explicit connect width into perNet for fill routers (freerouting / fab_router)", () => {
    const keep: RoutingKeep = {
      ledger: {
        plan: {},
        scope: {
          version: 1,
          nets: [],
          measured_widths: {},
          pairs: [],
        },
      } as unknown as EditLedger,
      rules: {},
      baselineWidths: {},
    };

    const adapted = adaptRoutingKeep(
      keep,
      "freerouting",
      minimalReq("KiCad project inputs"),
      undefined,
      { net: "/LED_A", width: 0.25 },
      ["/LED_A"],
    );
    expect(adapted.perNet).toContainEqual({ net: "/LED_A", widthMm: 0.25 });
  });
});
