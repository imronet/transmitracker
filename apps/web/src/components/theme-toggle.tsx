"use client";

import { useEffect, useState } from "react";
import { useLocale } from "@/lib/i18n/locale-context";
import {
  DEFAULT_THEME,
  parseTheme,
  serializeThemeCookie,
  THEME_STORAGE_KEY,
  type ThemeMode
} from "@/lib/theme";

interface ThemeToggleProps {
  compact?: boolean;
}

function readDomTheme(): ThemeMode {
  if (typeof document === "undefined") {
    return DEFAULT_THEME;
  }
  const cardsTheme = document.documentElement.getAttribute("data-cards-theme");
  const legacyTheme = document.documentElement.getAttribute("data-theme");
  return parseTheme(cardsTheme ?? legacyTheme);
}

export function ThemeToggle({ compact = false }: ThemeToggleProps) {
  const { t } = useLocale();
  const [theme, setTheme] = useState<ThemeMode>(DEFAULT_THEME);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    const current = readDomTheme();
    setTheme(current);
    setMounted(true);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, current);
    } catch {
      // Ignore storage access errors in restricted browsing contexts.
    }
  }, []);

  function handleToggle() {
    const next: ThemeMode = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.setAttribute("data-cards-theme", next);
    document.documentElement.setAttribute("data-theme", next);
    document.cookie = serializeThemeCookie(next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Ignore storage access errors in restricted browsing contexts.
    }
  }

  const isDark = mounted ? theme === "dark" : true;
  const ariaLabel = isDark ? t("shell.themeSwitchToLight") : t("shell.themeSwitchToDark");

  return (
    <button
      type="button"
      onClick={handleToggle}
      aria-label={ariaLabel}
      title={ariaLabel}
      className={`inline-flex items-center justify-center gap-1.5 rounded-md border border-line bg-surface font-mono text-[11px] text-muted transition hover:border-line-strong hover:bg-elevated hover:text-ink-strong focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-signal ${
        compact ? "min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0 md:h-8 md:w-8 p-0" : "min-h-[44px] px-3 py-2 md:min-h-0 md:px-2.5 md:py-1.5"
      }`}
    >
      {isDark ? (
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2" />
          <path d="M12 20v2" />
          <path d="m4.93 4.93 1.41 1.41" />
          <path d="m17.66 17.66 1.41 1.41" />
          <path d="M2 12h2" />
          <path d="M20 12h2" />
          <path d="m6.34 17.66-1.41 1.41" />
          <path d="m19.07 4.93-1.41 1.41" />
        </svg>
      ) : (
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
        </svg>
      )}
      {!compact ? <span>{isDark ? t("shell.themeLight") : t("shell.themeDark")}</span> : null}
    </button>
  );
}
