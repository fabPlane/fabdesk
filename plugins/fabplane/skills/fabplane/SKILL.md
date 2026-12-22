---
name: fabplane
description: Use fabPlane for KiCad PCB and schematic design, routing, verification, fabrication exports, 3D and CAD drawings, BOMs, shopping lists and inventory.
---

# fabPlane

Use the tools listed by the connected `fabdesk` MCP server. Pass `project` as an ID, name
or absolute path when the session has no selected project. Carry the project selection from
a viewer into subsequent calls. For projects with several boards, specify the project-relative
`pcb` path wherever supported and keep it consistent through routing, adoption and export.

## Inspect and show a project

- Use `fabplane_status` to check runtime mode, permissions, and local/cloud capabilities
  (works without a project or account).
- Use `project_status` for saved files, KiCad and router availability. For help with inputs,
  try `project_status {"help":"board_check.pinChecks"}`.
- Use `pcb_inspect`, `schematic_inspect`, and `bom_extract` for engineering and parts questions. Use `render_view`
  for images or a 3D model, for example `{"kind":"3d","format":"glb"}`.
- When the host offers `board_viewer`, open it for interactive viewing. Choose `view` from
  `pcb`, `schematic`, `3d` or `drawings`. Pass a project-relative `drawing` for a DXF, SVG,
  STL or GLB file. Calling the viewer without arguments lists projects.

## Edit and verify

1. For an existing design, record a baseline with `board_revision {"action":"save"}` before
   substantial edits. Use `parts_search` and `part_describe` to check parts and pin mappings.
2. Edit a native schematic with `schematic_edit` or compile a design with `circuit_build`.
   Use `pcb_update_from_schematic` to propagate schematic changes. Use `board_eco` for
   coordinated schematic and PCB changes.
3. Use `pcb_outline`, `pcb_place`, `pcb_copper` and `board_silk` for layout. Request
   `geometry: true` on placement to check clearances and overlaps. Inspect the result with
   `render_view {"kind":"pcb","overlays":["courtyards","ratsnest","refdes"]}`.
4. Run `board_check` to measure DRC, open connections, schematic parity and ERC. For a
   schematic alone use `{"drc":false,"erc":true}`. Supply `pinChecks` or `mating` when the
   user provides pinout or mechanical requirements. Read the counts and findings even
   when the call succeeds.
5. Use `board_route` with `action` set to `diagnose` for opens or `measure` for pin paths.
   To compare routes without changing the saved board, use `{"action":"route","adopt":"never"}`.
   To apply a reviewed candidate, pass `action: "adopt"`, its returned `candidatePath` and
   the original `pcb`. If the board changed, inspect the edits before replacing anything.
   Only pass `locksApproved` with the owner's words authorizing the specific locked changes.
6. Recheck the saved board after edits. Use `board_export` with `target` set to `cam` for
   fabrication files, `bom` or `bom_jlc` for parts, `dxf` for drawings, or `stencil` or
   `laser_stencil` for paste stencils. Export can succeed with outstanding violations.
   Report unresolved findings alongside the artifact paths.

When a tool returns a job ID, use `job_control {"action":"wait","jobId":"..."}` until it
finishes. Use `status`, `list` or `cancel` for other job operations.

## Optional tools

Check the session's tool list before using these features. The daemon can enable optional
domains through `FABDESK_MCP_V2_DOMAINS` or the HTTP session's `domains` query parameter.

- For FreeCAD, use `cad_status`, `cad_enclosure`, `cad_python` or `cad_export` when the
  `cad` domain is enabled. The `sim` domain provides `sim_run`.
- The `comments` and `connections` domains provide `board_comments` and `board_connections`.
- Open `shopping_list_viewer` for an interactive shopping list when available. The
  `shopping` domain provides `shopping_list` with actions `get`, `sync_bom`, `add`, `update`,
  `remove` and `destinations`, plus `inventory_search` and `inventory_add`. Check inventory
  before buying. Shopping requires signing in through fabPlane Settings → Account.
