# Use fabPlane MCP with KiCad

The local server can read saved boards and schematics and extract a parts
list without Desktop, a KiCad installation, a fabPlane account or network
access. Save changes in KiCad first. The file reader cannot see unsaved edits.

## Start a new design

In Desktop, create a PCB project and use the built-in chat. You can skip
the rest of this guide.

For standalone use, extract the download ZIP and keep `setup.cjs`,
`INSTALL.md` and the matching archive together. Use Node.js 22+
and system tar, and tell your agent, “Follow INSTALL.md to set up fabPlane MCP and
start my PCB design.” It checks the archive, installs the tools under your
home directory, creates a new project and tests standalone MCP edit access.
If the current client cannot reload MCP servers, the instructions use the
included MCP client immediately. It lists schemas and invokes tools over
stdio, checking the target and edit access on every connection. No global
configuration change is needed. Each command has its own session, so use
synchronous operations. The manual `init` command below is also available.

For native discovery in a future session, open Claude Code or Codex in the new folder. Accept the client's normal
trust or MCP prompt if shown. Ask it to run `fabplane_status` and confirm the
project name and edit access. With Desktop open, expect `daemon`. Projects
created by standalone `init` use `standalone` even if Desktop is running.

New projects include local `.mcp.json` and `.codex/config.toml` entries for
`fabplane`. Both are Git-ignored and contain absolute machine paths. Do not
copy them to another project. Removing them disables this automatic setup.
Existing projects and global client settings are untouched. Keep the AppImage
open when using its bundled server. For other clients or existing boards,
use the manual instructions below.

## Create or copy a project from a standalone agent

In a build with standalone setup support, launch the MCP server with
`--standalone --mode edit --project "<absolute folder>"`. For example on Windows:

```powershell
fabdesk-core.exe mcp --standalone --mode edit --project "C:\Boards\LED"
```

- **Empty folder** — Ask the agent to build your board. It calls
  `project_create` with no arguments. This requires KiCad CLI.
- **Saved KiCad folder** — Ask the agent to edit a copy. It calls
  `project_import_copy` with no arguments and asks you to approve
  `LED-fabplane` beside the original. The source stays read-only.

The agent refreshes its tools, checks `fabplane_status` and continues
in the same session. If the client caches tools, reconnect with
`--project` set to the returned directory. Keep that path for future sessions.

Import requires matching PCB, schematic and project files. It copies
those files, adjacent referenced sheets and matching design rules. Keep
external libraries available. Nested sheets and links aren't supported.
An optional absolute `destination` selects a different new sibling folder.
If the client cannot show approval prompts, the user can preapprove one
destination at launch with `--approve-import-copy "C:\Boards\LED-fabplane"`.
Review mode never enables either setup tool.

## Start in review mode

Choose the entry point you have. Use one server entry per client.

