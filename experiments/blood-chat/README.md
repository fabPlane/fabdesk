# Blood prototype: the fabdesk app

**Research only. Nothing here is wired into the app.** It asks what fabdesk would look like rewritten in
[Blood](https://github.com/anomalyco/blood), Anomaly's pre-alpha language with a native GPU UI. Blood
draws the window, navigation, lists, chat, tables and, with KiCad as the engine, the boards and schematics. The
screens that are not ported show fabdesk's existing React view in a `WKWebView`.

![The 3D board with the chat over it, all drawn by Blood](screenshots/app-boards-3d-chat.png)

**Is there still a reason for a web view?** Yes, but for few screens: Sketch, Mechanical, the model viewer and two
embedded web apps. The others could be drawn natively and just are not ported. The [full list](#what-still-needs-the-web-view) is below.

The home screen follows [the current app's](screenshots/electron-home.png):

![Home, drawn by Blood](screenshots/app-home.png)

So do the project screens: the same header, area menu, view tabs and chat dock, and the same page layouts.

![Parts, drawn by Blood](screenshots/app-parts-bom.png)

Also native: [overview](screenshots/app-overview.png) and [its area menu](screenshots/app-areas.png),
[parts with the chat open](screenshots/app-parts-chat.png),
[checks](screenshots/app-checks.png), [files](screenshots/app-files.png), [a text file](screenshots/app-files-notes-md.png),
[notes](screenshots/app-notes.png), [chat](screenshots/app-chat.png), [projects](screenshots/app-home-projects.png) and
[open source](screenshots/app-catalog.png).

The board screens, with the editor from [`../blood-kicad`](../blood-kicad): [2D](screenshots/app-boards-pcb.png),
[2D with a part selected](screenshots/app-boards-pcb-selected.png), [layers](screenshots/app-boards-layers.png),
[3D](screenshots/app-boards-3d.png), [3D with the "⋯" menu](screenshots/app-boards-3d-more.png) and
[schematic](screenshots/app-boards-schematic.png).

In the web view: [status](screenshots/app-status.png), [settings](screenshots/app-settings.png) (home folder shown as `~`)
and [inventory](screenshots/app-inventory.png).

## Who draws what

| Drawn by | Views |
|---|---|
| Blood | The header, home, projects, open source list, overview, parts, checks, file list and text files, notes, chat, PDFs with darkline (below) |
| Blood with KiCad's engine | 2D, placement, layers, 3D, schematic |
| Web view | Everything in [the list below](#what-still-needs-the-web-view), and the board screens when there is no KiCad engine |

The native screens follow the app's layout but do less. Checks run, and the searches and the build quantity work.
Notes cannot be edited, parts cannot be added or exported, and findings have a search but no filters or detail view.
Sending a chat message is off because it would start a real agent, so Approve or an answer changes only this window.
A button that is not connected, such as Share or Activity, says so.

## How the board editor fits

- `blood-kicad` stays its own package and still builds its standalone windows. `build.sh` here copies its sources into
  an ignored folder and builds both as one program.
- The app starts `kicad-cli api-server` on the first board screen, one for the board and one for the schematic. Each
  has its own socket in a private temporary folder. They stop when the project closes and when the app ends, also
  when it is killed.
- 2D, placement, layers and 3D share one session, so an unsaved edit survives moving between screens. Save writes the
  project's own file; checks, overview and files then read the new one.
- Unsaved changes are marked. They stop another project from opening, and the first attempt to close the window only warns.
- Clicking a PCB finding in Checks opens the native board at that place.
- Without an engine, or if it fails, the web view shows the board and a line says why.
- 3D is a live model. `kicad-cli pcb export glb` makes it once, in a process that then ends, from a private copy of the
  board with its unsaved changes. `solid_mac.m` draws it with Metal into a texture that Blood shows as an image, so the
  chat and menus lie over it. An edit makes a new model the next time 3D shows; the old one stays until then.
- If there is no model, KiCad's own ray-traced picture shows instead, and a line says why. That is slower and heavier.

## How the web view fits

- It opens with the first screen that needs it and closes 30 seconds after the last. Coming back loads the page again
  at the right place.
- Blood owns navigation. It calls `window.fabEmbed.show(...)`; a button inside the page that opens another
  view reports back, and the native side follows.
- The web view always covers what Blood draws. So in a web area the page draws the area bar, the "⋯" menu and the
  Ask fabPlane button, and an open chat stands beside the page. Over the native boards the chat floats, as in the app.
- `v.surface` reserves the space and `native/src/web_mac.m` (Objective-C) puts the view there.
  The same file has macOS draw the board's SVG for the overview.
  `Window.run_with` has no hook between frames, so `main.blood` runs the event loop itself.
- The core's token is passed by script, never in an address. The page cannot navigate away; web links open
  in the browser.

It is macOS only.

## What still needs the web view

From the React source in `packages/ui/src`, and from opening each screen in the window unless noted. The native ways
are what should work; **none of them was tried**, except drawing SVG with `NSImage`, which the overview does.

| Screen | What it uses | Needs a browser? |
|---|---|---|
| Sketch | Excalidraw | **Yes.** The drawing tool itself would have to be written again |
| Mechanical | three.js with orbit, move handles, measuring and STL, OBJ and GLB files; about 15,000 lines. An iframe shows a FreeCAD bridge's own viewer, if it has one (not seen) | **Yes, for now.** Metal or SceneKit could draw the scene, but the editor is large. The FreeCAD viewer is a web page |
| Models & video, and model files | three.js viewer, `<video>` | **The viewer, yes.** The Metal view here draws boards only. AVFoundation plays MP4; WebM needs checking. Only the empty video panel was seen |
| Settings | Forms; the fab_mill panel is a web app in an iframe (not seen) | Only for fab_mill, which could open in the browser |
| Routing | Playback on a 2D canvas, board SVG, live events from the core | No. Blood's canvas could draw it. A live run was not seen |
| Artwork | Image to board art in a TypeScript worker, SVG preview | No, but the conversion must move to the core or be ported. Only the start page was seen |
| Connections, History | Two board SVGs with clickable pads | No. The native board canvas already does most of this. History had one revision |
| Changes | Board SVGs on top of each other | No. Only the empty page was seen |
| Output library | Pictures, video, file actions | No. `NSImage` and AVFoundation |
| Export files, Status, Updates, New project, Import | Forms, lists, a picture | No |
| Comments | A list; pins are placed on the board drawing | No, but the native board has no pins yet. The list was empty |
| Shopping, Work, Inventory | Lists, forms, pictures | No. Only their sign-in pages were seen |
| Open-source design, pictures in Files | Text and pictures | No. Not opened this time |

## Measured

M2 Max, macOS 27.2, release build, 1280 × 860 window on the Retina screen, KiCad's `pic_programmer` board. Physical
footprint from `footprint`, one run, screens opened in this order in one session. The core is not included, nor the
export that makes the 3D model. The Mac's screen was locked during the 3D measurements.

| Memory, MB | App | KiCad, board | KiCad, schematic | WebKit | Total |
|---|---:|---:|---:|---:|---:|
| Home | 48 | – | – | – | 48 |
| 2D | 142 | 136 | – | – | 278 |
| 3D | 153 | 137 | – | – | 290 |
| Schematic, after turning the board | 200 | 137 | 154 | – | 491 |
| Sketch, in the web view | 206 | 137 | 154 | 157 | 654 |
| 2D, 60 s after leaving Sketch | 229 | 137 | 154 | 23 | 543 |

KiCad keeps what it loaded until the project closes. WebKit keeps two small helper processes until the app ends.

**3D, three ways.** Opened straight from Home in the same window, two runs each, which agreed within 15 MB and 3 ms at the median:

| | KiCad's pictures (before) | Web view, three.js | Metal (now) |
|---|---:|---:|---:|
| Memory after 200 steps: app + KiCad + WebKit, MB | 112 + 394 + 0 = **506** | 89 + 0 + 297 = **386** | 119 + 137 + 0 = **256** |
| One step while turning, median | 181 ms | 5 ms | 8 ms |
| Worst of 200 steps | 272–638 ms | 200 ms | 10 ms |
| Size while turning | 640 wide, sharp after 0.5–0.6 s | 1600 × 706 | 2560 × 1356 |
| Home to the first picture | 1.7 s | not measured | 6.9 s |
| Back to 3D from 2D | not measured | not measured | 0.4 s |

- The Metal time includes waiting for the screen's 120 frames a second; drawing takes about 0.5 ms. The web page got no frames behind the
  locked screen, so its steps ran as fast as they could. How smooth either looks on the screen was not seen.
- KiCad was slow because it builds its whole 3D scene again for every picture: 68% of the time, against 12% for the
  ray tracing itself. It was heavy because it kept about 240 MB of freed memory. It did not leak.
- The first picture now takes longer, because the export takes about 5.5 s. It needs up to 1.9 GB for that moment. The web view
  needs the same export. The window does not wait for it.
- A larger file, `kitspace-aquarius-j4` (1.3 MB, 79 parts, not routed): first picture after 4.2 s, 8 ms a step, 251 MB.
- The picture differs a little from KiCad's: pads are grey instead of gold, and the trimmer RV1 is white instead of cyan.
  The cause was not looked into.
- After a save KiCad still draws one picture for the overview, which loads its 3D scene. The memory after that was not measured.

| | |
|---|---|
| Launch to the 2D board, ready to edit | 1.5–2.1 s |
| One 3D picture by KiCad, 640 × 360 / 1280 × 720 / 2560 × 1440, with decoding | 116 / 182 / 445 ms |
| App binary | 5.3 MB |

**Checked** with `check.ts`, which sends events to the real window: drag a part, undo, redo, draw and undo a track, change and undo a
symbol's value, save, move through layers, 3D, schematic, parts and Sketch with the edit kept, run the checks, open a finding
on the board, and the chat over the board. In 3D: the model holds the unsaved edit, a drag draws every step, KiCad's picture
takes over without a model, and leaving frees the pictures. KiCad then read the moved part back from the saved file. No KiCad or web process was
left after a normal end, Ctrl-C or a kill in the middle of an export.
**Not checked:** a physical mouse or keyboard, the warning on closing with unsaved changes, a large board, a schematic wire drawn inside the app, a project with several
boards, dragging the window edge, and saving a setting. Scripted clicks in the page right after
typing were sometimes lost earlier; the cause was not found.

Known limits: requests to the core block the window, a text file shows its first 20 KB, and chat
images are not loaded from the core.

## Size

Against fabPlane 0.4.86 for Apple silicon, which is 1,326 MB installed:

| | Electron app | Blood prototype |
|---|---:|---:|
| App frame and interface | 337 MB | about 74 MB: program 5.1, web views 23.9, darkline 45 |
| Core, KiCad and its libraries, routers | about 980 MB | the same |

So a full Blood app would be about 1.05 GB installed, roughly 20% smaller. macOS supplies WebKit.

## PDFs with darkline

Blood's own `pdf` package reads PDFs but does not draw pages.
[darkline](https://github.com/anomalyco/darkline) does. It is Anomaly's PDF reader, written in Rust (MIT or
Apache-2.0), and its `reader-ffi` crate has a C interface that Blood can call through `native/src/pdf.c`.
`pdf.blood` adds page, zoom, fit, scroll and drag, and draws only the part of the page that shows.

![A KiCad schematic PDF, drawn without the web view](screenshots/app-pdf.png)

This picture is from before the screens were redrawn to match the app; the PDF now opens in the new Files page, which was not tried again with darkline.

| KiCad schematic, M2 Max, Retina | |
|---|---|
| Click to page | 52–58 ms |
| One redraw while scrolling at 537% | 3 ms typical, 7 ms worst |
| One zoom step | 50–70 ms |
| Memory with it open | 134 MB, or 200 MB in the web view |
| darkline's library | 57 MB; 45 MB stripped, about 21 MB compressed |

A pixel comparison with the web view (pdf.js) found nothing missing on the schematic. A 14-page paper works, and a
text file renamed to `.pdf` shows an error. Not checked: password-protected or scanned PDFs, very large sheets and a
physical trackpad. There is no text selection or screen reader text, and drawing blocks the window.

The library is optional. Without it, PDFs open in the web view. It holds far more than drawing (editing,
signing, scanning, scripts), which is most likely why it is large. The C interface has a version number, and `pdf.c`
refuses any version but the one it was written for (56, darkline 1.10.2).

## The chat thread

Chat was ported first, because it looked like the hardest part to render: an agent can send anything.
[Tool rows, mixed text and a table](screenshots/from-0.png),
[question card, unknown part, hostile message](screenshots/from-2.png),
[mixed scripts, long URL, unfinished code](screenshots/from-3.png).


- `model.blood`: the core's `Message[]` JSON and its parts (text, thinking, tool use and result, image,
  approval, question). `workspace_context` and any newer type become a labelled JSON row.
- `rich.blood`: GitHub-flavored Markdown to blocks, using Blood's own `md` package.
- `flow.blood`: line breaking for mixed-style paragraphs.
- `chat.blood`: drawing, approve/deny, answering a question, sending, and replaying a streamed reply.

There are no attachments, voice, model menu, find, copy button or project file links. Tool calls are not grouped, and images inside tool results
are not shown.

### Was the AI content the hard part?

Less than expected, because it is bounded. The current app renders Markdown without raw HTML
(`packages/ui/src/chat/Markdown.tsx`), and a message is built from eight typed parts. `md` and `syntax`
cover parsing and highlighting. What Blood's UI lacks is rich text layout:

| Need | In Blood 0.0.28 |
|---|---|
| Bold, code and links in one wrapped paragraph | Not built in; written by hand here |
| Tables, wrapped code | Written by hand here |
| Italic | No built-in italic face; shown as a dimmer color |
| Long threads | Every message is redrawn here, which is too slow (below). `v.list` and memoized groups exist but are untried |
| Many different words | The text width cache holds 1,024 entries; past that, lines wrap raggedly |
| Math and Mermaid | Left as text, as in the current app |

### Measured, chat only

Blood 0.0.28, Apple M2 Max, macOS 27.2.1. Layout times have no window, so they leave out real font
measurement and the GPU; on-screen cost is higher.

| | |
|---|---|
| Release app binary | 3.1 MB |
| Release build | 7.8 s |
| Peak memory, live window | 132 MB |
| One streamed update of a long reply | 1.4 ms median, 2.3 ms p95 |
| Full redraw, 4 / 40 / 200 messages | 2.2 / 26.6 / 143 ms (a 60 fps frame is 16.7 ms) |

No matching measurement of the Electron app was taken, so these are not a comparison. Approve, answer, open a row, send and
replay are tested without a window. Scrolling and real mouse and keyboard input were not tested.

## What a full rewrite would involve

Non-test TypeScript today is about 243,000 lines. The chat folder is 4,200 of them.

| Area | Lines | Outlook |
|---|---:|---|
| Chat | 4,200 | Feasible, as shown here |
| Project pages, settings and other forms | part of `packages/ui` | Lists, tables, navigation and search work here; larger forms not tried |
| Board workspace (`packages/ui/src/board`) | 29,700 | Basic board and schematic editing works natively with KiCad as the engine. **The hard part** left is the mechanical editor and the model viewer. Excalidraw (`sketch/`) and the fab_mill view are web too |
| Core, tools, board workflow, KiCad | 138,000 | Mostly logic, so portable in principle, but it carries the board checks and needs parity tests |
| Mobile | 15,800 | Expo app; separate decision |

The web view removes the need to replace the CAD viewer and Excalidraw first. The fab_mill view and
the KiCad web app were not tried in it.

Blood promises no compatibility before 1.0, its TLS is unaudited, and Linux has no screen reader support.

**Recommendation:** do not rewrite the app now. The mix works and the boards no longer need the web, but
they need a KiCad process for each open file, and the first 3D view takes about 7 seconds. Keep using Blood for small native workers, as in fabmill PRs
[9](https://github.com/fabPlane/fabmill/pull/9), [11](https://github.com/fabPlane/fabmill/pull/11) and
[12](https://github.com/fabPlane/fabmill/pull/12) (those pin 0.0.23).

## Run it

Needs Blood 0.0.29, macOS 15+ on Apple silicon, Xcode Command Line Tools 16.3+ and the fabPlane app, whose KiCad it uses.
Set `FABKICAD_BLOOD_RELEASE_DIR` and `FABKICAD_BLOOD_SDK_DIR` as [`../blood-kicad`](../blood-kicad) describes.

```sh
git submodule update --init && bun install
experiments/blood-kicad/build.sh gen
experiments/blood-chat/build.sh test
experiments/blood-chat/build.sh build
bun experiments/blood-chat/demo.ts --app experiments/blood-chat/native/.local/fabchat
```

`demo.ts` starts a core and its bridge with a throwaway profile and a KiCad sample board, builds the page, opens the app, and
deletes it all when the window closes. `--board <folder>` uses a copy of another KiCad project. `--kicad ""` runs without
KiCad's engine. `FABCHAT_SHOW=boards/3d` picks the first view, and `+chat` at the end opens the chat with it.

The check in the real window, and the memory table:

```sh
experiments/blood-chat/build.sh check
bun experiments/blood-chat/check.ts --app experiments/blood-chat/native/.local/fabchat-check
bun experiments/blood-chat/check.ts --app experiments/blood-chat/native/.local/fabchat-check --measure
bun experiments/blood-chat/check.ts --app experiments/blood-chat/native/.local/fabchat-check --solid   # 3D only; --web for the web view
bun experiments/blood-chat/check.ts --app experiments/blood-chat/native/.local/fabchat --kill
```

For native PDFs, build darkline with Rust 1.99.1 (3 minutes) and start `demo.ts` with
`FABCHAT_DARKLINE=<darkline>/target/release/libreader.dylib`:

```sh
git clone https://github.com/anomalyco/darkline && cd darkline && git checkout 6ac5cf7
cargo build --release --locked -p reader-ffi
```

Chat alone, without a core: `FABCHAT_THREAD=../fixtures/thread.json /tmp/fabchat` from `native`; `FABCHAT_FROM=2`
skips the first two messages. `fabchat.bench.main` builds the chat timing run.
