# Verify the saved KiCad project

The same checks work after a shell edit, native edit or routing job. Save first. Keep DRC, schematic parity, ERC, mechanical requirements and assembly checks separate.

## Inspect an electrical path

Pass this query to `schematic_inspect`.

```json
{"traces":[{"pin":"U1.18","targetNet":"+5V","maxHops":3}]}
```

The result reports direct membership, one shortest passive path, or unknown. The search follows fitted two-terminal R, L and FB references. Read the values and intermediate nets. A high resistance, ground path or disabled jumper cannot establish that the rail works. Inspect the actual device data and operating conditions separately.

## Verify a mating target

Pass independently specified pad targets to `board_check`. Set the required side in board coordinates.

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
{"action":"diagnose","pathPairs":[{"p":"D+","n":"D-","pPads":["J1.1","R1.1"],"nPads":["J1.2","R2.1"]}]}
```

Use `board_route` for each branch. Explicit paths require centerline contact. They count planar distance with zero via barrel length. An unknown result needs inspection. A contract adding stack-up or contact length requires its own measurement.

## Check the assembly export

Run `board_export` for `pos` with `includeJlcPos: true`. Compare the returned failure list with `exports/placement-verification.json` and the marked `exports/placement-overlay.svg`. Verify each missing vendor footprint independently. The simulation uses copper from Gerbers and available assembly footprint evidence. It cannot certify a separately edited CSV or a manufacturer's final placement.
