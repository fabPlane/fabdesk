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

## Check the assembly export

Run `board_export` for `pos` with `includeJlcPos: true`. Compare the returned failure list with `exports/placement-verification.json` and the marked `exports/placement-overlay.svg`. Verify each missing vendor footprint independently. The simulation uses copper from Gerbers and available assembly footprint evidence. It cannot certify a separately edited CSV or a manufacturer's final placement.
