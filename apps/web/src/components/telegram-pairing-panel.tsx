"use client";

import { useState, useTransition } from "react";
import {
  generateTelegramPairingCodeAction,
  type GeneratePairingResult
} from "@/app/actions/telegram-pairing";
import { useLocale } from "@/lib/i18n/locale-context";

export function TelegramPairingPanel() {
  const { t } = useLocale();
  const [isPending, startTransition] = useTransition();
  const [result, setResult] = useState<GeneratePairingResult | null>(null);
  const [copied, setCopied] = useState(false);

  function handleGenerate() {
    setCopied(false);
    startTransition(async () => {
      const next = await generateTelegramPairingCodeAction();
      setResult(next);
    });
  }

  async function handleCopy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="mt-4 border-t border-line pt-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-xs font-medium text-ink">{t("telegram.title")}</p>
          <p className="mt-0.5 text-xs text-muted">{t("telegram.subtitle")}</p>
        </div>

        <button
          type="button"
          onClick={handleGenerate}
          disabled={isPending}
          className="shrink-0 rounded-lg border border-line-strong bg-cta-bg px-3.5 py-2 text-xs font-medium text-cta-ink transition hover:bg-cta-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-signal disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isPending ? t("telegram.generating") : t("telegram.generate")}
        </button>
      </div>

      {result && !result.ok ? (
        <p
          role="alert"
          className="mt-3 rounded-lg border border-crimson-border bg-crimson-bg px-3 py-2 text-xs text-crimson-ink"
        >
          {result.error}
        </p>
      ) : null}

      {result && result.ok ? (
        <div className="mt-4 rounded-lg border border-emerald-border bg-subtle p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-[11px] uppercase tracking-wider text-emerald-ink">
              {t("telegram.codeHeader")}
            </span>
            <span className="font-mono text-[11px] tabular-nums text-muted">
              {t("telegram.expires", { time: result.expiresAtBogota })}
            </span>
          </div>

          <p className="mt-2 font-mono text-2xl font-semibold tracking-[0.18em] tabular-nums text-ink-strong">
            {result.displayCode}
          </p>

          <p className="mt-3 text-xs text-muted">
            {t("telegram.instructionBefore")}{" "}
            <span className="tabular-nums text-ink">
              {t("telegram.minutesCount", { count: result.ttlMinutes })}
            </span>
            :
          </p>

          <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-line bg-canvas px-3 py-2">
            <code className="truncate font-mono text-xs tabular-nums text-emerald-ink">
              {result.command}
            </code>
            <button
              type="button"
              onClick={() => handleCopy(result.command)}
              className="shrink-0 rounded border border-line bg-surface px-2.5 py-1 font-mono text-[11px] text-ink transition hover:border-line-strong hover:bg-elevated"
            >
              {copied ? t("common.copied") : t("common.copy")}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
