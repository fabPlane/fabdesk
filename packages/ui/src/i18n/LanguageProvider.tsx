import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from "react";
import { useUiStore } from "../stores/ui";
import { detectLanguage, htmlLanguage, type Locale } from "./locales";
import { catalogs, type Message } from "./catalogs";

const LanguageContext = createContext<{ locale: Locale; detected: Locale }>({ locale: "en", detected: "en" });

function subscribe(refresh: () => void) {
  window.addEventListener("languagechange", refresh);
  return () => window.removeEventListener("languagechange", refresh);
}

function browserLanguage() {
  return detectLanguage(navigator.languages?.length ? navigator.languages : [navigator.language || "en"]);
}

export function LanguageProvider({ children, preferred }: { children: ReactNode; preferred: readonly string[] | undefined }) {
  const browser = useSyncExternalStore(subscribe, browserLanguage, () => "en" as const);
  const detected = preferred?.length ? detectLanguage(preferred) : browser;
  const preference = useUiStore(s => s.language);
  const locale = preference === "auto" ? detected : preference;
  useEffect(() => {
    document.documentElement.lang = htmlLanguage(locale);
  }, [locale]);
  return <LanguageContext.Provider value={{ locale, detected }}>{children}</LanguageContext.Provider>;
}

export function useLanguage() {
  const { locale, detected } = useContext(LanguageContext);
  return { locale, detected, t: (key: Message): string => catalogs[locale][key] };
}
