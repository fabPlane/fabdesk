# Set up fabPlane MCP for a new PCB

Use the supplied @PLATFORM@ archive next to this file. Save the block as
a temporary `.cjs` file and run it with Node.js 22+ from the archive folder.
Pass the requested new project path as the first argument, defaulting to
`my-board` in the home directory. Resume only a project created by this
installer. Never replace an existing design or client settings.

```js
const fs = require("node:fs");
const { join, resolve, dirname } = require("node:path");
const { execFileSync } = require("node:child_process");
const { homedir } = require("node:os");
const archive = "@ARCHIVE@";
const host = (process.platform === "win32" ? "windows" : process.platform) + "-" + process.arch;
if (host !== "@TARGET@" || Number(process.versions.node.split(".")[0]) < 22)
  throw Error("Check package platform and Node.js 22+");
const digest = require("node:crypto").createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
if (digest !== "@SHA256@") throw Error("Archive checksum mismatch");
const root = join(homedir(), ".local", "share", "fabplane", "mcp", "@VERSION@");
if (!fs.existsSync(root)) {
  fs.mkdirSync(dirname(root), { recursive: true });
  const stage = fs.mkdtempSync(root + ".");
  try {
    // Git Bash tar can interpret a Windows drive letter as a remote host.
    const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
    execFileSync(tar, ["-xzf", archive, "--strip-components=1", "-C", stage]);
    fs.renameSync(stage, root);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
const project = resolve(process.argv[2] || join(homedir(), "my-board"));
const run = (...args) => execFileSync(process.execPath, [join(root, "launch.mjs"), ...args], { stdio: "inherit" });
if (!fs.existsSync(project)) {
  run("doctor");
  run("init", project);
}
for (const file of ["fabdesk.json", ".mcp.json", ".codex/config.toml"]) {
  if (!fs.existsSync(join(project, file))) throw Error("Missing " + file + ". Choose a new folder.");
}
run("doctor", project);
```

On success, open that folder in Claude Code or Codex. Leave trust prompts
to the user. If this session cannot reload tools, tell the user which folder
to reopen. Call `fabplane_status` through the client and confirm the project
and edit access before starting the requested design. Report any failed
check and stop. No Desktop install, global registration or login is needed.
