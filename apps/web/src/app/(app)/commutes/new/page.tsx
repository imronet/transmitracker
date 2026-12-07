import type { Metadata } from "next";
import Link from "next/link";
import { CommuteBuilderForm } from "@/components/commute-builder-form";
import { requireAuthorizedOwner } from "@/lib/auth";
import { createTranslator } from "@/lib/i18n";
import { getServerLocale } from "@/lib/i18n/server";

export const metadata: Metadata = {
  title: "New Commute"
};

export const dynamic = "force-dynamic";

export default async function NewCommutePage() {
  await requireAuthorizedOwner();
  const locale = await getServerLocale();
  const t = createTranslator(locale);

  return (
    <div className="space-y-6">
      <div className="border-b border-line pb-5">
        <Link
          href="/commutes"
          className="font-mono text-[11px] uppercase tracking-[0.16em] text-faint transition hover:text-ink"
        >
          {t("common.backToCommutes")}
        </Link>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight text-ink-strong">
          {t("commuteNew.title")}
        </h1>
        <p className="mt-1 text-xs text-muted">
          {t("commuteNew.subtitle")}
        </p>
      </div>

      <CommuteBuilderForm mode="create" />
    </div>
  );
}
