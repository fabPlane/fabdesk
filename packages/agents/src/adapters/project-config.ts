import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** These CLIs require workspace trust. Only refresh a directory containing our own config. */
export function writeManagedConfig(path: string, url: string, render: (endpoint: string) => string): string {
  const dir = dirname(path);
  const reject = () => {
    throw new Error(`Cannot automatically trust project settings in ${basename(dir)}. Review and move them aside before starting a chat.`);
  };
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) mkdirSync(dir);
  else if (!info.isDirectory() || info.isSymbolicLink()) reject();
  if (readdirSync(dir).some(name => name !== basename(path))) reject();
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file) {
    if (!file.isFile() || file.nlink !== 1 || file.size > 65536) reject();
    const previous = readFileSync(path, "utf8");
    // The daemon port and selected tool domains may change between runs.
    const endpoint = previous.match(/http:\/\/[^/"\s]+:\d+\/mcp(?:\?[^"\s]*)?/)?.[0];
    if (!endpoint || previous !== render(endpoint)) reject();
  }
  const temp = join(dir, randomUUID());
  writeFileSync(temp, render(url), { flag: "wx", mode: 0o600 });
  try {
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
  return path;
}
