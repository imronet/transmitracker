import type { Metadata } from "next";
import { toBogotaDateParts } from "@transmitracker/core";
import { HolidaysManager } from "@/components/holidays-manager";
import { requireAuthorizedOwner } from "@/lib/auth";
import type { HolidayOverrideRecord } from "@/lib/holidays";
import { createTranslator } from "@/lib/i18n";
import { getServerLocale } from "@/lib/i18n/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const metadata: Metadata = {
  title: "Holidays"
};

export const dynamic = "force-dynamic";

export default async function HolidaysPage() {
  await requireAuthorizedOwner();
  const locale = await getServerLocale();
  const t = createTranslator(locale);

  const bogotaNow = toBogotaDateParts(new Date());
  const supabase = await createSupabaseServerClient();

  const { data } = await supabase
    .from("holiday_overrides")
    .select("holiday_date, is_holiday, reason, ciclovia_override")
    .order("holiday_date", { ascending: true });

  const initialOverrides = (data ?? []) as HolidayOverrideRecord[];

  return (
    <div className="space-y-6">
      {/* Header Strip */}
      <div className="flex flex-col gap-3 border-b border-line pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-faint">
            {t("holidays.eyebrow")}
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink-strong">
            {t("holidays.title")}
          </h1>
        </div>

        <span className="self-start rounded-md border border-line bg-surface px-2.5 py-1 font-mono text-xs tabular-nums text-ink sm:self-auto">
          {t("holidays.bogotaToday", { date: bogotaNow.isoDate })}
        </span>
      </div>

      <HolidaysManager
        initialOverrides={initialOverrides}
        todayIsoDate={bogotaNow.isoDate}
        defaultYear={bogotaNow.year}
      />
    </div>
  );
}
