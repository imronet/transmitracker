import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { LocaleToggle } from "@/components/locale-toggle";
import { ThemeToggle } from "@/components/theme-toggle";
import { getAuthorizedUserState } from "@/lib/auth";
import { createTranslator } from "@/lib/i18n";
import { getServerLocale } from "@/lib/i18n/server";

export const metadata: Metadata = {
  title: "Access Denied"
};

export const dynamic = "force-dynamic";

export default async function UnauthorizedPage() {
  const [auth, locale] = await Promise.all([getAuthorizedUserState(), getServerLocale()]);
  const t = createTranslator(locale);

  if (auth.status === "unauthenticated") {
    redirect("/login");
  }

  if (auth.status === "authorized") {
    redirect("/");
  }

  const email = auth.user.email ?? t("unauthorized.unknownAccount");

  return (
    <main className="relative flex min-h-screen flex-col items-center justify-center bg-canvas px-4 py-12">
      <div className="absolute right-4 top-4 flex items-center gap-2 sm:right-6 sm:top-6">
        <LocaleToggle />
        <ThemeToggle />
      </div>

      <div className="w-full max-w-md rounded-xl border border-crimson-border bg-surface p-6 sm:p-8">
        <div className="flex items-center gap-2.5">
          <span
            aria-hidden="true"
            className="inline-block h-2.5 w-2.5 rounded-full bg-crimson"
          />
          <p className="font-mono text-xs uppercase tracking-[0.18em] text-crimson-ink">
            {t("unauthorized.badge")}
          </p>
        </div>

        <h1 className="mt-3 text-xl font-semibold tracking-tight text-ink-strong">
          {t("unauthorized.title")}
        </h1>

        <p className="mt-3 text-sm leading-relaxed text-muted">
          {t("unauthorized.description")}
        </p>

        <div className="mt-5 rounded-lg border border-line bg-subtle px-4 py-3">
          <p className="font-mono text-[11px] uppercase tracking-wider text-faint">
            {t("unauthorized.signedInAccount")}
          </p>
          <p className="mt-1 break-all font-mono text-sm text-ink">{email}</p>
        </div>

        {auth.reason === "rpc_error" ? (
          <p className="mt-4 text-xs text-amber-ink">
            {t("unauthorized.rpcError")}
          </p>
        ) : null}

        <form action="/auth/signout" method="post" className="mt-6">
          <button
            type="submit"
            className="w-full rounded-lg border border-line-strong bg-elevated px-4 py-2.5 text-sm font-medium text-ink-strong transition hover:border-crimson-border hover:bg-crimson-bg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-crimson"
          >
            {t("unauthorized.signOut")}
          </button>
        </form>
      </div>
    </main>
  );
}
