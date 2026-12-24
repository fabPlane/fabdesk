# fabPlane MCP for KiCad

The full package includes the MCP server, a compatible KiCad CLI,
symbol and footprint libraries, Freerouting and Java. Desktop, Bun, an account
and a network connection are optional for local design. The package is a
private release candidate. Use the archive for your system (Linux x64,
macOS Apple Silicon or Windows x64). These test archives are unsigned.
Use Node.js 22 or later and the system tar utility for agent setup.

Keep the supplied `INSTALL.md` and `setup.cjs` next to the archive. Tell your agent “Follow INSTALL.md to set up fabPlane MCP and start a new PCB.”
It checks the archive, installs under your home directory, and verifies
MCP edit access. If your agent cannot reload MCP settings, it can use
`node "<launcher>" tools "<project>"` and
`node "<launcher>" call "<project>" fabplane_status` immediately, including
in Antigravity and T3. Setup prints both paths. See INSTALL.md for schema
discovery and JSON arguments. For manual setup, follow the steps below.

## One-line installer (GitHub Release)

Replace `<tag>` with a [release tag](https://github.com/fabPlane/fabdesk/releases)
that includes the script for your platform. On Unix, add the PATH export
to your shell profile for future sessions. Windows updates both the current
session and user PATH by default. Set `$env:FABPLANE_MCP_SESSION_ONLY = '1'`
before installation to skip the persistent PATH change.

Releases that ship `install.sh` (macOS Apple Silicon / Linux x64) and
`install.ps1` (Windows x64) verify SHA-256, install into the shared cache at
`~/.local/share/fabplane/mcp/<version>`, install a `fabplane-mcp` shim,
and run `fabplane-mcp doctor` without touching global Claude Code or Codex config:

```sh
# macOS / Linux
curl -fsSL "https://github.com/fabPlane/fabdesk/releases/download/<tag>/install.sh" | sh
export PATH="$HOME/.local/bin:$PATH"
```

```powershell
# Windows (PowerShell)
irm "https://github.com/fabPlane/fabdesk/releases/download/<tag>/install.ps1" | iex
```

Then create a project and open it in your agent:

```sh
fabplane-mcp init ./my-board
cd ./my-board && claude   # or: codex
```

## Start a project (offline tarball)

Use Node.js 22 or later (tested with Node 24 and npm 11). Run these commands
from a new installation directory. Keep it separate from your projects.

```bash
npm install --offline --ignore-scripts --no-audit /absolute/path/to/fabplane-mcp-candidate.tgz
node node_modules/@fabplane/mcp/launch.mjs doctor
node node_modules/@fabplane/mcp/launch.mjs init ../my-board
```

Substitute the actual tarball name. The full package takes roughly 1 GiB
installed, plus npm's cache. Routing requires at least 10 GiB free on the
project filesystem. On minimal Debian 13 systems the tested OS prerequisites
were `libwebkit2gtk-4.1-0 libopengl0 libgl1 libsecret-1-0 fonts-dejavu-core`.
The launcher never runs a system package manager.

`doctor` checks the selected KiCad CLI and native API support, library paths,
and the Java/JAR combination. `doctor /path/to/my-board` also connects to
the standalone server and checks the project path and edit access. Fix or clear stale engine overrides before
continuing. `init` creates a new directory with an empty schematic and PCB in
the bundled KiCad development format. Older stock KiCad versions may not
read these files. The command refuses existing directories.

Open Claude Code or Codex in the new project folder and accept any normal
client trust prompt. The Git-ignored `.mcp.json` and `.codex/config.toml`
already point to the installed server and this project. Keep the installation
in place and leave these machine-specific files out of project copies.
For other clients, use the server entry in `.mcp.json`.

Ask the agent to call `fabplane_status` and confirm standalone edit access.
Try `parts_search` for `Device:R`, then ask it to build and place a simple
circuit. The PCB bridge starts on demand. Check `board_check` before
and after routing and confirm the saved board has no unintended opens.
Bundled Freerouting works offline. Other routers are optional.

## Review an existing design

Use an absolute path to a saved KiCad board or schematic. Review mode
does not allow editing. Save GUI changes first.

```json
{
  "mcpServers": {
    "fabplane": {
      "command": "/absolute/path/to/node_modules/.bin/fabplane-mcp",
      "args": ["--standalone", "--mode", "review", "--project", "/absolute/path/to/design.kicad_pcb"]
    }
  }
}
```

Omit `--standalone` to allow connection to a compatible running Desktop
daemon. If the client runs in the installation directory it can also launch
`npx -y @fabplane/mcp` with the same arguments. The optional lite build
supports offline file inspection and inventory without bundled engineering
tools. It omits `init`. The included `example.kicad_pcb` has five parts
and ten pads. Copy it outside the installation before opening it.

Keep the installation path stable. Generated project library tables can
reference its library directories. To remove the server, stop it, remove its
client entry and run `npm uninstall @fabplane/mcp` in the installation folder.
Keep design files and profile data. Check the saved revision before retrying
any interrupted write.

The full package includes KiCad source notices in `engines/kicad/licenses`,
library licenses in `engines/libraries/{symbols,footprints}/LICENSE.md`,
and Freerouting and Java notices in `engines/freerouting/licenses` and
`engines/freerouting/jre/legal`.
