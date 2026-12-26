# fabPlane PCB Diff

A GitHub Action that reviews KiCad board changes on pull requests. For every `.kicad_pcb` file a
pull request adds, edits, renames or deletes, it posts one comment with before and after drawings
and a summary of what changed in parts, copper and nets, and it edits that same comment on every
later push.

It reads the board files straight from git with a small TypeScript parser and renderer. It needs no
KiCad install and no build step, and a typical run takes a few seconds.

## Procurement fields in revision comparisons

`compareRevisions` retains PCB and schematic fields separately in `procurementBySource`.
The flat fields prefer the PCB when present. A change in either source produces one reason
per field, even when both change. Missing flags remain unknown.

Each source records **one SKU** per component. The first nonempty alias in the parser’s
priority order wins (generic SKU and supplier/vendor fields, then LCSC, DigiKey, Mouser).
Changes to lower-priority supplier fields are invisible while a higher-priority SKU is present.

## What the comment looks like

The action keeps a single comment per pull request, headed **PCB diff** (or your `title`):

- The two commits compared, for example `3f2a9c1e07` → `b81d44a2c9`.
- A count line, for example **2 changed boards** · 1 touched without design changes.
- A legend: grey is unchanged; red copper was removed and green copper was added; red, green and
  amber parts were removed, added, and moved or edited.
- One section per changed board:
  - its path (and its old path if it was renamed);
  - a one-line headline such as `1 part added · 2 parts moved · tracks +14 / −9 · nets +1 / −0`,
    plus the board size, shown as `old → new` when the size changed. A change to the Edge.Cuts
    shape (a cutout, a moved edge) is reported as "outline changed" and drawn in red and green;
  - a **Before | After** pair of drawings, both in the same frame so they line up;
  - a **Detail · before | Detail · after** pair cropped to the changed area, when the change
    covers only a small part of the board;
  - a collapsible **Part changes** table (ref, kind of change, value, footprint, distance moved);
  - a collapsible **Net changes** list (nets added, removed and rewired).
- A collapsible list of board files whose text changed with no design change (reformatting,
  metadata, silkscreen, or a pure rename).

New boards get one **Board** drawing. Deleted boards get the line "Board removed" and their old
size. If a board can't be parsed, its section says "Could not read this board" and gives the
reason; the other boards are still reported.

The same Markdown goes to the job summary. The drawings, `report.json` (machine-readable results)
and `comment.md` are uploaded as a workflow artifact.

## Usage

Add `.github/workflows/pcb-diff.yml` to your KiCad repository:

```yaml
name: PCB diff

on:
  pull_request:

permissions:
  contents: write # push drawings to the pcb-diff-assets branch
  pull-requests: write # create and update the comment

concurrency:
  group: pcb-diff-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  diff:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v5
        with:
          persist-credentials: false
      - uses: fabPlane/fabdesk/packages/board-diff@main
```

That's the whole setup. Leave `paths:` off the `pull_request` trigger: GitHub checks that filter
against the whole pull request, so a push that reverts every board change would skip the run and
leave the old report in the comment. Without the filter that run replaces it with "No board files
changed". A pull request that never touched a board gets no comment. To watch only some boards,
use the action's `paths` input instead.

You don't need `fetch-depth: 0`: the action fetches the two commits it
compares from a default one-commit checkout. For reproducible runs, pin a commit SHA instead of
`@main`.

### More examples

Watch only some boards and skip archived ones:

```yaml
      - uses: fabPlane/fabdesk/packages/board-diff@main
        with:
          paths: |
            hardware/**/*.kicad_pcb
            !hardware/archive/**
```

Compare any two revisions by hand (the report goes to the job summary and the artifact):

```yaml
on:
  workflow_dispatch:
    inputs:
      base: { description: Revision to compare from, required: true }
      head: { description: Revision to compare to, required: false }

jobs:
  diff:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@v5
      - uses: fabPlane/fabdesk/packages/board-diff@main
        with:
          base: ${{ inputs.base }}
          head: ${{ inputs.head }}
```

