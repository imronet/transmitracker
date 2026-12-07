import type { Metadata } from "next";
import Link from "next/link";
import { LocaleToggle } from "@/components/locale-toggle";
import { ThemeToggle } from "@/components/theme-toggle";
import { getOwnerAuthState } from "@/lib/auth";
import { createTranslator } from "@/lib/i18n";
import { getServerLocale } from "@/lib/i18n/server";
import { hasSupabasePublicEnv } from "@/lib/supabase/env";
import { APP_NAME, RELEASE_STAGE_LABEL, WEB_VERSION_LABEL } from "@/lib/version";

export const metadata: Metadata = {
  title: "Privacy Policy"
};

export const dynamic = "force-dynamic";

const REPO_URL = "https://github.com/imronet/transmitracker";

async function isSignedInOwner(): Promise<boolean> {
  if (!hasSupabasePublicEnv()) {
    return false;
  }
  try {
    const state = await getOwnerAuthState();
    return state.status === "authorized";
  } catch {
    return false;
  }
}

export default async function PrivacyPage() {
  const [locale, signedIn] = await Promise.all([getServerLocale(), isSignedInOwner()]);
  const t = createTranslator(locale);

  const backHref = signedIn ? "/" : "/login";
  const backLabel = signedIn ? t("privacy.backToDashboard") : t("privacy.backToLogin");

  const dataRows = [
    {
      data: t("privacy.rowAuthData"),
      purpose: t("privacy.rowAuthPurpose"),
      required: t("privacy.reqYes")
    },
    {
      data: t("privacy.rowCommutesData"),
      purpose: t("privacy.rowCommutesPurpose"),
      required: t("privacy.reqYes")
    },
    {
      data: t("privacy.rowHolidaysData"),
      purpose: t("privacy.rowHolidaysPurpose"),
      required: t("privacy.reqOptional")
    },
    {
      data: t("privacy.rowTelegramData"),
      purpose: t("privacy.rowTelegramPurpose"),
      required: t("privacy.reqOptional")
    },
    {
      data: t("privacy.rowCalibrationData"),
      purpose: t("privacy.rowCalibrationPurpose"),
      required: t("privacy.reqOptional")
    },
    {
      data: t("privacy.rowCookiesData"),
      purpose: t("privacy.rowCookiesPurpose"),
      required: t("privacy.reqFunctional")
    }
  ];

  return (
    <div className="min-h-screen bg-canvas text-ink">
      <header className="sticky top-0 z-30 border-b border-line bg-nav backdrop-blur">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <Link
              href={backHref}
              className="rounded-md border border-line bg-surface px-2.5 py-1.5 font-mono text-xs text-muted transition hover:border-line-strong hover:bg-elevated hover:text-ink-strong"
            >
              &larr; {backLabel}
            </Link>
            <span className="hidden font-mono text-xs text-faint sm:inline">
              {APP_NAME} / {WEB_VERSION_LABEL}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <LocaleToggle compact />
            <ThemeToggle compact />
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-4xl space-y-6 px-4 py-8 sm:px-6 md:py-10">
        <section className="rounded-xl border border-line bg-surface p-6 sm:p-8">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted">
              {t("privacy.eyebrow")}
            </p>
            {RELEASE_STAGE_LABEL ? (
              <span className="rounded border border-amber-border bg-amber-bg px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-wider text-amber-ink">
                {RELEASE_STAGE_LABEL}
              </span>
            ) : null}
          </div>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-ink-strong sm:text-3xl">
            {t("privacy.title")}
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-muted">
            {t("privacy.subtitle")}
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-muted">
            {t("privacy.guaranteesTitle")}
          </h2>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-line bg-surface p-4">
              <p className="font-mono text-xs font-semibold uppercase tracking-wider text-ink-strong">
                {t("privacy.guaranteeNoGpsTitle")}
              </p>
              <p className="mt-2 text-xs leading-relaxed text-muted">
                {t("privacy.guaranteeNoGpsBody")}
              </p>
            </div>
            <div className="rounded-xl border border-line bg-surface p-4">
              <p className="font-mono text-xs font-semibold uppercase tracking-wider text-ink-strong">
                {t("privacy.guaranteeNoAdsTitle")}
              </p>
              <p className="mt-2 text-xs leading-relaxed text-muted">
                {t("privacy.guaranteeNoAdsBody")}
              </p>
            </div>
            <div className="rounded-xl border border-line bg-surface p-4">
              <p className="font-mono text-xs font-semibold uppercase tracking-wider text-ink-strong">
                {t("privacy.guaranteeRlsTitle")}
              </p>
              <p className="mt-2 text-xs leading-relaxed text-muted">
                {t("privacy.guaranteeRlsBody")}
              </p>
            </div>
          </div>
        </section>

        <section className="rounded-xl border border-line bg-surface p-6">
          <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-muted">
            {t("privacy.dataTableTitle")}
          </h2>
          <div className="mt-4 overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-line font-mono text-[11px] uppercase tracking-wider text-faint">
                  <th className="py-2.5 pr-4 font-medium">{t("privacy.colData")}</th>
                  <th className="py-2.5 pr-4 font-medium">{t("privacy.colPurpose")}</th>
                  <th className="py-2.5 font-medium">{t("privacy.colRequired")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line-subtle">
                {dataRows.map((row) => (
                  <tr key={row.data}>
                    <td className="py-3 pr-4 align-top font-medium text-ink-strong">
                      {row.data}
                    </td>
                    <td className="py-3 pr-4 align-top leading-relaxed text-muted">
                      {row.purpose}
                    </td>
                    <td className="py-3 align-top font-mono text-[11px] text-faint">
                      {row.required}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="grid gap-4 sm:grid-cols-2">
          <div className="rounded-xl border border-line bg-surface p-6">
            <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-muted">
              {t("privacy.retentionTitle")}
            </h2>
            <p className="mt-3 text-xs leading-relaxed text-muted">
              {t("privacy.retentionBody")}
            </p>
          </div>
          <div className="rounded-xl border border-line bg-surface p-6">
            <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-muted">
              {t("privacy.disclaimerTitle")}
            </h2>
            <p className="mt-3 text-xs leading-relaxed text-muted">
              {t("privacy.disclaimerBody")}
            </p>
          </div>
        </section>

        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-5 font-mono text-[11px] text-faint">
          <span>
            {APP_NAME} {WEB_VERSION_LABEL}
          </span>
          <a
            href={REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-muted underline decoration-line underline-offset-4 hover:text-ink-strong"
          >
            {t("privacy.repoLinkLabel")}
          </a>
        </footer>
      </main>
    </div>
  );
}
