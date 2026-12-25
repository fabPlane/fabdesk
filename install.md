# Install fabPlane for this agent

Install once for the current user and keep the GUI closed. Use the bundled
native MCP server. No sudo, npm, Node.js or separate engine downloads.

## Check before downloading

Use only the client the user is talking to. Check its existing `fabplane` entry
with `codex mcp get fabplane --json`, `claude mcp get fabplane` or the client's
equivalent. If the fabPlane plugin already provides the `fabdesk` server, verify
that connection and skip adding a second server. If the right version is installed, skip the download and go straight
to verification and registration. Never install another client just for setup.

Detect the OS and CPU. Stop on unsupported targets. Reuse an installed native
core if it supports `mcp-cli` and matches the requested build. Check existing
registrations first. Preserve unrelated commands, client settings and projects.
Leave older system installations in place. Ask before replacing an existing app.

| Platform | Script | Internal artifact |
| --- | --- | --- |
| Linux x64 with dpkg-deb | install.sh | installers-bun-linux-x64 |
| Apple Silicon macOS | install.sh | installers-bun-darwin-arm64 |
| Windows x64 | install.ps1 | installers-bun-windows-x64 |

- **Public release** (default). Use the requested Desktop tag or the latest stable
  [fabPlane release](https://github.com/fabPlane/fabdesk/releases/latest).
  Require a Desktop tag matching `v<major>.<minor>.<patch>` with `manifest.json`. Download the script
  and `SHA256SUMS` from that same tag. Stop if the unified installer is unavailable.
- **Internal build** (only when requested). For a PR, find the latest internal
  Release run for the PR head commit. For an explicit run ID, use that run even
  when the guide has changed since the build. Verify the run belongs to
  `fabPlane/fabdesk`, uses `release.yml` and matches any requested commit.
  Require success for the selected platform job and an unexpired artifact.
  Other platforms can still be running or have failed. Download the matching artifact into
  a fresh directory with authenticated GitHub access. Keep its files together.
  Use the included `SHA256SUMS-bun-*.txt`. Stop if the artifact expired or the
  script is missing. Never silently switch builds.

  ```sh
  gh run download <run-id> -R fabPlane/fabdesk -n <artifact-name> -D <fresh-directory>
  ```

## Install for the current user

Verify the script's SHA-256 against its exact, unique filename in the checksum
file before running it. Stop on any mismatch. Set `FABPLANE_NO_DESKTOP_APP=1`
only for this invocation. Run the script from disk with `sh` or PowerShell
`-File`. It verifies the Desktop package before installing. Keep OS security
checks enabled. Report any missing host dependencies.

On Unix, use `$HOME/.local/bin/fabplane-mcp`. If an existing app lacks the
launcher, run its bundled core with `install-mcp` first. The core is at
`/opt/fabPlane/resources/core/fabdesk-core` for a system deb or inside
`fabPlane.app/Contents/Resources/core/fabdesk-core` on macOS.

On Windows, refresh the user PATH. Locate the installed
`resources\cli\fabplane-mcp.cmd` and set the PowerShell variable `$core` to
the absolute path of the same app's `resources\core\fabdesk-core.exe`.
Use the executable directly for stdio so the client needs no command shell.

Check the selected core's `version`. Run `"$HOME/.local/bin/fabplane-mcp" doctor`
on Unix or `& $core mcp-cli doctor` on Windows. Check the exit status and engine
results before changing client settings.

## Connect this agent

Register one user-level stdio server named `fabplane`. Leave an identical
entry alone. If a different server owns the name, stop before overwriting it.
Run only the matching command.

| Client | Linux or macOS | Windows PowerShell |
| --- | --- | --- |
| Codex | `codex mcp add fabplane -- "$HOME/.local/bin/fabplane-mcp"` | `codex mcp add fabplane -- "$core" mcp-cli` |
| Claude Code | `claude mcp add --scope user --transport stdio fabplane -- "$HOME/.local/bin/fabplane-mcp"` | `claude mcp add --scope user --transport stdio fabplane -- "$core" mcp-cli` |

For other clients use their native MCP settings with the same absolute command
and arguments. Never point at an installer, temporary extraction or test project.

Read back the entry. Check the client's connection status or discover
`fabplane_status` through its MCP tools. A saved entry alone proves registration
only. If the running client needs a restart, say so. Report the version, path,
engine checks and connection status. Do not create a project just to connect.

## Optional design test

Only when asked to test editing, use a fresh writable directory and the verified
launcher on PATH. Leave existing designs untouched.

```sh
fabplane-mcp init my-test-board
fabplane-mcp doctor my-test-board
fabplane-mcp call my-test-board fabplane_status
fabplane-mcp tools my-test-board
```

Confirm standalone runtime, edit access and tool discovery.
