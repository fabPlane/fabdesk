/** Type boundary for `@fp-pcb/bridge` (vendored submodule compiled without exactOptionalPropertyTypes). */
export interface BridgeConfig {
  runtimeId: string | null;
  ownerPid: number | null;
  port: number;
  hostname: string;
  kicadCli: string;
  socketDir: string;
  socketTransport: "ipc" | "ws";
  wsHostname: string;
  footprintDir: string | null;
  symbolDir: string | null;
  jsAutorouterModule: string | null;
  workspaceRoot: string;
  staticDir: string | null;
  log: (message: string) => void;
}

export interface BridgeServer {
  config: BridgeConfig;
  stop(): Promise<void>;
}

export declare function configFromEnv(
  env?: Record<string, string | undefined>,
  overrides?: Partial<BridgeConfig>,
): BridgeConfig;

export declare function startBridge(config: BridgeConfig): Promise<BridgeServer>;
