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
```

Replace `<scratch>` with the directory path. The fixture and online commands contact public suppliers. Fixture collection can be resumed after a provider pause. The online runner reuses cached downloads and with `--resume` waits 65 seconds before one retry per refused batch. Longer provider cooldowns still apply. The offline runner reuses the same cache. The first online attempt was refused. Recorded results include subsequent paced attempts. Availability, installed assets and the cache affect results.

## Interpret the output

* `stock.json` reports `verified` only when the control renders and vertex count and all six bounds agree within 0.02 mm. This comparison cannot establish exact manufacturer identity.
* `report.json` and `offline.json` use `cad` for a resolved mesh that passed export checks. Require a single nonempty body above the board with nonzero XY extents and bounds reaching within 1 mm of the origin on both axes. Supplier matches remain candidates in the app when inferred from pads.
* `illustration` is library CAD chosen by component class and available dimensions for a padless catalog entry. An illustration is an example only. The actual variant, orientation and fit remain unresolved.
* `generated` denotes a geometry estimate. `review` flags a failed comparison or placement screen. `missing` means no usable body was found. No result certifies electrical correctness, clearances or physical fit.
* `results.csv` summarizes the Windows run. The last command recreates this file in scratch and checks control recovery and offline equivalence. Inspect the per-board GLBs and notes in scratch for details. No downloaded CAD or private project files are included.

## Windows rerun after the initial #140 benchmark

Same 100 supplier entries and identical pad files. A paced retry of previously refused batches populated additional cache entries before the full online and offline runs. Network availability contributed to the improvement. No identifiers from either manifest were added to the resolver.

| Previous result | CAD candidate | Illustration | Generated | Missing |
| --- | ---: | ---: | ---: | ---: |
| CAD candidate | 61 | 0 | 0 | 0 |
| Generated | 16 | 4 | 14 | 0 |
| Missing | 0 | 5 | 0 | 0 |

Of the 77 CAD candidates, 72 used supplier models and five used the installed library. Nine additional examples use installed STEP files and remain explicitly illustrative. All five previously missing entries lacked pad layouts. One crystal, three ceramic capacitors and a pushbutton now have visual examples. They are still unresolved for mechanical use. The separate KiCad control results were unchanged.
