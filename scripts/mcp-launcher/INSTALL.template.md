# Start a PCB with fabPlane MCP on @PLATFORM@

Use Node.js 22+ and system tar. Keep `setup.cjs` and `@ARCHIVE@` together.
Run `node setup.cjs "absolute path to new board folder"` from this directory.
Omit the path for `my-board` under the home directory. Setup verifies SHA-256
`@SHA256@`, installs locally and tests standalone edit access. Stop on
failure. Never replace an existing design or change user-wide settings.

Use the **launcher** and **project** paths printed on the final line.
Prefer native tools when available. Check `fabplane_status` for the exact
project, standalone runtime and edit access before editing. If tools are
absent or point elsewhere (including a running Codex, Antigravity or T3
session), **continue now** through the included stdio MCP client. No restart,
global registration, Desktop or login required. Substitute the printed paths.

```sh
node "<launcher>" tools "<project>"
node "<launcher>" call "<project>" fabplane_status
node "<launcher>" tools "<project>" circuit_build
node "<launcher>" call "<project>" circuit_build @args.json
```

The last command illustrates passing a UTF-8 JSON object in a file.
Use `{"showSchema":true}` to see a circuit example. Use `tools` with a tool
name for its input schema, then `call` with that name and its own arguments.
Each command starts a new connection. Use synchronous operations, read
saved revisions before edits, and run board_check with DRC, ERC and parity
after routing. Use the MCP tools for all design edits.

For future sessions open the project in Codex or Claude Code and accept
normal trust prompts. In other clients reuse the printed commands.
