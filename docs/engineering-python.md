# Engineering Python

Use standard Python libraries from a shell or an agent. Any existing Python interpreter and direct file edits remain available. The command below uses the Fabdesk CLI supplied to agent shells. For a source checkout, substitute `bun apps/core/src/main.ts` at the repository root.

```sh
"$FABDESK_CLI" python setup
"$FABDESK_CLI" python -c 'import numpy, scipy, shapely, sexpdata, kipy'
"$FABDESK_CLI" python --board board.kicad_pcb -c 'from kipy import KiCad; print(len(KiCad().get_board().get_pads()))'
```

Setup is explicit and requires network access on a fresh machine. It uses uv (including the existing verified bootstrap when needed), managed CPython 3.12 and hash-locked binary wheels. It installs under the Fabdesk data directory in a separate environment from the router. The Linux x64 installation used about 323 MiB including Python, excluding caches. A changed dependency lock selects a new environment. Repeat setup after a lock change.

New agent sessions automatically use the installed interpreter for both `python` and `python3`. A script can use ordinary imports, including when invoked through a shebang on Linux or macOS.

```sh
python3 -c 'import numpy, scipy, shapely, sexpdata, kipy'
python optimize.py
```

Fabdesk adds two launchers to the agent's PATH only. They clear inherited PYTHONHOME, PYTHONPATH and VIRTUAL_ENV for the Python process. The desktop and external terminals keep their original PATH. Agents can invoke the original host interpreter through `"$FABDESK_HOST_PYTHON"` when present. If a shell profile resets PATH, the absolute interpreter remains available as `"$FABDESK_PYTHON"`.

Without a configured interpreter, ordinary Python commands keep using the host environment. If setup runs inside an existing agent session, use `"$FABDESK_CLI" python` immediately. New agent processes pick up the ordinary command names. An absolute FABDESK_PYTHON override selects a custom interpreter with its own packages. For isolated shells, provision before isolation and make the entire environment including its base interpreter visible at the same paths. No network is needed to run installed scripts.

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

NumPy, SciPy and Shapely share the wheel pins in the KRT lock. Regenerate the additional dependency lines from the repository root, then verify a fresh setup and a board round trip.

```sh
printf 'kicad-python==0.9.3\nsexpdata==1.0.2\n' | uv pip compile - --universal --generate-hashes --python-version 3.12 --only-binary :all: --no-header --no-annotate | python3 -c 'import sys,json; print(json.dumps(sys.stdin.read().splitlines(), indent=2))' > apps/core/src/engineering-lock.json
```
