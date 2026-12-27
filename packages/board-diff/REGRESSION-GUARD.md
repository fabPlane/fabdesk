# Targeted design regression guard preview

Use this read-only CLI to check whether changes between two saved KiCad directories
stay within a reviewed list of PCB references and nets. A pass covers only the
reported comparison. It gives no assurance about safety, DRC, routed connectivity,
schematic parity, unsaved edits, or the current production design.

## Run from the repository root

Record the design revision ID when reviewing the trusted baseline. For example,
run this once against the approved directory and retain its output separately.

```sh
bun -e 'import { captureDesignRevisionFromDirectory as capture } from "./packages/board-diff/src/design-revision"; console.log((await capture("./approved")).revisionId)'
```

Set `BASELINE` to that saved 64-character lowercase SHA-256. Recomputing it from
the comparison input on every run would defeat the stale-baseline check.

```sh
bun packages/board-diff/src/regression-cli.ts \
  --before ./approved --after ./candidate --baseline "$BASELINE" \
  --allow-ref R1 --allow-net GND --allow-net VCC --json
```

Omit `--json` for text. Both formats go to stdout. The CLI writes no files.
Keep both directories stationary during the check. Captures are repeated to
detect source changes, but reads are not atomic. JSON includes both revision
IDs and per-source SHA-256 hashes when capture succeeds. The ID covers the paths
and contents collected by `captureDesignRevisionFromDirectory`. Its normal
exclusions apply, including symlinks, hidden directories, exports, backups and
unrecognized file types. Use regular files in self-contained directories.

This opt-in CLI runs outside normal app usage. Set runtime and memory limits
for your environment. Repeated source captures can be expensive. In one demo
sweep, a roughly 70 MB board took 87 seconds and peaked at 2.3 GiB of memory.
An 84.8 MB board timed out at 90 seconds. The CLI imposes no file-size cap.

| Exit | Status | Meaning |
| --- | --- | --- |
| 0 | pass | All observed changes fit the supported scope, or the captured inputs are identical and valid for this preview. |
| 1 | fail | A recognized change exceeds the allowlist. |
| 2 | unverified | Invalid invocation, stale baseline, unreadable, ambiguous or unsupported input, or incomplete coverage of a change. This takes precedence over violations. |

## What the example permits

- R1 may change value, footprint, layer or pad geometry. Translation and rotation
  also require the ref and appear separately as movement.
- R1.1 may move from GND to VCC because both nets and R1 are listed. Moving
  R2.1 between the same nets fails. Unchanged participants need no permission.
- Copper records on GND and VCC may change anywhere on those nets. The check
  compares complete segment, arc, via and zone records by assigned net, including
  duplicates. It cannot attribute a trace to a particular ref or detect shorts.
- Flags repeat and match exact names. Omitted lists grant no changes of that
  kind. Unknown names are unverified. Permissions are ceilings, so a listed
  change need not occur.

## Coverage limits

Use one versioned PCB with unique references and Reference and Value properties.
The native parser supplies footprint placement, logical pins, net membership and
copper assignments. The guard checks those against the saved records and retains
physical geometry separately.

- Numbered nets require a consistent declaration and connected pad code/name.
  KiCad 10 named nets such as `(net "/GND")` work without a numeric table.
  Explicit net-zero copper is unassigned. Changing it always yields unverified.
- Via capping, filling, covering, plugging, tenting and zone layer connections
  remain part of the exact copper record and require the owning net.
- Physical pads may share a pin when their assignments agree. Conflicting
  assignments, including a mix of connected and unconnected, are unverified.
  Removing one of several identical logical pins still counts as a pad edit.
  Anonymous NPTH holes, circular plated holes and supported anonymous SMD pads
  contribute geometry only and must omit the net. Pad records retain teardrops,
  tenting, supported custom primitives and exact round or oval drills with
  optional offsets. Padless footprints are allowed.
- Unassigned zone placement edits and changes to opaque top-level `generated`
  or `constraint` records remain unverified even alongside an allowed edit.
- Placement supports direct `at` and unit-scale `transform` with translation and
  optional rotation. Missing coordinates stay absent when the parser reports
  no placement. A footprint without placement whose child coordinates are
  picked up as its position is unverified. The guard never guesses an origin.

The checks validate selected native fields,
not the entire KiCad grammar. New or removed components or nets, changed board
metadata, other captured source edits and unexplained byte changes can yield
unverified. Formatting changes can trigger findings.

A single flat schematic is optional. The report compares captured symbol values,
footprints, library IDs and placement. Directory capture supplies no authoritative
schematic pin membership. Labels and saved XML or netlist files cannot prove
freshness. **Any schematic change is unverified**, even an allowed value edit.
An unchanged or absent schematic leaves connectivity unchecked.

The CLI tests use temporary copies of the USB timer, FFC routing seed, mini
two-layer and enclosure boards alongside smaller cases. Run them independently with
`bun scripts/with-test-tmp.ts bun test packages/board-diff/test/regression-cli.test.ts`.