Use the outputs in later steps:

```yaml
      - id: pcb
        uses: fabPlane/fabdesk/packages/board-diff@main
      - if: steps.pcb.outputs.changed-boards != '0'
        run: echo "Changed boards: ${{ steps.pcb.outputs.boards }}"
```

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `github-token` | `${{ github.token }}` | Token used to fetch revisions, push drawings to the assets branch and write the comment. |
| `paths` | `**/*.kicad_pcb` | Board files to watch, as newline- or comma-separated git globs (`*` stays within one folder, `**` crosses folders). Prefix a glob with `!` to exclude it; a list of only exclusions watches every other board. Only files ending in `.kicad_pcb` are reported, whatever the globs match. |
| `base` | merge base of the pull request | Revision to compare from: a SHA, branch or tag. On `push` events the default is the previous commit of the push. |
| `head` | pull request head | Revision to compare to. On `push` events the default is the pushed commit. |
| `comment` | `true` | Create and update one pull request comment with the report. |
| `assets-branch` | `pcb-diff-assets` | Branch that stores the drawings the comment links to. Set it to `""` to keep drawings in the artifact only. |
| `image-format` | `png` | `png` shows in every GitHub client and needs `rsvg-convert` (the action installs `librsvg2-bin` on Linux runners when it is missing); `svg` needs nothing. When PNG conversion isn't available, the drawings are published as SVG. |
| `title` | `PCB diff` | Heading of the report. |
| `upload-artifact` | `true` | Upload the drawings, `report.json` and `comment.md` as a workflow artifact (kept 14 days). |
| `pr-number` | the triggering pull request | Pull request to comment on, for example from a `workflow_dispatch` run. |
| `working-directory` | `.` | The git checkout to compare in, if `actions/checkout` used `path:`. |

## Outputs

| Output | Description |
| --- | --- |
| `changed-boards` | Number of boards with design changes (`0` when there is nothing to compare). |
| `boards` | JSON array of the changed board paths, for example `["hw/main.kicad_pcb"]`. |
| `report-dir` | Directory holding the drawings, `report.json` and `comment.md`. |
| `comment-url` | URL of the pull request comment, when one was created or updated; otherwise empty. |

## Permissions

| Permission | Needed for | Without it |
| --- | --- | --- |
| `contents: write` | Pushing drawings to the assets branch. | The comment has no inline drawings and links to the workflow run's artifact instead. |
| `pull-requests: write` | Creating and updating the comment. | A warning is logged and the report stays in the job summary. |

On a private repository the token also needs `contents: read`, which `contents: write` includes.
The action never fails the job over a missing permission. It fails only when it can't run at all:
no checkout, or a `base`/`head` revision that doesn't exist.

## Pull requests from forks

Under `pull_request`, GitHub gives runs from forks a read-only token and no secrets. The action
detects a fork pull request and doesn't try to push or comment. It logs a notice and writes the
full report, with a link to the drawings artifact, to the job summary.

Don't switch to `pull_request_target` just to get comments on fork pull requests. That event runs
with a write token, and checking out and processing the fork's files in it is a well-known way to
leak that token.

## How drawings get into the comment

A comment can't carry image data, so the action commits the drawings to the assets branch
(`pcb-diff-assets` by default) and links to them by commit SHA:

- Each pull request's drawings go under `pr-<number>/<board>/`, for example
  `pr-12/hardware-main/before.png`. Each run replaces that folder.
- Manual `workflow_dispatch` runs without `pr-number` use `commit-<sha>/`.
- `push` runs don't publish. Their drawings are in the artifact.
- The commit is built from git objects and a private index. It never touches your checkout,
  working tree or current branch.
- A re-run whose drawings haven't changed reuses the existing commit. If another job pushed to the
  branch at the same time, the push is retried.
- The branch only grows. You can delete it at any time to reclaim space; old comments lose their
  images and the next run starts the branch again.

