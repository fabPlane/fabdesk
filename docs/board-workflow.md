# Board workflow

The board toolset (`load_toolset {"toolset":"board"}`) is the method for taking a placed board to a releasable one. KiCad locked items are the owner's: the save stops and lists changes to them; ask the user, then repeat with locks_approved quoting their approval. **The owner gives
intent; the tools handle the rest.** Intent is goals, constraints, preferences and decisions, kept in
`.fabdesk/board/review/intent.json` (`goal`, `constraints`, `decisions` with `covers` patterns that settle matching findings in every
later run, `preferences.ask_owner_for` / `workflow_decides`; `board_review intent_init` writes the skeleton, `intent_decide` records an
owner answer). Rules, placement, routing, edits, review and fixes are the tools' and the
agent's job. A gate is never a bare block: every open item carries a proposal (who acts, what it does, what it changes in
practice); ask the owner only for what intent does not decide, recommended option first.

**Everything here is a default with proof attached, not a fence.** Take any path: your own plan, your own check, a hand fix. What stays
fixed is the evidence: every change goes through the same proof, and every departure from a default is recorded with its reason.

```
check ─► layout (place · rank · route) ─► last mile ─► review ─► release
                       ▲                                    │
                       └──────── edit (ECO) ◄───────────────┘   every edit makes the review stale
```

| Stage | Tool | What it does in one line | Gate before the next stage |
| --- | --- | --- | --- |
| 1 check | `board_check` | reports native project facts and KiCad DRC, connectivity and schematic parity on the saved board; a board saved by KiCad 9 or older is refused until `upgrade: true` (a checked copy written over it, the previous board kept) | the agent assesses the report against the request |
| 2 layout | `board_route` check · place · rank · route · auto · status · courtyards; floorplan path: blocks · floorplan · block_eval · placement | fail-fast preflight, seeded placements (KRT seeds, or block passes from your floorplan) gated on courtyard DRC, ranked by routed opens, then the best seed routed (30-60 min in all) | `route` PASS (few enough opens) |
| 3 last mile | `board_route` new · try · loop · sweep · pairs · why · crossings · fit · validate · revalidate · accept | tries rip, route, pair and placement steps in parallel on the whole board, keeps the best one that improves the gate, undoes the rest | KiCad report assessed against the request |
| 4 edit | `board_edit` | an ECO as a plan across board and schematic: impact, candidate, repair of cut nets, proof (KiCad's DRC of the candidate against the board before, routers' own words, what changed), save | what was asked, decided from KiCad's report |
| 5 review | `board_review` | whole-board review (22 checks, silk labels among them) bound to one design hash; findings with proposals, dispositions, gate, fixes as proven candidates; `autopilot` runs review, fixes and leaves only the owner's questions | gate 0: current, every finding settled |
| 5b silkscreen | `board_silk` | judges every label from KiCad's exact shapes, places the ones that fail, shows silk over copper | no label problems |
| 6 release | `board_release` | BOM and JLC rotations, Gerber render check, release readiness, via fill and cap (`vias`), the fabrication package behind its gates | the gates below |

Where a request starts (then follow the stages from there):

| Asked to ... | Start with |
| --- | --- |
| check or review a board, find faults before ordering | `board_review {"action": "run"}`: ERC, DRC with parity, pin functions against datasheets, decoupling, supply widths and current (with a supplier stack, the complete inner-power audit), impedance, ratings, connector mouths, BOM, silk labels, in one pass as findings with evidence; then read for what checks cannot judge (values against the circuit's intent) |
| say where a board stands, what to do next | `board_check` (native project facts, KiCad counts and each finding against before) |
| add, remove, move, swap or reconnect parts | `board_edit` (a plan; it repairs cut nets and proves the result) |
| route nets that are open, fix pairs, widths or DRC | `board_route` last mile (`new`, then `try`) |
| fix silkscreen | `board_silk` |
| check that cables reach between boards (multi-board product), or after moving a connector | `board_review {"action": "cable", "chassis": "chassis.json"}`: every catalog cable in every stated frame (PASS/FAIL, slack, flags); `boards` swaps in an edited board, `sweep` finds where on an edge a connector gives the most slack; a PASS is reach in the stated frame, not installed fit |
| prove a pair's impedance on a stack, or bound a short off-impedance stretch | `board_review section` (atlc finite-difference cross section from `spec`: a pair's width, gap, copper, heights, er, etch, mask; solve at two `pixelMm` sizes for convergence) or `board_review short_section` (lossless reflection at the edge knee per case); nominal 2D figures, not assembled SI |
| show or compare boards, or what an edit changed | `board_review page` (KiCad-plot page of one or more boards with opens and DRC errors) or `board_review diff` (old -> new change picture) |
| produce the fab package | `board_release fab` for a release (its gates: settled review, KiCad DRC, connectivity and parity, BOM); for a board the owner approved as it is, `board_release cam` (Gerbers from a fresh zone fill, drill, BOM, placement, render check; one call) |

