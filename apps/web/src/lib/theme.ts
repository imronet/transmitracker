export type ThemeMode = "dark" | "light";

export const THEME_COOKIE_NAME = "tm_theme";
export const THEME_STORAGE_KEY = "tm_theme";
export const DEFAULT_THEME: ThemeMode = "dark";
export const THEME_COOKIE_MAX_AGE_SECONDS = 31_536_000;

export function parseTheme(value: string | null | undefined): ThemeMode {
  if (typeof value !== "string") {
    return DEFAULT_THEME;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "light" ? "light" : "dark";
}

export function parseThemeFromCookieHeader(cookieHeader: string | null | undefined): ThemeMode {
  if (typeof cookieHeader !== "string" || cookieHeader.length === 0) {
    return DEFAULT_THEME;
  }
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx === -1) {
      continue;
    }
    const name = pair.slice(0, eqIdx).trim();
    if (name === THEME_COOKIE_NAME) {
      const rawValue = pair.slice(eqIdx + 1).trim();
      return parseTheme(rawValue);
    }
  }
  return DEFAULT_THEME;
}

export function serializeThemeCookie(theme: ThemeMode): string {
  const safeTheme = parseTheme(theme);
  return `${THEME_COOKIE_NAME}=${safeTheme}; Max-Age=${THEME_COOKIE_MAX_AGE_SECONDS}; Path=/; SameSite=Lax`;
}
