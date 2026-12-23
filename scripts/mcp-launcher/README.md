# fabPlane MCP for KiCad

This unpublished Linux x64 candidate reads saved KiCad designs locally. The
tested client uses Node 24 and npm 11. No Desktop, separate Bun installation,
KiCad installation or account is required to inspect the example.

## Try the packed candidate

In an empty folder, install the supplied tarball with
`npm install --offline --ignore-scripts /absolute/path/to/your-candidate.tgz`.
Copy `node_modules/@fabplane/mcp/example.kicad_pcb` into a new folder outside
the installation and use its absolute path in this stdio client configuration.
Set the client's working directory to the installation folder.

```json
{
  "mcpServers": {
    "fabplane": {
      "command": "npx",
      "args": ["-y", "@fabplane/mcp", "--standalone", "--mode", "review", "--project", "/absolute/path/to/example.kicad_pcb"]
    }
  }
}
```

For an offline client with a different working directory use the absolute
path to `node_modules/.bin/fabplane-mcp` as the command and remove the first
two arguments. Omit `--standalone` to allow attachment to a compatible Desktop
daemon. Review mode restricts edits. Use a separate data folder from the design.

Ask the agent to call `fabplane_status`, then `pcb_inspect` with kinds
`components` and `pads`, then `bom_extract`. With the file reader expect
D1, J1, R1, R2 and R3, ten pads and two copper layers. Four inventory lines
cover five footprints, with R1 and R2 grouped. This board-only inventory
does not establish assembly quantities or purchasing eligibility. For a
saved schematic use `schematic_inspect` and check missing sheets, DNP and
variant coverage before using the BOM. Save GUI changes before inspection.

## Optional checks and recovery

Use `board_check` with `{"drc":true,"erc":false}` on a board supported by
your KiCad version. Check `kicad-cli version`, set `KICAD_CLI` to the absolute
executable path if needed, restart the client and recheck `fabplane_status`.
Missing or incompatible software means the check is unavailable. Inspect
the counts and skipped checks even when the command succeeds.

Live bridge operations need the FabPlane-compatible KiCad 10.99+ build with
`api-server`. Check `kicad-cli api-server --help`. Stock KiCad CLI support
varies by operation and file format. Router support is separate. Freerouting
2.4.1 needs Java 25 or newer, `FP_PCB_JAVA` and `FREEROUTING_JAR` can select
installed executables and archives. In edit mode, an installed router can
show `on_demand` until the bridge starts. Call `pcb_inspect` and then
`fabplane_status` to verify the live engine. Linux x64 testing covered
inspection, Freerouting and saving a placed KiCad 9 board through this
launcher with the separate engine prerequisites installed.

To disable a failed first release, remove its MCP entry, stop its process and
run `npm uninstall @fabplane/mcp` in the installation directory. Keep project
files and profile data. Reinstall a verified corrected package when available.
Do not retry interrupted writes until project state has been checked.
