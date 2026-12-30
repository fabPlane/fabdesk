---
name: fabplane
description: Use fabPlane for KiCad PCB and schematic design, routing, verification, fabrication exports, 3D and CAD drawings, BOMs, shopping lists and inventory.
---

# fabPlane

Use the tools listed by the connected `fabdesk` MCP server directly — no guide call or plugin is required.
Pass `project` as an ID, name or absolute path when no project is selected, and keep the project-relative
`pcb` path consistent across routing, adoption and export in multi-board projects.

## Runtime-aware workflow guides

- Call `fabplane_status` to check runtime mode, permissions, and local/cloud capabilities (works offline without a project).
- Call `read_guide` with `topic` (`getting-started`, `review`, `design`, `placement`, `routing`, `simulation`, `sourcing`, `inventory`, `manufacturing`, `ordering`) for concise, runtime-aware prerequisites, permitted next steps, verification, and recovery.
- Call `project_status` with `help` (e.g. `project_status {"help":"board_check.pinChecks"}`) for exact tool schemas and examples.

## Core tools

- **Inspect & verify**: `fabplane_status`, `read_guide`, `project_status`, `pcb_inspect`, `schematic_inspect`, `bom_extract`, `board_check`, `render_view` (and `board_viewer` when offered by the host).
- **Parts & authoring**: `parts_search`, `part_describe`, `schematic_edit`, `circuit_build`, `pcb_update_from_schematic`, `board_eco`.
- **Layout & routing**: `pcb_outline`, `pcb_place`, `pcb_copper`, `board_silk`, `board_route`, `engine_setup`, `python_info`, `python_exec`, `job_control`.
- **Deliver & revisions**: `board_export` (`cam`, `bom`, `bom_jlc`, `dxf`, `stencil`, `laser_stencil`), `board_revision`, `kicad10_compat_report`, `kicad10_compat_export`.

## Optional domains

Check the session's tool list before using optional domains (`--domains cad,sim,comments,connections,shopping` or `FABDESK_MCP_V2_DOMAINS`):

- `cad`: `cad_status`, `cad_enclosure`, `cad_python`, `cad_export`
- `sim`: `sim_run`
- `comments` / `connections`: `board_comments`, `board_connections`
- `shopping`: `shopping_list` (`get`, `sync_bom`, `add`, `update`, `remove`, `destinations`), `inventory_search`, `inventory_add`, and `shopping_list_viewer` when offered (requires signing in via fabPlane Settings → Account).
