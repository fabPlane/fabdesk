# PCB milling add-on (fab_mill)

`fab_mill` ([fabPlane/fab_mill](https://github.com/fabPlane/fab_mill)) turns Gerber and drill files into
isolation-milling, drilling and outline toolpaths, simulates them, and drives a desktop PCB mill. It is
not bundled: the desktop installs it on demand from GitHub Releases under **Settings → Add-ons**.

![Not installed](images/fab-mill-addon/01-addon-not-installed.png)

## Flow

| Step | Code |
| --- | --- |
| Read the latest release's `manifest.json` and validate it | `apps/desktop/src/main/mill-runtime.ts` (`validateFabMillManifest`) |
| Pick `${process.platform}-${process.arch}`, else `portable` | `pickArtifact` |
| Download with progress; size and SHA-256 must match the manifest | `FabMillAddon.install` |
| Extract into a staging directory: files and directories only | `apps/desktop/src/main/mill-archive.ts` |
| `addon.json` must match the manifest; the entry's SHA-256 must match `addon.json` | `validateAddonJson`, `verifyInstall` |
| Swap staging into `<userData>/addons/fab-mill/current` atomically | `swapInto` |
| Launch on a free loopback port, wait for `GET /bridge/health` | `apps/desktop/src/main/mill-supervisor.ts` |

The renderer reaches this only through `window.fabdesk.fabMill` (`getStatus`, `install`, `uninstall`,
`start`, `stop`, `onState`). None of the calls take arguments: the repository, URLs, checksums and paths
are main-process policy. Types and channel names are in `packages/protocol/src/fab-mill.ts`.

## Security invariants

- Artifact URLs must be `https://github.com/fabPlane/fab_mill/releases/download/<tag>/fab-mill-<target>.tar.gz`
  for the manifest's own tag (plus, with `FABDESK_FAB_MILL_MANIFEST_URL`, files beside that manifest).
- The archive SHA-256 is checked before anything is unpacked. Extraction refuses symlinks, hard links,
  devices, FIFOs, absolute or `..` paths (including via pax / GNU long names), duplicates and case
  collisions, and bounds total size and entry count. Files open with `wx`.
- The entry is hashed again at every launch; a modified install does not start.
- A failed install or update leaves the previous install in place.
- The process listens on `127.0.0.1` only and does not inherit `GITHUB_TOKEN` / `GH_TOKEN`.
- It stops on **Stop**, before uninstall/update, and when the app quits (SIGTERM, then SIGKILL after 3 s).

## Private releases and overrides

`fabPlane/fab_mill` is private for now, so the public download URL answers 404. The desktop then uses a
GitHub token (`GITHUB_TOKEN`, else `GH_TOKEN`, else `gh auth token`) against the GitHub API only:
`/repos/fabPlane/fab_mill/releases/latest` for the asset list, then each asset with
`Accept: application/octet-stream`. The signed redirect GitHub returns is followed without the token.
The token is never logged or shown.

For local testing:

- `FABDESK_FAB_MILL_MANIFEST_URL` — a manifest to use instead of the latest release (https, or http on
  loopback). Artifacts beside it are trusted.
- `FABDESK_FAB_MILL_RELEASE_API_URL` — the GitHub API release endpoint.
- `BUN_PATH` — the Bun used for the `portable` build (otherwise `bun` on `PATH` or `~/.bun/bin`).

## Tests

`apps/desktop/src/main/mill-*.test.ts` cover manifest policy, tampered archives and entries, unsafe
archives, the private-release token path, and a full mock-release → install → launch →
`/bridge/health` → stop run for both the portable bundle and a native entry.
`packages/ui/src/settings/FabMillSection.test.tsx` renders every UI state.
