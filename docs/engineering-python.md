# Engineering Python

Optional on-demand scientific Python (CPython 3.12, NumPy, SciPy, Shapely, sexpdata, and `kicad-python`) can be provisioned into the per-user Fabdesk data directory via `"$FABDESK_CLI" python setup`. It is not bundled into desktop installers and never shadows `python` or `python3` on `PATH`, so host Python (including system `pcbnew` and project virtualenvs) remains untouched.

```sh
"$FABDESK_CLI" python setup
"$FABDESK_CLI" python -c 'import numpy, scipy, shapely, sexpdata, kipy'
"$FABDESK_CLI" python --board board.kicad_pcb -c 'from kipy import KiCad; print(len(KiCad().get_board().get_pads()))'
```

Set `FABDESK_PYTHON` to the absolute path of a custom interpreter to override the managed environment for `"$FABDESK_CLI" python`. That interpreter supplies its own packages.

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

## Provisioning on demand

Run `"$FABDESK_CLI" python setup` (or `bun apps/core/src/main.ts python setup` from the repository root) once with network access. It uses the pinned `uv` bootstrap to provision a hash-locked CPython 3.12 environment under the Fabdesk data directory (`engineering-python/`). Run it again when the dependency lock changes. `"$FABDESK_CLI" python` uses the installed environment immediately without modifying `PATH` or affecting system `python3`.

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

### MCP calculation isolation

`python_exec` requires Linux bubblewrap at `/usr/bin/bwrap`, user namespaces,
libseccomp.so.2 and a Python installation available under /usr or the managed
engineering environment. The runtime probes isolation before execution.
If unavailable, direct typed engineering tools remain usable.

The runner uses private namespaces, a 64 MiB scratch filesystem, read-only
runtime and input mounts, and a single bounded result file. Seccomp denies
new sockets, subprocesses and further program execution. The interpreter
has a 2 GiB address-space limit. Libraries that need additional processes or
threads may fail. Only the saved board snapshot is provided to a script.
Use the typed tools to apply computed edits.
