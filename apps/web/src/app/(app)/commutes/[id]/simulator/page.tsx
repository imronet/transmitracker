import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { formatLocalClock, resolveServiceDay, toBogotaDateParts } from "@transmitracker/core";
import { z } from "zod";
import { PlanSimulator, type SimulatorCommuteOption } from "@/components/plan-simulator";
import { requireAuthorizedUser } from "@/lib/auth";
import { secondsToClock, zSkewToPreset } from "@/lib/commutes";
import {
  createTranslator,
  formatActiveDaysSummaryLocalized,
  type TranslationKey
} from "@/lib/i18n";
import { getServerLocale } from "@/lib/i18n/server";
import {
  mapOverrideRecordsToCore,
  type HolidayOverrideRecord
} from "@/lib/holidays";
import {
  buildCalibrationLookupRecord,
  buildProfileLookupRecord,
  buildSchedulerLegsFromRecords,
  parseSimulatorQueryParams,
  resolveSimulatorBaselineContext,
  type CommutePlanCommuteRecord,
  type CommutePlanLegRecord,
  type LegCalibrationStateRecord,
  type PlanTrackedRouteRecord,
  type PlanTrackedStopRecord,
  type RouteLegProfileRecord
} from "@/lib/plans";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const metadata: Metadata = {
  title: "What-If Simulator"
};

export const dynamic = "force-dynamic";

const UuidParamSchema = z.string().uuid();

