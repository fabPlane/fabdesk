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
- An Adafruit product ID such as `Adafruit 3006` in the MPN, value or project accessory name selects a unique STEP file in the [manufacturer repository](https://github.com/adafruit/Adafruit_CAD_Parts). The download uses the indexed commit and is verified against the Git blob hash. For an Adafruit 3006 MAX98357A accessory, notes beginning with a socket reference such as `J3.` can place the measured module over a matching seven-pin socket. The header and terminals remain estimates.
- A newly discovered ordering code can inherit a reviewed placement only when the footprint and STEP SHA-256 both match. Otherwise export notes report a cached file for placement review and keep the existing geometry. No automatic placement is inferred from package names alone.

Online lookup sends explicit MPNs to JLCPCB, ordering codes to EasyEDA and asset requests to their hosts. It never uploads the project, paths or reference list. Local-only resolution makes no requests. Downloads reject redirects, oversized responses and incomplete STEP files. The [reviewed catalog](../packages/kicad/src/part-catalog.ts) uses pinned SHA-256 digests. New assets are checksummed in the local cache. Unsupported parts retain the normal library, estimate or missing-model behavior.

## Adding a model

Check the provider page and exact package against the footprint. Record the fixed download URL, SHA-256 digest, source class, compatible MPNs and ordering codes. Measure the STEP origin in millimeters and align the offset and Z rotation in the temporary KiCad export. Inspect the unfused GLB for pin orientation, height and individual reference meshes. Test conflicting identities, cold and offline caches, and failed verification. Do not commit vendor CAD binaries.
