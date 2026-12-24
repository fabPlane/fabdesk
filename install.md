# Install fabPlane for this agent

Install once for the current user, keep the GUI closed and register the bundled MCP server.
Use the platform's native package. No sudo, npm, Node.js or separate engine downloads.

## Choose the build

Detect the OS and CPU. Support Linux x64, Apple Silicon macOS and Windows x64.
Stop on other targets. Check for an existing installation first. Reuse a compatible
native core, matching the exact version if the user requested one. Ask before
replacing an installation or changing an unrelated MCP entry.

For a normal install, use the latest [public release](https://github.com/fabPlane/fabdesk/releases/latest)
with the native installer for this platform. Download `install.sh` or `install.ps1`
and `SHA256SUMS` from the same tag. Verify the script's SHA-256 before running it.
Set `FABPLANE_NO_DESKTOP_APP=1` for that invocation. Run the verified script with
`sh` or PowerShell. It checks the Desktop download and installs the full app.

For **PR #204 testing**, or when explicitly using this PR's guide before the first
native public release, follow the preview steps below instead. Never silently
substitute a preview for a requested public release.

## Preview only · PR #204

Use version **0.4.72** from [run 51529472843](https://github.com/fabPlane/fabdesk/actions/runs/51529472843),
commit `55b639868f5e5b1ffce938bcb4d440ea45318c79`. Download only the matching
artifact into a fresh temporary directory with authenticated GitHub access.

```sh
gh run download 51529472843 -R fabPlane/fabdesk -n <artifact-name> -D <temporary-directory>
```

| Platform | Artifact name | Installer inside |
| --- | --- | --- |
| Linux x64 | `installers-bun-linux-x64` | `.deb` |
| macOS Apple Silicon | `installers-bun-darwin-arm64` | application `.zip` |
| Windows x64 | `installers-bun-windows-x64` | `.exe` |

Compare the selected file's SHA-256 to its exact filename in the included
`SHA256SUMS-*.txt`. Stop on missing or mismatched checksums. If the artifact
has expired, request a fresh build. Keep OS security checks enabled.

On Unix, stage in a temporary sibling of `~/.local/share/fabplane/builds/v0.4.72`.
Move the completed build into that version directory only if the destination is free.

- **Linux** — Extract the deb with `dpkg-deb -x`. Keep the entire extracted
  `opt/fabPlane` directory as `fabplane` inside the build. Leave `/opt/fabPlane`
  untouched. The core is `fabplane/resources/core/fabdesk-core`.
- **macOS** — Extract the app ZIP with `ditto -x -k` and keep the intact
  `fabPlane.app` inside the build. The core is
  `fabPlane.app/Contents/Resources/core/fabdesk-core`.
- **Windows** — Run the verified installer with `/S /currentuser`, wait for it
  to exit and check its exit code. Refresh the user PATH. Locate the installed
  `resources\cli\fabplane-mcp.cmd` and sibling `resources\core\fabdesk-core.exe`.

## Register and verify

1. On Unix, run the installed core with `install-mcp` if needed. Put
   `~/.local/bin` on PATH for this session. Verify the selected core with
   `version` and run `fabplane-mcp doctor`. Report any missing host libraries.
2. Register one stdio server named `fabplane` in this agent's native settings.
   Use the persistent absolute path to `fabplane-mcp` with no arguments.
   For Windows clients that need an executable, use the installed
   `fabdesk-core.exe` with the single argument `mcp-cli`. Preserve other settings.
3. Test in a fresh writable folder outside the install and download directories.
   Choose an unused project name and run:

   ```sh
   fabplane-mcp init my-test-board
   fabplane-mcp doctor my-test-board
   fabplane-mcp call my-test-board fabplane_status
   fabplane-mcp tools my-test-board
   ```

4. Confirm standalone runtime, edit access and tool discovery. Report the version,
   paths, engine checks and registration status. If a client restart is needed,
   say so and distinguish the command-line checks from a verified client connection.
   Leave existing designs untouched.