| Entry point | How to launch |
| --- | --- |
| Native npm candidate | Install the tarball below. The launcher supplies the `mcp` subcommand. |
| Installed Desktop | Use [the core executable](#locating-the-binary) with `mcp --mode review --project /absolute/path/to/board.kicad_pcb`. |
| Development checkout | Follow the [repository setup](../README.md), then use `bun run /absolute/path/to/fabdesk/apps/core/src/main.ts mcp --standalone --mode review --project /absolute/path/to/board.kicad_pcb`. |

These are stdio servers. A client launches the process and reads protocol
messages from stdout. An idle terminal waiting for input is expected.

### Native candidates

**The package is unpublished.** A bare `npx -y @fabplane/mcp` in a fresh
directory cannot fetch this candidate from npm. If you already have the
tarball, start in a new, empty installation directory. The tested setup
used Node 24 and npm 11. Substitute your actual tarball path below.

The full package includes KiCad, its libraries, Freerouting and Java.
See the [standalone quickstart](../scripts/mcp-launcher/README.md) for
Linux system libraries, disk space and troubleshooting. For an editable
project, run the following commands and open the new folder in your agent.

```bash
npm install --offline --ignore-scripts --no-audit /absolute/path/to/fabplane-mcp-candidate.tgz
./node_modules/.bin/fabplane-mcp doctor
./node_modules/.bin/fabplane-mcp init ../my-board
```

Use a new directory for each project. New files use the bundled KiCad
development format. Plain external KiCad folders remain read-only.
To try the saved example instead, use the following commands.

```bash
npm install --offline --ignore-scripts /absolute/path/to/fabplane-mcp-candidate.tgz
mkdir -p ../fabplane-example
cp node_modules/@fabplane/mcp/example.kicad_pcb ../fabplane-example/
realpath node_modules/.bin/fabplane-mcp ../fabplane-example/example.kicad_pcb
```

Use the two absolute paths printed by
`realpath` in a client that accepts an `mcpServers` configuration.

```json
{
  "mcpServers": {
    "fabplane": {
      "command": "/absolute/path/to/node_modules/.bin/fabplane-mcp",
      "args": ["--standalone", "--mode", "review", "--project", "/absolute/path/to/fabplane-example/example.kicad_pcb"]
    }
  }
}
```

If the client starts in the installation directory, you can also use the
[locally installed npx configuration](../scripts/mcp-launcher/README.md).
Keep installation, application data and design files in separate directories.

### Check the first result

Ask the agent to do the following.

> Run fabplane_status and confirm the project path and review access.
> Call pcb_inspect with kinds ["components", "pads"]. Report the reader,
> board revision, references, pad count and copper layers. Then call
> bom_extract and show quantities, grouped references and coverage.
> Do not change the design.

For the packaged example, the saved file contains **D1, J1, R1, R2 and R3**,
ten pads and two copper layers (`F.Cu`, `B.Cu`). The four inventory lines
have quantities 1, 1, 2 and 1. R1 and R2 share a line. A PCB-only result
has `bomKind: "board-inventory"` and `cartSyncAllowed: false`. For an
assembly BOM, inspect the saved schematic with `schematic_inspect` and
check missing sheets, variants, exclusions and fitted quantities.

## Installed tools and checks

| Task | Prerequisite and verification |
| --- | --- |
| Saved inspection and inventory | Use `pcb_inspect`, `schematic_inspect` and `bom_extract`. Check source, revision and unavailable fields. |
| DRC on a compatible board | Run `kicad-cli version`. Check `fabplane_status` for the selected path and DRC capability, then call `board_check` with `{"drc":true,"erc":false}`. Inspect errors, warnings, unconnected items and skipped checks. |
| PCB exports | Check `capabilities.kicadCli.capabilities.zoneCheckedExports` for the target. Some builds offer export but lack the required `--check-zones` flag for individual formats. |
| Live PCB operations | A compatible FabPlane KiCad 10.99+ build must provide `kicad-cli api-server --help`. Check bridge readiness separately. A startable bridge can remain stopped until needed. |
| Routing | Check `fabplane_status` and the [router prerequisites](routers.md). For Freerouting 2.4.1 check Java 25+ with `java -version`. Router availability is independent of offline inspection. |

If KiCad is missing or the wrong executable is selected, set `KICAD_CLI`
to the absolute executable path in the client's environment. A configured
Desktop `Settings.kicadCliPath` takes precedence. Fix or clear a broken
override, restart the affected process and recheck `fabplane_status`.
An unavailable check provides no evidence that a board passed.

The Linux x64 candidate ran DRC on [a compatible two-layer board](../packages/kicad/test/fixtures/mini-two-layer.kicad_pcb)
with stock KiCad 10.0.6 and FabPlane KiCad 10.99.0. Both reported zero
errors, five warnings and two unconnected items. The packaged inspection
example uses a newer file format and may exceed your CLI's capabilities.

### Routing from an agent

In edit mode, call `read_guide` with topic `routing`. On standalone startup,
`freerouting=on_demand` means the JAR is installed and the bridge can start.
The first live operation checks runtime availability. Inspect the board with
`pcb_inspect` and recheck `fabplane_status` if startup fails. Inspection
releases its own clean KiCad session before returning. Existing sessions,
unsaved documents and external locks still need to be resolved before saving.

On Linux x64, the packed standalone launcher and Desktop-supervised daemon
both routed a placed copy of PrimePCB 0001 with Freerouting 2.4.1. After
`pcb_inspect`, `board_route` with `adopt: "if_better"` reduced 46 open
connections to zero. Stock KiCad 9 reopened both saved boards with zero
DRC errors and remaining footprint library warnings. Placement quality
and fabrication readiness require separate checks.

For optional engineering calculations, call `python_info` to check the
interpreter, libraries and isolation support. `python_exec` requires
[Linux process isolation](engineering-python.md#mcp-calculation-isolation).
It works on a snapshot. Apply any proposed changes through the ordinary
editing tools in an authorized session.

### Keeping the board readable in KiCad 9 and 10

When a native edit saves a newer PCB format, the local MCP stages a
compatible copy before publishing the change. The source board's file
version selects KiCad 9.0 (`20241229`) or 10.0 (`20260206`). This covers
managed PCB edits and route adoption. Raw external projects remain
read-only. This protection applies to the PCB file only. It does not
convert schematics, libraries or project settings.

The selected engine must support `kicad-cli pcb downgrade --target` and
`--report`. The save stops if KiCad refuses the export, reports lost or
approximated data, returns the wrong format, or cannot reopen the result.
An unsupported format change also stops the save. If you want to migrate,
upgrade a separate copy in KiCad and open that copy as the working project.

FabPlane checks the exported board by asking KiCad to generate a placement
file in an isolated directory. It uses a matching `kicad-cli` on PATH
when available, otherwise the exporting engine. To require a specific
stock reader, set `FABDESK_KICAD_9_CLI` or `FABDESK_KICAD_10_CLI` to its
absolute executable path. A mismatched pin blocks publication. Keep
`KICAD_CLI` pointed at the engine providing the native API. Reopening
checks readability only. Run `board_check` on the saved revision for DRC.

## Sessions and tools

Desktop agents, attached stdio and standalone stdio use the shared core.
Without `--standalone`, stdio connects to a compatible running daemon or
starts independently when none is running. A reachable incompatible daemon
requires a restart or an explicit standalone session. Streamable HTTP clients
can use the daemon's loopback `/mcp` endpoint with its bearer token.
Keep [daemon credentials](#where-is-daemonjson) out of shared configuration.

The client lists typed tools directly. The list depends on permissions,
project and enabled domains. Call `read_guide` with a topic such as
`review` or `routing` for prerequisites and next steps. Add optional
domains at startup with `--domains cad,sim` or `?domains=cad,sim` over
HTTP. Reconnect after changing the selection. See
[board jobs and timeouts](mcp-extensions.md#a-board-project-from-an-external-agent).

### Interactive views (MCP Apps)

Hosts that render [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) (ChatGPT, Codex,
Claude Desktop) also get `board_viewer` (PCB, schematic, 3D and CAD drawings) and
`shopping_list_viewer`, plus the OpenAI MCP Extensions (sidebar entries, file handlers for
`.kicad_pcb` / `.dxf` / `.stl` / `.glb`, composer @-mentions). They are listed only for clients
that advertise MCP Apps; `fabdesk-core mcp --apps` lists them regardless. The fabPlane plugin for
Codex and Claude Code lives in `plugins/fabplane/`. See [mcp-extensions.md](mcp-extensions.md).

### Shopping list and inventory

Enable `--domains shopping` for `shopping_list`, `inventory_search` and
`inventory_add` where permissions allow. Cloud operations require sign-in
and the intended organization. Local `bom_extract` requires neither.

## Locating the binary

| Platform             | Path                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| macOS                | `/Applications/fabPlane.app/Contents/Resources/core/fabdesk-core`                                 |
| Linux (AppImage)     | `<mount>/resources/core/fabdesk-core`, or `~/.local/bin/fabdesk` after `fabdesk-core install-cli` |
| Windows              | `C:\Users\<you>\AppData\Local\Programs\fabPlane\resources\core\fabdesk-core.exe`                  |
| Development checkout | `bun run /path/to/fabdesk/apps/core/src/main.ts`                                                  |

Run `fabdesk-core install-cli` once to get a `fabdesk` symlink in `~/.local/bin`; the snippets
below use the full macOS path — substitute yours.

Run `fabdesk-core doctor` to confirm KiCad, ngspice, routers and agent CLIs are detected.

### Project selection

Tools take an optional `project` argument (project id, name or absolute path). When you start
`fabdesk-core mcp` inside a directory containing `fabdesk.json`, or pass `--project <dir>`, that
project becomes the default and the argument can be omitted.

A Desktop agent run already has a project. Omit `project` and use the
`pcb` argument for a board with a custom filename. For example, call
`board_check` with `{"pcb":"carrier.kicad_pcb","drc":true,"erc":false}`.
For a single-board project, the run also recognizes its exact directory or
matching top-level `.kicad_pro` filename. If several boards are present,
use the project ID or omit `project` and specify the intended `pcb`.

### Working alongside Fabdesk and KiCad

Use an absolute `--project` path when working in a linked Git worktree. If a session is bound
to a different checkout of the same project, open a new session on the intended checkout.

Run `project_status` to see the saved design revision, active writer, detected KiCad locks and
interrupted jobs. External KiCad edits are visible only after saving. Saved inspection, BOM and
snapshot DRC remain available while an editor holds a lock. To evaluate routing without changing
the original, use `board_route` with `adopt: "never"`.

If a write is refused, check the reported file and owner. Save or preserve live work before
closing the editor. A lock without a PID can still belong to an active KiCad session. Verify
ownership on the indicated host before treating a leftover lock as stale. fabPlane never clears
KiCad locks. A project manager window alone may leave no lock. Revision checks remain active.

After a conflict, inspect the new saved revision and the retained candidate. Closing KiCad never
applies a held candidate. For a reviewed route, use `board_route` with `action: "adopt"` and the
returned `candidatePath`. For an interrupted write, inspect `job_control` with `action: "list"`
and reconcile saved files with the reported receipt or backup before retrying. Reconnection
does not replay a write. Independent runtimes do not transfer running jobs.

## Lightweight npm launcher and one-line installers

`pack-npm.mjs` generates the lightweight `@fabplane/mcp` npm launcher and
standalone one-line installers for the included kits (`install.sh` for macOS Apple Silicon / Linux x64,
`install.ps1` for Windows x64) pinned to the exact release URLs, byte sizes, and
SHA-256 checksums.

### One-line install (GitHub Release)

Replace `<tag>` with a [release tag](https://github.com/fabPlane/fabdesk/releases)
that includes the script for your platform. On Unix, add the PATH export
to your shell profile for future sessions. Windows updates both the current
session and user PATH by default. Set `$env:FABPLANE_MCP_SESSION_ONLY = '1'`
before installation to skip the persistent PATH change.

macOS (Apple Silicon) and Linux (x64):

```sh
curl -fsSL "https://github.com/fabPlane/fabdesk/releases/download/<tag>/install.sh" | sh
export PATH="$HOME/.local/bin:$PATH"
```

Windows (x64 PowerShell):

```powershell
irm "https://github.com/fabPlane/fabdesk/releases/download/<tag>/install.ps1" | iex
```

Each installer checks Node.js 22+, platform support, and free disk space (~2 GiB
plus the archive) before downloading, verifies the SHA-256 checksum, atomically
stages the kit into `~/.local/share/fabplane/mcp/<version>` (shared with `npx`
and `setup.cjs`), installs a `fabplane-mcp` shim (`~/.local/bin/fabplane-mcp`
on Unix; `%LOCALAPPDATA%\fabplane\bin\fabplane-mcp.cmd` on Windows), runs
`fabplane-mcp doctor`, and prints next steps. It never modifies global Claude
Code or Codex configuration.

### Lightweight npm launcher

The launcher is still unpublished. After a prerelease, use
`npx -y @fabplane/mcp@next doctor` before connecting a client, then
`npx -y @fabplane/mcp@next init ./my-board`. See the
[launcher README](../scripts/mcp-launcher/npm-README.md) for requirements.

The launcher has no install script. First execution selects the full archive
for the Node host, checks available space, streams the download and verifies
its size and SHA-256 against metadata shipped inside the npm package. It
extracts into a temporary directory before committing the version under
`~/.local/share/fabplane/mcp`. The offline setup script shares the same
cache and checksum receipt. Rerun after a failed download to start over.
Concurrent first calls can download twice but only one copy is committed.
`FABDESK_OFFLINE=1` prevents a missing kit from being downloaded.

Generated project settings use the installed version directly. Switching
npm versions leaves these settings and design files alone. Run the previous
exact npm version to roll back. Keep the old directory while any client
settings or library tables reference it.

### Test without npm credentials

From the repository root with the native backend staged as described below,
use a fresh output directory containing one full archive per target. Choose
a temporary filesystem with at least 10 GiB free after installation.

```sh
node scripts/mcp-launcher/pack.mjs dist/kits/linux-x64
node scripts/mcp-launcher/cache-smoke.mjs
node scripts/mcp-launcher/npm-smoke.mjs dist/kits
```

Substitute `windows-x64` or `darwin-arm64` on those hosts. The test runs
a loopback npm registry and download endpoint with an isolated home and
empty npm cache. It rejects broken downloads, installs through npx,
initializes a project and removes the npm cache before routing offline.
Loopback packages are private and only include their test host.

### Prepare an npm prerelease

1. Run **Native MCP** manually on main. After both jobs pass, host
   the two artifact bundles’ inner `.tgz` files unchanged in a public
   HTTPS directory. Keep versioned URLs available for older installations.
2. Run **Prepare or publish MCP next** on the same main commit with the
   Native MCP run ID and that directory URL. Leave publish unchecked.
   The workflow compares each public download with the tested artifact,
   runs an npm publish dry run and saves the lightweight launcher artifact.
3. After release approval and npm namespace setup, publish the reviewed
   artifact with `npm publish --access public --tag next <launcher.tgz>`
   from an authorized account. For subsequent releases configure npm
   trusted publishing for `mcp-npm.yml` and select publish on dispatch.
   The workflow never updates latest. Test the published next tag in a
   clean profile before promoting it.

### Publish installers

For Linux and macOS, upload the tested archives to a tagged GitHub Release.
Set `asset_base` to `https://github.com/fabPlane/fabdesk/releases/download/<tag>`
and `installer_tag` to the same tag in **Prepare or publish MCP next**.
This attaches `install.sh` without replacing an existing asset. Leave
`installer_tag` empty for a dry run. npm publishing is independent.

For a three-platform release, upload all three tested archives from the same
revision first. Run the following from that checkout with `TAG` set to the
release tag and each archive under `dist/kits/<target>/`.

```sh
node scripts/mcp-launcher/pack-npm.mjs dist/kits "https://github.com/fabPlane/fabdesk/releases/download/$TAG" dist/npm
gh release upload "$TAG" dist/npm/install.sh dist/npm/install.ps1
```

## Build and verify the npm candidate

Use the candidate matching your machine. Native CI and the automated npm
candidate cover Linux x64 and Apple Silicon. Windows x64 requires a manual
build and test on Windows. To include it in a manual npm release, supply
all three tested kits from the same revision to `pack-npm.mjs` without
`--ci-kits`.

The native test workflow builds
the public Desktop core and exercises the Desktop supervisor and daemon
without opening Electron. It runs the same two-net board test on the
standalone package and verifies the generated agent instructions twice.
The archives are unsigned test builds. Installer signing, notarization and
interactive client approval are separate release checks.

From a Linux x64 checkout with dependencies installed, stage the matching
PCB backend under `dist/pcb/linux-x64` as in the release workflow. Set
`FABPLANE_PCB_DIR` to use an alternate extracted bundle. The default build
takes the following inputs from the public release for the pinned submodule.

```bash
tag="backend-$(git -C vendor/fab_pcb rev-parse HEAD | cut -c1-10)"
mkdir -p dist/pcb/linux-x64
curl -fL "https://github.com/fabPlane/fab_pcb/releases/download/$tag/fp-pcb-backend-linux-x64.tar.gz" -o dist/pcb/backend.tar.gz
tar -xzf dist/pcb/backend.tar.gz -C dist/pcb/linux-x64
```

Run the following commands at the repository root. The builder stages a
private tarball, agent instructions and draft `server.json` under `dist/mcp`.
Distribute the full tarball with its matching `INSTALL.md`, which pins the
filename and SHA-256 digest. The lite build omits agent setup. Packing does
not publish.

```bash
node scripts/mcp-launcher/pack.mjs
node scripts/mcp-launcher/smoke.mjs "dist/mcp/fabplane-mcp-0.0.0-rc.$(git rev-parse --short=12 HEAD).tgz"
```

For native macOS or Windows builds, substitute the target above for
`linux-x64` in the backend download. The builder detects the host and
writes to `dist/mcp/<target>`. Run `node scripts/mcp-launcher/install-smoke.mjs dist/mcp/<target>`
only on your own build output, followed by the smoke script with that
folder's tarball. To cross-build on Linux, set `FABPLANE_MCP_TARGET` and
stage both backends at the same KiCad commit. Cross-builds use host KiCad
to generate blank documents and still require native execution tests.

Choose a temporary filesystem with at least 10 GiB free after installation
for the router. The smoke test installs offline with an empty npm cache,
checks the generated client configuration, builds a two-resistor board,
places and routes it, and checks DRC and ERC. It also disables KiCad for
six read-only sessions to verify saved inspection and missing-engine guidance.
For a file-reader-only candidate without a staged backend, pass `--lite`
to both scripts and use the resulting `*.lite.tgz` with the smoke script.
The following
Desktop client configurations are examples for adapting an existing install.

To recover from a broken first install, disable the server in your client,
stop the process and run `npm uninstall @fabplane/mcp` from the installation
directory. Keep the design and profile intact. Install a verified replacement
when available and check the last saved revision before retrying any write.

## Claude Code

```bash
claude mcp add --transport stdio fabdesk -- "/Applications/fabPlane.app/Contents/Resources/core/fabdesk-core" mcp
# scope it to the current project directory instead of the user profile:
claude mcp add --scope project --transport stdio fabdesk -- "/Applications/fabPlane.app/Contents/Resources/core/fabdesk-core" mcp
```

Tools appear as `mcp__fabdesk__<tool>`. Use `--mode review` for inspection
and keep approval prompts enabled for operations that can change a design.

Streamable HTTP alternative (port/token from `daemon.json`):

```bash
claude mcp add --transport http fabdesk http://127.0.0.1:PORT/mcp --header "Authorization: Bearer TOKEN"
```

## Cursor

`.cursor/mcp.json` in the project (or `~/.cursor/mcp.json` globally):

```json
{
  "mcpServers": {
    "fabdesk": {
      "command": "/Applications/fabPlane.app/Contents/Resources/core/fabdesk-core",
      "args": ["mcp"]
    }
  }
}
```

HTTP variant:

```json
{
  "mcpServers": {
    "fabdesk": {
      "url": "http://127.0.0.1:PORT/mcp",
      "headers": { "Authorization": "Bearer TOKEN" }
    }
  }
}
```

## Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.fabdesk]
command = "/Applications/fabPlane.app/Contents/Resources/core/fabdesk-core"
args = ["mcp", "--tool-timeout", "1830"]
tool_timeout_sec = 1830   # Codex's default is 60 s; --tool-timeout tells fabdesk the raised value
```

HTTP variant (token from an environment variable, never inline):

```toml
[mcp_servers.fabdesk]
url = "http://127.0.0.1:PORT/mcp"
bearer_token_env_var = "FABDESK_TOKEN"
```

One-off: `codex exec -c 'mcp_servers.fabdesk.command="/Applications/fabPlane.app/Contents/Resources/core/fabdesk-core"' -c 'mcp_servers.fabdesk.args=["mcp"]' "call project_status"`.

## Grok CLI

```bash
grok mcp add fabdesk "/Applications/fabPlane.app/Contents/Resources/core/fabdesk-core" mcp --scope user
```

or `.grok/config.toml` in the project:

```toml
[mcp_servers.fabdesk]
command = "/Applications/fabPlane.app/Contents/Resources/core/fabdesk-core"
args = ["mcp"]
```

## Where is `daemon.json`?

The running app writes `daemon.json` (`{version, pid, port, host, token, startedAt, channel, authMode}`,
mode 0600) to the Fabdesk home directory:

| Platform | `FABDESK_HOME` default                           |
| -------- | ------------------------------------------------ |
| macOS    | `~/Library/Application Support/fabdesk`          |
| Linux    | `$XDG_CONFIG_HOME/fabdesk` (`~/.config/fabdesk`) |
| Windows  | `%APPDATA%\fabdesk`                              |

`fabdesk-core mcp` reads it to find the live daemon. Set `FABDESK_HOME` to relocate it.

## Running the daemon by hand

```bash
fabdesk-core serve --port 0                 # prints {"ok":true,"port":N,"pid":…,"version":…}
curl -s http://127.0.0.1:PORT/health
curl -s -H "Authorization: Bearer TOKEN" http://127.0.0.1:PORT/tools/manifest | jq '.[].name'
```

The daemon rejects requests that carry a browser `Origin` other than `null`, `file://`,
`app://fabdesk` or `http://localhost:*`, and MCP requests whose `Host` header is not the bound
address (DNS-rebinding protection).
