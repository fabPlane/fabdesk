# Operating-point corners with sim_run

Enable the optional `sim` domain. Use the saved schematic's **exported** node and component names. For a 5 V divider with R1 = 1 kΩ above OUT and R2 = 3 kΩ below it, call `sim_run` with

```json
{
  "corners": {
    "targetNode": "OUT",
    "minV": 2.5,
    "maxV": 3.75,
    "cases": [{"V1": 5}, {"R1": 3000}, {"V1": -4, "R2": 1000}]
  }
}
```

Each case starts from the same native KiCad SPICE export. Unspecified values retain their nominal values. These cases produce 3.75 V (PASS), 2.5 V (PASS) and −2 V (FAIL). Comparisons include both endpoints and use the returned voltage without additional rounding or tolerance.

With `corners`, analysis defaults to `op` and engine to `ngspice`. Other supported analysis or engine selections return UNKNOWN. Without `corners`, the ordinary spicey default and export/report behavior remain unchanged.

## Limits

- Supply 1–16 cases with 1–16 exact overrides each. Use finite JSON numbers in ohms (0.001 through 1,000,000,000) or DC volts (−1000 through 1000, including zero). Thresholds have the same voltage limits and minV ≤ maxV. Invalid request shapes or bounds are argument errors.
- Root schematic up to 8 MiB. Export up to 16 KiB and 64 components, with at least one resistor and one voltage source. All nodes must connect to ground through the network. Sources must have distinct positive terminals and negative terminal 0. No self-connections.
- Exact unique uppercase R or V followed by 1–6 digits without a leading zero. Node names are ASCII letters followed by letters, digits or underscores (32 characters total), or positive integers of up to nine digits without leading zeros. Match spelling exactly. Reject case collisions and GND. Ground 0 cannot be the target.
- Only printable ASCII, tabs and LF or CRLF. Ignore blank lines and surrounding horizontal whitespace. Require `.title KiCad schematic`, then device lines, then `.end`. Each line contains reference, two nodes and numeric value. Voltage sources optionally take DC before the value. Nominal values accept a signed integer with optional fractional digits, optional E exponent (1–2 digits, optional sign) and optional suffix u, m, k, meg or g, case insensitive (M means milli). The same SI limits apply after scaling.
- No comments, models, includes, control blocks, expressions, other directives or device types. The runner rebuilds the validated network with internal node names and runs one case at a time with ngspice startup files disabled. One 15-second deadline covers discovery, export and all cases. Cancellation propagates to the active process.

## Evidence and scope

The response includes the request, SHA-256 hashes of the root schematic and raw export when available, and zero-based results with voltageV and status. PASS requires a complete sweep inside the range. A complete sweep with any violation gives FAIL. Unavailable tools, unsupported exports, unresolved references or nodes, timeout, warnings or missing or unreliable results give UNKNOWN even if earlier cases completed. Caller cancellation stops the tool.

This checks only what KiCad exported. It cannot validate omitted components or guarantee coverage of the schematic hierarchy. The schematic hash covers the root file only. Temporary exports and simulator files are removed. No project exports or reports are written.
