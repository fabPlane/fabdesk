# fabPlane

fabPlane is a desktop PCB design application and local KiCad MCP server for macOS, Linux and Windows.

## Install fabPlane

Paste this [setup prompt](install.md) into Codex, Claude Code or another MCP client with shell access. The agent checks for an existing app, installs it if needed and connects the server. Restart the client if prompted.

```text
Install fabPlane MCP for this agent using https://raw.githubusercontent.com/fabPlane/fabdesk/main/install.md
```

Install fabPlane once. Your agent can start `fabplane-mcp` with the GUI closed.
Add `--standalone` to run independently even when Desktop is open. No Node.js,
npm or account is required.

Already installed a release with the native launcher? Run `fabplane-mcp doctor`.
If the command is missing, see [registering an existing install](docs/mcp-install.md#installation-and-upgrades).

For a new install, choose a [release](https://github.com/fabPlane/fabdesk/releases)
that includes the script below. Replace `<tag>` with its tag.

```sh
# Apple Silicon macOS or Linux x64 with dpkg-deb
curl -fsSL "https://github.com/fabPlane/fabdesk/releases/download/<tag>/install.sh" | sh
export PATH="$HOME/.local/bin:$PATH"
```

```powershell
# Windows x64. Choose a per-user install and open a new terminal afterwards.
irm "https://github.com/fabPlane/fabdesk/releases/download/<tag>/install.ps1" | iex
```

The normal installation supports headless MCP. For unattended setup,
`FABPLANE_NO_DESKTOP_APP=1` skips creating the GUI link on Unix or selects
silent per-user setup on Windows. Both install the full app.
See the [setup guide](docs/mcp-install.md) for system libraries, paths and upgrades.

## Start a PCB design

Create a project in Desktop or run these commands to work independently.

```sh
fabplane-mcp init ./my-board
fabplane-mcp doctor ./my-board
cd ./my-board
```

By default, init writes both client configurations. Use `fabplane-mcp init ./my-board --client claude`
or `--client codex` for one client, or `--client none` if you already registered the server globally.
For scripts, `fabplane-mcp call --quiet ./my-board project_status` suppresses bridge logs and returns JSON even on tool errors (exit code 1).

Open Claude Code or Codex in the new folder and ask it to run `fabplane_status`.
Accept the client's normal trust prompt. To inspect an existing board, register
`fabplane-mcp --mode review --project /absolute/path/to/board.kicad_pcb`.

## Inspect a KiCad board with an agent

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
