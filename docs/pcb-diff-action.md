# PCB diff GitHub Action

`packages/board-diff/action.yml` is a composite action that reviews KiCad board changes on pull
requests. For every changed `.kicad_pcb` it keeps one pull-request comment up to date with before
and after drawings, a detail crop of small changes, and part, copper and net summaries.

**Usage, inputs, outputs, permissions, fork behaviour, the assets branch, limits and
troubleshooting are documented in [`packages/board-diff/README.md`](../packages/board-diff/README.md)**,
which is also the action's Marketplace README. This page covers only what is specific to this
repository.

## In this repository

- Other repositories use it as `uses: fabPlane/fabdesk/packages/board-diff@main` (or a pinned
  SHA). Inside fabdesk, `.github/workflows/pcb-diff.yml` uses `./packages/board-diff` and runs
  on every pull request (no `paths` filter, so a push that reverts every board change still
  refreshes the comment). It also has a
  `workflow_dispatch` form for comparing any two revisions.
- The drawings use the pure-TypeScript parser and renderer in `@fabdesk/board-diff`, the same
  engine as the desktop Diff tab (see `visual-diff.md`).
- `packages/board-diff` must stay self-contained. Consumers run it from a bare checkout with no
  `bun install`, so it has no dependencies, `src/action` uses Node built-ins only, and its
  `tsconfig.json` does not extend the root config (Bun reads that file when the action runs).
- Code layout: `src/action/main.ts` handles git, the GitHub API and the assets branch.
  `src/action/report.ts` has no I/O; it builds the reports and the comment Markdown.
- Tests: `bun test` in `packages/board-diff`, which the root `bun run test` and CI also run.
  `test/action-e2e.test.ts` runs `src/action/main.ts` as a subprocess against temporary git
  repositories, with a local bare repository as the remote and a local HTTP server as the GitHub
  API. It covers modified, added, removed and renamed boards, path globs, PNG and SVG output with
  the fallback when `rsvg-convert` is missing, the sticky comment being created and then updated,
  fork pull requests, and push events.

## Moving it to its own repository

The GitHub Marketplace lists only actions whose `action.yml` is at the root of their own public
repository. To publish it, copy `packages/board-diff` to such a repository and tag a release; the
[Publishing](../packages/board-diff/README.md#publishing) section of the README has the steps.
Until then, the dogfood workflow runs it on fabdesk's own boards.
