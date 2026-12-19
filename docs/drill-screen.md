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

## Electrical and exported copper checks

During DRC, `board_check` also returns an independent `electrical` summary. Inspect the detailed lists in the DRC report. Start with missing candidates, large distances, unequal layer sets and large length differences. Compare them with the design requirements before making changes.

- Candidate pairs come from net names. Each leg includes the sum of straight track lengths, layer set and via count. Branches count toward the total. Arcs and via barrels do not. Series parts split paths. Use `board_route` with `action=measure` and explicit `pathPairs` for endpoint checks.
- Supply pads on fitted U references are matched to the closest fitted C pad on the same rail with another pad on a ground net. Known values above 22.5 µF are excluded. This straight-line distance cannot establish loop inductance or whether the capacitor serves that pin.
- Supply `railAmps` by exact net name when loads are known. Each layer shows the narrowest straight segment, its position and an IPC-2221 estimate for the full load and a 20 °C rise if saved copper thickness is available. Trace the current path through branches, vias and pours before judging a narrow segment. Power delivery remains unchecked.

`board_export` with `target=cam` screens the fresh package without assuming a supplier. Keep the separate `verifyGerbers` render comparison when needed. To evaluate saved plots against a confirmed process, pass the returned output directory to `board_check`. For example, a four-layer 1 oz order with a specified 3 A rail could use

```json
{
  "camDir": "exports/cam",
  "drillProfile": "jlcpcb-multilayer-1oz",
  "railAmps": { "+3V3": 3 }
}
```

Use a single flat KiCad export or sibling `gerbers/` and `drill/` directories under the project. The DRC report records input hashes. Re-export after edits. A saved folder can be stale even when the pad locations still match.

- The screen builds connected groups from touching copper and plated drills, then probes saved pad centers. Inspect missing probes alongside opens and shorts. The screen checks expected drill centers but does not simulate material removal, plating or drill tolerances. Tiny overlaps, intentional net ties and offset holes require review.
- For each hole the screen measures the nearest unrelated copper within 1 mm separately on outer and inner layers. It reports the worst location per category in Gerber mm with Y up. The JLCPCB presets above use 0.28 mm outer and 0.30 mm inner for component PTHs and 0.20 mm for vias and NPTHs. Custom drill profiles leave these additional limits unassessed.
- For outer-layer pair tracks the screen samples the adjacent copper at intervals up to 0.05 mm along saved straight centerlines. Exception lengths are totals by signal, adjacent layer and underlying net or gap. Review transitions and intentional power references. Sampling does not measure coupling, impedance or return-current continuity.
- Readback targets positive metric KiCad X2 copper, common flashes, straight circular strokes, polygon regions and separate metric absolute PTH and NPTH drills at the board origin. Unsupported features such as curved strokes, clear polarity or blind vias, incomplete layer sets and size or processing limits can yield `unavailable`. Input files are limited to 16 MiB combined. Check coverage before interpreting results.
