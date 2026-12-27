# Repository instructions and Fabdesk runtime context

Agent startup preserves existing `AGENTS.md` and `CLAUDE.md` byte-for-byte, including empty files,
legacy generated files and text outside their old user markers. It does not create these files
when absent. Repository policy belongs to the project.

Fabdesk writes its capabilities and workspace defaults atomically to `.fabdesk/agent-context.md`
and sends the same text in the adapter's session prompt on every engineering run, including
supervised runs. Draft discussion retains its planning restrictions and does not prepare this
engineering context. Runtime context describes capabilities; it does not override repository policy
or establish which design the current task concerns. Root board paths describe tool defaults.

This prevents future overwrites. It does not restore previously lost instructions or remove old
generated guidance from existing instruction files. Board selection, native source binding,
repository file browsing and preview behavior are unchanged.

Claude chats load user settings only. Fabdesk passes a regular root `CLAUDE.md` explicitly.
Project Claude settings, including hooks, environment variables and permissions, do not apply.
Cursor and Grok require workspace trust for local MCP. Startup stops if the corresponding
`.cursor` or `.grok` directory contains anything beyond the generated configuration, or if
Cursor finds legacy `.cursorrules`. Review and move those settings aside to use that adapter.
