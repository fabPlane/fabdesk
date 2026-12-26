import { isMac } from "../util";

/** Subset of KeyboardEvent the reveal shortcut looks at (keeps the helper testable without a DOM). */
export interface RevealKey {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** Cmd+L on macOS, Ctrl+L elsewhere: toggles the staging password form on the login screen. */
export function isRevealDevOptionsShortcut(e: RevealKey, platform?: string): boolean {
  if (e.key.toLowerCase() !== "l" || e.altKey || e.shiftKey) return false;
  return isMac(platform) ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

/**
 * Staging password login is shown up front in dev builds, and otherwise only after the undocumented
 * reveal shortcut. Local mode is not one of these options: the sign-in screen always offers it when
 * the host supports it.
 */
export function showDevSignInOptions(opts: { devBuild: boolean | undefined; revealed: boolean }): boolean {
  return opts.devBuild === true || opts.revealed;
}