Long jobs return a job id: `board_job` waits for, reports or cancels them. One heavy job runs at a time; the resource governor queues the rest.
Engines (KiCadRoutingTools, TraceMaker, atlc for `section`) install themselves the first time a step needs them (minutes, with progress lines;
nothing to preinstall; atlc is built from source and needs a C compiler unless the system has one); `board_engines` shows their state or installs
ahead. A set override (`FABDESK_KRT_DIR`, `TRACEMAKER_BIN`, `ATLC_BIN`) is used as given.

**KiCad measurements.** `board_check` refills zones and reports KiCad DRC, every error and unconnected item, and schematic parity. Findings are marked new or present before against the saved board's history point, or the first measurement when no history point exists. The agent judges whether the user's request is met with KiCad's report in front of it. Warnings are reported. Finish it is verified with a current measurement showing 0 errors, 0 unconnected items and no new parity items. Release uses this measurement and a current settled review. Missing evidence is unknown.

### Working rules

- **Layout.** Many opens after `route` are a placement problem: restructure the block or try new seeds before tuning the router. Judge seeds on
  routed results over several seeds (router noise is large), move whole blocks rather than one part in a crowded corner, one TraceMaker job at a time.
  When seeds keep failing in one dense block, give it structure: `blocks` lists the board's blocks (sheets, split ones by anchor IC), you write
  `.fabdesk/board/layout/floorplan.json` (groups of blocks or explicit parts with a region each, in order, pinned poses, rows along a signal path
  as sub-groups), `floorplan` places group by group with the rest locked (a gated result joins the seeds for `rank`), `block_eval` judges one
  block alone over 2-3 placer seeds, `placement` scores any placement before routing (HPWL, 90-degree turns that save >= 15 %, congestion,
  via sites); check a rotation idea there before trying it.
- **Courtyards.** A pads-only courtyard can be smaller than the part: `board_route {"action": "courtyards", "refit": "J101", "bodies": "part-bodies.json"}`
  rebuilds only the named footprints' courtyards round pads and datasheet body (body drawn on Fab); nothing else changes.
