import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AccessRequestForm } from "@/components/access-request-form";
import { LocaleToggle } from "@/components/locale-toggle";
import { ThemeToggle } from "@/components/theme-toggle";
import {
  resolveAccessPortalViewState,
  type AccessRequestStatus
} from "@/lib/access-portal";
import { getAuthorizedUserState } from "@/lib/auth";
import { createTranslator } from "@/lib/i18n";
import { getServerLocale } from "@/lib/i18n/server";
import { formatBogotaTimestamp } from "@/lib/status";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { APP_NAME, RELEASE_STAGE_LABEL, WEB_VERSION_LABEL } from "@/lib/version";

export const metadata: Metadata = {
  title: "Request Access"
};

export const dynamic = "force-dynamic";

interface AccessRequestRecord {
  id: string;
  display_name: string;
  note: string;
  status: AccessRequestStatus;
  created_at: string;
  reviewed_at: string | null;
}

function extractDefaultDisplayName(user: {
  email?: string | null;
  user_metadata?: Record<string, unknown>;
}): string {
  const meta = user.user_metadata ?? {};
  const fullName =
    typeof meta.full_name === "string" && meta.full_name.trim().length > 0
      ? meta.full_name.trim()
      : typeof meta.name === "string" && meta.name.trim().length > 0
        ? meta.name.trim()
        : "";
  if (fullName) {
    return fullName.slice(0, 120);
  }
  const emailLocal = (user.email ?? "").split("@")[0]?.trim() ?? "";
  return emailLocal.slice(0, 120);
}

export default async function RequestAccessPage() {
  const [auth, locale] = await Promise.all([getAuthorizedUserState(), getServerLocale()]);
  const t = createTranslator(locale);

  if (auth.status === "unauthenticated") {
    redirect("/login");
  }

  if (auth.status === "authorized") {
    redirect("/");
  }

  const supabase = await createSupabaseServerClient();
  const { data: existingRequest } =
    auth.reason === "not_authorized"
      ? await supabase
          .from("access_requests")
          .select("id, display_name, note, status, created_at, reviewed_at")
          .eq("user_id", auth.user.id)
          .maybeSingle<AccessRequestRecord>()
      : { data: null };

  const viewState = resolveAccessPortalViewState({
    authReason: auth.reason,
    requestStatus: existingRequest?.status ?? null
  });

  const email = auth.user.email ?? t("unauthorized.unknownAccount");
  const defaultDisplayName = extractDefaultDisplayName(auth.user);

  const badgeTone =
    viewState === "pending"
      ? { dot: "bg-amber-signal", text: "text-amber-ink", border: "border-amber-border" }
      : viewState === "rejected" || viewState === "suspended"
        ? { dot: "bg-crimson", text: "text-crimson-ink", border: "border-crimson-border" }
        : { dot: "bg-emerald-signal", text: "text-emerald-ink", border: "border-line" };

  return (
    <main className="relative flex min-h-screen flex-col items-center justify-center bg-canvas px-4 py-12">
      <div className="absolute right-4 top-4 flex items-center gap-2 sm:right-6 sm:top-6">
        <LocaleToggle />
        <ThemeToggle />
      </div>

      <div className={`w-full max-w-md rounded-xl border ${badgeTone.border} bg-surface p-6 sm:p-8`}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span
              aria-hidden="true"
              className={`inline-block h-2.5 w-2.5 rounded-full ${badgeTone.dot}`}
            />
            <p className={`font-mono text-xs uppercase tracking-[0.18em] ${badgeTone.text}`}>
              {viewState === "pending"
                ? t("accessRequest.pendingBadge")
                : viewState === "rejected"
                  ? t("accessRequest.rejectedBadge")
                  : viewState === "suspended"
                    ? t("accessRequest.suspendedBadge")
                    : t("accessRequest.badge")}
            </p>
          </div>
          <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
            {APP_NAME}
          </span>
        </div>

        <h1 className="mt-3 text-xl font-semibold tracking-tight text-ink-strong">
          {viewState === "pending"
            ? t("accessRequest.pendingTitle")
            : viewState === "rejected"
              ? t("accessRequest.rejectedTitle")
              : viewState === "suspended"
                ? t("accessRequest.suspendedTitle")
                : t("accessRequest.title")}
        </h1>

        <p className="mt-2.5 text-sm leading-relaxed text-muted">
          {viewState === "pending"
            ? t("accessRequest.pendingBody")
            : viewState === "rejected"
              ? t("accessRequest.rejectedBody")
              : viewState === "suspended"
                ? t("accessRequest.suspendedBody")
                : t("accessRequest.description")}
        </p>

        <div className="mt-5 rounded-lg border border-line bg-subtle px-4 py-3">
          <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
            {t("accessRequest.signedInAccount")}
          </p>
          <p className="mt-1 break-all font-mono text-xs text-ink">{email}</p>
        </div>

        {viewState === "rpc_error" ? (
          <p
            role="alert"
            className="mt-4 rounded-lg border border-amber-border bg-amber-bg px-3.5 py-2.5 text-xs leading-relaxed text-amber-ink"
          >
            {t("accessRequest.rpcError")}
          </p>
        ) : null}

        {viewState === "form" ? (
          <AccessRequestForm defaultDisplayName={defaultDisplayName} />
        ) : null}

        {viewState === "pending" && existingRequest ? (
          <div className="mt-5 space-y-3 rounded-lg border border-amber-border bg-amber-bg/40 p-4 text-xs">
            <div className="flex items-center justify-between gap-2 font-mono text-[11px] tabular-nums text-muted">
              <span>{t("accessRequest.submittedAt")}</span>
              <span className="text-ink">
                {formatBogotaTimestamp(existingRequest.created_at)}
              </span>
            </div>
            {existingRequest.note ? (
              <div className="border-t border-line-subtle pt-2.5">
                <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
                  {t("accessRequest.yourNote")}
                </p>
                <p className="mt-1 text-ink">{existingRequest.note}</p>
              </div>
            ) : null}
            <div className="pt-1">
              <Link
                href="/"
                className="inline-flex w-full items-center justify-center rounded-md border border-line bg-surface px-3 py-2 font-mono text-xs text-ink transition hover:border-line-strong hover:bg-elevated"
              >
                {t("accessRequest.checkAgain")}
              </Link>
            </div>
          </div>
        ) : null}

        <form action="/auth/signout" method="post" className="mt-5">
          <button
            type="submit"
            className="w-full rounded-lg border border-line bg-surface px-4 py-2 text-xs font-medium text-muted transition hover:border-line-strong hover:bg-elevated hover:text-ink-strong"
          >
            {t("accessRequest.signOut")}
          </button>
        </form>

        <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4 font-mono text-[11px] tabular-nums text-faint">
          <div className="flex items-center gap-1.5">
            <span>{WEB_VERSION_LABEL}</span>
            {RELEASE_STAGE_LABEL ? (
              <span className="rounded border border-amber-border bg-amber-bg px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-amber-ink">
                {RELEASE_STAGE_LABEL}
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-3">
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
