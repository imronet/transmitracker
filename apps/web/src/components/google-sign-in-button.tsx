"use client";

import { useState } from "react";
import { useLocale } from "@/lib/i18n/locale-context";
import { createSupabaseBrowserClient } from "@/lib/supabase/browser";
import { sanitizeNextPath } from "@/lib/redirect";

interface GoogleSignInButtonProps {
  nextPath?: string | undefined;
}

export function GoogleSignInButton({ nextPath }: GoogleSignInButtonProps) {
  const { t } = useLocale();
  const [loading, setLoading] = useState(false);
  const [clientError, setClientError] = useState<string | null>(null);

  async function handleSignIn() {
    setLoading(true);
    setClientError(null);

    try {
      const supabase = createSupabaseBrowserClient();
      const safeNext = sanitizeNextPath(nextPath);
      const callbackUrl = new URL("/auth/callback", window.location.origin);
      if (safeNext !== "/") {
        callbackUrl.searchParams.set("next", safeNext);
      }

      const { error } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: {
          redirectTo: callbackUrl.toString()
        }
      });

      if (error) {
        setClientError(error.message);
        setLoading(false);
      }
    } catch (err) {
      setClientError(err instanceof Error ? err.message : t("login.initError"));
      setLoading(false);
    }
  }

  return (
    <div className="space-y-3">
      <button
        type="button"
        onClick={handleSignIn}
        disabled={loading}
        className="flex w-full items-center justify-center gap-3 rounded-lg border border-line-strong bg-cta-bg px-4 py-3 text-sm font-medium text-cta-ink transition hover:bg-cta-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-signal disabled:cursor-not-allowed disabled:opacity-60"
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          aria-hidden="true"
          className="shrink-0"
        >
          <path
            fill="currentColor"
            d="M21.35 11.1h-9.18v2.92h5.27c-.23 1.48-1.74 4.35-5.27 4.35-3.17 0-5.76-2.63-5.76-5.87s2.59-5.87 5.76-5.87c1.81 0 3.02.77 3.71 1.43l2.53-2.44C16.79 4.1 14.69 3.15 12.17 3.15 7.21 3.15 3.2 7.16 3.2 12.12s4.01 8.97 8.97 8.97c5.18 0 8.61-3.64 8.61-8.77 0-.59-.06-1.04-.15-1.22Z"
          />
        </svg>
        <span>{loading ? t("login.redirectingGoogle") : t("login.continueGoogle")}</span>
      </button>

      {clientError ? (
        <p
          role="alert"
          className="rounded-md border border-crimson-border bg-crimson-bg px-3 py-2 text-xs text-crimson-ink"
        >
          {clientError}
        </p>
      ) : null}
    </div>
  );
}
