# Install fabPlane for this agent

Install once for the current user and keep the GUI closed. Use the bundled
native MCP server. No sudo, npm, Node.js or separate engine downloads.

## Choose one build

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
  Require a Desktop tag like `v0.4.72` with `manifest.json`. Download the script
  and `SHA256SUMS` from that same tag. Stop if the unified installer is unavailable.
- **Internal build** (only when requested). For a PR, find its latest successful
  internal Release workflow on the PR head commit. For a specified run, verify its
  repository, Release workflow and commit. Download the matching artifact into
  a fresh directory with authenticated GitHub access. Keep its files together.
  Use the included `SHA256SUMS-bun-*.txt`. Stop if the artifact expired or the
  script is missing. Never silently switch builds.

  ```sh
  gh run download <run-id> -R fabPlane/fabdesk -n <artifact-name> -D <fresh-directory>
  ```

## Install and connect

Verify the script's SHA-256 against its exact, unique filename in the checksum
file before running it. Stop on any mismatch. Set `FABPLANE_NO_DESKTOP_APP=1`
only for this invocation. Run the script from disk with `sh` or PowerShell
`-File`. It verifies the Desktop package before installing. Keep OS security
checks enabled. Report any missing host dependencies.

1. On Unix, add `~/.local/bin` to this session's PATH. For an existing app
   without a launcher, run its `resources/core/fabdesk-core install-mcp`
   (on macOS use `Contents/Resources/core/fabdesk-core`). On Windows refresh
   the user PATH and locate `resources\cli\fabplane-mcp.cmd` and the sibling
   `resources\core\fabdesk-core.exe`. Check the selected core's `version`
   and run `fabplane-mcp doctor`.
2. Register one stdio server named `fabplane` in this agent's native settings.
   Use the absolute launcher path with no arguments on Unix. On Windows use
   the absolute core executable with one argument, `mcp-cli`. For example,
   with Codex on Unix run `codex mcp add fabplane -- "$HOME/.local/bin/fabplane-mcp"`.
   Read back the saved command. Leave an identical entry alone.
3. In a fresh writable directory outside the installation, run the following.

   ```sh
   fabplane-mcp init my-test-board
   fabplane-mcp doctor my-test-board
   fabplane-mcp call my-test-board fabplane_status
   fabplane-mcp tools my-test-board
   ```

4. Confirm standalone runtime, edit access and tool discovery. Report the version,
   paths, engine checks and registration status. If a client restart is needed,
   say so and distinguish command-line checks from a verified client connection.
