# Discovering and installing fabPlane MCP

**23 December 2026** · The local KiCad npm package is a private Linux x64
candidate. A fresh public npm install is unavailable. Start with the
[local setup guide](mcp-install.md) or the [Desktop plugin](../plugins/fabplane/README.md).

## Which server should I use?

| Goal | Entry point | Access |
| --- | --- | --- |
| Inspect saved KiCad files, review a BOM or run DRC | Local `fabdesk-core mcp` or the candidate `@fabplane/mcp` launcher | Start in review mode. File inspection works offline. DRC needs a compatible KiCad CLI. |
| Manage inventory, organizations and carts | [`@fabplane/cli`](fabplane-cli.md) running `fabplane mcp` | Uses the CLI account and organization. |
| Manage cloud PCB revisions, quotes and orders | fabplane.com repository's `apps/pcb-mcp` stdio server | Separate manufacturing workflow. Confirm the revision, organization and order before any commitment. |

Use one local entry per client. The Desktop plugin runs `fabdesk mcp`
and expects the Desktop CLI on PATH. The candidate launcher supplies the
`mcp` subcommand itself. Disable duplicate entries when switching.
The agent host may send tool results to its model provider even when
the file reader runs locally.

## Try the candidate in an agent

After installing the private tarball, use absolute paths. Replace both
paths in this Codex or Grok CLI example in the client's config.toml.

```toml
[mcp_servers.fabplane]
command = "/absolute/install/node_modules/.bin/fabplane-mcp"
args = ["--standalone", "--mode", "review", "--project", "/absolute/design/example.kicad_pcb"]
```

For Claude Code, use the project directory and run

```sh
claude mcp add --transport stdio fabplane -- /absolute/install/node_modules/.bin/fabplane-mcp --standalone --mode review --project /absolute/design/example.kicad_pcb
```

For Cursor use project `.cursor/mcp.json`. In [Antigravity](https://antigravity.google/docs/mcp/)
open MCP Servers and copy the config file path for local stdio. Merge this
entry into the existing server map, preserving other servers.

```json
{
  "mcpServers": {
    "fabplane": {
      "command": "/absolute/install/node_modules/.bin/fabplane-mcp",
      "args": ["--standalone", "--mode", "review", "--project", "/absolute/design/example.kicad_pcb"]
    }
  }
}
```

Restart the client. Ask it to confirm the file and permissions with
`fabplane_status`, count components and pads with `pcb_inspect`, and group
references with `bom_extract`. The example has five footprints, ten pads and
four inventory lines. R1 and R2 share a line. A board inventory alone cannot
establish purchasing quantities. These are configuration examples.
Verify each client on a clean profile before advertising support.

## Proposed release order

1. Publish one setup page for **KiCad PCB review, schematic inspection,
   BOM extraction and DRC**. Put the example, expected results, platform
   matrix, privacy details, recovery steps and issue tracker on that page.
   Keep offline review as the first task. Offer Desktop and cloud features
   after the first result.
2. Confirm npm scope and registry namespace ownership, redistribution
   notices and release provenance. Build from a tagged commit in CI.
   Test clean installation, rollback and missing dependencies. Verify the
   public package from an empty cache before promoting an npx command.
3. Validate the generated server.json against the live schema. Match the
   package version and mcpName. Publish to the [Official MCP Registry](https://modelcontextprotocol.io/registry/about)
   and read back the listing. Check downstream indexes such as Glama for
   duplicates before submitting separately.
4. Test the existing Codex and Claude manifests against the published
   launcher and Desktop separately. Use the [OpenAI desktop plugin submission path](https://developers.openai.com/plugins/deploy/submission)
   and [Claude Code marketplace](https://code.claude.com/docs/en/plugins/install).
   Add a [Cursor Marketplace](https://cursor.com/marketplace) package.
   Keep direct Grok, Antigravity and generic stdio instructions available.
   Verify discovery, first tool call, review restrictions and uninstall in
   each host. Publish the tested client version and OS alongside each recipe.
5. Track referral visits, package downloads and volunteered setup failures.
   Keep design paths, board data and tool payloads out of adoption metrics.

## Recommended cloud integration

Keep the typed API client and CLI upstream. Add cloud workflows to the
local server through the shared service and explicit opt-in domains.
Preserve existing stdio integrations during migration. Retire duplicate
Desktop forwarding only after documenting replacements. Compare the
manufacturing server's quote and order behavior before migrating callers.
Keep uploads, orders and cancellations behind separate confirmations.
A hosted connector can serve cloud-only clients later without exposing
a workstation daemon or requiring uploads for local review.
