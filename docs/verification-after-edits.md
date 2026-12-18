# Verify the saved KiCad project

The same checks work after a shell edit, native edit or routing job. Save first. Keep DRC, schematic parity, ERC, mechanical requirements and assembly checks separate.

## Inspect an electrical path

Pass this query to `schematic_inspect`.

```json
{"traces":[{"pin":"U1.18","targetNet":"+5V","maxHops":3}]}
```

The result reports direct membership, one shortest passive path, or unknown. The search follows fitted two-terminal R, L and FB references. Read the values and intermediate nets. A high resistance, ground path or disabled jumper cannot establish that the rail works. Inspect the actual device data and operating conditions separately.

## Verify a mating target

For a quick check after any edit, set `drc: false` with `mating` or `pinChecks`. This reads the saved PCB and returns its SHA-256 without changing the prior DRC report. ERC runs only if explicitly requested in this mode.

Use `board_check` with `mating` for a dimensioned drawing. Supply board coordinates in millimetres. No net names are required. An elongated pad can be rotated around its correct center and still miss its intended contact area.

```json
{
  "mating": [{
    "ref": "J1", "side": "F.Cu", "toleranceMm": 0.01, "toleranceDeg": 0.1,
    "pads": [
      {"pad":"1","x":120,"y":103,"axisDeg":90},
      {"pad":"2","x":120,"y":99,"axisDeg":90},
      {"pad":"3","x":122,"y":97,"axisDeg":0}
    ]
  }]
}
```

The axis is the long dimension of the saved copper land in KiCad board coordinates. Horizontal is 0°, vertical is 90° and reversing by 180° gives the same axis. Supported shapes are elongated rectangles, rounded rectangles and ovals. Square, circular or custom pads have no supported long axis. Omit `axisDeg` to check centers only. Orientation cannot establish pin polarity.

For misplaced centers, the checker fits a rotation and translation to the named pad correspondences. It reports a candidate footprint origin and absolute angle only if the fit meets every center tolerance on the requested side. Check three non-collinear pads where possible. When all requested axes also agree after rotation, the result includes proposed `pcb_place` arguments. A minimum RMS error above tolerance rules out every rigid pose. An inconclusive fit produces no placement. The tool never applies it. Check clearance and routing before moving anything, then verify again. Full contact measurements are in `reports/drc.json`, together with the PCB revision. A clean DRC and a mating mismatch can coexist.

Use `pinChecks` to verify net assignments alongside mechanical targets.

```json
{"pinChecks":[{"pad":"J1.1","net":"A","position":{"x":120,"y":103,"side":"F.Cu","toleranceMm":0.01}}]}
```

Check at least two asymmetric pads. For a missing footprint, pass `dryRun: true` to `pcb_update_from_schematic` with a proposed pose. Each pose can carry the same pin checks.

```json
{"dryRun":true,"preview":[{"ref":"J1","libraryFile":"Local.pretty/Probe.kicad_mod","x":120,"y":100,"rotation":90,"side":"F","pinChecks":[{"pad":"J1.1","net":"A","position":{"x":120,"y":103,"side":"F.Cu","toleranceMm":0.01}}]}]}
```

The preview maps schematic pin numbers, reports unpaired pins, checks the proposed pad centers and lists courtyard conflicts. A missing courtyard limits coverage. The preview cannot clear an ERC block or prove mechanical fit.

## Measure connected copper

```json
{"action":"measure","pathPairs":[{"p":"D+","n":"D-","pPads":["J1.1","R1.1"],"nPads":["J1.2","R2.1"]}]}
```

Use `board_route` for each branch. Explicit paths require centerline contact. By default they count planar distance. Set `viaMm` inside a pair to include a specified length per via traversal during shortest-path selection. Plated pads add zero. Use `diagnose` to include DRC and open-net analysis. Offset contacts and arcs may need separate inspection.

## Check via drills

`board_check` measures the smallest drill for each via type independently of annular ring and hole spacing. The built-in profiles leave the diameter limit unspecified. Supply confirmed minima in a custom `drillProfile` using `viaDrillMm` for through vias, `microviaDrillMm` for microvias and `blindViaDrillMm` for blind or buried vias. The report includes the count below the limit and the location of the smallest hole. Ring and spacing checks for partial-stack vias still require separate review.

## Check the assembly export

Run `board_export` for `pos` with `includeJlcPos: true`. Compare the returned failure list with `exports/placement-verification.json` and the marked `exports/placement-overlay.svg`. Verify each missing vendor footprint independently. The simulation uses copper from Gerbers and available assembly footprint evidence. It cannot certify a separately edited CSV or a manufacturer's final placement.

