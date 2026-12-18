# Blind 3D preview checks

These manifests are test inputs only. Neither the resolver nor its cache reads them. They were frozen separately before checking model availability. “Unseen” means screened against prior repository identifiers, not a claim that a provider or an installed library has never seen them. The two samples measure different things. Keep missing entries in the denominator.

* `parts.json` (b8153849) contains five entries per JLCPCB search term. Sort up to 50 results per term by SHA-256 of `fabplane-blind-v1:` plus component code, then skip incomplete rows, repeated codes and part names, and identifiers seen in the prior KiCad, tool test and documentation scan. The fixture builder retains only EasyEDA 2D pads. 85 entries supplied pads in this run. The rest keep the catalog metadata. The test shifts the origins, cycles through four orientations, and sends ten boards of ten parts through preview preparation, KiCad export and GLB assembly. The supplier provides both the 2D input and potential 3D data, so this is a recovery test, not independent validation of pinouts.
* `library.json` (3eb9300d) contains five footprints from each of 20 installed KiCad groups, sampled by hashing `fabplane-stock-v1:` plus the library identifier. Each simplified test footprint keeps pad geometry and fabrication lines/rectangles. Compare an export with original links against an export with all model links removed. No network is required.

## Reproduce

Install workspace dependencies, Bun, KiCad CLI and matching KiCad libraries. Set `KICAD_CLI` to the executable and `FABDESK_KICAD_MODELS` to the full 3dmodels directory next to footprints. Use a fresh writable scratch directory with `FABDESK_HOME` set to a private subdirectory inside it. From the repository root run

```sh
bun scripts/model-benchmark/library.ts <scratch>
bun scripts/model-benchmark/fixtures.ts <scratch>
bun scripts/model-benchmark/run.ts <scratch> --resume
bun scripts/model-benchmark/run.ts <scratch> --offline
bun scripts/model-benchmark/report.ts <scratch>
bun scripts/model-benchmark/timing.ts <scratch>
```

Replace `<scratch>` with the directory path. The fixture and online commands contact public suppliers. Fixture collection can be resumed after a provider pause. The online runner reuses cached downloads and with `--resume` waits 65 seconds before one retry per refused batch. Longer provider cooldowns still apply. The offline runner reuses the same cache. The first online attempt was refused. Recorded results include subsequent paced attempts. Availability, installed assets and the cache affect results.

## Interpret the output

* `stock.json` reports `verified` only when the control renders and vertex count and all six bounds agree within 0.02 mm. This comparison cannot establish exact manufacturer identity.
* `report.json` and `offline.json` use `cad` for a resolved mesh that passed export checks. Require a single nonempty body above the board with nonzero XY extents and bounds reaching within 1 mm of the origin on both axes. Supplier matches remain candidates in the app when inferred from pads.
* `illustration` is library CAD chosen by component class and available dimensions for a padless catalog entry. An illustration is an example only. The actual variant, orientation and fit remain unresolved.
* `generated` denotes a geometry estimate. `review` flags a failed comparison or placement screen. `missing` means no usable body was found. No result certifies electrical correctness, clearances or physical fit.
* `results.csv` summarizes the Windows run. The report command recreates this file in scratch and checks control recovery and offline equivalence. Inspect the per-board GLBs and notes in scratch for details. No downloaded CAD or private project files are included.

## Windows rerun after the initial #140 benchmark

Same 100 supplier entries and identical pad files. A paced retry of previously refused batches populated additional cache entries before the full online and offline runs. Network availability contributed to the improvement. No identifiers from either manifest were added to the resolver.

| Previous result | CAD candidate | Illustration | Generated | Missing |
| --- | ---: | ---: | ---: | ---: |
| CAD candidate | 61 | 0 | 0 | 0 |
| Generated | 16 | 4 | 14 | 0 |
| Missing | 0 | 5 | 0 | 0 |

Of the 77 CAD candidates, 72 used supplier models and five used the installed library. Nine additional examples use installed STEP files and remain explicitly illustrative. All five previously missing entries lacked pad layouts. One crystal, three ceramic capacitors and a pushbutton now have visual examples. They are still unresolved for mechanical use. The separate KiCad control results were unchanged.

## Expanded source rerun

The frozen inputs and pad fixtures are unchanged. The first expanded run had 88 CAD candidates, nine library illustrations and three estimates. All 77 earlier CAD entries retained CAD. Of the 14 earlier estimates, 11 gained CAD. The existing illustrations remain examples.

- Eighty-two candidates use EasyEDA, including translated descriptions confirmed by matching JLCPCB order codes and measured pad layouts. Two are KiCad library candidates. One uses a same-manufacturer reel variant screened against its package, numbered lands and contact geometry.
- Three drawings came from the manufacturer's own product pages after confirming brand and identifier via JLCPCB. With no local pads their origin and orientation are inferred. Inspect terminal geometry and clearances before use. A CAD result is not a placement guarantee.
- All 12 remaining catalogue entries list JLCPCB Assembly as their brand. The catalogue search returned no structured attributes or datasheet link and EasyEDA returned component-not-found responses for those codes. No inferred substitutes are counted as CAD matches.
- The run used a populated cache, including supplier metadata collected in paced requests before the final online and offline comparison. The provider sometimes refused requests. A cold run is sensitive to availability and rate limits. No private designs or downloaded model files are included.

The timing script combines the 100 entries in one board and measures only local model preparation, using the STEP cache. It rejects network access and compares the full and warm placements. In a fresh Windows process, initial preparation deferred uncached measurements and took 457 ms. The full background pass took 25.1 s. The next three calls took 85, 64 and 58 ms. These exclude final GLB export, GPU setup and frame time.

### Further source and desktop checks

For the remaining twelve codes, the public EasyEDA Pro batch lookup returned only a known positive control when queried with the unresolved set and that control. The drawing endpoint linked from JLCPCB returned application code 422 (no drawing) for each of the twelve. These results explain why a product description or a package example cannot establish manufacturer identity.

In a separate Windows Electron test using the ten-entry board starting at offset 60, the 3D view kept one canvas while CAD loaded. With the same cached models, baking the reflection map off the UI thread and compiling shaders asynchronously reduced the largest observed foreground frame gap from 528 ms to 208 ms. The latter was the first frame. No subsequent gap exceeded 100 ms in the measured session, including switching to 2D and back. Angled-view PNGs matched by SHA-256. These are individual observations, not timing guarantees. Graphics startup and full model export can still take time.

### Repeat run with bounded preview batching

The same 100 supplier fixtures produced 88 CAD candidates, 10 illustrations and two estimates online and offline. A tactile switch without a stated mounting style now uses a KiCad example constrained by width, depth and height. Its pin layout remains unknown. The 8-pin oscillator and ambiguously described radial capacitor still use estimates. No other status changed. Names and vertex counts matched exactly. The bounds comparison allows 1e-10 mm for floating-point roundoff after one X coordinate differed by 5.7e-14 mm.

For large, compatible KiCad GLBs the viewer sends a copy to a worker before loading the scene. The worker groups consecutive opaque triangles inside a single mesh and material. Eight of ten batches used this path. Comparing original and grouped buffers showed identical nodes, materials, indexed position and normal bytes, triangle order and per-triangle material assignments on those eight batches and a separate private board. Other layouts use the original GLB.

On the Windows switch fixture at offset 70, the worker reduced 5,809 primitives to 176. The 200 ms frame gap on model replacement was below the 100 ms reporting threshold in the repeat test. The worst startup interval varied from 326 to 427 ms. The preview controls appeared after 2.6 seconds and final CAD arrived after 17 seconds. These observations include concurrent work and do not establish a startup speedup.
