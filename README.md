# fabPlane

fabPlane is a desktop PCB design application and local KiCad MCP server for macOS, Linux and Windows.

## Quickstart (MCP)

Paste this into your coding agent:

> Find a tagged fabPlane/fabdesk GitHub Release with install.sh for macOS
> (Apple Silicon) or Linux (x64), or install.ps1 for Windows (x64). Use the
> installer for my platform. On Unix, prepend ~/.local/bin to PATH. Run
> `fabplane-mcp init ./my-board` and `fabplane-mcp call ./my-board fabplane_status`
> to confirm standalone edit access. If no matching installer is available,
> show me the local setup options in docs/mcp-install.md.

### Terminal setup

Requires Node.js 22+. Choose a [release](https://github.com/fabPlane/fabdesk/releases)
that lists the installer for your platform and replace `<tag>` with its tag.
Desktop releases may omit MCP. If no matching installer is available, use
the [local archive or development setup](docs/mcp-install.md).

```sh
# macOS (Apple Silicon) / Linux (x64)
curl -fsSL "https://github.com/fabPlane/fabdesk/releases/download/<tag>/install.sh" | sh
export PATH="$HOME/.local/bin:$PATH"
fabplane-mcp init ./my-board && cd ./my-board
```

```powershell
# Windows (x64 PowerShell)
irm "https://github.com/fabPlane/fabdesk/releases/download/<tag>/install.ps1" | iex
fabplane-mcp init .\my-board; cd .\my-board
```

On Unix, add the export to your shell profile for future sessions.
Open Claude Code or Codex in the new folder and ask it to run
`fabplane_status`, or run `fabplane-mcp call . fabplane_status` to verify
standalone edit access.

Bundles KiCad CLI, symbol/footprint libraries, Freerouting, and Java — works locally with no account or Desktop app required. See [docs/mcp-install.md](docs/mcp-install.md) for read-only review mode and offline/manual setup.

## Start a PCB design

**Desktop** users can open fabPlane and describe the board in chat. No MCP
installation is needed.

**Standalone** users with the candidate for their platform can point Claude Code or
Codex at the supplied `INSTALL.md` next to the archive. For example,

> Follow INSTALL.md to set up fabPlane MCP and start a new LED board.

The agent installs and checks the local tools. Accept the client's usual
trust prompt and reopen the new folder if the client needs to reload MCP.

## Inspect a KiCad board with an agent

Start with the [MCP setup guide](docs/mcp-install.md). The **native npm release candidates are unpublished**. You can use a local tarball or run the
server from a development checkout. The [full standalone package](scripts/mcp-launcher/README.md)
includes KiCad, libraries, Java and Freerouting. Run `fabplane-mcp doctor /path/to/my-board`
to verify a standalone project and its edit access.
Saved board inspection, schematic
inspection and parts inventory work offline without Desktop, KiCad or a
fabPlane account.

After installing dependencies as described below, run this from the repository
root to start a review-only stdio server on the example board.

```bash
bun run apps/core/src/main.ts mcp --standalone --mode review \
  --project "$PWD/apps/core/test/fixtures/reference-offline-board.kicad_pcb"
```

An MCP client starts this process and communicates over stdin and stdout.
Ask the agent to inspect the saved board and group its parts. Expect five
footprints across four inventory lines. For design checks, call
`fabplane_status` to see which operations your installed KiCad supports.
[Live editing and routing](docs/mcp-install.md#installed-tools-and-checks)
have additional prerequisites.

## Layout

| Path                   | What                                                                                                                                                                                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/core`            | `fabdesk-core`: Bun daemon (compiled sidecar). Talks to the FabPlane PCB bridge (compile + routing on `kicad-cli api-server`), runs the KiCad CLI for DRC/render/export, and hosts the MCP server.                                        |
| `apps/desktop`         | Electron shell (electron-vite + React). Thin client over `fabdesk-core`.                                                                                                                                                                  |
| `apps/mobile`          | **Experimental** Expo client for iOS/Android. Pairs with a `fabdesk-core` over a tailnet. Own lockfile, not a root workspace — see [docs/mobile.md](docs/mobile.md) and [docs/mobile-testing-handoff.md](docs/mobile-testing-handoff.md). |
| `packages/protocol`    | Shared zod schemas: control API, event stream, route frames, handshake.                                                                                                                                                                   |
| `packages/tools`       | Tool registry (single source of truth) + MCP / HTTP / WebMCP / AGENTS.md adapters.                                                                                                                                                        |
| `packages/kicad`       | `kicad-cli` wrappers: DRC/ERC gate, renders, SVG, exports (local CLI helpers).                                                                                                                                                   |
| `packages/sim`         | SPICE netlist + spicey / ngspice.                                                                                                                                                                                                         |
| `packages/agents`      | Agent adapters: Claude, Codex, Cursor, Grok, [Google Antigravity](docs/antigravity.md).                                                                                                                                                                                              |
| `packages/auth-client` | fabplane.com device-code login, credential store, local mode.                                                                                                                                                                             |
| `packages/client-core` | Platform-agnostic client: `CoreClient`, the event reducer, query hooks, stores, transports. Shared by the desktop and the mobile app.                                                                                                     |
| `packages/ui`          | React components: chat, board panel, route cinema, sketch pad.                                                                                                                                                                            |
| `vendor/fab_pcb`       | git submodule → `fabPlane/fab_pcb` (FabPlane PCB). `packages/{proto,client}` are consumed as workspaces; the bridge runs as its own process.                                                                                              |

## Setup

Requires Bun 1.4.x and Node 22 (Electron tooling). Desktop installers bundle the FabPlane KiCad
fork from the rolling [`nightly` release](https://github.com/TensorFleet/kicad/releases/tag/nightly)
on [`TensorFleet/kicad`](https://github.com/TensorFleet/kicad) (`Resources/kicad/`). Leave Settings →
kicad-cli blank to use it, or set `Settings.kicadCliPath` / `KICAD_CLI` to override. Dev builds
without a staged release still fall back to `PATH` / stock installs.

```bash
git clone --recurse-submodules https://github.com/fabPlane/fabdesk.git
cd fabdesk
bun install
bun run typecheck
bun run test
bun run dev
```

Projects use `FABDESK_PROJECTS_DIR` when set. Otherwise, existing `~/Fabdesk` or `~/fabdesk`
workspaces are preserved, except when that directory is a Fabdesk source checkout. New workspaces
use `~/Fabdesk Projects`, keeping project files separate from a conventional `~/fabdesk` clone.
The daemon and desktop PCB/CAD bridges use the same directory resolver; no existing files are moved.

`bun run dev` starts **fabPlane Dev**, an isolated Electron identity (separate userData, single-instance
lock, core home and port) so it can run at the same time as an installed production fabPlane. See
[docs/dev-loop.md](docs/dev-loop.md).

Rules:

- Install dependencies from this repository root. The root lockfile also owns its public workspace dependencies; do not install inside submodules.
- Source builds and pull-request checks require no TensorFleet membership, private backend checkout, or deployment credentials.
- `circuit_build` and `route_run` need a running FabPlane PCB bridge (`bun run --filter @fp-pcb/bridge start` in a `fab_pcb` checkout with the fork `kicad-cli`); set `FABDESK_FP_PCB_BRIDGE_URL` when it is not on `http://127.0.0.1:4020`.

## Error reporting

Crash and error reports go to Sentry only when a DSN is configured (`SENTRY_DESKTOP_DSN` at runtime, or the
`SENTRY_DESKTOP_DSN` repo secret baked into release builds); development builds send nothing. Users can opt
out in Settings → Privacy. Reports never include prompts, board files, tokens or project paths. See
[docs/sentry.md](docs/sentry.md).

The onboarding drop-off funnel is a separate, optional PostHog capture from `fabdesk-core` (no SDK).
It is off unless `POSTHOG_KEY` is set; users can also turn it off in Settings → Privacy. Events never
include prompts, board files, tokens, emails, project names or paths. See
[docs/onboarding-funnel.md](docs/onboarding-funnel.md).

Agent-run debugging is separate from crash reporting: every in-app run gets a portable `llm-dump.json`
with its ordered agent/MCP/KiCad timeline and pre-tool project snapshots. Complete dumps are also kept
in Fabdesk's existing SQLite database for simple lookup and export, with no extra service required. See
[docs/agent-run-telemetry.md](docs/agent-run-telemetry.md).

## Auth

fabPlane signs in through fabplane.com using the OAuth device-authorization flow. For local
development set `FABDESK_AUTH_MODE=local` (honored only in non-public channels or with a
`.fabdesk-dev` marker in the fabPlane config dir).

Backend handoff (running the daemon against the FabPlane PCB bridge, CI keys, open work): [docs/handoff-fab-pcb.md](docs/handoff-fab-pcb.md).

Final cross-repository PR stack, merge order, issue mapping, and Linux packaging evidence: [docs/final-pcb-pr-stack-handoff.md](docs/final-pcb-pr-stack-handoff.md).

`kicad_stats` additionally requires the optional `kicad-cli pcb export stats` command.
Some stock and packaged KiCad builds omit it, regardless of version. `doctor` probes
the command and reports when board statistics are unavailable; other supported exports,
DRC and rendering remain usable.

## CI Linux runners

Trusted Linux workflows pick the repository NAS runner by default. Set the Actions
variable `FORCE_BLACKSMITH_LINUX=true` (or `LINUX_RUNNER=blacksmith`) to pin Blacksmith
until it is unset. A short `NAS_RUNNER_OUTAGE_UNTIL` lease still covers brief outages.
See [docs/ci-runner-policy.md](docs/ci-runner-policy.md).

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for local checks and pull requests and
[SECURITY.md](SECURITY.md) for private vulnerability reporting. Bundled engines,
routers, libraries and artwork keep their own licenses; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

The mobile app is experimental. Signed installers, Apple notarization and hosted
sharing are separate from building the source. Current migration/release limits
are recorded in [docs/fabplane-repository-cutover.md](docs/fabplane-repository-cutover.md).

## License

Original FabDesk source in this repository is licensed under [Apache-2.0](LICENSE).
Submodule repositories and third-party components are outside that grant and
retain their own terms; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
