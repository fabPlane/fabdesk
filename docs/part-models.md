# Automatic STEP models in the assembled preview

Open **3D** and select **Assembled**. The first pass can use the local library and cache offline. During online completion, FabPlane fetches missing supported files and regenerates the preview. Open **Model sources** to see which references use each source. Hover over a provider for its URL.

- **Manufacturer** uses a STEP file published by the part maker. The initial catalog covers Espressif ESP32-S3-WROOM-1, ESP32-S3-WROOM-1U, ESP32-WROOM-32E and ESP32-WROOM-32UE. An OEM file can replace the default library geometry in the preview.
- **Supplier** uses a model linked to one or more specific ordering codes by EasyEDA. This covers selected USB-C connectors, buttons, LEDs, regulators, resistors and capacitors when no local library model resolves.
- **Family example** uses the [KiSwitch MX plate model](https://github.com/kiswitch/keyswitch-kicad-library) for CPG151101D05 when needed. Housing, stem color and clearances can differ. This example cannot close a missing-model gap in enclosure checks.
- **Board library** counts the remaining fitted references with exported geometry. A body count measures mesh presence, not model accuracy or physical fit. Always check the ordered part's drawing.

The catalog matches a top-side KiCad footprint and a recognized part number or ordering code. An explicit conflicting MPN blocks substitution. Custom paths, hidden models, multi-model footprints, adjusted transforms, duplicate references and DNP parts stay untouched. Downloads only affect temporary preview copies. The saved PCB and its native mechanical verification remain independent.

Only fixed HTTPS URLs in the [catalog](../packages/kicad/src/part-catalog.ts) are requested. Providers can see which assets are requested. No design file, reference list or project path is uploaded. Downloads reject redirects, oversized or incomplete STEP files and unexpected SHA-256 digests. Verified files can be reused offline. Unsupported or unavailable parts retain the normal library, estimate or missing-model behavior.

## Adding a model

Check the provider page and exact package against the footprint. Record the fixed download URL, SHA-256 digest, source class, compatible MPNs and ordering codes. Measure the STEP origin in millimeters and align the offset and Z rotation in the temporary KiCad export. Inspect the unfused GLB for pin orientation, height and individual reference meshes. Test conflicting identities, cold and offline caches, and failed verification. Do not commit vendor CAD binaries.
