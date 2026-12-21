# Fabdesk v2 design checks and handoff

These options use the existing v2 tools. For a field's full schema, use `project_status` with `help` set to the tool and field, for example `board_check.lint`. Coordinates and clearances are in mm.

## Part evidence

`part_describe` accepts any combination of a single library ID, an LCSC code and a project PDF. Example input follows.

```json
{
  "libId": "Device:C",
  "lcsc": "C12345",
  "datasheet": {
    "path": "parts/capacitor.pdf",
    "page": 2,
    "quotes": [{"rating": "rated voltage", "quote": "Rated voltage 10 V"}]
  }
}
```

Use the actual order code and quotation for your part. Availability comes from a timestamped public lookup. Review mode disallows live requests, and FABDESK_OFFLINE=1 disables the fetch. PDF extraction uses pdftotext from PATH and accepts a text PDF up to 32 MiB. The result includes the file hash, page, excerpt and quotation matches. The caller must confirm that the document, ordering code, rating conditions and CAD package belong together. Pin-to-pad compatibility still uses checkFootprintLibId.

## Electrical checks

Save a project-relative file beside the PCB, for example `board.intent.json`. This example uses illustrative limits only.

```json
{
  "source": "Example design brief",
  "rules": [
    {"kind":"block","name":"sensor","refs":["U1","C1"]},
    {"kind":"rail","net":"+3V3","budgetA":0.3,"loadsA":{"U1":0.1}},
    {"kind":"supply","source":"U1 p.4","ref":"U1","pin":"8","net":"+3V3","volts":3.3,"maxV":3.6},
    {"kind":"capacitor","source":"C1 p.1","ref":"C1","pin":"1","net":"+3V3","volts":3.3,"maxV":10},
    {"kind":"ldo","source":"U2 p.3","ref":"U2","inputPin":"1","outputPin":"3","inputV":5,"outputV":3.3,"amps":0.1,"thetaJA":90,"ambientC":40,"maxC":125},
    {"kind":"usb","ref":"J1","plusPin":"3","minusPin":"2","plusNet":"/D+","minusNet":"/D-"},
    {"kind":"decoupling","ref":"U1","pin":"8","cap":"C1","ground":"GND","maxMm":3},
    {"kind":"rf","ref":"AE1","marginMm":2},
    {"kind":"noCopper","ref":"L1","marginMm":0}
  ]
}
```

Run `board_check` with DRC enabled. Pass the reviewed file hash as `expectedIntentSha256` to refuse changes. The check records the hash, rules, findings and measured revision in verification evidence. Missing or ambiguous references and inconsistent XML and pad assignments leave checks unverified. Ratings, temperatures in °C, thermal resistance in °C/W and loads are declared inputs. The LDO estimate uses steady-state dissipation. Keepout checks use pad bounds plus margin across all layers. A same-net trace leaving a matching pad on its copper layer is exempt. Traces passing through the part still count. Overlapping zone envelopes require review.

## Layout and schematic edits

- `board_check` with `{"lint":{"ground":"GND","under":["L1"],"fanout":["U1"]}}` reports advisory escape, stub, fragment, acute-angle, branch and return-via findings. Placement uses the sum of net half-perimeters. Fanout reports independent straight exits through pad clearances. These candidates still need routing and DRC. The lint does not model plane continuity, zone contact or arc connectivity.
- `pcb_place` accepts an ordered `relative` array instead of absolute placements. Use `near` with an anchor and offset, `align` with an anchor and axis, or `grid` with refs, origin, pitch and columns. For a same-side bypass capacitor use `{"relative":[{"kind":"decoupling","reference":"C1","anchor":"U1","pin":"8","ground":"GND"}]}`. Check returned courtyard and outline findings.
- `schematic_edit` with `moveConnected:true` stretches wire endpoints during position-only symbol updates. Use `cleanup:true` alone to remove duplicate wires. Both compare live net membership before saving. Automatic labeled stubs refuse collisions. The arrays `sheets`, `hierarchicalLabels`, `buses` and `busEntries` use the selected native sheet. Inspect and verify the saved hierarchy after editing.

## Firmware and manufacturing

- `schematic_inspect` with `{"firmwareMcu":"U1"}` exports fresh XML and returns MCU pins, peers and direct BME280 address straps. Conflicting address labels are flagged. Unresolved straps, alternate functions and firmware edits remain for review.
- `board_export` with target `cam` compares the native BOM, position file and PCB by reference, value, MPN, LCSC, side and rotation. Missing BOM data leaves assembly comparison unavailable. A malformed CSV records an unavailable comparison and a reason in the audit.
- Targets `odb` and `ipc2581` use KiCad's native exporters. These and CAM accept a declared project `variant` and `dfmProfile` such as `jlcpcb-2layer-1oz`, `jlcpcb-multilayer-1oz` or the sourced minima supported by board_check.drillProfile. CAM applies the variant to assembly outputs. Use a separate outDir per package. The audit records the revision, readiness verdict, engine, variant, artifact hashes and requested drill, ring and spacing screen. Confirm other manufacturing limits with the fabricator.
