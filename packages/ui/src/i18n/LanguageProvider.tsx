import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { detectLanguage, htmlLanguage, languagePreference, type LanguagePreference, type Locale } from "./locales";
import { catalogs, type Message } from "./catalogs";

export const LANGUAGE_KEY = "fabdesk.language";

function readPreference(): LanguagePreference {
  try {
    return languagePreference(window.localStorage.getItem(LANGUAGE_KEY));
  } catch {
    return "auto";
  }
}

function browserLanguage() {
  return detectLanguage(navigator.languages?.length ? navigator.languages : [navigator.language || "en"]);
}

interface LanguageState {
  locale: Locale;
  detected: Locale;
  preference: LanguagePreference;
  preview: LanguagePreference | null;
  setPreview: (value: LanguagePreference | null) => void;
  saveLanguage: (value: LanguagePreference) => void;
}

const LanguageContext = createContext<LanguageState>({
  locale: "en", detected: "en", preference: "auto", preview: null, setPreview() {}, saveLanguage() {},
});

export function LanguageProvider({ children, preferred, refreshLanguages }: {
  children: ReactNode;
  preferred: readonly string[] | undefined;
  refreshLanguages?: (() => Promise<readonly string[]>) | undefined;
}) {
  const [detected, setDetected] = useState(() => preferred?.length ? detectLanguage(preferred) : browserLanguage());
  const [preference, setPreference] = useState(readPreference);
  const [preview, setPreview] = useState<LanguagePreference | null>(null);
  const active = preview ?? preference;
  const locale = active === "auto" ? detected : active;

  useEffect(() => {
    // Keep this preference separate from the frequently rewritten workspace snapshot.
    const sync = (event: StorageEvent) => {
      if (event.key === LANGUAGE_KEY || event.key === null) setPreference(readPreference());
    };
    window.addEventListener("storage", sync);
    setPreference(readPreference());
    return () => window.removeEventListener("storage", sync);
  }, []);

  useEffect(() => {
    // Electron's launch snapshot can go stale while the user is in OS settings.
    let generation = 0;
    const refresh = async () => {
      const current = ++generation;
      const tags = refreshLanguages ? await refreshLanguages().catch(() => preferred) : preferred;
      if (current === generation) setDetected(tags?.length ? detectLanguage(tags) : browserLanguage());
    };
    window.addEventListener("languagechange", refresh);
    if (refreshLanguages) window.addEventListener("focus", refresh);
    void refresh();
    return () => {
      generation++;
      window.removeEventListener("languagechange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [preferred, refreshLanguages]);

  useEffect(() => {
    document.documentElement.lang = htmlLanguage(locale);
  }, [locale]);

  function saveLanguage(value: LanguagePreference) {
    try {
      window.localStorage.setItem(LANGUAGE_KEY, value);
    } catch {
      // Storage may be disabled. Keep the choice for the current session.
    }
    setPreference(value);
    setPreview(null);
  }

  return <LanguageContext.Provider value={{ locale, detected, preference, preview, setPreview, saveLanguage }}>
    {children}
  </LanguageContext.Provider>;
}

export function useLanguage() {
  const state = useContext(LanguageContext);
  return { ...state, t: (key: Message): string => catalogs[state.locale][key] };
}