Image links have the form `https://github.com/<owner>/<repo>/blob/<sha>/<path>?raw=true`. In a
private repository, only people who can read the repository can see the images.

## Limits

- PCB only. Schematic (`.kicad_sch`) changes aren't drawn.
- The drawings show footprint pads, tracks, vias, zones and the board outline, with all copper
  layers drawn together. Silkscreen, fab and courtyard layers aren't drawn.
- GitHub limits a comment to 65,536 characters. On big changes the report drops detail until it
  fits: first fewer part rows and net names, then drawings for only the first 4 boards. Inline
  drawings are shown for at most 8 boards; the rest are in the artifact.
- PNG drawings are 1200 px wide. A drawing that `rsvg-convert` fails on or takes more than two
  minutes to convert is published as SVG.
- Boards stored in Git LFS can't be read: the action reads committed blobs and sees only the LFS
  pointer, which it reports as "Could not read this board".
- The action installs Bun 1.4.0 with `oven-sh/setup-bun`, and later steps in the same job see that
  Bun on the `PATH`.
- It runs on Linux, macOS and Windows runners. Only Linux gets `rsvg-convert` installed
  automatically. On macOS, run `brew install librsvg` first to get PNG drawings.

## Troubleshooting

**No comment appears.**
Check the job's warnings. `could not write the pull request comment … 403` means the job lacks
`pull-requests: write`, or it is a fork pull request. If the pull request changed no board files,
the action creates no comment; it only updates one that an earlier push created.

**The comment says drawings were not published inline.**
The push to the assets branch failed. Add `contents: write`. Also check that branch protection or
a ruleset doesn't block `github-actions[bot]` from creating `pcb-diff-assets` (or set
`assets-branch` to a branch it may push to).

**`could not resolve or fetch revision …`**
A `base` or `head` input names something that isn't in the repository, or the token can't read
it. Use a full SHA or an existing branch name.

**`… is not a git repository`**
Add `actions/checkout` before the action. If you check out with `path:`, pass the same folder as
`working-directory`.

**"nothing to compare" on a push.**
The first push of a new branch has no previous commit, and the previous commit of a force push
may no longer exist. Pass `base` to compare with a specific revision.

**Drawings are SVG although `image-format` is `png`.**
`rsvg-convert` wasn't available, or it failed on a drawing. The log says which. On self-hosted
Linux runners without passwordless `sudo`, install `librsvg2-bin` in the runner image.

**A board is listed as "touched without design changes".**
The file's text changed, but parts, copper, nets and the outline didn't: for example, KiCad
rewrote the file, or only silkscreen or metadata changed.

**`Unable to resolve action fabPlane/fabdesk`.**
GitHub Actions can only use an action from a public repository, or from a private one that has
shared Actions access with yours. The [Publishing](#publishing) section below shows how to host
your own copy.

## Publishing

The action is this whole directory: `action.yml`, `src/` and this README. It has no dependencies
(Node built-ins only, run by Bun) and uses nothing from the rest of the fabdesk monorepo. The
GitHub Marketplace requires an action's `action.yml` at the root of its own public repository. To
publish it, copy this directory (without `test/` if you like) to the root of a new repository,
tag a release such as `v1`, and choose "Publish this Action to the GitHub Marketplace" on the
release form. Consumers then write `uses: <owner>/<repo>@v1`.

## Development

The engine lives in `src/` (`kicad-pcb.ts` parses boards, `board-pair.ts` lines up two
revisions and draws them, `diff.ts` compares them). The action is `src/action/main.ts` (git,
GitHub API, assets branch) and `src/action/report.ts` (the comment, with no I/O).

```sh
bun test            # unit tests plus end-to-end runs of src/action/main.ts
bunx tsc --noEmit -p .
```

`test/action-e2e.test.ts` runs the real entry point as a subprocess against temporary git
repositories. A local bare repository stands in for the GitHub remote, and a local HTTP server
stands in for the REST API.
