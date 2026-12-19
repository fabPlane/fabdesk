# Automatic STEP models in the assembled preview

Open **3D** and select **Assembled**. The first pass can use the local library and cache offline. During online completion, FabPlane fetches missing supported files and regenerates the preview. Open **Model sources** to see which references use each source. Hover over a provider for its URL.

- **Manufacturer** uses a STEP file published by the part maker. The initial catalog covers Espressif ESP32-S3-WROOM-1, ESP32-S3-WROOM-1U, ESP32-WROOM-32E and ESP32-WROOM-32UE. An OEM file can replace the default library geometry in the preview.
- **Supplier** uses a model linked to one or more specific ordering codes by EasyEDA. This covers selected USB-C connectors, buttons, LEDs, regulators, resistors and capacitors when no local library model resolves.
- **Family example** uses the [KiSwitch MX plate model](https://github.com/kiswitch/keyswitch-kicad-library) for CPG151101D05 when needed. Housing, stem color and clearances can differ. This example cannot close a missing-model gap in enclosure checks.
- **Board library** counts the remaining fitted references with exported geometry. A body count measures mesh presence, not model accuracy or physical fit. Always check the ordered part's drawing.

The catalog matches a top-side KiCad footprint and a recognized part number or ordering code. An explicit conflicting MPN blocks substitution. Custom paths, hidden models, multi-model footprints, adjusted transforms, duplicate references and DNP parts stay untouched. Downloads only affect temporary preview copies. The saved PCB and its native mechanical verification remain independent.

## Discovery beyond the built-in catalog

Online completion can retrieve additional models without new code for each part.

- An explicit MPN can be searched on JLCPCB. A unique exact match provides an LCSC ordering code. A saved LCSC code skips the search. EasyEDA must confirm the code and any explicit MPN and provide one 3D asset. This is supplier CAD.
- An Adafruit product ID such as `Adafruit 3006` in the MPN, value or project accessory name selects a unique STEP file in the [manufacturer repository](https://github.com/adafruit/Adafruit_CAD_Parts). The download uses the indexed commit and is verified against the Git blob hash. For an Adafruit 3006 MAX98357A accessory, notes beginning with a socket reference such as `J3.` can place the measured module over a matching seven-pin socket. A complete 2.54 mm pad row adds a KiCad header and a 3.5 mm pitch terminal block as family examples. Missing assets retain the estimate.
- A newly discovered ordering code can inherit a reviewed placement only when the footprint and STEP SHA-256 both match. Otherwise export notes report a cached file for placement review and keep the existing geometry. No automatic placement is inferred from package names alone.

Online lookup sends explicit MPNs to JLCPCB, ordering codes to EasyEDA and asset requests to their hosts. It never uploads the project, paths or reference list. Local-only resolution makes no requests. Downloads reject redirects, oversized responses and incomplete STEP files. The [reviewed catalog](../packages/kicad/src/part-catalog.ts) uses pinned SHA-256 digests. New assets are checksummed in the local cache. Unsupported parts retain the normal library, estimate or missing-model behavior.

## Live downloads and automatic alignment

In **Assembled**, the activity panel shows active references, provider and model name during online lookup, download and alignment. Collapse the panel to free canvas space. After export, **Model sources** records which meshes loaded.

The [archive manifest](../packages/kicad/src/vendor-archives.ts) includes Raspberry Pi Pico, Pico W and Pico 2, plus Seeed Studio XIAO SAMD21, RP2040, nRF52840 Sense, ESP32S3 and ESP32S3 Sense. Both the archive and its selected STEP stream must match the reviewed hashes. The extractor never writes archive paths.

For eligible top-side parts, KiCad measures temporary STEP probes. The resolver checks metric chip resistor and capacitor dimensions against pad spacing, registers single-row 2.54 mm socket tails and four-lead 6 mm switch patterns, and checks numbered direct-solder pad rows on Pico 2 and XIAO RP2040. Unknown polarity, unsupported packages and incompatible pad patterns keep the normal preview with a review note. The process computes placement for visualization only. Native fit checks still use the saved design.

## Indicator and module placement

- For 3 mm through-hole indicators C85161, C84774 and C440403, the supplier file checksum, cathode orientation, lead tips and numbered holes must agree. The two colors that share a STEP body get different lens materials in the export copy.
- A unique front-side Teensy 4.1 L/R pair of 24-pin sockets at 15.24 mm spacing can load [XenGi community CAD](https://github.com/XenGi/teensy.pretty/tree/126e054a2a02426f455ef2397ee5f6cb1ae80057) with illustrative finishes and two KiCad headers. Check socket height and USB and card access. Headers assume 8.5 mm sockets and a 2.54 mm insulator.
- A single matching 28 mm, 8 ohm, 2 W wired speaker description and round seat can show the [Same Sky CLS0281MAE-L152 drawing](https://www.sameskydevices.com/product/resource/cls0281mae-l152.pdf) as a candidate. Verify the 37.6 mm mounting span, 5.2 mm depth and wire path. This does not select an ordering code.
- Only the original PCB references count towards body coverage. Additional modules and loose accessories require a separate fit and sourcing review.

## Library checks after an installation moves

DRC and ERC can recover absolute paths to bundled FabPlane libraries for flat projects. The check substitutes matching installed rows in a disposable project, including the original rule settings and schematic. Custom, disabled and missing libraries retain normal KiCad diagnostics. Saved project tables are unchanged, so opening the files directly in another KiCad installation may still require library setup.

## Adding a model

Check the provider page and exact package against the footprint. Record the fixed download URL, SHA-256 digest, source class, compatible MPNs and ordering codes. Measure the STEP origin in millimeters and align the offset and Z rotation in the temporary KiCad export. Inspect the unfused GLB for pin orientation, height and individual reference meshes. Test conflicting identities, cold and offline caches, and failed verification. Do not commit vendor CAD binaries.

## Board readiness

Open **Readiness** from a saved board's 2D or 3D view.

- **Parts** inspects fitted references, footprint, pad count, nets, MPN, and LCSC fields. It joins direct schematic symbols or the saved netlist when no schematic exists. For a hierarchical schematic, use the native project BOM for resolved sheet references. A board-local `parts.csv` or `ordering.csv` can suggest matches by designator. Use columns `Designator,LCSC,MPN`. If Scope is present, only PCB rows are considered. Review package, polarity and pinout before applying.
- **Save changes** stores assignments and preview offsets beside the PCB in `board.components.json`. Commit it to share edits. Project BOM exports can fill missing codes from reviewed assignments. Resolve conflicting fields in KiCad before export. Native electrical and placement files remain unchanged.
- **Load for alignment** opts a single eligible footprint into previewing its cached EasyEDA candidate by file digest. Adjust X/Y/Z in board millimetres and rotate or flip around the combined model centre. Offsets apply to the viewer and overlap scan only. Restore the original to remove a manual model. A matching model file alone cannot verify polarity.
- **Overview** runs KiCad electrical checks on demand. The mechanical scan covers reference-linked bodies. It flags axis-aligned overlaps over 0.02 mm on all three axes and tests mesh edges against faces within a work limit. Bounds can include voids, and a mesh crossing can be intentional. Accessories, enclosures, tolerances, cable access and assembly clearances need separate checks. Continue to the release checks before ordering.
- **Supply** sends requested search terms or identifiers to JLCPCB on demand. Prices use fitted units times board count at catalog price breaks. Stock is a timestamped observation. Review library tier, minimums, attrition, per-order charges and actual assembly support in the final quote. No orders are placed.
