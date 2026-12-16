import { readFile, writeFile } from "node:fs/promises";

async function readSettings(path: string) {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// KiCad can rewrite project rules during SaveDocument. Only absence means
// there are no settings to preserve. Any other I/O failure must reach the caller.
export async function captureProjectSettings(path: string) {
  const original = await readSettings(path);
  if (original === null) return null;
  return async () => {
    const current = await readSettings(path);
    if (!current?.equals(original)) await writeFile(path, original);
  };
}
