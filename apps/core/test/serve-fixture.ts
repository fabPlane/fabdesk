/** Server tests opt out of engine downloads before any real services or board tools can run. */
import { mkdir } from "node:fs/promises";
import { resolveConfig } from "../src/config";
import { Store } from "../src/db";
import { serve as startServer, type ServeOptions } from "../src/serve";

export type { Daemon, ServeOptions } from "../src/serve";

export function openServerTestStore(dbPath: string): Store {
  const store = Store.open(dbPath);
  store.settings.patch({ autoInstallEngines: false });
  return store;
}

export async function serve(opts: ServeOptions = {}) {
  const config = resolveConfig(opts);
  await mkdir(config.home, { recursive: true });
  const store = openServerTestStore(config.dbPath);
  store.close();
  return startServer(opts);
}