export default async function CommuteSimulatorPage({
  params,
  searchParams
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<{
    mode?: string | string[];
    now?: string | string[];
  }>;
}) {
  await requireAuthorizedUser();
  const locale = await getServerLocale();
  const t = createTranslator(locale);

  const { id } = await params;
  const parsedId = UuidParamSchema.safeParse(id);
  if (!parsedId.success) {
    notFound();
  }

  const resolvedSearchParams = searchParams ? await searchParams : undefined;
  const simQuery = parseSimulatorQueryParams(resolvedSearchParams);

  const now = new Date();
  const bogotaNow = toBogotaDateParts(now);
  const supabase = await createSupabaseServerClient();

  const [commuteRes, allCommutesRes, legsRes, overridesRes] = await Promise.all([
    supabase
      .from("commutes")
      .select(
        "id, name, schedule_mode, target_arrival_sec, target_departure_sec, active_days_mask, safety_margin_min, z_skew, enabled"
      )
      .eq("id", parsedId.data)
      .maybeSingle<CommutePlanCommuteRecord>(),
    supabase
      .from("commutes")
      .select("id, name, enabled")
      .order("enabled", { ascending: false })
      .order("target_arrival_sec", { ascending: true })
      .order("name", { ascending: true }),
    supabase
      .from("commute_legs")
      .select(
        "id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes, cv_h_prior, initial_bias_min, ciclovia_surcharge_min"
      )
      .eq("commute_id", parsedId.data)
      .order("seq", { ascending: true }),
    supabase
      .from("holiday_overrides")
      .select("holiday_date, is_holiday, reason, ciclovia_override")
      .order("holiday_date", { ascending: true })
  ]);

  if (!commuteRes.data) {
    notFound();
  }

  const commute = commuteRes.data;
  const commuteOptions = (allCommutesRes.data ?? []) as SimulatorCommuteOption[];
  const legRows = (legsRes.data ?? []) as CommutePlanLegRecord[];
  const overrideRecords = (overridesRes.data ?? []) as HolidayOverrideRecord[];
  const coreOverrides = mapOverrideRecordsToCore(overrideRecords);
  const todayServiceDay = resolveServiceDay(bogotaNow.isoDate, coreOverrides);
  const baselineContext = resolveSimulatorBaselineContext({
    todayIsoDate: bogotaNow.isoDate,
    activeDaysMask: commute.active_days_mask,
    holidayOverrides: coreOverrides
  });
  const isForwardCommute =
    commute.schedule_mode === "forward" && typeof commute.target_departure_sec === "number";
  const hasExplicitModeQuery = resolvedSearchParams?.mode !== undefined;
  const effectiveInitialMode = hasExplicitModeQuery
    ? simQuery.mode
    : isForwardCommute
      ? "forward"
      : simQuery.mode;
  const defaultDepartureClock =
    !simQuery.leaveNow && isForwardCommute
      ? secondsToClock(commute.target_departure_sec!)
      : formatLocalClock(bogotaNow.secondsOfDay);

  const routeIdList = Array.from(
    new Set(
      legRows
        .map((leg) => leg.route_id)
        .filter((routeId): routeId is string => typeof routeId === "string" && routeId.length > 0)
    )
  );
  const stopIdList = Array.from(
    new Set(
      legRows.flatMap((leg) => [leg.origin_stop_id, leg.dest_stop_id]).filter(
        (stopId): stopId is string => typeof stopId === "string" && stopId.length > 0
      )
    )
  );
  const transitLegIds = legRows
    .filter((leg) => leg.leg_type === "transit")
    .map((leg) => leg.id);

  const [routesRes, stopsRes, profilesRes, calibrationsRes] = await Promise.all([
    routeIdList.length > 0
      ? supabase
          .from("tracked_routes")
          .select("route_id, short_name, system")
          .in("route_id", routeIdList)
      : Promise.resolve({ data: [] as PlanTrackedRouteRecord[] }),
    stopIdList.length > 0
      ? supabase
          .from("tracked_stops")
          .select("stop_id, code, name")
          .in("stop_id", stopIdList)
      : Promise.resolve({ data: [] as PlanTrackedStopRecord[] }),
    routeIdList.length > 0
      ? supabase
          .from("route_leg_profiles")
          .select(
            "route_id, origin_stop_id, dest_stop_id, day_group, hour_bucket, sched_headway_min, sched_runtime_min, first_dep_sec, last_dep_sec, operates"
          )
          .in("route_id", routeIdList)
      : Promise.resolve({ data: [] as RouteLegProfileRecord[] }),
    transitLegIds.length > 0
      ? supabase
          .from("leg_calibration_state")
          .select(
            "leg_id, day_group, hour_bucket, n_valid, ewma_bias_min, robust_sigma_min, rolling_p85_min, updated_at"
          )
          .in("leg_id", transitLegIds)
      : Promise.resolve({ data: [] as LegCalibrationStateRecord[] })
  ]);

  const routesById: Record<string, PlanTrackedRouteRecord> = {};
  for (const route of (routesRes.data ?? []) as PlanTrackedRouteRecord[]) {
    routesById[route.route_id] = route;
  }

  const stopsById: Record<string, PlanTrackedStopRecord> = {};
  const stopNamesById: Record<string, string> = {};
  for (const stop of (stopsRes.data ?? []) as PlanTrackedStopRecord[]) {
    stopsById[stop.stop_id] = stop;
    stopNamesById[stop.stop_id] = stop.name;
  }

  const schedulerLegsResult = buildSchedulerLegsFromRecords(legRows, routesById, stopsById);
  const profileLookup = buildProfileLookupRecord(
    (profilesRes.data ?? []) as RouteLegProfileRecord[]
  );
  const calibrationLookup = buildCalibrationLookupRecord(
    (calibrationsRes.data ?? []) as LegCalibrationStateRecord[]
  );

  const reliabilityPreset = zSkewToPreset(Number(commute.z_skew));
  const reliabilityLabel = t(`reliability.${reliabilityPreset}.label` as TranslationKey);

  return (
    <div className="space-y-6">
      {/* Header Strip */}
      <div className="flex flex-col gap-3 border-b border-line pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] uppercase tracking-[0.16em] text-faint">
            <Link href="/" className="transition hover:text-ink">
              {t("common.backToOverview")}
            </Link>
            <span>/</span>
            <Link href="/commutes" className="transition hover:text-ink">
              {t("nav.commutes")}
            </Link>
          </div>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-ink-strong">
            {t("sim.title", { name: commute.name })}
          </h1>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted">
            {isForwardCommute
              ? t("sim.baselineMetaForward", {
                  time: secondsToClock(commute.target_departure_sec!),
                  days: formatActiveDaysSummaryLocalized(commute.active_days_mask, locale),
                  margin: commute.safety_margin_min,
                  reliability: reliabilityLabel
                })
              : t("sim.baselineMeta", {
                  time: secondsToClock(commute.target_arrival_sec),
                  days: formatActiveDaysSummaryLocalized(commute.active_days_mask, locale),
                  margin: commute.safety_margin_min,
                  reliability: reliabilityLabel
                })}
          </p>
        </div>

        <Link
          href={`/commutes/${commute.id}/edit`}
          className="inline-flex shrink-0 items-center justify-center rounded-lg border border-line bg-surface px-3.5 py-2 font-mono text-xs text-ink transition hover:border-line-strong hover:bg-elevated"
        >
          {t("sim.editRule")}
        </Link>
      </div>

      {schedulerLegsResult.ok ? (
        <PlanSimulator
          commuteId={commute.id}
          commuteName={commute.name}
          commuteOptions={commuteOptions}
          initialMode={effectiveInitialMode}
          initialLeaveNow={simQuery.leaveNow}
          todayIsoDate={bogotaNow.isoDate}
          todayDayGroup={todayServiceDay.dayGroup}
          todayCicloviaActive={todayServiceDay.defaultCicloviaActive}
          legs={schedulerLegsResult.legs}
          profileLookup={profileLookup}
          calibrationLookup={calibrationLookup}
          stopNamesById={stopNamesById}
          savedHolidayOverrides={coreOverrides}
          defaultServiceDate={baselineContext.serviceDate}
          defaultDepartureClock={defaultDepartureClock}
          activeDaysMask={commute.active_days_mask}
          usedBaselineFallbackDay={baselineContext.usedFallbackScheduledDay}
          baselineTargetArrivalSec={commute.target_arrival_sec}
          baselineDayGroup={baselineContext.dayGroup}
          baselineCicloviaActive={baselineContext.cicloviaActive}
          baselineSafetyMarginMin={commute.safety_margin_min}
          baselineZSkew={Number(commute.z_skew)}
        />
      ) : (
        <section className="rounded-xl border border-amber-border bg-amber-bg p-5 text-sm text-amber-ink">
          <p className="font-mono text-xs uppercase tracking-wider text-amber-ink">
            {t("sim.cannotRun")}
          </p>
          <p className="mt-2 leading-relaxed">{schedulerLegsResult.reason}</p>
          <div className="mt-4">
            <Link
              href={`/commutes/${commute.id}/edit`}
              className="inline-flex rounded-md border border-amber-border bg-amber-bg px-3 py-1.5 font-mono text-xs text-amber-ink transition hover:bg-amber-bg"
            >
              {t("sim.fixLegs")}
            </Link>
          </div>
        </section>
      )}
    </div>
  );
}
