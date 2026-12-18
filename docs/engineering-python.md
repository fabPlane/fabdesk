# Engineering Python

Desktop builds include CPython 3.12, NumPy, SciPy, Shapely, sexpdata and the official kicad-python client. Agent shells can run scripts offline from the first launch, with no setup or package download.

```sh
python3 -c 'import numpy, scipy, shapely, sexpdata, kipy'
python optimize.py
"$FABDESK_CLI" python --board board.kicad_pcb -c 'from kipy import KiCad; print(len(KiCad().get_board().get_pads()))'
```

The desktop uses its own runtime ahead of any older per-user installation. Set FABDESK_PYTHON to the absolute path of a custom interpreter to override it. That interpreter supplies its own packages.

Only agent processes get the two Python launchers on PATH. They clear inherited PYTHONHOME, PYTHONPATH and VIRTUAL_ENV. For the managed interpreter they also disable bytecode writes and user site packages. System Python and external terminals keep their existing configuration. Use `"$FABDESK_HOST_PYTHON"` for host packages when available, or `"$FABDESK_PYTHON"` for the selected interpreter if a shell profile resets PATH.

## Discover local tools and read saved geometry

```sh
"$FABDESK_CLI" env inventory
"$FABDESK_CLI" inspect --geometry --board board.kicad_pcb > board.geojson
```

Inventory returns JSON with executable paths, versions, isolated Python import checks, KiCad API server support, library directories and router installation state. It probes the selected Python and a distinct host interpreter when present. Isolated imports exclude the project, PYTHONPATH and user site packages. The report reflects local resources, environment overrides and installed engines. It does not contact the daemon, read daemon-only settings, install missing tools or start a routing job.

The geometry command emits a GeoJSON FeatureCollection in local KiCad millimetres, X right and Y down. Use planar geometry libraries directly. Repeat or combine `--ref J1`, `--pad J1.1` and `--net GND` to select their union. Omit filters for the whole board including its outline.

```python
import json
from shapely.geometry import shape
from shapely.ops import unary_union

with open("board.geojson") as stream:
    board = json.load(stream)
if board["warnings"]:
    raise ValueError(board["warnings"])
front = [(f["properties"]["kind"], shape(f["geometry"]))
         for f in board["features"] if "F.Cu" in f["properties"]["layers"]]
lands = unary_union([g for kind, g in front if kind in {"pad", "via"}])
holes = unary_union([g for kind, g in front if kind == "drill"])
print("Nominal front land area in mm²", lands.difference(holes).area)
```

Each polygon has a kind and layers, plus source UUID, reference, pad number and net where applicable. The export includes outline cutouts, courtyards, standard lands, separate drills, stroked segments and arcs, vias, keepouts and zone polygons. Use `zoneFill` for saved fill and `zoneBoundary` for design intent. A saved fill can be stale. The command never refills zones or runs DRC.

Curves use a 0.002 mm tessellation target. Check warnings for open contours, custom pads and other unsupported primitives. Footprint zones, copper drawings and text are outside the export scope. Use KiCad for rule checks and final manufacturing verification.

## Building and updating

The desktop afterPack hook runs `scripts/stage-engineering-python.ts` on the native release runner before signing. It uses the pinned uv bootstrap to download a verified standalone CPython distribution, installs only hash-locked binary wheels and checks the relocated interpreter in the final resources directory. Packaging fails if staging or imports fail. The runtime ships outside the app archive in `engineering-python` alongside `core`. Updates replace it with the desktop release. The Linux x64 runtime uses approximately 311 MiB unpacked.

For source-only development without the packaged resources, run `bun apps/core/src/main.ts python setup` once from the repository root with network access. It creates a separate managed environment under the Fabdesk data directory. Run it again when the dependency lock changes. In a running shell, `"$FABDESK_CLI" python` can use the newly installed packages immediately. New agent processes also get the ordinary command names. On the packaged desktop the setup command simply prints the bundled interpreter path.

## Native editing

`python --board FILE script.py [args...]` opens the saved board in a separate headless KiCad process. The launcher sets KICAD_API_SOCKET and KICAD_API_TOKEN for the script and shuts the server down afterward. This requires a build with `kicad-cli api-server`, verified with the bundled Linux 10.99.0 build. The official [KiCad IPC documentation](https://dev-docs.kicad.org/en/apis-and-binding/ipc-api/for-addon-developers/) describes headless support in KiCad 11. Stock KiCad 10 users can still run ordinary scientific scripts without the board flag.

Use the official kicad-python package through `kipy`. The older pcbnew Python module is absent from this bundle. Work on a saved copy when the project is also open in an editor. Scripts have normal filesystem access and can save edits. Pass an unused output stem since KiCad can also copy companion files such as custom rules.

```python
from pathlib import Path
from kipy import KiCad

board = KiCad().get_board()
print(len(board.get_footprints()), len(board.get_tracks()))
board.save_as(str(Path("candidate.kicad_pcb").resolve()), include_project=False)
```

Check the result with `"$FABDESK_CLI" inspect --board board.kicad_pcb --compare candidate.kicad_pcb` and run KiCad DRC with the matching project settings. A saved file can differ from unsaved editor state.

## Library checks

In two Linux round trips on boards with 177 and 129 footprints, kicad-python 0.9.3 and sexpdata 1.0.2 produced files that KiCad reopened with unchanged DRC and open-item counts, component poses, locks, pad assignments and straight copper totals. These checks do not establish lossless serialization. sexpdata is a generic S-expression parser. Use `sexpdata.loads(text, nil=None, true=None)` to keep those symbols and expect formatting changes on write. KiUtils 1.4.8 raised IndexError on both boards while reading name-only pad net expressions and is excluded. The launcher starts KiCad directly because the kicad-python 0.9.3 server readiness helper called a missing client close method during testing.

## Maintaining the lock

NumPy, SciPy and Shapely share the wheel pins in the KRT lock. Regenerate the additional dependency lines from the repository root, then verify a fresh desktop package and a board round trip.

```sh
printf 'kicad-python==0.9.3\nsexpdata==1.0.2\n' | uv pip compile - --universal --generate-hashes --python-version 3.12 --only-binary :all: --no-header --no-annotate | python3 -c 'import sys,json; print(json.dumps(sys.stdin.read().splitlines(), indent=2))' > apps/core/src/engineering-lock.json
```
