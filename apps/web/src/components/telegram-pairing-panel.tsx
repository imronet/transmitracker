"use client";

import { useState, useTransition } from "react";
import {
  generateTelegramPairingCodeAction,
  type GeneratePairingResult
} from "@/app/actions/telegram-pairing";

export function TelegramPairingPanel() {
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
    <div className="mt-4 border-t border-[#262626] pt-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-xs font-medium text-[#EDE9DD]">Pair a Telegram chat</p>
          <p className="mt-0.5 text-xs text-[#A1A1AA]">
            Generates a one-time 8-character code stored only as a SHA-256 hash (15 min TTL).
          </p>
        </div>

        <button
          type="button"
          onClick={handleGenerate}
          disabled={isPending}
          className="shrink-0 rounded-lg border border-[#323232] bg-[#EDE9DD] px-3.5 py-2 text-xs font-medium text-[#000000] transition hover:bg-[#F5F5F5] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isPending ? "Generating..." : "Generate Telegram Pairing Code"}
        </button>
      </div>

      {result && !result.ok ? (
        <p
          role="alert"
          className="mt-3 rounded-lg border border-rose-900/80 bg-rose-950/40 px-3 py-2 text-xs text-rose-200"
        >
          {result.error}
        </p>
      ) : null}

      {result && result.ok ? (
        <div className="mt-4 rounded-lg border border-emerald-900/70 bg-[#0A0A0A] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-[11px] uppercase tracking-wider text-emerald-400">
              One-Time Pairing Code
            </span>
            <span className="font-mono text-[11px] tabular-nums text-[#A1A1AA]">
              Expires {result.expiresAtBogota}
            </span>
          </div>

          <p className="mt-2 font-mono text-2xl font-semibold tracking-[0.18em] tabular-nums text-[#F5F5F5]">
            {result.displayCode}
          </p>

          <p className="mt-3 text-xs text-[#A1A1AA]">
            Send the following command to your TransMiTracker Telegram bot within{" "}
            <span className="tabular-nums text-[#EDE9DD]">{result.ttlMinutes} minutes</span>:
          </p>

          <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-[#262626] bg-[#000000] px-3 py-2">
            <code className="truncate font-mono text-xs tabular-nums text-emerald-300">
              {result.command}
            </code>
            <button
              type="button"
              onClick={() => handleCopy(result.command)}
              className="shrink-0 rounded border border-[#262626] bg-[#141414] px-2.5 py-1 font-mono text-[11px] text-[#EDE9DD] transition hover:border-[#3F3F46] hover:bg-[#1E1E1E]"
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
