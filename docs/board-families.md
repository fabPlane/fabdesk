# Board families: blocks and a variant manifest

A board family is one design that ships as several boards: most of the circuit is the same, and a few
parts of it (the companion computer, the flight-controller chip) differ per variant. This document
describes how a family is written, how it is built into ordinary fabdesk projects, and what fabdesk
still needs before the idea is useful to a person.

**Status: prototype.** `packages/board-family` holds the library, an example family and its tests. No
tool, API or screen uses it yet. The example's netlists pass the protocol schema and the compiler's
structural checks (`checkNetlistJson`, `validatePlacements` in `vendor/fab_pcb/packages/compile`). They
have not been compiled by fabdesk's own compiler. Two variants were built and routed with stock KiCad
as a trial (see "Trial boards"). The compute blocks use stand-in connectors, so nothing here is
hardware you can order.

## The model

| Term | Meaning |
|---|---|
| Block | A reusable piece of circuit: parts, nets, positions relative to its own origin, and named ports. It has a version and a content hash. |
| Port | A net the block exposes. A port has a kind (power, ground, signal) and, for logic signals, a voltage level. |
| Interface | A named set of ports. Blocks that implement the same interface can replace each other. |
| Slot | A place on the board that holds one block: an origin, a reference range and, when the block can vary, the interface every option must implement. |
| Family | Slots, the board nets that join their ports, the board size, and the list of variants. |
| Variant | A choice of one option for each slot that has more than one. |
| Lock | A record, saved with each built variant, of which block (and which hash) filled each slot. |

A family is TypeScript today (`FamilyDef` in `packages/board-family/src/types.ts`) because a block that
takes a parameter is naturally a function: `fmu("STM32H743VITx")`. A JSON form for hand-written and
agent-written families is a later step; the build only needs the resolved data.

## Two kinds of variation

They need different machinery, and a family should say which one a variant is.

- **Part swap on the same footprint.** The STM32H743 and STM32H753 have the same pin table, so the swap
  changes one line of the bill of materials and no copper. This is an assembly variant of one board.
  `comparePinmaps` decides whether two parts qualify from their symbol pin tables.
- **Block swap.** A Rockchip module and a Qualcomm module share neither connector nor logic level. The
  slot's nets and layout change, so this is a second board that shares most of its design with the first.

## Build rules

