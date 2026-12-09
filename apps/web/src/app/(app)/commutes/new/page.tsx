import type { Metadata } from "next";
import Link from "next/link";
import { CommuteBuilderForm } from "@/components/commute-builder-form";
import { evaluateCommuteQuota } from "@/lib/access-portal";
import { requireAuthorizedUser } from "@/lib/auth";
import { createTranslator } from "@/lib/i18n";
import { getServerLocale } from "@/lib/i18n/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const metadata: Metadata = {
  title: "New Commute"
};

export const dynamic = "force-dynamic";

export default async function NewCommutePage() {
  const { maxCommutes } = await requireAuthorizedUser();
  const locale = await getServerLocale();
  const t = createTranslator(locale);

  const supabase = await createSupabaseServerClient();
  const { count } = await supabase
    .from("commutes")
    .select("*", { count: "exact", head: true });
  const quota = evaluateCommuteQuota(count ?? 0, maxCommutes);

  return (
    <div className="space-y-6">
      <div className="border-b border-line pb-5">
        <Link
          href="/commutes"
          className="font-mono text-[11px] uppercase tracking-[0.16em] text-faint transition hover:text-ink"
        >
          {t("common.backToCommutes")}
        </Link>
        <div className="mt-2 flex flex-wrap items-baseline gap-3">
          <h1 className="text-2xl font-semibold tracking-tight text-ink-strong">
            {t("commuteNew.title")}
          </h1>
          <span className="font-mono text-xs tabular-nums text-muted">
            {t("commutes.quotaSummary", { used: quota.used, max: quota.max })}
          </span>
        </div>
        <p className="mt-1 text-xs text-muted">
          {t("commuteNew.subtitle")}
        </p>
      </div>

      {quota.reached ? (
        <section className="rounded-xl border border-amber-border bg-surface p-6">
          <h2 className="text-base font-semibold tracking-tight text-amber-ink">
            {t("commutes.quotaReachedTitle", { used: quota.used, max: quota.max })}
          </h2>
          <p className="mt-2 max-w-xl text-sm leading-relaxed text-muted">
            {t("commutes.quotaReachedBody")}
          </p>
          <div className="mt-5">
            <Link
              href="/commutes"
              className="inline-flex items-center rounded-lg border border-line bg-subtle px-4 py-2 font-mono text-xs text-ink transition hover:border-line-strong hover:bg-elevated"
            >
              {t("common.backToCommutes")}
            </Link>
          </div>
        </section>
      ) : (
        <CommuteBuilderForm mode="create" />
      )}
    </div>
  );
}
