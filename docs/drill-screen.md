# Drill screening in board_check

Every DRC invocation screens the same saved PCB revision and returns `drillScreen` alongside native DRC. The full measurement is stored in the corresponding DRC report, including for alternate boards. A normal violation remains a successful tool call so the agent can inspect and repair the design. Check `coverage` to distinguish measured, skipped and incomplete work. No export is blocked.

Without a profile the tool reports observed minimum rings and wall-to-wall gaps in millimetres with status `unassessed`. Never infer a factory or copper weight from a board's layer count. When the user or build specification confirms a JLCPCB 1 oz process, choose `jlcpcb-2layer-1oz` or `jlcpcb-multilayer-1oz`. An incompatible layer count yields `profile_mismatch`. The caller must confirm the copper weight. The presets use [JLCPCB's published capabilities](https://jlcpcb.com/capabilities/pcb-capabilities) as read on 2026-12-17.

| Nominal minimum in mm | Two layers | Four or more layers |
| --- | ---: | ---: |
| Plated component ring | 0.18 | 0.15 |
| Via ring | 0.05 | 0.05 |
| Gap involving a pad hole | 0.45 | 0.45 |
| Via-to-via gap | 0.20 | 0.20 |

The ring limits are minima. For mixed via and component holes the screen conservatively applies the pad gap. Check with the fabricator before accepting a deviation.

For other processes supply all four minima with their source. This example uses fictional limits for a test fixture.

```json
{
  "drillProfile": {
    "source": "Test fixture, revision 1",
    "platedRingMm": 0.2,
    "viaRingMm": 0.1,
    "padHoleGapMm": 0.5,
    "viaHoleGapMm": 0.3
  }
}
```

Inspect the worst objects and coordinates for each rule. Check component holes against the mechanical drawing before changing a land or moving nearby vias. Repeat with the same profile after edits. The tool never writes the profile into project rules.

Only nominal centered round through holes and simple lands are assessed. Slots, offset holes and other unsupported geometry can leave checks incomplete. Inspect skipped counts even when violations are present. Via processing separately uses the existing fill and cap classifier. Its count includes edge overlaps as well as holes centered in lands. Confirm these requirements with the supplier.

`within_limits` covers the measured drill rules alone. Copper clearances, actual plotted geometry, return paths and power delivery need independent verification. Do not claim fabrication readiness from this screen.
