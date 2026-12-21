import { parseSchematicIntentFromXml } from "@fabdesk/board-diff";
export function firmwareReport(xml: string, mcu: string) {
  const view = parseSchematicIntentFromXml(xml);
  const pinmap = view.nets.flatMap((n) =>
    n.nodes
      .filter((p) => p.ref === mcu)
      .map((p) => ({ ...p, net: n.name, peers: n.nodes.filter((q) => q !== p).slice(0, 32) })),
  );
  const straps = view.components
    .filter((c) =>
      [c.libId, c.value].some((id) => /^(?:.*:)?BME280(?:[_-].*)?$/i.test(id?.trim() ?? "")),
    )
    .map(({ ref }) => {
      const net = (pin: string) => {
        const matches = view.nets.filter((n) =>
          n.nodes.some((p) => p.ref === ref && p.pinNumber === pin),
        );
        return matches.length === 1 ? matches[0] : undefined;
      };
      const gnd = net("1"),
        vddio = net("6"),
        csb = net("2"),
        sdo = net("5");
      const valid =
        gnd &&
        vddio &&
        gnd !== vddio &&
        csb === vddio &&
        !view.ambiguities.some((a) => a.ref === ref);
      const address = valid && sdo === gnd ? "0x76" : valid && sdo === vddio ? "0x77" : null;
      const signals = [net("3"), net("4")].map((n) => n?.name ?? "");
      const conflicts = signals.filter(
        (s) =>
          address &&
          Array.from(s.matchAll(/0x[0-9a-f]{2}/gi)).some((m) => m[0].toLowerCase() !== address),
      );
      return {
        ref,
        address,
        signals,
        conflicts,
        connections: { ground1: gnd?.name, vddio6: vddio?.name, csb2: csb?.name, sdo5: sdo?.name },
        source: "Bosch BST-BME280-DS002 p.33",
        reviewRequired: true,
      };
    });
  return {
    mcu,
    pinmap,
    straps,
    ambiguities: view.ambiguities,
    scope:
      "Saved XML endpoints. Direct straps only. Pinmux, power integrity and firmware edits require review.",
  };
}
