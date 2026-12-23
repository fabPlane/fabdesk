# fabPlane MCP for KiCad

Use Node.js 22+ and system tar. Automated builds cover Linux x64 and Apple
Silicon. Windows x64 requires a release that includes a tested Windows kit.
Install the native tools before connecting a client so its startup timeout
doesn't interrupt the first download.

```sh
npx -y @fabplane/mcp@next doctor
npx -y @fabplane/mcp@next init ./my-board
```

The first run downloads the matching full kit (hundreds of MB), verifies
SHA-256 and installs it under ~/.local/share/fabplane/mcp/<version>.
Allow 2 GiB plus the archive for installation and 10 GiB free for routing.
Linux needs WebKitGTK 4.1, OpenGL, libsecret and fonts. On Debian install
libwebkit2gtk-4.1-0 libopengl0 libgl1 libsecret-1-0 fonts-dejavu-core.

Open the new directory in Codex or Claude Code. Approve local MCP access
and check fabplane_status for standalone edit access. Without restarting
your agent, try `npx -y @fabplane/mcp@next call ./my-board fabplane_status`.

For saved files, run the server with
`--standalone --mode review --project /absolute/path/to/board.kicad_pcb`.
The server uses stdio. Progress goes to stderr.

Generated client settings point directly at the installed kit and work
offline. npm itself may contact the registry to resolve tags. Pin the exact
npm version for reproducibility. Upgrading or uninstalling the npm package
leaves projects and prior kits intact. Keep versions referenced by client
settings or project library tables. To repair a damaged kit, stop its
servers, move that version directory aside and rerun the matching doctor
command. Use the full standalone kit for a first install without internet.
