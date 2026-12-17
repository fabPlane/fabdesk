# Design intent and routing repairs

Keep confirmed requirements beside the PCB. For `board.kicad_pcb` use `board.intent.json`. Other boards use their own stem and directory. The file is optional. Use the project editor or shell to save it, and include it in project version control. Ask `project_status` with `{"help":"intent"}` for an example.

Use exact net names. Cite the source and leave out unknown values. This fictional example shows the accepted fields.

```json
{
  "source": "Controller requirements, revision C",
  "railAmps": { "VCC": 1.2 },
  "minWidthMm": { "VCC": 0.45 },
  "pairs": [
    { "p": "DATA+", "n": "DATA-", "maxSkewMm": 0.3, "impedanceOhms": 90 }
  ],
  "drillProfile": "jlcpcb-multilayer-1oz",
  "requirements": [
    { "source": "U2 data sheet section 6", "requirement": "Review the bypass loop at U2.3" }
  ]
}
```

If the file is malformed, `project_status` returns diagnostics alongside an intent error. Fix the file before checking or routing. Only `source` is required. Use each net in at most one pair and specify a skew or impedance target. The file limit is 32 KiB. The [drill screen](drill-screen.md) also accepts sourced custom profiles. Use a minimum width only if it applies to every straight track on that net. A rail current alone supplies an estimate and never creates a hard width constraint.

## Review

1. Read `project_status` for the main board's saved intent. Run `board_check` on the selected board. The DRC report includes the intent file hash, source, measurements and manual review items. Explicit current or drill arguments apply to that check only.
2. Inspect widths and pair length differences. The screen sums straight track lengths on each named net. Arcs, series components, branches and via lengths can require separate path measurements. Missing tracks leave a target unchecked. Validate impedance with the stackup and supplier. Review data sheet requirements directly.
3. Use `board_route` with `{"action":"repair","adopt":"never"}` to inspect a candidate without saving it. Omit `adopt` to apply the best improvement through normal checkpointed adoption. Supply `nets` to limit scope. The report under `.fabdesk/v2-routes/<run>/repair.json` records the baseline, attempts and best candidate.
4. Repeat `board_check` after saving. Re-export any changed fabrication package and check `camDir`. Finish it requires a current check against saved targets, without conflicting overrides. It leaves verification pending for missing or out-of-limit width and skew measurements and reported saved-profile violations. Built-in supplier profiles also require a successful CAM readback with unchanged input files, no missing probes, opens or shorts, and no measured hole-to-copper violations. Custom drill-only profiles do not define copper limits. Manual items still require independent evidence.

## What repair changes

Repair targets shorted copper by object ID first, then named opens, then a violated width or skew target. The last step can clear and reroute the affected nets on a staged copy. Each pass starts with the best accepted copper. The report identifies locked shorted items skipped during repair. The run stops at a regression, no progress, no eligible targets, a router failure, or three passes. The passes share the router time budget. The source stays unchanged until adoption.

Each pass uses project-severity KiCad DRC with zones refilled. A candidate must improve DRC or move the targeted width or skew closer to its limit. Partial improvements remain flagged until the target is met. The loop rejects new DRC errors, increased error, warning or open counts, newly open nets, unintended narrowing, worse measured intent deficits, increased drill violation counts or deficits, increased skipped drill items and increased via fill/cap needs. Ordinary routing and repair pass saved pairs to the router when both nets are in scope. Explicit pairs take precedence on either leg. Automatic selection prefers a ready KRT for pairs and passes its intra-pair length matching option when a skew tolerance is given. Ordinary routing also checks saved intent regressions for automatic `if_better` adoption. Explicit manual adoption remains a separate decision.

Inspect the saved report before retrying. Footprint changes, component placement, thermal design and CAM corrections require separate edits. Never change sourced requirements merely to make a candidate pass.
