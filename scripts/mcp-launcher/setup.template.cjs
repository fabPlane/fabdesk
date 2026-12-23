const fs = require("node:fs");
const { join, resolve, dirname } = require("node:path");
const { execFileSync } = require("node:child_process");
const { homedir } = require("node:os");
const archive = join(__dirname, "@ARCHIVE@");
const host = (process.platform === "win32" ? "windows" : process.platform) + "-" + process.arch;
if (host !== "@TARGET@" || Number(process.versions.node.split(".")[0]) < 22)
  throw Error("Check package platform and Node.js 22+");
const digest = require("node:crypto").createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
if (digest !== "@SHA256@") throw Error("Archive checksum mismatch");
const root = join(homedir(), ".local", "share", "fabplane", "mcp", "@VERSION@");
const receipt = ".archive-sha256";
if (!fs.existsSync(root)) {
  fs.mkdirSync(dirname(root), { recursive: true });
  const stage = fs.mkdtempSync(root + ".");
  try {
    // Git Bash tar can interpret a Windows drive letter as a remote host.
    const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
    execFileSync(tar, ["-xzf", archive, "--strip-components=1", "-C", stage]);
    fs.writeFileSync(join(stage, receipt), digest, { flag: "wx" });
    fs.renameSync(stage, root);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
if (fs.readFileSync(join(root, receipt), "utf8") !== digest)
  throw Error("Different archive already installed at " + root);
const project = resolve(process.argv[2] || join(homedir(), "my-board"));
const run = (...args) => execFileSync(process.execPath, [join(root, "launch.mjs"), ...args], { stdio: "inherit" });
if (!fs.existsSync(project)) {
  run("doctor");
  run("init", project);
  fs.writeFileSync(join(project, ".fabdesk-mcp-install"), digest, { flag: "wx" });
  fs.appendFileSync(join(project, ".gitignore"), "/.fabdesk-mcp-install\n");
}
for (const file of ["fabdesk.json", ".mcp.json", ".codex/config.toml"]) {
  if (!fs.existsSync(join(project, file))) throw Error("Missing " + file + ". Choose a new folder.");
}
if (fs.readFileSync(join(project, ".fabdesk-mcp-install"), "utf8") !== digest)
  throw Error("Choose a new folder for this build.");
run("doctor", project);
console.log(JSON.stringify({ launcher: join(root, "launch.mjs"), project }));