`buildVariant(family, variant)` returns a `circuit.netlist.json` (the protocol's `NetlistFile`), a lock,
and a list of issues.

- **References are allocated per slot.** A slot with `refBase: 400` names its parts `U401`, `C401`,
  and so on. Changing the block in one slot never renames a part in another, which is what lets
  placement and copper be matched by reference later.
- **Net names.** A net bound to a port takes the family net's name (`MAVLINK_TO_FMU`). A net private to
  a block is named `/slot/NAME`, so two instances of one block never collide.
- **Placement.** Each part is placed at the slot origin plus its position in the block. A slot's
  `rotation` turns the whole block about the slot origin, so one block can face any board edge; a part's
  own `rotation` adds to it. Rotation is counter-clockwise, as KiCad shows it.
- **Provenance.** Every component carries `Family`, `Slot` and `Block` fields.

Issues the build reports:

| Code | Severity | Meaning |
|---|---|---|
| `interface_mismatch` | error | The chosen block lacks a port of the slot's interface, or has one the interface does not name. |
| `level_mismatch` | error | A family net joins signal ports at different voltages. |
| `unbound_port` | error | A block wires a port that no family net connects. |
| `unwired_port` | error | A block declares a port that none of its nets connects, without listing it in `unusedPorts`. |
| `duplicate_ref` | error | Two slots allocate the same reference because their `refBase` ranges overlap. |
| `missing_selection`, `unknown_option`, `unknown_endpoint`, `duplicate_endpoint`, `unknown_part`, `ref_overflow` | error | The family or a block is inconsistent. |
| `placeholder_pinmap` | warning | The block's pin numbers were not taken from the part's symbol or datasheet. |

## Tracking changes across variants

Each variant's lock stores the content hash of every block it was built from. `staleSlots(previous,
current)` compares saved locks with a fresh build. Editing a block that every variant uses reports
every variant; editing one compute option reports only the variants that select it. This is the whole
of "changes track between variants" at the circuit level: one source, and a list of boards that are
behind it.

`familyReport` compares each variant with the first one: parts added, removed and swapped in place,
nets that differ, placements kept, and whether any net differs among the parts of unchanged slots. When
that last list is empty, the unchanged slots see the same connectivity in both boards, which is the
condition for carrying their copper over.

## The example: `packages/board-family/examples/compute-fmu`

A 62 x 40 mm, four-layer board with two USB-C ports, a companion-computer module and an STM32 flight
controller. The Qualcomm variant is 67 mm wide, because its module connectors are 5 mm longer.

| Slot | Block | Varies |
|---|---|---|
| `usb_compute`, `usb_fmu` | USB-C device port, used twice | no |
| `power` | Two USB inputs OR-ed by diodes, 3.3 V regulator | no |
| `fmu` | STM32 LQFP-100 core, SWD header, USB, UART | H743, H753, F765 |
| `compute` | Module socket implementing `compute-slot/1` | Rockchip RK3566, Qualcomm QCS6490 |

Run `bun run --cwd packages/board-family example` to rebuild `variants/`; a test fails when the
committed output differs from a fresh build. `variants/README.md` is the generated report, and each
variant folder has a `placement.svg`: a sketch of part positions with rough body sizes, not a render of
a KiCad board.

What swapping Rockchip for Qualcomm did:

- One slot changed. The other four slots kept the same blocks, references and positions: 24 of 29 parts
  are untouched.
- The board grew 5 mm to the right; nothing in the other slots moved.
- The Qualcomm block added three parts. Its module has 1.8 V logic, so it carries its own level shifter
  and still offers the 3.3 V UART the interface promises. Without the shifter, the build fails with
  `level_mismatch`; a test covers this.
- Ten nets differ, all because they touch the compute connector. No net differs among the parts of the
  unchanged slots.

What swapping the H743 for the H753 did: one component value changed, no net and no placement.
`comparePinmaps` finds the two pin tables identical, and finds the F765 on the same pin numbers with four
renamed pins (`PC2_C`, `PC3_C`, and the two `VCAP` pins).

What is real and what is not:

- The STM32, USB-C, regulator, level shifter and SWD header use symbol names, pin numbers and footprint
  names read from KiCad's stock libraries (kicad-symbols and kicad-footprints, tag 9.0.0).
- The compute modules are stand-ins: a pair of generic 60-pin or 80-pin board-to-board connectors,
  20 mm apart, with invented pin numbers. Both blocks are marked `placeholder`, and every variant
  carries the warning.
- The circuit has had no electrical review.

## Trial boards

The Rockchip and Qualcomm variants were also built into real KiCad boards, outside fabdesk's own path:
stock KiCad 9.0.9 scripting loaded the footprints, placed them (with rotation) and assigned the nets; a
ground plane was added on an inner layer; and Freerouting 2.4.1, the jar fabdesk pins, routed them.

- Every pin in both netlists found a pad on its footprint.
- Both boards routed completely: no unconnected items in KiCad's design-rule check.
- The remaining errors are track-width findings: the router's 0.112 mm segments against a 0.12 mm
  minimum (16 on the Rockchip board, 21 on the Qualcomm one), which is a rule-setup mismatch.
- The first Qualcomm run had two courtyard overlaps around the level shifter. That was a mistake in the
  block's positions, since fixed. A build-time check would have caught it (item 6 below).
- The two boards were routed independently, so their copper differs everywhere, including in the slots
  they share. Carrying copper over is item 3 below and is still untested.

These boards are not in the repository, and this is not how fabdesk compiles a project.

## What fabdesk needs

Found by building the example, in the order I would do them.

1. **A family build that creates projects.** The prototype writes netlist files. A `family_build` step
   should create or update one fabdesk project per board variant, save the lock in it, and record the
   family in `fabdesk.json` (`ProjectManifest` has no field for it) so Home can group the boards.
2. **Verified module parts.** KiCad's stock libraries have no Rockchip, Qualcomm or Compute Module 4/5
   parts, which is why the example uses stand-ins. Each module needs a symbol, footprint and pin map
   from its datasheet, registered through the netlist's `libraries`. `board_release` should refuse a
   variant that still has a `placeholder` block.
3. **Layout carry-over between variants.** Not tried here; it needs the PCB bridge. The plan: copy the
   base variant's routed board, compile the new variant's netlist into it (`rebuild: "preserve"`,
   matching by reference, deleting footprints that left), lock the copper of unchanged slots, and route
   only the nets the report lists as changed (`route_run` already takes a net list and respects locked
   copper). Whether preserved copper survives a connector change next to it is the open question.
4. **Assembly variants on one board.** The H753 variant is the same copper as the H743 one and should
   not be a second project. It should be a KiCad 10 design variant of the same board, with a bill of
   materials and position file per variant. fabdesk has no variant concept in its BOM or release tools.
5. **Rotation and side applied by the compiler.** A part and a slot can now carry a rotation, and the
   build writes `rotationDeg` into `board.placements` (the example turns both USB-C blocks so the
   receptacles open at the left edge). The compiler in `fabPlane/fab_pcb` accepts the field but does not
   apply it: it only translates footprints, so a compiled board would still have them unrotated. That
   needs a change to `placeFootprints` there. Side (front or back) is not modelled at all yet.
6. **Slot regions.** A slot should own a rectangle. The build can then report a block that does not fit
   (the 80-pin connectors are longer than the 60-pin ones) instead of leaving it to design-rule checks.
7. **Routing constraints that travel with a block.** USB pairs and their impedance belong to the block
   that defines them. Today differential pairs are an option of each routing request, with no place in
   the netlist file.
8. **No-connects in the protocol schema.** The compiler accepts `netlist.noConnects`; the protocol's
   `NetlistFile` does not list it, so a family cannot mark the unused USB-C `SBU` pins or spare module
   pins through that type.
9. **Family views.** A bill of materials across variants (common lines once, differing lines per
   variant), a table of check results per variant, the stale list from `staleSlots`, and the existing
   board diff run between two variants of a family.
10. **Pin tables from the library.** `comparePinmaps` needs each part's pin table. The example carries
    three copied from KiCad; the bridge's library search should supply them for any symbol.
11. **Mechanical parts of a block.** A module is held by its connectors and by standoffs, and nothing
    tall may sit under it. A block cannot yet carry mounting holes, the module's outline or a height
    keep-out; `board.holes` exists only at board level.

Not planned yet: carrying a hand edit of one variant's layout back into the block so the other variants
pick it up. Every tool surveyed stops short of this; it becomes possible once item 3 works and a
block's layout is stored with the block.
