/** The production API. Override with `FABPLANE_API_ORIGIN` or the client's `origin` option. */
export const DEFAULT_API_ORIGIN = "https://api.fabplane.com";

/** Drops trailing slashes; adds `https://` when the scheme is missing. */
export function normalizeOrigin(origin: string): string {
  const trimmed = origin.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withScheme.replace(/\/+$/, "");
}
