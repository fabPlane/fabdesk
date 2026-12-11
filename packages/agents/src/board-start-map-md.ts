/** Shared with the MCP resource registration so the start map's pointer cannot drift. */
export const BOARD_WORKFLOW_RESOURCE_URI = "fabdesk://docs/board-workflow";

/** Short project entry map; detailed stage instructions remain in BOARD_WORKFLOW_MD. */
export const BOARD_START_MAP_MD = `## Start here

Use the path that fits the request. If a Fabdesk tool is not listed directly, use \`capability_search\` and \`capability_call\` when offered; otherwise use the client's tool discovery.

### New-board inputs

Before a new board's first \`board_check\`, it needs its parts and an outline. In \`board_edit\`, fixed means KiCad locked: explicit moves run, automatic displacement leaves locked footprints in place, and overlaps and pads left alone are reported as facts.

- \`circuit_build\`: creates the schematic and board, including an outline when none exists and board dimensions or outline points are supplied. Outside template projects, \`board.placements\` sets x and y only.
- \`schematic_edit\`: edits the schematic only; \`pcb_update_from_schematic\` \`{"apply": true}\` brings parts to the board and \`pcb_define_outline\` sets the outline.
- For either path, \`pcb_place\` sets position, rotation and side (\`flip\`).

- \`circuit_source {"action": "schema"}\` returns the format of \`circuit.netlist.json\`; \`{"action": "validate"}\` checks a saved file.
- \`schematic_inspect\` with \`detail: "authoring"\` returns pins, unit numbers and item IDs.
- Parts: \`circuit_search_parts\` returns symbols and footprints. Use exact \`libId\` values from its results and check pins with \`circuit_describe_part\`.

| Request | First step | Then |
| --- | --- | --- |
| New board | Choose \`circuit_build\` or \`schematic_edit\`; get the board ready | \`board_check\` → layout → review → \`render_publish\` |
| Change an existing board | \`board_edit\` \`mode: "impact"\` | \`mode: "full", adopt: true\` → \`board_check\` → \`render_publish\` |
| Connect open nets, fix DRC | \`board_check\` | \`board_route\` \`new\` → \`try\` → \`validate\` → \`accept\` |
| Review a board | \`board_review {"action": "run"}\` | Settle findings; \`autopilot\` applies proven fixes and leaves the owner's questions |
| Say where a board stands | \`board_check\` | Report its result and next step |
| Prepare fabrication files | Check the review gate | \`board_release\` |

### Board stages

\`\`\`
check ─► layout ─► last mile ─► review ─► release
              ▲                      │
              └──── edit ◄───────────┘   every edit makes the review stale
\`\`\`

| Stage | Tool | Move on when |
| --- | --- | --- |
| Check | \`board_check\` | KiCad report assessed against the request |
| Layout | \`board_route\` \`check\`; \`place\`, \`rank\`, \`route\` when placement or first routing is needed | Few enough nets remain open |
| Last mile | \`board_route\` \`new\`, \`try\` with \`actions: ["finish"]\` (or \`["opens"]\` for a few nets), \`why\`, \`validate\`, \`accept\` | KiCad report assessed against the request |
| Edit | \`board_edit\`: \`plan\`, \`mode: "impact"\`, then \`mode: "full", adopt: true\` (repair and proof included) | No collateral changes |
| Review and silkscreen | \`board_review\`, \`board_silk\` | Every finding is settled; no label problems |
| Release | \`board_release\` | Its gates pass |

board_check reports KiCad DRC, unconnected items and schematic parity. The agent judges whether the user’s request is met with KiCad’s report in front of it.

### Rules

- Other copper may change when that helps finish; report the changes. Keep other nets unchanged only when the owner requests that scope; route by hand or with any router, then prove with \`board_edit\` using \`stack.copper_source\` or the edit's own plan in proof mode; proof reports KiCad and measured changes before saving (calls and details: \`${BOARD_WORKFLOW_RESOURCE_URI}\`).
- Use adopt to install the proven result and carry its native design files; do not overwrite the project files with candidate files.
- Starting an independent reviewer on the expert pack costs an agent run: ask first.
- Ask the owner only for what intent does not decide, recommended option first.
- Hard limits come only from the owner's intent and project policy: hard constraints, interconnect contracts, no powered work, purchases or supplier messages.

### More detail

Before dense layout, floorplans, differential pairs, courtyard refits, impedance or cable checks, special edit plans, or a release stop, read the full method: the MCP resource \`${BOARD_WORKFLOW_RESOURCE_URI}\` from the configured Fabdesk MCP server \`{{MCP_SERVER_NAME}}\`.
`;
