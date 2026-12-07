import { en } from "./en.js";
import { es, type Dictionary, type TranslationKey } from "./es.js";

export type Locale = "es" | "en";

export const LOCALE_COOKIE_NAME = "tm_locale";
export const DEFAULT_LOCALE: Locale = "es";
export const LOCALE_COOKIE_MAX_AGE_SECONDS = 31_536_000;

export const DICTIONARIES: Readonly<Record<Locale, Dictionary>> = {
  es,
  en
};

export { es, en };
export type { Dictionary, TranslationKey };

export function parseLocale(value: string | null | undefined): Locale {
  if (typeof value !== "string") {
    return DEFAULT_LOCALE;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "en" ? "en" : "es";
}

export function parseLocaleFromCookieHeader(cookieHeader: string | null | undefined): Locale {
  if (typeof cookieHeader !== "string" || cookieHeader.length === 0) {
    return DEFAULT_LOCALE;
  }
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx === -1) {
      continue;
    }
    const name = pair.slice(0, eqIdx).trim();
    if (name === LOCALE_COOKIE_NAME) {
      const rawValue = pair.slice(eqIdx + 1).trim();
      return parseLocale(rawValue);
    }
  }
  return DEFAULT_LOCALE;
}

export function serializeLocaleCookie(locale: Locale): string {
  const safeLocale = parseLocale(locale);
  return `${LOCALE_COOKIE_NAME}=${safeLocale}; Max-Age=${LOCALE_COOKIE_MAX_AGE_SECONDS}; Path=/; SameSite=Lax`;
}

export type TranslationParams = Readonly<Record<string, string | number>>;

export function interpolate(template: string, params?: TranslationParams): string {
  if (!params) {
    return template;
  }
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      return String(params[key]);
    }
    return match;
  });
}

export function getDictionary(locale: Locale): Dictionary {
  return DICTIONARIES[parseLocale(locale)];
}

export function translate(
  locale: Locale,
  key: TranslationKey,
  params?: TranslationParams
): string {
  const dict = getDictionary(locale);
  return interpolate(dict[key], params);
}

export type Translator = (key: TranslationKey, params?: TranslationParams) => string;

export function createTranslator(locale: Locale): Translator {
  const safeLocale = parseLocale(locale);
  return (key, params) => translate(safeLocale, key, params);
}

export function formatActiveDaysSummaryLocalized(mask: number, locale: Locale): string {
  const t = createTranslator(locale);
  if (mask === 62) {
    return t("days.preset.monFri");
  }
  if (mask === 126) {
    return t("days.preset.monSat");
  }
  if (mask === 127) {
    return t("days.preset.daily");
  }
  if (mask === 65) {
    return t("days.summary.weekends");
  }
  const parts: string[] = [];
  for (let day = 0; day <= 6; day += 1) {
    if ((mask & (1 << day)) !== 0) {
      parts.push(t(`day.short.${day}` as TranslationKey));
    }
  }
  if (parts.length === 0) {
    return t("days.summary.none");
  }
  return parts.join(", ");
}
