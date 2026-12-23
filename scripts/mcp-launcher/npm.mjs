import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

// On Windows npm.cmd needs a shell. Invoke npm's Node entry directly so
// user-supplied archive and install paths never become shell commands.
export function npm(args, options) {
  if (process.platform === "win32") {
    const cli = join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
    return execFileSync(process.execPath, [cli, ...args], options);
  }
  return execFileSync("npm", args, options);
}
