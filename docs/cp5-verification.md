# FabDesk CP5 implementation and verification

16 December 2026 · Local branch `feat/cp5-pcb-feedback` · Base `9daaa286`

## Decision

**Hold the merge of #120 through #123.** The user prioritized implementation. The paired model comparison remains pending and no merge was performed.

## Tool changes

| Tool | How to use it |
| --- | --- |
| `pcb_inspect` | Request `kinds: ["components"]` for board-space `padBbox` and, when present, `courtyardBbox`. Coordinates are minX, minY, maxX and maxY in mm. A padless footprint has a null pad box. |
| `pcb_place` | Use `placements` with `geometry: true` for a post-save summary. Overlap reports include both dimensions and their minimum, plus `skippedNoCourtyard` for pad-only footprints. Touching edges are excluded. The copper counts deduplicate displaced items by ID. Findings do not reject placement. |
| `board_eco` | Coordinated schematic+PCB candidate ECOs (`move` with carry/displace, `swap`, `add`, `remove`, `reassignPins`, `resizeHole`). Kept separate from direct `pcb_place` / `pcb_outline` so every tool has one crisp, unambiguous mode. Use `apply: false` to preview and `adopt: true` to commit. |
| `pcb_outline` | Create, replace, or in-place resize `Edge.Cuts` outlines (`widthMm`/`heightMm`/`points`/`edgeIds`). |
| `circuit_build` | Mark individual nets with `powerDriven: true` to compile a schematic PWR_FLAG. Explicit flags remain valid. The saved JSON keeps the shorthand. `validateOnly` checks resolved symbol reference prefixes and connected/unused pin numbers concurrently across distinct parts. |
| `board_route` | Set `ripConflicting: true` for UUID-based removal of directly shorted tracks, arcs and vias on isolated candidates. The optional `nets` filter limits scope. Non-repaired nets stay byte-identical while repaired nets cleanly take the router's replacement (with co-located via deduplication). Pad-only shorts fall through to open nets in scope. |
| `render_view` | For `kind: "pcb"`, choose any of `overlays: ["courtyards", "ratsnest", "refdes"]`. Only the ratsnest needs the extra refilled-zone DRC pass. The labelled view does not replace the canonical preview. |

Project sessions expose 19 core tools. Workspace sessions add `request_project_creation` (20 total). Planning sessions retain only the creation handoff. Desktop UI RPCs remain on their own registry.

Geometry uses saved KiCad coordinates after the native commit. Courtyard comparisons use same-side axis-aligned boxes. Rectangular Edge.Cuts use exact axial overshoot. Straight-sided polygon outlines sample box corners, midpoints and center against the contour. Curved outlines fall back to the outline bounds. Narrow notches, complex custom pads and nonrectangular courtyards may require KiCad DRC for an exact answer. The repair option uses `shorting_items` with identified copper and does not infer conflicts from clearance prose or move overlapping pads.

## Verification

The complete monorepo test command passed with 4,839 tests passed, 37 skipped and zero failures. Typechecking and the Git whitespace check passed. The run used Bun 1.4.0, umask 022, the packaged CLI, a local PCB bridge with its bundled symbol and footprint libraries, and the opt-in Freerouting test.

- The headless KiCad build was 10.99.0-7081-g80b603ec0. The live placement fixture rotated and flipped both connectors. J1 measured a courtyard from (−3.32, 3.23) to (2.77, 6.77) mm and a pad box from (−2.39, 4.15) to (1.85, 5.85) mm. The overlap was 5.09 × 3.54 mm and J1 extended 3.32 mm beyond the board.
- A real NE555 compile produced `power_pin_not_driven` for an unmarked rail and passed with the marked rail. Both runs retained the original source.
- The live Freerouting 2.4.1 fixture removed the short and closed the affected net. The clean track and via remained byte-identical. A separate simulated router deliberately dropped both to exercise recovery.
- Headless KiCad SVG export and WASM rasterization produced byte-identical repeated PNGs for each overlay. Each differed from the plain render.
- The packaged CP4 baseline ran with a temporary local profile in Bubblewrap and Xvfb using SwiftShader. Interactive automation verified chat draft entry and clearing, the board canvas and three component references, placement nets, render artifacts, and successful readiness and board-layer HTTP calls. No model message was sent. This exercise covered the existing packaged baseline. The new code was tested from source.

## Paired evaluation status

The stabilized evaluation checkout at `1819165` reported 42 of 42 benchmark tasks qualified. The packaged CLI passed doctor and fixtures were present. The benchmark dry run selected 42 tasks. The planned arms are stock Codex, v1 at `2271c5e2` and CP4 at `9daaa286`, each with GPT-6 Luna low and GPT-6.1 Sol. The 252 executions were not launched. There are no paired pass rates, timings, token counts, MCP error rates or rule and copper integrity aggregates to report. Review those results and obtain explicit approval before merging.
