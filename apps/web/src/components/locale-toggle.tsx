"use client";

import { useLocale } from "@/lib/i18n/locale-context";

interface LocaleToggleProps {
  compact?: boolean;
}

export function LocaleToggle({ compact = false }: LocaleToggleProps) {
  const { locale, setLocale, t } = useLocale();

  return (
    <div
      role="group"
      aria-label={t("shell.localeSwitchLabel")}
      className={`inline-flex items-center rounded-md border border-line bg-surface p-0.5 font-mono text-[11px] ${
        compact ? "h-8" : ""
      }`}
    >
      <button
        type="button"
        onClick={() => setLocale("es")}
        aria-pressed={locale === "es"}
        className={`rounded px-1.5 py-1 leading-none transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-emerald-signal ${
          locale === "es"
            ? "bg-elevated font-semibold text-ink-strong"
            : "text-faint hover:text-ink"
        }`}
      >
        ES
      </button>
      <button
        type="button"
        onClick={() => setLocale("en")}
        aria-pressed={locale === "en"}
        className={`rounded px-1.5 py-1 leading-none transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-emerald-signal ${
          locale === "en"
            ? "bg-elevated font-semibold text-ink-strong"
            : "text-faint hover:text-ink"
        }`}
      >
        EN
      </button>
    </div>
  );
}
