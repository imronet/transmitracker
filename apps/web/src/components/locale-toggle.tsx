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
        compact ? "min-h-[44px] md:min-h-0 md:h-8" : "min-h-[44px] md:min-h-0"
      }`}
    >
      <button
        type="button"
        onClick={() => setLocale("es")}
        aria-pressed={locale === "es"}
        className={`inline-flex min-h-[38px] min-w-[36px] items-center justify-center rounded px-2 py-1 leading-none transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-emerald-signal md:min-h-0 md:min-w-0 md:px-1.5 ${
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
        className={`inline-flex min-h-[38px] min-w-[36px] items-center justify-center rounded px-2 py-1 leading-none transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-emerald-signal md:min-h-0 md:min-w-0 md:px-1.5 ${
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
