import type { Metadata } from "next";
import { toBogotaDateParts } from "@transmitracker/core";
import { HolidaysManager } from "@/components/holidays-manager";
import { requireAuthorizedOwner } from "@/lib/auth";
import type { HolidayOverrideRecord } from "@/lib/holidays";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const metadata: Metadata = {
  title: "Holidays"
};

export const dynamic = "force-dynamic";

export default async function HolidaysPage() {
  await requireAuthorizedOwner();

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
      <div className="flex flex-col gap-3 border-b border-[#262626] pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-[#71717A]">
            Colombia Service Calendar / Ley Emiliani + Law 2578/2026
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-[#F5F5F5]">
            Holidays &amp; Ciclovia Overrides
          </h1>
        </div>

        <span className="self-start rounded-md border border-[#262626] bg-[#111111] px-2.5 py-1 font-mono text-xs tabular-nums text-[#EDE9DD] sm:self-auto">
          Bogota Today: {bogotaNow.isoDate}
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
