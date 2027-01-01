# Blood prototype: native KiCad workspaces

**Research only. Nothing here is wired into the app.** It asks how hard it would be to draw KiCad's
interface in [Blood](https://github.com/anomalyco/blood), Anomaly's pre-alpha language with a native GPU
UI, instead of the web editor in `vendor/fab_pcb/apps/web`. KiCad stays the engine: the window talks to our
fork's `kicad-cli api-server` over a local socket. There is no web view and no WebAssembly.

![pic_programmer after dragging R10: the thin lines show the connections that now need routing](screenshots/2-moved-part-and-ratsnest.png)

More: [StickHub](screenshots/1-stickhub.png), [a highlighted net](screenshots/3-net-highlight.png),
[design rule findings](screenshots/4-design-rules.png).

## January follow-up: PCB, schematic and 3D

The prototype now runs on **Blood 0.0.29**. The engine is still the native KiCad fork. The production app and its existing web renderer are unchanged.

| Workspace | Implemented | Not implemented |
| --- | --- | --- |
| PCB | Original editing tools plus physical-outline fit, fit all, layer focus, and large multilayer validation | Complete drawing parity, all routing modes, library/board-setup dialogs |
| Schematic | All hierarchical sheets, native Blood plot rendering, **retained native vector preview**, canvas symbol selection and focus, pan/zoom, symbol-field search and value editing, wire endpoint/grid snapping, orthogonal wire placement, undo/redo, save copy, ERC | Direct symbol dragging/placement, net selection/cross-probe, wire auto-junctions, pin snapping and live routing, full schematic graphic rendering, dialog parity |
| 3D | KiCad-generated raytraced snapshots in this standalone window; camera presets for isometric/top/bottom/front. The app in [`../blood-chat`](../blood-chat) has live orbit and zoom, drawn with Metal from a KiCad export | Model loading completeness, physical fit or clearance validation |

![Public pic_programmer schematic in the native Blood window](screenshots/5-schematic-native.png)

![Public pic_programmer native vector preview: retained Blood shapes, wires, junctions and text](screenshots/7-schematic-native-geometry.png)

![Public pic_programmer board snapshot in the native Blood window; component models unavailable for this fixture](screenshots/6-3d-native.png)

The schematic viewer requests real SVG plots from the **live** KiCad API, strips the standard DTD (not resolved), rasterizes using the pure-Blood `pkg/svg` renderer, then uploads an RGBA image through `pkg/ui`. It transforms canvas clicks through the inverse plot viewport to millimetres, snaps to the schematic grid, and commits a wire through KiCad's `BeginCommit` / `CreateItems` / `EndCommit`. It checks the per-item result before committing and drops refused changes. This is a useful prototype, not a replacement for KiCad's interactive schematic canvas. A field edit goes through KiCad's symbol-fields API, then replots the current sheet. A second native vector preview retrieves live typed symbol-instance definitions, wires, labels, junctions and no-connects through KiCad GetItems, restricts children to the active unit and body style, and applies the native instance transform. Blood draws the resulting line primitives and horizontal text as native triangles and paint marks. Selection and focus use these same retained symbol bounds in either mode; wire starts/ends snap to nearby real wire endpoints or the grid. The installed engine does not support GetBoundingBox for schematics; bounds are computed from decoded visible primitives, not claimed as exact KiCad hit areas. This preview retains the exact plot viewport transform, but does not crop or upload a new raster texture when panning/zooming in vector mode. It still requests and rasterizes the SVG once on sheet refresh for accurate viewport mapping/fallback. Rotated/multiline text, label outline/shape, font metrics, special pin shapes, fill/holes, sheet graphics and other skipped primitives are incomplete. Native preview is not authoritative for electrical connectivity; keep the KiCad plot and run real ERC.

The DRC workspace clears old results before retry or editing; the large-board smoke checks new successful results and compares counts plus normalized (description, position, error/warning) marker multisets after undo, then can independently reopen the saved disposable copy. A deliberately refused DRC request must clear the previous markers and cannot pass.

The 3D tool uses KiCad's native render job and Blood's PNG decoder; it does not implement a second geometry engine.

```mermaid
flowchart LR
    PCB[Blood PCB canvas] --> IPC[Typed protobuf / local socket]
    SCH[Blood schematic window] --> IPC
    VIEW[Blood 3D snapshot window] --> IPC
    IPC --> K[Native KiCad API server]
    K --> CP[Disposable project copy]
    K --> SVG[Live schematic SVG]
    K --> PNG[Raytraced PNG]
    SVG --> SCH
    PNG --> VIEW
```

The app prototype in [`../blood-chat`](../blood-chat) uses these screens inside its own window, on the project's own files. The windows here still work alone.

**Validation:** all 32 Blood unit tests and 8 launcher/path tests pass. The original PIC programmer window-event regression still passes (22 in-app checks and 2 independent on-disk checks). A separate real six-layer local project passed PCB move/pad geometry/undo/save with identical DRC counts, multi-sheet schematic plot and ERC, a symbol value edit/undo/redo/save read back from disk, and a native window toolbar + two canvas clicks + undo (wire count restored). Source project files were not edited. All screenshots committed here are from the existing public fixture, not the private project.

Multilayer focus intentionally draws fewer layers, not a like-for-like renderer optimization. It improves visibility and interactive frame time; the Show all button retains the previous all-layer rendering. The large-board load is still dominated by protocol decoding. Next steps: editable native schematic geometry and hit testing, live KiCad routing session API, shared project session/selection across the native workspaces, native mesh viewer, and full test coverage/memory measurements against the native-bridge web editor. Workspaces are separate processes/copies in this experiment; saving does not update another workspace or the source. Physical input and FabDesk's pinned engine remain unverified.

## Original board experiment

The board editor's basics were not hard: about 2,000 lines of Blood, tests, check and benchmark left out.
For scale, the web editor and its renderer are about 27,700 lines of TypeScript without tests and mocks
(18,800 app, 9,000 renderer, 3,200 of it schematic). So this covers the core of the board editor and a small part of the whole.

| Part | Difficulty | Why |
|---|---|---|
| Talking to KiCad | Easy, done | Blood's `bproto` turned all 31 of the fork's API files into Blood types that compile. The socket framing is about 100 lines |
| Undo, save, design rules, connection lines | Easy, done | KiCad does the work and the window shows the result |
| Panels, tool bar, status bar | Easy, done | What Blood's UI is built for |
| Drawing a board | Medium, done with gaps | `v.canvas` stops at 256 strokes, so everything is cut into triangles here |
| Schematic editor | Medium, initial native workspace now done | See January follow-up; direct native geometry is still missing |
| Dialogs (board setup, libraries, plots, preferences) | Easy but long, not tried | Many forms |
| Very large boards | Unknown | Blood copies every triangle each frame. Neither test board is large |
| 3D view | Medium, done for looking | KiCad exports the board once and about 380 lines of Objective-C draw it with Metal, in [`../blood-chat`](../blood-chat). No picking or measuring |
| Interactive routing (push and shove) | Hard, not tried | The API has no live routing session, so this is KiCad work, whatever draws the window |

## What works

Load, pan, zoom, zoom to fit, layer visibility and active layer, net highlight, properties, click to select,
drag, rotate, delete, straight or 45° track segments, undo, redo, save, and design rule checks whose findings
zoom to their place. Edits go through KiCad's own commands; most take 2 to 6 ms.

**Not drawn:** page frame, reference points, dimensions, tables, barcodes, images, ellipses.
**Drawn differently:** solder paste openings are slightly too large on StickHub (paste margins are ignored), very
thin lines are at least one pixel wide, and see-through layers blend a little differently.
**Refused:** moving a part that contains an ellipse or a slanted rectangle.

## Checked

- 22 unit tests, and 24 checks against a real KiCad: they move and rotate a part, draw a track, undo, save, and
  have KiCad read the file again.
- Both boards compared with KiCad's own plots layer by layer. They were not compared with KiCad's live editor.
- **Not checked:** a physical mouse, trackpad or keyboard (input was simulated inside the app), boards larger
  than these two, and the KiCad commit pinned in this repository (`4db5fe78`). It ran on the one in the installed
  fabPlane app (`80b603ec`).

## Measured

Historical baseline: release build, Blood 0.0.28, Apple M2 Max (before January follow-up).

| | pic_programmer | StickHub |
|---|---|---|
| First load, with KiCad reading the board | 0.52–0.85 s | 0.75–0.82 s |
| Reload: total / KiCad / decode / build shapes | 62 / 11 / 50 / 1 ms | 35 / 16 / 17 / 2 ms |
| Triangles | 84,813 | 92,906 |
| Frame time in a window, pan and zoom, median / p95 | 16.7 / 16.9 ms | 16.7 / 16.9 ms |
| Memory, window + KiCad | 183 + 207 MiB | 180 + 213 MiB |
| Web editor with KiCad as WebAssembly: board load | 0.40–0.47 s | 0.42 s |
| Web editor with KiCad as WebAssembly: memory | 1,466 MiB | 1,505 MiB |

Idle CPU is 0.2% and the app is 2.7 MB. Frames kept up with a 60 Hz display.

Read the web rows with care. Its memory is a whole headless Chromium and counts shared pages more than once, and
its load time starts after the engine is already running. Part of the gap comes from running KiCad natively,
which the web editor can also do through its bridge; that setup was not measured. The StickHub web numbers are from a
27 December run, the others from 31 December.

## What got in the way in Blood 0.0.28

- The renderer shades the whole box around each triangle, so long thin triangles are slow. Cutting them into
  better shapes took StickHub's slowest zoom frames (p95, off screen) from 121 to 23 ms.
- The UI copies every triangle each frame, which was most of the CPU cost seen.
- `bproto` does not carry Google's `any.proto` and `field_mask.proto`; `gen.ts` supplies them.
- KiCad keeps a part's pads and text in board coordinates, so moving a part means moving each child (`edit.blood`).
  That is the API's design, not Blood's.

Blood promises no compatibility before 1.0.

## Run it

Needs macOS 15+ on Apple silicon, Xcode Command Line Tools 16.3+, Bun, official Blood **0.0.29** release plus exact SDK source checkout `e81cbcb1b714fe58b5f7105029795fb684385674`, `protobuf` from Homebrew, and fabPlane in `/Applications` (its bundled KiCad is used). The native dependencies are copied from the pinned SDK into ignored paths rather than globally installed or independently fetched. Bindings are regenerated from the installed KiCad's `KICAD_COMMIT`.

```sh
git submodule update --init vendor/fab_pcb
cd experiments/blood-kicad
export FABKICAD_BLOOD_RELEASE_DIR=/path/to/blood-0.0.29-release
export FABKICAD_BLOOD_SDK_DIR=/path/to/blood-0.0.29-source
./build.sh gen
./build.sh test
bun test engine.test.ts
./build.sh build
# PCB (defaults to public PIC programmer fixture)
bun demo.ts --app native/.local/fabkicad
# Open a real schematic hierarchy (choose a source root file)
bun demo.ts --app native/.local/fabkicad-schematic --schematic /path/to/project.kicad_sch
# Native window displaying a KiCad 3D snapshot; copy local model dirs
bun demo.ts --app native/.local/fabkicad-3d --board /path/to/project.kicad_pcb --models
```

Use `--board <file.kicad_pcb>` for a different board, `--kicad <kicad-cli>` for another matching engine, and `FABKICAD_KICAD_DIR` during generation. `FABKICAD_FIXTURES` points to the public fixture directory if using a separate submodule checkout. The launcher copies only relevant files, rejects unsupported schematic child paths (same-directory children only, no symlinks/absolute or parent paths), and starts its own socket. Window edits always target the disposable copy. `--keep` saves that copy, otherwise it is deleted on exit. Libraries referenced outside the copied directory and models may be missing. Use `FABKICAD_SHOT=/path/to/screenshot.png` for an offscreen native capture, `FABKICAD_SHEET=3` or `FABKICAD_VIEW=bottom` to select a screenshot view.

```sh
bun check.ts --app native/.local/fabkicad-check
bun bench.ts --app native/.local/fabkicad-bench --board /path/to/board.kicad_pcb
# use a real reference on a disposable board or schematic copy
FABKICAD_TEST_EDIT=R10 bun demo.ts --app native/.local/fabkicad-pcb-check --board /path/to/board.kicad_pcb
FABKICAD_TEST_EDIT=R10 FABKICAD_TEST_WIRE=1 bun demo.ts --app native/.local/fabkicad-sch-check --schematic /path/to/project.kicad_sch --keep
FABKICAD_TEST_UI=1 FABKICAD_SHOT=/tmp/native-wire-test.png bun demo.ts --app native/.local/fabkicad-schematic --schematic /path/to/project.kicad_sch
# Live geometry query and vector-only native surface with synthetic select/focus input
FABKICAD_TEST_GEOMETRY=1 bun demo.ts --app native/.local/fabkicad-sch-check --schematic /path/to/project.kicad_sch
FABKICAD_TEST_GEOMETRY_UI=1 FABKICAD_SHOT=/tmp/native-vector-selection.png bun demo.ts --app native/.local/fabkicad-schematic --schematic /path/to/project.kicad_sch
FABKICAD_NATIVE_GEOMETRY=1 FABKICAD_SHOT=/tmp/native-vector.png bun demo.ts --app native/.local/fabkicad-schematic --schematic /path/to/project.kicad_sch
# Deliberate failed DRC control and independent reopen of a copy (optional local marker export)
FABKICAD_TEST_EDIT=R10 FABKICAD_TEST_DRC_FAILURE=1 bun demo.ts --app native/.local/fabkicad-pcb-check --board /path/to/board.kicad_pcb --keep
FABKICAD_DRC_ONLY=1 bun demo.ts --app native/.local/fabkicad-pcb-check --board /path/to/saved-copy.kicad_pcb
```

The wire smoke test deliberately creates and undoes a short wire at known coordinates; only use it on a disposable copy of a sheet with an empty location there. The symbol edit probe deliberately saves its test value in the **copy**, not the original. No release or production build is changed.

- `link.blood`, `engine.blood`: the socket and KiCad's commands.
- `board.blood`, `geom.blood`, `layers.blood`: items to triangles, picking, colours.
- `paint.blood`, `app.blood`, `main.blood`: the canvas, the window, the event loop.
- `edit.blood`: properties, and moving or turning a part.

- `sch_engine.blood`, `sch_window.blood`: schematic hierarchy, live geometry, canvas selection, fields, ERC, wire commits and native plot/vector canvases.
- `render3d.blood`: native 3D snapshot preview from KiCad.
- `pcb_check.blood`, `sch_tests.blood`: large-board and schematic regression probes.
