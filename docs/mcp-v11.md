# fabPlane MCP v1.1 cutover

Use the [launcher instructions](../scripts/mcp-launcher/npm-README.md) for
Desktop and standalone sessions. The first-party agent interface is
`@fabplane/mcp`. Core alone owns credentials. Its private
`@fabdesk/cloud-client` workspace handles API requests, including sharing
and telemetry. Keep desktop UI RPCs out of the public registry.

## Breaking changes

The separate CLI, desktop proxy and website PCB server are retired.
There are no aliases or credential imports. For automation use the
[HTTP API](https://fabplane.com/docs/api/) and create a bot in the
organization dashboard. Select a new organization if access changes.
Shopping operations stop when a selected organization is unavailable.

## Release sequence

1. Compare shipped v1 schemas against the candidate for both default and
   shopping sessions. Run the launcher installation and reconnect tests.
   Validate cloud reads, writes and sign-out in a disposable staging org.
2. Release the tested launcher and verify the public npm default tag from a
   clean profile. Keep the website change in draft until this works.
3. Verify bot creation, Desktop device login and denial of the retired
   client ID on staging. Production API deployment requires separate approval.
4. After rollout, merge the CLI retirement change, check `npm view @fabplane/cli` and
   `npm view fabplane-cli` separately. Verify the owner and repository of
   each published package before deprecating any release. Skip missing or
   unrelated packages. Keep `@fabplane/mcp` active. Remove dedicated sync credentials
   after checking for shared consumers. Archive the repository read-only.
   Keep old tags, tarballs and pinned Git objects accessible.
5. If any check fails, pause retirement and revert the affected change.
   Do not remove or rewrite v1 release artifacts.
