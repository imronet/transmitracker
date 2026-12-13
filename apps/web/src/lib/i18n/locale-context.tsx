"use client";

import { useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import {
  DEFAULT_LOCALE,
  parseLocale,
  serializeLocaleCookie,
  translate,
  type Locale,
  type TranslationKey,
  type TranslationParams,
  type Translator
} from "./index";

interface LocaleContextValue {
  locale: Locale;
  setLocale: (next: Locale) => void;
  t: Translator;
}

const LocaleContext = createContext<LocaleContextValue | null>(null);

interface LocaleProviderProps {
  initialLocale: Locale;
  children: ReactNode;
}

export function LocaleProvider({ initialLocale, children }: LocaleProviderProps) {
  const router = useRouter();
  const [locale, setLocaleState] = useState<Locale>(() => parseLocale(initialLocale));

  const setLocale = useCallback(
    (next: Locale) => {
      const safe = parseLocale(next);
      setLocaleState(safe);
      if (typeof document !== "undefined") {
        document.documentElement.lang = safe;
        document.documentElement.setAttribute("data-cards-locale", safe);
        document.cookie = serializeLocaleCookie(safe);
      }
      router.refresh();
    },
    [router]
  );

  const t = useCallback<Translator>(
    (key: TranslationKey, params?: TranslationParams) => translate(locale, key, params),
    [locale]
  );

  const value = useMemo<LocaleContextValue>(
    () => ({ locale, setLocale, t }),
    [locale, setLocale, t]
  );

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

export function useLocale(): LocaleContextValue {
  const ctx = useContext(LocaleContext);
  if (ctx) {
    return ctx;
  }
  return {
    locale: DEFAULT_LOCALE,
    setLocale: () => {},
    t: (key, params) => translate(DEFAULT_LOCALE, key, params)
  };
}
