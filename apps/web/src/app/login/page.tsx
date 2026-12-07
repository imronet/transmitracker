import type { Metadata } from "next";
import Link from "next/link";
import { GoogleSignInButton } from "@/components/google-sign-in-button";
import { LocaleToggle } from "@/components/locale-toggle";
import { ThemeToggle } from "@/components/theme-toggle";
import { createTranslator, type TranslationKey } from "@/lib/i18n";
import { getServerLocale } from "@/lib/i18n/server";
import { sanitizeNextPath } from "@/lib/redirect";
import { APP_NAME, RELEASE_STAGE_LABEL, WEB_VERSION_LABEL } from "@/lib/version";

export const metadata: Metadata = {
  title: "Sign In"
};

export const dynamic = "force-dynamic";

const ERROR_KEY_MAP: Record<string, TranslationKey> = {
  oauth_denied: "login.errorOauthDenied",
  missing_code: "login.errorMissingCode",
  exchange_failed: "login.errorExchangeFailed",
  config_missing: "login.errorConfigMissing"
};

function firstParam(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value[0];
  }
  return undefined;
}

interface LoginPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const [params, locale] = await Promise.all([searchParams, getServerLocale()]);
  const t = createTranslator(locale);
  const errorKey = firstParam(params.error);
  const nextPath = sanitizeNextPath(firstParam(params.next));
  const mappedKey = errorKey ? ERROR_KEY_MAP[errorKey] : undefined;
  const errorMessage = errorKey ? t(mappedKey ?? "login.errorGeneric") : null;

  return (
    <main className="relative flex min-h-screen flex-col items-center justify-center bg-canvas px-4 py-12">
      <div className="absolute right-4 top-4 flex items-center gap-2 sm:right-6 sm:top-6">
        <LocaleToggle />
        <ThemeToggle />
      </div>

      <div className="w-full max-w-sm rounded-xl border border-line bg-surface p-6 sm:p-8">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-line bg-subtle text-ink-strong">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="4" y="5" width="16" height="3" rx="1" fill="currentColor" />
              <rect x="10.5" y="8" width="3" height="11" rx="1" fill="currentColor" />
              <circle cx="6.5" cy="17" r="2" fill="var(--tm-crimson)" />
              <circle cx="17.5" cy="17" r="1.5" fill="var(--tl-emerald)" />
            </svg>
          </div>
          <div>
            <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted">
              {t("login.eyebrow")}
            </p>
            <h1 className="text-lg font-semibold tracking-tight text-ink-strong">
              {APP_NAME}
            </h1>
          </div>
        </div>

        <p className="mt-5 text-sm leading-relaxed text-muted">
          {t("login.description")}
        </p>

        {errorMessage ? (
          <div
            role="alert"
            className="mt-5 rounded-lg border border-crimson-border bg-crimson-bg px-3.5 py-2.5 text-xs leading-relaxed text-crimson-ink"
          >
            {errorMessage}
          </div>
        ) : null}

        <div className="mt-6">
          <GoogleSignInButton nextPath={nextPath} />
        </div>

        <div className="mt-6 space-y-2 border-t border-line pt-4 font-mono text-[11px] tabular-nums text-faint">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span>PKCE OAuth + RLS / {WEB_VERSION_LABEL}</span>
              {RELEASE_STAGE_LABEL ? (
                <span className="rounded border border-amber-border bg-amber-bg px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-amber-ink">
                  {RELEASE_STAGE_LABEL}
                </span>
              ) : null}
            </div>
            <a
              href="/api/health"
              className="text-muted underline decoration-line underline-offset-4 hover:text-ink-strong"
            >
              /api/health
            </a>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <Link
              href="/privacy"
              className="text-muted underline decoration-line underline-offset-4 hover:text-ink-strong"
            >
              {t("footer.privacy")}
            </Link>
            <a
              href="https://github.com/imronet/transmitracker"
              target="_blank"
              rel="noopener noreferrer"
              className="text-muted underline decoration-line underline-offset-4 hover:text-ink-strong"
            >
              {t("footer.openSource")}
            </a>
          </div>
        </div>
      </div>
    </main>
  );
}
