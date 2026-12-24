/** The core resolves the shared PCB tree and legacy layout from this root. */
export function packagedKicadEnv(resourcesPath: string): Record<string, string> {
  return { FABDESK_RESOURCES: resourcesPath };
}
