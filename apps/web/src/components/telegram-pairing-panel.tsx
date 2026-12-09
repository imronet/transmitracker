"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import {
  generateTelegramPairingCodeAction,
  unlinkTelegramChannelAction,
  type GeneratePairingResult
} from "@/app/actions/telegram-pairing";
import { useLocale } from "@/lib/i18n/locale-context";

export interface LinkedTelegramChannelInfo {
  id: string;
  label: string;
  maskedTarget: string;
  updatedAtLabel: string;
  lastError?: string | null;
}

interface TelegramPairingPanelProps {
  linkedChannel: LinkedTelegramChannelInfo | null;
}

export function TelegramPairingPanel({ linkedChannel }: TelegramPairingPanelProps) {
  const router = useRouter();
  const { t } = useLocale();
  const [isGenerating, startGenerateTransition] = useTransition();
  const [isUnlinking, startUnlinkTransition] = useTransition();
  const [result, setResult] = useState<GeneratePairingResult | null>(null);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [unlinkError, setUnlinkError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  function handleGenerate() {
    setCopied(false);
    setUnlinkError(null);
    setStatusMessage(null);
    startGenerateTransition(async () => {
      const next = await generateTelegramPairingCodeAction();
      setResult(next);
    });
  }

  function handleUnlink() {
    setUnlinkError(null);
    setStatusMessage(null);
    startUnlinkTransition(async () => {
      const res = await unlinkTelegramChannelAction();
      if (!res.ok) {
        setUnlinkError(res.error);
        return;
      }
      setConfirmUnlink(false);
      setResult(null);
      setStatusMessage(t("telegram.unlinkedSuccess"));
      router.refresh();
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

  const isLinked = linkedChannel !== null;

  return (
    <section
      id="telegram"
      className="rounded-xl border border-line bg-surface p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
            {t("telegram.sectionTitle")}
          </h2>
          <p className="mt-0.5 text-xs text-muted">
            {t("telegram.sectionSubtitle")}
          </p>
        </div>

        <span
          className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[10px] tracking-wider ${
            isLinked
              ? "border-emerald-border bg-emerald-bg text-emerald-ink"
              : "border-amber-border bg-amber-bg text-amber-ink"
          }`}
        >
          <span
            aria-hidden="true"
            className={`h-1.5 w-1.5 rounded-full ${
              isLinked ? "bg-emerald-signal" : "bg-amber-signal"
            }`}
          />
          {isLinked ? t("telegram.statusLinked") : t("telegram.statusUnlinked")}
        </span>
      </div>

      {linkedChannel ? (
        <div className="mt-4 flex flex-col gap-3 rounded-lg border border-line bg-subtle px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <p className="text-xs font-medium text-ink-strong">
              {t("telegram.linkedTo", {
                label: linkedChannel.label,
                target: linkedChannel.maskedTarget
              })}
            </p>
            <p className="mt-0.5 font-mono text-[11px] tabular-nums text-faint">
              {t("telegram.linkedUpdated", { time: linkedChannel.updatedAtLabel })}
            </p>
            {linkedChannel.lastError ? (
              <p className="mt-1 truncate font-mono text-[11px] text-crimson-ink">
                {t("overview.lastError", { error: linkedChannel.lastError })}
              </p>
            ) : null}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {confirmUnlink ? (
              <>
                <span className="font-mono text-[11px] text-crimson-ink">
                  {t("telegram.unlinkConfirm")}
                </span>
                <button
                  type="button"
                  onClick={handleUnlink}
                  disabled={isUnlinking}
                  className="rounded-md border border-crimson-border bg-crimson-bg px-2.5 py-1.5 font-mono text-[11px] font-medium text-crimson-ink transition hover:opacity-90 disabled:opacity-60"
                >
                  {isUnlinking ? t("telegram.unlinking") : t("common.confirm")}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmUnlink(false)}
                  disabled={isUnlinking}
                  className="rounded-md border border-line bg-surface px-2.5 py-1.5 font-mono text-[11px] text-muted transition hover:border-line-strong hover:text-ink-strong"
                >
                  {t("common.cancel")}
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmUnlink(true)}
                className="rounded-md border border-line bg-surface px-3 py-1.5 font-mono text-[11px] text-muted transition hover:border-crimson-border hover:bg-crimson-bg hover:text-crimson-ink"
              >
                {t("telegram.unlink")}
              </button>
            )}
          </div>
        </div>
      ) : (
        <p className="mt-4 rounded-lg border border-line bg-subtle px-3.5 py-3 text-xs leading-relaxed text-muted">
          {t("telegram.unlinkedHint")}
        </p>
      )}

      {statusMessage ? (
        <p
          role="status"
          className="mt-3 rounded-lg border border-emerald-border bg-emerald-bg px-3 py-2 text-xs text-emerald-ink"
        >
          {statusMessage}
        </p>
      ) : null}

      {unlinkError ? (
        <p
          role="alert"
          className="mt-3 rounded-lg border border-crimson-border bg-crimson-bg px-3 py-2 text-xs text-crimson-ink"
        >
          {unlinkError}
        </p>
      ) : null}

      <div className="mt-4 flex flex-col gap-3 border-t border-line pt-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-xs font-medium text-ink">{t("telegram.title")}</p>
          <p className="mt-0.5 text-xs text-muted">{t("telegram.subtitle")}</p>
        </div>

        <button
          type="button"
          onClick={handleGenerate}
          disabled={isGenerating}
          className="shrink-0 rounded-lg border border-line-strong bg-cta-bg px-3.5 py-2 text-xs font-medium text-cta-ink transition hover:bg-cta-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-signal disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isGenerating
            ? t("telegram.generating")
            : isLinked
              ? t("telegram.regenerate")
              : t("telegram.generate")}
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

          <p className="mt-2 font-mono text-2xl font-semibold tracking-[0.22em] tabular-nums text-ink-strong">
            {result.displayCode}
          </p>

          <div className="mt-3 space-y-1 text-xs text-muted">
            <p className="font-medium text-ink">
              {t("telegram.stepsTitle", { count: result.ttlMinutes })}
            </p>
            <p>{t("telegram.step1")}</p>
            <p>{t("telegram.step2")}</p>
          </div>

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

          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
            <span>{t("telegram.step3")}</span>
            <button
              type="button"
              onClick={() => router.refresh()}
              className="rounded border border-line bg-surface px-2.5 py-1 font-mono text-[11px] text-ink transition hover:border-line-strong hover:bg-elevated"
            >
              {t("telegram.refreshStatus")}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
