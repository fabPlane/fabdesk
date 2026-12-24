import { mkdir, readFile, rename, unlink, writeFile, lstat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

// A managed wrapper can follow a new app location without touching shell profiles.
export async function installMcp(core: string, home = homedir()) {
  const bin = join(home, ".local", "bin");
  await mkdir(bin, { recursive: true });
  const path = join(bin, "fabplane-mcp");
  const marker = "#!/bin/sh\n# Managed by fabPlane\n";
  const quoted = "'" + core.replaceAll("'", "'\\''") + "'";
  const script = marker + "exec " + quoted + ' mcp-cli "$@"\n';
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 8192) throw Error("Already exists: " + path);
    const current = await readFile(path, "utf8");
    if (current === script && stat.mode & 0o100) return;
    if (
      !current.startsWith(marker) &&
      !/^#!\/bin\/sh\nexec node "\$HOME\/\.local\/share\/fabplane\/mcp\/[\w.-]+\/launch\.mjs" "\$@"\n?$/.test(
        current,
      )
    )
      throw Error("Refusing to replace an unrelated command at " + path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const tmp = path + "." + randomUUID();
  await writeFile(tmp, script, { flag: "wx", mode: 0o755 });
  try {
    await rename(tmp, path);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}
