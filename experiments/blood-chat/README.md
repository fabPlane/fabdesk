# Blood prototype: the chat thread

**Research only. Nothing here is wired into the app.** It asks what fabdesk would look like rewritten in
[Blood](https://github.com/anomalyco/blood), Anomaly's pre-alpha language with a native GPU UI, by
porting one slice: the chat thread, which looked like the hardest part to render because an agent can
send anything.

![Tool rows, mixed text, a table, code and an approval card](screenshots/from-0.png)

More: [question card, unknown part, hostile message](screenshots/from-2.png) and
[mixed scripts, long URL, unfinished code](screenshots/from-3.png).

## What is ported

About 850 lines of Blood (plus 190 of tests) in [`native/src`](native/src):

- `model.blood`: the core's `Message[]` JSON and its parts (text, thinking, tool use and result, image,
  approval, question). `workspace_context` and any newer type become a labelled JSON row.
- `rich.blood`: GitHub-flavored Markdown to blocks, using Blood's own `md` package.
- `flow.blood`: line breaking for mixed-style paragraphs.
- `chat.blood`: drawing, approve/deny, answering a question, sending, and replaying a streamed reply.

The input is a fixture file. There is no core connection, sidebar thread list, attachments, voice, model
menu, find, copy button or project file links. Tool calls are not grouped, and images inside tool results
are not shown.

## Was the AI content the hard part?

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

## Measured

Blood 0.0.28, Apple M2 Max, macOS 27.2.1. Layout times have no window, so they leave out real font
measurement and the GPU; on-screen cost is higher.

| | |
|---|---|
| Tests | 13 of 13 pass |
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
| Settings, sidebar and other forms | part of `packages/ui` | Likely feasible with `ui.kit`; not tried |
| Board workspace (`packages/ui/src/board`) | 29,700 | **The hard part.** three.js scenes, pdf.js, SVG canvases, and the CAD viewer, which is a web page in an iframe. Excalidraw (`sketch/`) and the fab_mill view are web too |
| Core, tools, board workflow, KiCad | 138,000 | Mostly logic, so portable in principle, but it carries the board checks and needs parity tests |
| Mobile | 15,800 | Expo app; separate decision |

Blood's UI has a slot for a native subview such as a web view (`v.surface`). It was not tried. Without it, the CAD
viewer, fab_mill, Excalidraw and the KiCad web app would each need a native replacement.

Blood promises no compatibility before 1.0, its TLS is unaudited, and Linux has no screen reader support.

**Recommendation:** do not rewrite the app now. Keep using Blood for small native workers, as in fabmill
PRs [9](https://github.com/fabPlane/fabmill/pull/9), [11](https://github.com/fabPlane/fabmill/pull/11) and
[12](https://github.com/fabPlane/fabmill/pull/12) (those pin 0.0.23). If the native UI stays interesting,
the next test is one 3D board view and one embedded web view, since those decide it.

## Run it

Needs Blood 0.0.28, macOS 15+ on Apple silicon and Xcode Command Line Tools 16.3+.

```sh
cd experiments/blood-chat/native
blood test src
blood build --release fabchat.main -o /tmp/fabchat
blood build --release fabchat.bench.main -o /tmp/fabchat-bench
FABCHAT_THREAD=../fixtures/thread.json /tmp/fabchat
FABCHAT_THREAD=../fixtures/thread.json /tmp/fabchat-bench
```

`FABCHAT_FROM=2` skips the first two messages. A built binary also takes
`--headless-render out.png --frames 5`.
