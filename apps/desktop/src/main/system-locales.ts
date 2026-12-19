/**
 * OS locales for the core's offline privacy-region guess (`FABDESK_SYSTEM_LOCALES`). GUI launches
 * on macOS and Windows carry no `LANG`, so the core cannot read them itself. Call after app ready.
 */
export function systemLocaleEnv(source: {
  getSystemLocale(): string;
  getPreferredSystemLanguages(): string[];
}): Record<string, string> {
  const locales: string[] = [];
  const add = (read: () => string[]) => {
    try {
      for (const l of read()) if (l.trim() && !l.includes(",") && !locales.includes(l.trim())) locales.push(l.trim());
    } catch {
      /* best effort: a missing locale only weakens the guess */
    }
  };
  add(() => [source.getSystemLocale()]);
  add(() => source.getPreferredSystemLanguages());
  return locales.length ? { FABDESK_SYSTEM_LOCALES: locales.join(",") } : {};
}

/** Prefer UI languages over the regional format used by getSystemLocale(). */
export function preferredLanguages(source: { getPreferredSystemLanguages(): string[] }): string[] {
  try {
    return source.getPreferredSystemLanguages().map(tag => tag.trim()).filter(tag => tag && !tag.includes(","));
  } catch {
    // An unavailable OS preference must not prevent window creation. The renderer can use navigator.
    return [];
  }
}
