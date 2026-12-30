# 3-axis CAM

An interesting feature we picked up from comments on X: from a mechanical part in the project
(enclosure lid, bracket, heat sink, motor mount), the agent plans 3-axis milling, picks cutters and
speeds/feeds, writes G-code for the user's controller, shows a toolpath preview per operation, and
writes a setup sheet — then regenerates when the part changes.

G-code is a project file for the operator to **verify on the machine before running**. fabPlane does
not stream programs to a controller.

## Tools

Agents get these with the optional MCP domain `cam` (`?domains=cam`, `fabdesk-core mcp --domains cam`, or
`FABDESK_MCP_V2_DOMAINS=cam`); the desktop calls them over its tool RPC.

| tool | what |
| --- | --- |
| `cam_plan` | Feature recognition, operation plan, cutter + speeds/feeds. Asks for missing controller / stock / workholding and stores `cam/profile.json`. |
| `cam_generate` | Write `.nc` (GRBL, LinuxCNC, Fanuc-style, or Makera), preview SVG/PNG, setup sheet. Regenerates when the part is stale. `machine: "carvera_air"` picks the Makera post, clamps spindle speeds to the machine and checks the stock against its work area. |
| `cam_preview` | Per-operation 3D toolpath (feed vs rapid) for the CAD / 3D tabs. |
| `cam_setup_sheet` | Markdown + PDF: stock, workholding, work zero, tools, feeds, cycle time. |
| `cam_pcb_mill` | 2-layer PCB milling for the Makera Carvera Air: isolation, drilling, via rivets, registration and flip, tabbed cutout. See [PCB milling on the Carvera Air](#pcb-milling-on-the-carvera-air). |

## Files

```
cam/profile.json          reusable machine / stock / workholding
cam/tools.json            editable cutter library (defaults written on first use)
cam/jobs/<part>/
  job.json                hashes, stale flag, sanity
  plan.json               operations
  <part>.nc               G-code
  preview.svg / .png
  setup.md / .pdf
  toolpaths.json          lines for the desktop preview
```

## Engine

The built-in 3-axis planner (TypeScript) is always used: face, pocket zigzag, slot, peck drill or
helical bore, outer contour with tabs. When FreeCAD is available, `cad_python` / `FreeCADCmd` can
extract holes and the bounding box from the live model (`packages/tools/src/cam/freecad-path.ts`).
FreeCAD's Path workbench is optional; missing FreeCAD does not fail planning.

- Multi-pass ops (face, pocket, slot, contour) rapid only to just above the surface the previous pass
  left (0.3–0.4 mm), then feed down into the new layer.
- A slot wider than the cutter is cut along its centreline, then widened with loops around it out to
  the finished wall (`slotRings`, stepover at most 90% of the cutter).
- STEP parts (`step-holes.ts`): a hole is a vertical cylinder whose faces are all concave, go all the
  way round, and open at the top face. Its diameter, centre and depth come from that cylinder's own
  placement and edges. Rounded outer corners, half-round slot ends, tilted cylinders and holes reached
  only from below are left uncut and listed in the solid's `notes` (shown by `cam_plan`).
- `checkSanity` also cuts a height map of the stock down as the program runs and fails the job
  (`rapidsClear: false`) when any rapid passes below stock that is still standing.

## Tests without FreeCAD

```sh
bun test packages/tools/test/cam.test.ts packages/ui/src/board/ToolpathPreview.test.ts
```

With a FreeCAD command on `PATH` (or `FREECAD_CMD`):

```sh
FREECAD_CMD=/path/to/FreeCADCmd bun test packages/tools/test/cam-freecad.test.ts
```

`cam-freecad.test.ts` skips cleanly when FreeCAD is not installed.

## Desktop

The CAD tab and the 3D tab show a per-operation toolpath overlay (blue feed, orange rapid) when
`cam/jobs/*/toolpaths.json` exists. Stale G-code is labelled after a part edit.

## Safety

Every `.nc` file and setup sheet starts with:

`VERIFY THIS PROGRAM ON THE MACHINE BEFORE RUNNING. fabPlane does not stream G-code to a controller.`

## Machine profiles

`CAM_MACHINES` in `packages/protocol/src/cam-machines.ts` is the list the core and the desktop share. It has one
machine so far:

| | Makera Carvera Air (`carvera_air`) | Source |
| --- | --- | --- |
| Work area | 300 × 200 × 130 mm | Makera product page; Carvera community docs |
| Spindle | 3,000–13,000 rpm | Carvera community docs ("anatomy of a Carvera") |
| Collet | 1/8 in (3.175 mm) | ships with the machine |
| Tool change | manual: `M6 T<n>` stops in the Tool state, then the machine measures the tool | Makera wiki (Air software: "change tool … automatic calibration"); firmware notes below |
| Highest feed written | 1,500 mm/min | **fabPlane cap**, not a machine figure |
| Clearance Z | 15 mm above work Z0 | fabPlane default |

## PCB milling on the Carvera Air

`cam_pcb_mill` turns Gerber + Excellon files into a set of Carvera G-code files for a 2-layer board, with a
preview and a setup sheet:

```
cam/pcb/<board>/
  inputs/                   Gerbers + drills exported from the board (when inputDir is not given)
  00-registration.nc        registration pin holes, through the blank into the spoilboard
  01-top-isolation.nc       top copper isolation (optional auto-level)
  02-drill.nc               holes by size, one manual tool change per bit; via holes enlarged for rivets
  03-bottom-isolation.nc    bottom copper, mirrored about the flip line (optional auto-level)
  04-cutout.nc              board outline with tabs
  preview-top.svg / preview-bottom.svg
  setup.md / setup.pdf      tools, holes, run order, flip procedure, rivets, warnings
  toolpaths.json            preview model for the desktop
  job.json                  inputs, settings (a later partial update merges over them), sanity, dialect check results
```

A one-sided board gets only the isolation, drill and cutout files. Inputs come from `inputDir` (any folder with the
files; KiCad X2 file-function attributes are read first, then the usual file names) or, by default, from a fresh
KiCad export of the project's board.

### What it does

| Step | How | Code |
| --- | --- | --- |
| Copper | Union of flashes, draws, arcs and regions per layer, clear polarity subtracted (GEOS) | `cam/pcb/geometry.ts` `copperGeom` |
| Isolation | Tool centre at `cutWidth/2` from copper, then `+ cutWidth × (1 − overlap)` per pass. V-bit width at depth is `tip + 2·depth·tan(angle/2)`. Climb by default (clockwise around copper, M3 spindle) | `isolationWidth`, `isolationOffsets`, `orientRing` |
| Placement | The board sits in the middle of a blank `board + 2 × margin` (10 mm default). X0 Y0 is the blank's front-left corner, Z0 the copper top | `planPcbJob` |
| Flip | The bottom side is mirrored about the blank's centre line (`flipAxis` `x`: left↔right, `y`: front↔back), so the blank lands on itself when turned over | `placeOnBlank`, `mirrorPoint` |
| Registration | Two pins on the flip line (they map onto themselves), off-centre along it so the blank fits only one way round; drilled `thickness + 4 mm` into the spoilboard | `registrationHoles` |
| Holes | KiCad's `ViaDrill` / `ComponentDrill` attributes say which hole is which; without them, plated holes up to 0.6 mm are vias and NPTH holes are mounting holes | `classifyHoles` |
| Rivets | Via holes are drilled at rivet outer diameter + clearance (1.0 + 0.1 mm by default). Via pads narrower than the hole or the rivet flange (1.8 mm) are reported | `rivetHoleMm`, `planPcbJob` |
| Drills | Holes grouped by cut size; each group gets the closest bit at most 0.05 mm under and 0.15 mm over; holes ≥ end mill + 0.2 mm are bored helically with the cutout end mill | `pickBit`, `groupDrills`, `holeMillSegs` |
| Cutout | Outline offset by the tool radius, stepdown laps; laps deeper than the tab top lift over the tabs (4 × 2 mm, 0.6 mm high by default) | `cutoutSegs`, `tabIntervals`, `ringSpans` |
| Checks | Every move inside the blank, nothing deeper than the registration holes, blank inside the work area, spindle and feed inside the machine's range (clamped with a warning), dialect check of each file | `checkPcbSanity`, `checkMakeraDialect` |

### Carvera G-code dialect

From the Makera wiki "Supported codes", the Carvera community firmware command reference and Makera's
open-source firmware and controller (read for interoperability notes, not copied):

- `G21 G90 G94 G17`; millimetres only (the community firmware halts on `G20`).
- `M6 T<n>` per tool. On the Air there is no changer: the machine waits in its Tool state for a manual change and
  then measures the tool on its tool setter, so no `G43` is written. Each change has a comment line naming the bit.
- `M3 S<rpm>` / `M5`. The spindle is stopped before every tool change.
- Programs end with `M2`: `M30` does nothing on Carvera firmware. `G28` is a move to the clearance position there
  (not homing), so it is not written.
- Auto-level, `autoLevel.mode`:
  - `controller` (default): the isolation files carry a comment with the grid to set in Makera Controller's Auto
    Leveling option, which the Carvera software runs before the file.
  - `in_file`: an `M495 X Y A B I J H` line (Makera's auto-level macro: lower-left corner, grid size, point counts,
    probe lift) before the first tool change of each isolation file. The machine asks for the wireless probe (T0).
    **Assumption:** that `M495` run from a file on the Air behaves as when Makera Controller sends it. Not yet checked
    on a machine.
  - `off`.
- Comments are whole-line `( … )` in ASCII; none sit inside a probing line.

### Not in this version

- Slots and routed holes in the drill file are listed as warnings, not milled.
- No copper clearing (rub-out) of large areas; isolation only.
- Board holes are drilled in one plunge at the drill feed (fine for 1.6 mm FR-1/FR-4 and small bits); only the
  deeper registration holes are pecked (1.5 mm steps).
- Feeds and speeds are fixed defaults, not derived from the bit and material.
- Only the Carvera Air profile. The Carvera (C1) has a tool changer and a 340 × 240 mm bed; adding it is a profile
  plus `atc: true`.
- The auto-level `in_file` mode and the manual tool-change flow have not been run on a real machine from these files.

### Desktop

The board's 3D tab has a **PCB milling (Makera Carvera Air)** section: machine profile and its limits, isolation
tool, depth, passes, overlap, rivet size, tabs, flip axis and auto-level mode, a Generate button that runs
`cam_pcb_mill`, and a top / bottom (flipped) toolpath preview with layer toggles for isolation, drills, via rivets,
registration and cutout. The form opens with the saved job's values and sends only the fields it shows; the
tool merges them over the saved settings, so values the form does not show (blank thickness, drill bits, feeds,
cutout tool) are kept. The job data and form helpers are in `packages/client-core/src/pcb-mill.ts`; the drawing
helpers are in `packages/ui/src/board/pcb-mill-model.ts`.

| Profile and top side | Bottom side, as cut after the flip |
| --- | --- |
| ![Carvera Air profile and top preview](screenshots/carvera-air/01-profile-and-top-preview.png) | ![Bottom preview](screenshots/carvera-air/02-bottom-preview-flipped.png) |

The screenshots are of the `PcbMillView` component rendered with the app's stylesheet by
`scripts/pcb-mill-studio.ts` (headless Chrome) from a real job on the `usb-timer` fixture board, not of the whole
desktop window.

### Tests

```sh
cd packages/tools && bun test test/cam-pcb.test.ts test/cam.test.ts
cd packages/ui && bun test src/board/PcbMillPanel.test.tsx src/board/ToolpathPreview.test.ts
```

The fixture in `packages/tools/test/fixtures/carvera-pcb/` is a KiCad export (Gerber X2 + Excellon) of
`packages/client-core/src/placement/fixtures/usb-timer.kicad_pcb`.