- **Last mile.** Order: rip, taps, pairs-all, leg | blockers:1.0 (try both in parallel), a7, bundle per pair bundle, pairs, validate. What is left
  after that is placement: crossings, then `fit` (dry run of one nudge), then nudge or `sweep`. A step that does not improve the whole-board gate is
  undone. Do not rip whole wide power nets. `why` names what walls each open end. Pair coupling is measured; targets come from readable project rules or explicit input, including `target_mm` for skew. Pair members are candidates or explicit `pair_specs`; `pairs` splits each uncoupled mm
  by cause (`loose` is fixable in place; `on_pad`, `between`, `escape` come from pads, pinout and vias; `apart` needs a re-route). Pairs on a routed
  board: `tighten` first (vias, mirror, retune, width, tighten, skew, no router), then `loop` with `reroute:{pair}+shorts+blockers:1.0+tighten`.
  Pairs routed apart (coupled share near 0) need `bundle:REGEX` instead. Through a tight connector fan-out (0.5 mm pitch, ESD parts in line)
  KiCadRoutingTools routes the short legs single-ended; add modifiers after the action: `!short` couples them (its short-leg rule lowered to
  1 x setback / 1 mm; the installed KRT is not edited), `!match[=MM]` length-matches P/N as they route, `!outer=COST` sets the F.Cu/B.Cu
  cost of the pair stages (the templates use 20; 2 when the pads and legs are on an outer layer). E.g. `bundle:HDMI!short!match!outer=2`,
  then the same for a pair still apart with the others in place, then `tighten`. They fit any action that routes pairs as pairs (`pairs`,
  `pairs-all`, `bundle`, `reroute`, `route`, `region`, `nudge`, `plan:FILE`).
  `pairs` also gives each pair's connected path pad to pad (tails and branches left out), the length the signal runs; tune length matching to
  that, not to the segment sums. With a floorplan, finish block by block: `replace:GROUP` rips the group's region, re-places it there with the
  rest locked and routes again. To redo a region with the placement kept: `region:X0,Y0,X1,Y1` (or `region:opens~1.5`, boxes round each open
  end) cuts all copper there and routes again, cut pairs as pairs; `region:...!escape` adds the power escapes on the ripped board first; `cut:BOX`
  only cuts, so you can chain your own steps before `route`. `view` draws a window with the DRC markers, optionally only some copper `layers`,
  and with `candidate` a try's board instead of the current step.
  Rip, route and nudge steps run KiCadRoutingTools plans; when KRT cannot be had (install error, broken override, auto-install off) a step
  that needs it fails naming why, and `finish`, `fill:ROUTER`, `tighten` and the power steps still run. A router step can also rewrite
  nets that were not open (KRT's `finish` did on large boards); each `try` line says which other nets a candidate changed, and a candidate
  that closed opens and changed other nets gets a `NAME~scoped` sibling with those nets' copper put back, scored like any other and preferred
  on equal figures. Other copper may change when that helps finish; report the changes. For an owner-requested "change only this" task, keep other nets unchanged. Route by hand or with any router when quicker; the proof reports KiCad and measured changes before saving. Read a board copy with `project_read_file`, edit its KiCad `(segment ...)` / `(via ...)` copper while preserving the other board objects, and save the full copy with `project_write_file {"path":"edited.kicad_pcb","content":"FULL_EDITED_BOARD_TEXT"}` outside `.fabdesk/`. Prove and adopt copper-only changes with `board_edit {"plan":{"id":"hand-route","stack":{"copper_source":"edited.kicad_pcb"}},"mode":"full","adopt":true}`. Findings offer fixes; default width and pair costs are advice. Saving keeps the candidate as it is and reports KiCad DRC. For an existing candidate, draw with board_edit mode proof, candidate folder, original plan and draw {tracks:[{net,layer,points:[[x,y],[x,y]],width}],vias:[{net,position,diameter,drill,layers}],deleteIds:[uuid]}; connect {net,width,layers} runs single-net KRT routing, after draw when both are supplied in one call. The call returns proof and choices; draw returns up to eight UUIDs for deleteIds undo plus drawn_count. Replies contain compact summaries; read files.result with project_read_file for the complete evidence and UUID list. Resolve files.candidate_relative under candidate.dir. Optional legacy annotations {id, allow_narrower|allow_pair_change|also_change} record measured costs on the same candidate; they are not required to import or change copper. Other plan changes need re-apply. Adopt with `board_edit {"plan":"ORIGINAL_PLAN.json","candidate":"CANDIDATE_FOLDER","mode":"proof","adopt":true}`; copper_source is a standalone plan and does not authorise part changes.
  To re-route a few nets on a large board, `opens` (finish limited to the nets open now) returns in a minute or two where `finish` can take
  ten or more; try both in one `try`. New tracks can also split another net's copper pour, so that the refill islands a pad that was connected:
  the try line says `split a pour: NET on LAYER`, and the bench retries that step once as `NAME~avoid:LAYERS` with those layers out of reach
  of its router plans (inner layers left out, F/B at layer cost 10). The layers are the split ones, outer layers with pours near the new
  tracks, and inner layers that carry pours but little track. A candidate that split a pour ranks after every passing one that split none;
  take the `~avoid` result rather than writing a router plan by hand. Power operations use nets and widths from native classes or explicit `width`/nets and `min_thickness`, with no fallback thickness. Power copper without a router: `escape` (pad-width bridges and stubs at fine-pitch
  power pins narrower than their class, within the 1 mm neck rule; chain a router, `escape+finish`), `planes:FILE` (a split power plane on an
  inner layer from a plan JSON) and `pour` (net zones over open power connections, never thinner than class width; it closes an open only where
  the copper fits, not a structural one). The TraceMaker route plan takes the same as `planes` / `escape` before routing.
- **Edit.** Write the change as a plan (remove, move with `to` or `near`, displace, swap, add, net; `legalise` seats test points at the free
  spot nearest their net's other pads, many in one plan). `impact` first: explicit destinations report footprint overlaps and pads left alone. Fixed means KiCad locked; explicit moves run and automatic displacement leaves locked footprints in place. A `near` pose that lands on other nets'
  copper is named in impact with the nearest pose that cuts none: take it with the move's `clear: true` (and a radius that reaches it)
  rather than probing `to` poses one by one, or keep the first pose and let the repair route the cut nets.
  Three keys are local fixes on the routed copper, never routing: `copper` (a filled/capped via at a pad with `via_at_pad`, dead ends pruned
  with `prune_signal_leaves` / `prune_track_leaves`, copper removed by uuid with `remove_items`, `source_sha256` pins the board you read);
  `hole` (resize an NPTH locating hole to `size_mm`, round or oval, with its courtyards, keep-out and library footprint); `stack` (a
  native stackup plan: `dielectrics` epsilon_r, `remove_vias` each
  with a reason (each removed via's net goes to the repair), or `copper_source` to take a bench result's board). Each is proved like any other edit; repair what a tighter rule fails
  with the last mile, not with coordinates in the plan.
  When an edit displaces a dense region, stop editing and re-place with the moved parts as anchors.
  Proof reports KiCad findings, changed parts, per-net track lengths and both members of changed pair candidates with their length
  difference. `clean_dangling` lists removed items and kept items with the measured reason. Next steps offer untried routers per open
  net (fill routers batch nets), clear syntax where the agent selects the nets, and save. The agent judges the facts.
  The owner's DRC exclusions follow the edit: when a part the owner had excluded moves with its partner, or an identical part takes its
  place (a swap), the proof re-keys that exclusion in the candidate's project file, scores again and prints one `DRC exclusion carried` line
  each (rule, parts, old -> new); anything else that the edit makes newly fail is a real violation, and `not carried` says why. Adopt writes
  the candidate's exclusions into the project (that key only). Saving (`adopt: true`) writes the candidate as it is, with a checkpoint and a
  history point, and replies with KiCad's DRC of the saved board (every error and unconnected item, in KiCad's words); it does not judge the
  board, so decide from that report and the request. It stops only when project files changed since the candidate was made (newer work, e.g.
  an edit in KiCad); `replace_newer: true` saves anyway and history keeps the replaced version. To undo a save, compare and restore the
  checkpoint its reply names. Do not overwrite the project's files with candidate files. Saving carries the candidate's sheets and
  libraries and works when the board was saved by a newer KiCad than the app's (it writes the file and says so).
- **Review.** One design hash covers board, schematics and native project files; any change makes the review stale. Settle each finding with
  evidence: a must-fix is fixed, or accepted by the owner (or by you with evidence when intent allows); a false-positive needs a third source
  (neither the design nor the check); a question closes when the owner settles it, or when you accept it citing a third source (or intent
  delegates questions); only the owner defers one. A fix candidate is READY only when the proof
  passes, the finding is gone, no new finding appears and 0 nets are collateral. `fix` with `apply` also proves every READY edit applied together
  (the combined candidate: one change per board) and writes a change picture beside each READY candidate; `try` puts your own plan
  through the same proof for the finding ids it should fix; `autopilot` is review if stale, then `fix` with `apply`, then only what needs
  the owner. Starting an independent reviewer on the expert pack costs an agent run: ask first. When the intent's `review_inputs.data` records a
  `supplier_stack` (or with `review.inner_power`), the `inner_power` check audits every current-declared inner net completely: terminals
  by pin type, track and via resistance with no pour credit, the supplier's etch taken off every width, IPC-2221 heat on every inner
  segment and a 2 % drop; a missing or disconnected terminal is a must-fix, not a pass.
- **Release.** `board_release fab` refuses, writing nothing, unless in order: the interconnect gate (none for a standalone project), the review
  gate for this exact board, KiCad DRC with 0 errors, 0 unconnected and no new parity items, via-in-pad and microvia fill and cap bindings, and, for
  an assembly order (the default), a current BOM check covering every fitted part with a resolved choice or named risk; a bare-board order passes
  `assembly: false` and needs no BOM. Missing, proposed and unresolved choices stop an assembly release; copper-only features
  are explicitly excluded from purchasing and placement. CAM is exported twice with identical hashes and the Gerbers are rendered and compared with KiCad's
  plot. JLC placements must cover fitted parts and pass simulation; missing footprint evidence stops release. Package only the exact reviewed version.
  A via STOP: `board_release vias` names the vias in pads and the microvias; `apply: true` sets fill and cap on them (the order must then ask
  for filled, capped vias), or move the vias out of the pads.
- **Look at the board** (`render_view`, `board_route view` / `info`) rather than parsing it ad hoc. Let the tools author tracks and vias; hand
  coordinates are fine when they are the better path.
- **Hard limits** come only from the owner's intent and project policy: hard constraints, interconnect contracts, no powered work, purchases or supplier messages.

### Defaults you may depart from (record why in the plan or disposition)

| Where | Default | Why |
| --- | --- | --- |
| Project inputs | native locked flags, classes and layers provide operation defaults; unset or ambiguous values remain explicit | zones are not routing vetoes |
| Before place | pass-through parts of pairs (series R, filters, ESD) seated on their chip pins: `.fabdesk/board/layout/templates/`, written by the layout check (edit or drop rows); add datasheet templates for switchers and dense serializers | placers do not read datasheets |
| Place / route STOP | treat many opens as a placement problem | placement was the bigger lever when measured |
| Last mile | the step order above; check placement moves with `fit` first | a step that does not help is undone anyway |
| Edit | write the change as a plan | tool-made changes are reproducible and proven |
| Review | settle each question with evidence | evidence is what makes a review mean something |
| A rule vetoes a real gain | change the rule or gate and record its basis | gates are provisional |

Housekeeping: board copies (seeds, candidates, tries, review runs, adopt backups) fill disk quickly; `board_route clean` lists the reproducible
ones with size and reason (`apply: true` deletes them; candidates that can still be adopted and accepted steps stay), `board_route prune`
deletes one workspace's unused last-mile candidates, and the layout check refuses below 10 GiB free.

`board_route {"action":"revalidate"}` remeasures retained geometry using native KiCad DRC and schematic parity. It preserves the newer-native-input integrity check and does not adopt.

Pre-edit native opens have no copper-quality baseline: newly routed nets use native class dimensions and pairs use readable project or explicit targets; no skew limit is invented. A requested setup import uses `stack:{copper_source:"supplier.kicad_pcb",board_setup:{sections:["stackup","thickness","fabrication"],reason:"requested supplier setup"}}`. `copper_source` alone authorizes copper, not setup. Proof records before/after facts; the agent judges the request. Adoption rechecks current project state. A start-board workspace needs `board_route {action:"accept",candidate:"TRY_FOLDER",adopt:true}` naming a candidate returned by try.

Explicit review inputs live in `.fabdesk/board/review/intent.json` as `review_inputs: {source: "owner document or statement", data: {...}}`. The data supports `manual_review`, declarations, `supplier_stack` and current data in `net_classes`; the intent and review config are part of the review hash. Legacy requirement files are not read. Swap/add `height_mm` and `height_basis` are saved in `component-height-screens.json` as entries with a source; release BOM reads that explicit screen by default, or the file supplied through `heights`.

Routing attempts are cheap; vary router settings with connect.variants and compare the measured results.

On an existing `board_edit` candidate, `mode:"proof"` reads the plan id from the candidate ledger; an optional supplied id must match. KRT connect failures quote the router reason and offer a ready `connect.variants` call, including half the current grid spacing and KRT’s `escalation:"fab"`. Replies list KiCad findings once, compare counts with the board before the edit, and mark changes since the previous measurement. Saving keeps the router results and pair measurements; routing choices after saving create a new candidate from the saved board. Pads outside the outline are reported and left to KiCad DRC of the finished board.

### Mounting holes, board notes and library swaps

Use `pcb_copper` with `mountingHoleKeepouts: [{reference: "H1", clearance: 0.5}]`
for a keepout extending 0.5 mm beyond the mounting pads. It blocks tracks,
vias and pours while allowing the hole's own pad. Set `copper: false` on
the preset when a plated hole must connect to a pour.

For board notes, `texts[].align` accepts `left`, `center` or `right`. The
position anchors each line horizontally and the whole block vertically.
Use a newline or literal `\n` between lines. Estimated bounds outside the
outline box produce warnings. Check the rendered result on irregular boards.

For a library update, stage a `board_eco` footprint swap without adoption.
Review the old and new library identifiers, `mask_paste_changes` and
`copper_preserved` in the swap log before adopting. Check DRC and parity.
