# PCB diff GitHub Action

`packages/board-diff/action.yml` is a composite action that reviews KiCad board changes on pull
requests. For every `.kicad_pcb` that differs between the pull request's merge base and its head it
posts (and keeps updating) one comment with:

- a one-line summary: parts added / removed / moved / changed / renamed, tracks, vias, zones, nets,
  and the board size when the outline changed;
- **Before** and **After** drawings in one shared frame (grey unchanged, red removed copper, green
  added copper, amber moved or edited parts);
- a **Detail** crop of the changed region when the change is small relative to the board;
- collapsible tables of part and net changes.

The same report goes to the job summary, and the drawings plus `report.json` are uploaded as a
workflow artifact. It uses the pure-TypeScript parser and renderer in `@fabdesk/board-diff` (the
same engine as the desktop Diff tab, see `visual-diff.md`), so it needs no KiCad install and runs
in a few seconds.

## Use

```yaml
name: PCB diff
on:
  pull_request:
    paths: ["**/*.kicad_pcb"]

permissions:
  contents: write        # push drawings to the pcb-diff-assets branch
  pull-requests: write   # write the comment

jobs:
  diff:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: fabPlane/fabdesk/packages/board-diff@main
```

A default shallow checkout is enough; the action fetches the two commits it compares. Pin a commit
SHA instead of `@main` for reproducible runs. Inside this repository the workflow uses
`./packages/board-diff`.

| Input | Default | |
| --- | --- | --- |
| `paths` | `**/*.kicad_pcb` | Globs to watch, newline- or comma-separated; `!glob` excludes. |
| `base` / `head` | merge base / PR head | Compare any two revisions (the `workflow_dispatch` path in `.github/workflows/pcb-diff.yml`). |
| `comment` | `true` | Keep one comment on the pull request up to date. |
| `assets-branch` | `pcb-diff-assets` | Where drawings are stored; empty keeps them in the artifact only. |
| `image-format` | `png` | `png` needs `rsvg-convert` (installed on Linux runners when missing); `svg` needs nothing. |
| `title` | `PCB diff` | Report heading. |
| `upload-artifact` | `true` | Upload drawings and `report.json`. |
| `github-token` | `github.token` | |

Outputs: `changed-boards` (count), `boards` (JSON array of paths), `report-dir`.

## How drawings reach the comment

GitHub comments cannot embed image data, so the action commits the drawings to an orphan
`pcb-diff-assets` branch under `pr-<number>/` and links to them by commit. Each run replaces that
pull request's folder. The commit is built from blobs and a private index, so the checkout is never
touched. The branch only grows; delete it at any time to reclaim space (old comments lose their
images).

Pull requests from forks get a read-only token: the action then cannot push drawings or comment,
warns, and leaves the report in the job summary and the artifact. Do not switch the workflow to
`pull_request_target` to work around that.

Text taken from board files (references, values, footprints, net names, paths) is always rendered
as inline code, so a board cannot inject mentions, links or HTML into the comment.

## Limits

- PCB only: schematic (`.kicad_sch`) changes are not drawn yet.
- Drawings are footprint pads, copper, vias, zones and the outline; no silkscreen, and all copper
  layers are drawn together.
- A file whose text changed without a part, copper, net or outline change is listed as "touched
  without design changes".

## Moving it to its own repository

The action is the `packages/board-diff` directory: `action.yml`, `src/` and nothing from the rest
of the monorepo (no dependencies, Node built-ins only). To give it a shorter name and its own
version tags, copy that directory to the root of a public repository and tag it; consumers then
write `uses: <owner>/<repo>@v1`. Until then `.github/workflows/pcb-diff.yml` dogfoods it on
fabdesk's own boards.
