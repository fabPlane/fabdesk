# Blood prototype: the fabdesk app

**Research only. Nothing here is wired into the app.** It asks what fabdesk would look like rewritten in
[Blood](https://github.com/anomalyco/blood), Anomaly's pre-alpha language with a native GPU UI. Blood
draws the window, navigation, lists, chat and tables. Where Blood cannot draw a view, the window embeds
fabdesk's existing React view in a `WKWebView`.

![The 3D board: Blood draws the header and the chat, the web view draws the rest](screenshots/app-boards-3d-chat.png)

The home screen follows [the current app's](screenshots/electron-home.png):

![Home, drawn by Blood](screenshots/app-home.png)

So do the project screens: the same header, area menu, view tabs and chat dock, and the same page layouts.

![Parts, drawn by Blood](screenshots/app-parts-bom.png)

Also native: [overview](screenshots/app-overview.png) and [its area menu](screenshots/app-areas.png),
[parts with the chat open](screenshots/app-parts-chat.png),
[checks](screenshots/app-checks.png), [files](screenshots/app-files.png), [a text file](screenshots/app-files-notes-md.png),
[notes](screenshots/app-notes.png), [chat](screenshots/app-chat.png), [projects](screenshots/app-home-projects.png) and
[open source](screenshots/app-catalog.png).

In the web view: [2D](screenshots/app-boards-pcb.png), 3D [with the chat](screenshots/app-boards-3d-chat.png) and
[with the "⋯" menu](screenshots/app-boards-3d-more.png), [status](screenshots/app-status.png),
[settings](screenshots/app-settings.png) (home folder shown as `~`) and [inventory](screenshots/app-inventory.png).

## Who draws what

| Drawn by | Views | Why |
|---|---|---|
| Blood | The header, home, projects, open source list, overview, parts, checks, file list and text files, notes, chat, PDFs with darkline (below) | Text, lists, tables and pictures |
| Web view, needed | 2D, 3D, layers, schematic, routing, placement, artwork, connections, history, mechanical, output library, models and video, changes, sketch, model files | three.js, Excalidraw, video and interactive SVG canvases. Blood has an `svg` package, but it does not draw text and was not tried |
| Web view, for now | The New project, Import and settings dialogs, pictures, export files, status, shopping, updates, comments, work, parts inventory, an open-source design | Pictures, forms and lists that Blood could likely draw; not ported |

The native screens follow the app's layout but do less. Checks run, and the searches and the build quantity work.
Notes cannot be edited, parts cannot be added or exported, and findings have a search but no filters or detail view.
Sending a chat message is off because it would start a real agent, so Approve or an answer changes only this window.
A button that is not connected, such as Share or Activity, says so.

## How the web view fits

- One web view, opened once and moved between places, so switching views does not reload the page.
- Blood owns navigation. It calls `window.fabEmbed.show(...)`; a button inside the page that opens another
  view reports back, and the native side follows.
- The web view always covers what Blood draws. So in a web area the page draws the area bar, the "⋯" menu and the
  Ask fabPlane button, and an open chat stands beside the page. In the app it floats over the board.
- `v.surface` reserves the space and `native/src/web_mac.m` (190 lines of Objective-C) puts the view there.
  The same file has macOS draw the board's SVG for the overview, because Blood reads no SVG files.
  Blood 0.0.28 ships no web view of its own, and `Window.run_with` has no hook between frames, so
  `main.blood` runs the event loop itself.
- The core's token is passed by script, never in an address. The page cannot navigate away; web links open
  in the browser.

The cost: the web views still need React, the core and WebKit, so this is a native frame around part of
the current app, not a replacement for it. It is macOS only.

| 3D view, M2 Max, previews already made | |
|---|---|
| 3D canvas on screen after launch | 1.0–1.4 s |
| Idle CPU | about 2% of one core |
| Memory with WebKit's helpers | about 280 MB (93 MB on Projects) |

No matching measurement of the Electron app was taken, and the core is not included.

**Checked:** 28 of 28 tests; every web view except Comments looked at in the window; switching between native
and web tabs, typing into the page and back, three window sizes, both menus over native and web views, the parts
search and build quantity, the chat dock, and both checks with 129 real findings, using events sent inside the app.
Work and inventory showed only their sign-in screens.
**Not checked:** a physical mouse or keyboard, orbiting or scrolling the 3D view, dragging the window edge, saving a
setting, and opening a picture from Files. Scripted clicks in the page
right after typing were sometimes lost, New project's Create button among them; the cause was not found.

Known limits: requests to the core block the window, a text file shows its first 20 KB, and chat
images are not loaded from the core.

## Size

Against fabPlane 0.4.86 for Apple silicon, which is 1,326 MB installed:

| | Electron app | Blood prototype |
|---|---:|---:|
| App frame and interface | 337 MB | about 73 MB: program 3.9, web views 23.9, darkline 45 |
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
| Board workspace (`packages/ui/src/board`) | 29,700 | **The hard part**, so it stays in the web view here. three.js scenes, SVG canvases, and the CAD viewer, which is a web page in an iframe. Excalidraw (`sketch/`) and the fab_mill view are web too |
| Core, tools, board workflow, KiCad | 138,000 | Mostly logic, so portable in principle, but it carries the board checks and needs parity tests |
| Mobile | 15,800 | Expo app; separate decision |

The web view removes the need to replace the CAD viewer, Excalidraw and the board canvases first. The fab_mill view and
the KiCad web app were not tried in it.

Blood promises no compatibility before 1.0, its TLS is unaudited, and Linux has no screen reader support.

**Recommendation:** do not rewrite the app now. The mix works, but the parts that make fabdesk heavy are the ones
that stay on the web. Keep using Blood for small native workers, as in fabmill PRs
[9](https://github.com/fabPlane/fabmill/pull/9), [11](https://github.com/fabPlane/fabmill/pull/11) and
[12](https://github.com/fabPlane/fabmill/pull/12) (those pin 0.0.23).

## Run it

Needs Blood 0.0.28, macOS 15+ on Apple silicon and Xcode Command Line Tools 16.3+.

```sh
git submodule update --init && bun install
(cd experiments/blood-chat/native && blood test src && blood build --release fabchat.main -o /tmp/fabchat)
bun experiments/blood-chat/demo.ts --app /tmp/fabchat
```

`demo.ts` starts a core with a throwaway profile and a KiCad sample board, builds the page, opens the app, and
deletes it all when the window closes. `--board <folder>` uses a copy of another KiCad project. `FABCHAT_SHOW=boards/3d`
picks the first view, and `+chat` at the end opens the chat with it.

For native PDFs, build darkline with Rust 1.99.1 (3 minutes) and start `demo.ts` with
`FABCHAT_DARKLINE=<darkline>/target/release/libreader.dylib`:

```sh
git clone https://github.com/anomalyco/darkline && cd darkline && git checkout 6ac5cf7
cargo build --release --locked -p reader-ffi
```

Chat alone, without a core: `FABCHAT_THREAD=../fixtures/thread.json /tmp/fabchat` from `native`; `FABCHAT_FROM=2`
skips the first two messages. `fabchat.bench.main` builds the chat timing run.
