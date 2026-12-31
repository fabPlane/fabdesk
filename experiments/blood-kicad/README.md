# Blood prototype: KiCad's board editor

**Research only. Nothing here is wired into the app.** It asks how hard it would be to draw KiCad's
interface in [Blood](https://github.com/anomalyco/blood), Anomaly's pre-alpha language with a native GPU
UI, instead of the web editor in `vendor/fab_pcb/apps/web`. KiCad stays the engine: the window talks to our
fork's `kicad-cli api-server` over a local socket. There is no web view and no WebAssembly.

![pic_programmer after dragging R10: the thin lines show the connections that now need routing](screenshots/2-moved-part-and-ratsnest.png)

More: [StickHub](screenshots/1-stickhub.png), [a highlighted net](screenshots/3-net-highlight.png),
[design rule findings](screenshots/4-design-rules.png).

## Answer

The board editor's basics were not hard: about 2,000 lines of Blood, tests, check and benchmark left out.
For scale, the web editor and its renderer are about 27,700 lines of TypeScript without tests and mocks
(18,800 app, 9,000 renderer, 3,200 of it schematic). So this covers the core of the board editor and a small part of the whole.

| Part | Difficulty | Why |
|---|---|---|
| Talking to KiCad | Easy, done | Blood's `bproto` turned all 31 of the fork's API files into Blood types that compile. The socket framing is about 100 lines |
| Undo, save, design rules, connection lines | Easy, done | KiCad does the work and the window shows the result |
| Panels, tool bar, status bar | Easy, done | What Blood's UI is built for |
| Drawing a board | Medium, done with gaps | `v.canvas` stops at 256 strokes, so everything is cut into triangles here |
| Schematic editor | Medium, not tried | Same drawing path and API, but its own shapes, tools and rules |
| Dialogs (board setup, libraries, plots, preferences) | Easy but long, not tried | Many forms |
| Very large boards | Unknown | Blood copies every triangle each frame. Neither test board is large |
| 3D view | Hard, not tried | Blood's UI has no 3D scene. It would need Metal code or a web view |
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

Release build, Blood 0.0.28, Apple M2 Max.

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

Needs macOS 15+ on Apple silicon, Xcode Command Line Tools 16.3+, Blood 0.0.28, `protobuf` from Homebrew, and
fabPlane in `/Applications` (its KiCad is used; `--kicad` picks another).

```sh
git submodule update --init vendor/fab_pcb
(cd <blood source>/apps/bproto && blood build --release -o /tmp/bproto)
bun experiments/blood-kicad/gen.ts --kicad /Applications/fabPlane.app/Contents/Resources/pcb/kicad --bproto /tmp/bproto
(cd experiments/blood-kicad/native/src && blood build --release -o /tmp/fabkicad)
bun experiments/blood-kicad/demo.ts --app /tmp/fabkicad
```

`--board <file.kicad_pcb>` opens another board. It always opens a temporary copy, so your file is never changed, and
deletes the copy on exit unless you add `--keep`. `gen.ts` must use the same KiCad that answers. `check.ts` and
`bench.ts` run the checks and the measurements.

- `link.blood`, `engine.blood`: the socket and KiCad's commands.
- `board.blood`, `geom.blood`, `layers.blood`: items to triangles, picking, colours.
- `paint.blood`, `app.blood`, `main.blood`: the canvas, the window, the event loop.
- `edit.blood`: properties, and moving or turning a part.
