# PCB milling add-on (fab_mill)

`fab_mill` (open source at [fabPlane/fabmill](https://github.com/fabPlane/fabmill)) turns Gerber and drill files into
isolation-milling, drilling and outline toolpaths, simulates them, and drives a desktop PCB mill. It is
not bundled: the desktop installs it on demand from that repository's public GitHub Releases under
**Settings → Add-ons**. No GitHub account or token is needed.

| Not installed | Installed and verified |
| --- | --- |
| ![Not installed](images/fab-mill-addon/v2/01-not-installed.png) | ![Installed](images/fab-mill-addon/v2/02-installed.png) |

When it is running, **Open** shows the fab_mill web app inline under the card and **Expand** enlarges that same view
to nearly the whole window, without reloading it; Escape or **Shrink** puts it back.

![fab_mill running inside fabdesk with the A13 2L example board](images/fab-mill-addon/v2/03-running-a13-board.png)

![Clearance / DFM findings for the same board](images/fab-mill-addon/v2/04-running-findings.png)

The screenshots are of the real desktop window (`bun run dev`, macOS `screencapture -l`) after an
anonymous install of the public v0.1.0 release: no `GITHUB_TOKEN` / `GH_TOKEN` in the app's
environment, and the log showed only `[fab-mill] … (public, unauthenticated)` requests.

## Flow

| Step | Code |
| --- | --- |
| Read `https://github.com/fabPlane/fabmill/releases/latest/download/manifest.json` (anonymous) and validate it | `apps/desktop/src/main/mill-runtime.ts` (`validateFabMillManifest`) |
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

- Artifact URLs must be `https://github.com/fabPlane/fabmill/releases/download/<tag>/fab-mill-<target>.tar.gz`
  for the manifest's own tag (plus, with `FABDESK_FAB_MILL_MANIFEST_URL`, files beside that manifest).
- The archive SHA-256 is checked before anything is unpacked. Extraction refuses symlinks, hard links,
  devices, FIFOs, absolute or `..` paths (including via pax / GNU long names), duplicates and case
  collisions, and bounds total size and entry count. Files open with `wx`.
- The entry is hashed again at every launch; a modified install does not start.
- A failed install or update leaves the previous install in place.
- The process listens on `127.0.0.1` only and does not inherit `GITHUB_TOKEN` / `GH_TOKEN`.
- It stops on **Stop**, before uninstall/update, and when the app quits (SIGTERM, then SIGKILL after 3 s).

## Remote mills

The **Remote mills** card in the same section connects to fab_mill job servers on other computers
(`fab-mill service install`; see
[docs/job-server.md](https://github.com/fabPlane/fabmill/blob/main/docs/job-server.md) there). It does not need the
local add-on. Paste the link that `fab-mill link` prints to add a mill, and add as many as you like; **Send job…** uploads a
G-code file, a zip, or a board's Gerber and drill files. While a mill is running or paused, Home shows the job under
**Milling now**.

**Find mills on this network** is off by default. Turned on, it lists servers started with `--discoverable` (mDNS,
`_fabmill._tcp`). **Connect** shows a six-digit code; the mill is added once someone runs `fab-mill pair <code>` on its
computer. macOS asks once whether the app may use the local network. Discovery does not cross routers or Tailscale; use a link there.

- `apps/desktop/src/main/mill-remote.ts` owns the connections. Each link's token is kept in
  `<userData>/addons/fab-mill-remote.json` (mode 0600) and never sent to the renderer. Files are picked in the main process, so
  the renderer cannot name a path to upload.
- It polls the server every second, and every five seconds while the server does not answer. The last known jobs stay
  visible, marked as old, with their buttons disabled.
- Jobs belong to the server: they carry on when fabPlane quits, sleeps or loses its network.
- An upload is retried under the same `clientJobId`, so a lost reply cannot mill a board twice.
- Whether jobs can be started or resumed from here is the server's decision (`holdJobs`), and it enforces it.
- `mill-discovery.ts` only listens while discovery is on. Announcements are not trusted: they supply a name and an address to
  show, and nothing is contacted until the user presses Connect. A saved mill that turns up at another address is not
  followed there by itself, because that would hand its token to whoever announced it.
- Traffic is plain HTTP: use a trusted network or a Tailscale address.

## Download paths

1. **Primary: anonymous public download.** The manifest comes from
   `https://github.com/fabPlane/fabmill/releases/latest/download/manifest.json` and each artifact from the
   `releases/download/<tag>/` URL the manifest lists. No `Authorization` header is sent.
2. **Secondary: authenticated GitHub API fallback.** Only when github.com answers 401/403/404 *and*
   `GITHUB_TOKEN` or `GH_TOKEN` is already set (for example, a private mirror behind
   `FABDESK_FAB_MILL_RELEASE_API_URL`). It calls `/repos/fabPlane/fabmill/releases/latest` for the asset
   list, then each asset with `Accept: application/octet-stream`, and follows GitHub's signed redirect
   without the token. The `gh` CLI is never invoked.

The main-process log shows which path was used, for example:

```
[fab-mill] manifest (public, unauthenticated): GET https://github.com/fabPlane/fabmill/releases/latest/download/manifest.json
[fab-mill] manifest (public, unauthenticated): 200
[fab-mill] artifact (public, unauthenticated): GET https://github.com/fabPlane/fabmill/releases/download/v0.1.0/fab-mill-darwin-arm64.tar.gz
```

Logged URLs are cut to origin and path (signed URLs carry credentials in the query); tokens are never
logged or shown.

## Overrides

For local testing:

- `FABDESK_FAB_MILL_MANIFEST_URL` — a manifest to use instead of the latest release (https, or http on
  loopback). Artifacts beside it are trusted.
- `FABDESK_FAB_MILL_RELEASE_API_URL` — the GitHub API release endpoint.
- `BUN_PATH` — the Bun used for the `portable` build (otherwise `bun` on `PATH` or `~/.bun/bin`).

## Tests

`apps/desktop/src/main/mill-*.test.ts` cover manifest policy, tampered archives and entries, unsafe
archives, the anonymous public path (no token sent, no API call), the token-only-on-API fallback, and a full mock-release → install → launch →
`/bridge/health` → stop run for both the portable bundle and a native entry.
`packages/ui/src/settings/FabMillSection.test.tsx` renders every UI state.