## Inspect a working file from a script

The desktop supplies `FABDESK_CLI` to agent shells. The `inspect` command reads a saved PCB locally, including an uncommitted copy. It works without loopback access or credentials. Use selectors for small answers.

```bash
"$FABDESK_CLI" inspect --all > layout.json
"$FABDESK_CLI" inspect --pad U1.18
"$FABDESK_CLI" inspect --from J1.1 --to U1.2 --via-mm 1.6
"$FABDESK_CLI" inspect --board candidate.kicad_pcb --net /D+ --net /D-
"$FABDESK_CLI" inspect --request @contacts.json
```

Use `--all` or `{"all":true}` to read all referenced components, pads (including unassigned lands), straight segments and vias in one call. Check `arcNets` and `zoneNets` for copper outside the segment list.

For one connection use `--from` and `--to`. Batch several with `{"paths":[{"from":"J1.1","to":"U1.2","viaMm":1.6}]}`. Check each result for an error before using the length. Both endpoints must be unique and on the same net. Arcs, zones and missing centerline contact require separate inspection.

A request can combine `references`, `pads`, `nets`, `pinChecks`, `mating`, `paths` and `pathPairs`. Each invocation reads the current bytes and returns their SHA-256. Check the reported missing selectors, DNP flags and individual results. The segment list excludes arcs and zones. Pad dimensions describe the base land. Review custom stacks and shapes in KiCad.

For live tools, active local project runs use the core agent schemas through `fabpcb tool`. Append `--ui` for desktop RPCs. Use direct MCP when the shell cannot reach the desktop. Supervised and constrained sessions keep their existing access.

## Review a repair

Run PCB checks before and after an edit when the baseline matters. On comparable checks, the agent sees new findings first within each category, even with a low result limit. The desktop's saved findings list can filter to new PCB findings. The original report order and board links remain intact.

Comparison uses rule, severity and affected item identities, falling back to descriptions and positions when IDs are unavailable. A regenerated ID may look new. A finding no longer listed could also reflect a changed exclusion. The comparison describes the reports and cannot establish that the circuit works. The first check, an older unsupported report, a different check scope or changed project dependencies provides no comparison.

## Apply a route from Python or another script

Use the same board hash from `inspect` as `expectedPcbRevision` in a candidate file or the tool call. Put one path per continuous layer and width in the project-relative JSON file. Endpoints and intermediate points may be pad names or absolute millimetre coordinates. For example, save the following as `route.json` in a suitable project.

```json
{"paths":[{"net":"SDA","layer":"F.Cu","width":0.2,"points":["J1.3",[12,5],[13,6],"U1.7"]}]}
```

Call `pcb_copper` with `{"candidateFile":"route.json","checkDrc":true}`. Add `removeNets:["SDA"]` only for a complete reroute. Every removed net needs a named replacement unless you explicitly request deletion. The file also accepts ordinary tracks and vias. Layer changes require explicit vias or plated pads. Choose exact coordinates when several physical pads share a number. FabDesk checks the pad, net, layer and revision before replacing copper. Review the resulting DRC and check any separate length or impedance requirements.

## Comparing saved experiments

Inspect as many saved layouts as needed against one baseline. Each delta compares directly to the baseline. The command reads files without selecting or adopting a winner.

```sh
"$FABDESK_CLI" inspect --symbol Device:R --footprint Resistor_SMD:R_0603_1608Metric
"$FABDESK_CLI" inspect --screen --intent board.intent.json
"$FABDESK_CLI" inspect --board board.kicad_pcb --compare a.kicad_pcb --compare b.kicad_pcb --all > trials.json
```

Library lookup uses the shell's KICAD_SYMBOL_DIR and KICAD_FOOTPRINT_DIR. Check missing IDs and confirm library datasheet references against the actual part and revision. Project library overrides may differ.

The optional intent file can contain, for example, `{"source":"prototype load budget","railAmps":{"VCC":0.4},"minWidthMm":{"VCC":0.25}}`. Supply your own sourced limits. The full-current estimate uses IPC-2221 at 20 °C rise when copper thickness is available. Check branch currents and parallel paths independently. Courtyard coverage alone cannot establish mechanical fit. Review ambiguous references before relying on component or pad differences. Straight copper totals include branches and omit arcs and zones.

For routed alternatives, use the candidate paths returned by board_route with adopt=never. Large baseline DRC lists are sampled inline with totals and a scoreReport path. Repair reports retain full pass scores. Use board_revision for checkpoints and restoration if experimenting in place. Run live checks on the chosen board.
