import type { Metadata } from "next";
import Link from "next/link";
import {
  computeBackwardSchedule,
  computeForwardEta,
  formatLocalClock,
  resolveServiceDay,
  toBogotaDateParts,
  type ForwardEtaResult,
  type ScheduleResult
} from "@transmitracker/core";
import type { CommuteLegStripItem } from "@/components/commute-leg-strip";
import {
  DeparturePlanCard,
  type DeparturePlanCardProps
} from "@/components/departure-plan-card";
import { requireAuthorizedUser } from "@/lib/auth";
import { resolveCommuteAnchorSec, secondsToClock } from "@/lib/commutes";
import {
  deriveCommuteLiveTelemetry,
  type GtfsRtLegTelemetryRecord
} from "@/lib/gtfsrt";
import {
  mapOverrideRecordsToCore,
  type HolidayOverrideRecord
} from "@/lib/holidays";
import {
  createTranslator,
  formatActiveDaysSummaryLocalized,
  type Translator
} from "@/lib/i18n";
import { getServerLocale } from "@/lib/i18n/server";
import {
  buildCalibrationLookupRecord,
  buildProfileLookupRecord,
  buildSchedulerLegsFromRecords,
  isCommuteActiveOnDay,
  parsePersistedForwardEtaResult,
  parsePersistedScheduleResult,
  type CommutePlanCommuteRecord,
  type CommutePlanLegRecord,
  type LegCalibrationStateRecord,
  type PlanTrackedRouteRecord,
  type PlanTrackedStopRecord,
  type RouteLegProfileRecord
} from "@/lib/plans";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const metadata: Metadata = {
  title: "Overview"
};

export const dynamic = "force-dynamic";

interface CommutePlanTodayRecord {
  id: string;
  commute_id: string;
  mode: string;
  computed_leave_at: string;
  service_date: string;
  breakdown_json: unknown;
  updated_at: string;
}

interface NotificationChannelRecord {
  id: string;
}

function dayGroupLabel(dayGroup: string, t: Translator): string {
  switch (dayGroup) {
    case "weekday":
      return t("dayGroup.upper.weekday");
    case "saturday":
      return t("dayGroup.upper.saturday");
    case "sunday_holiday":
      return t("dayGroup.upper.sunday_holiday");
    default:
      return dayGroup.toUpperCase();
  }
}

export default async function OverviewPage() {
  await requireAuthorizedUser();
  const locale = await getServerLocale();
  const t = createTranslator(locale);

  const now = new Date();
  const bogotaNow = toBogotaDateParts(now);
  const bogotaTomorrow = toBogotaDateParts(new Date(now.getTime() + 86_400_000));
  const supabase = await createSupabaseServerClient();

  const [commutesRes, legsRes, plansRes, channelsRes, overridesRes] = await Promise.all([
    supabase
      .from("commutes")
      .select(
        "id, name, schedule_mode, target_arrival_sec, target_departure_sec, active_days_mask, safety_margin_min, z_skew, enabled"
      )
      .order("enabled", { ascending: false })
      .order("target_arrival_sec", { ascending: true })
      .order("name", { ascending: true }),
    supabase
      .from("commute_legs")
      .select(
        "id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes, cv_h_prior, initial_bias_min, ciclovia_surcharge_min"
      )
      .order("commute_id", { ascending: true })
      .order("seq", { ascending: true }),
    supabase
      .from("commute_plans_today")
      .select("id, commute_id, mode, computed_leave_at, service_date, breakdown_json, updated_at")
      .eq("service_date", bogotaNow.isoDate),
    supabase
      .from("notification_channels")
      .select("id")
      .eq("type", "telegram")
      .eq("verified", true)
      .eq("active", true)
      .order("updated_at", { ascending: false })
      .limit(1),
    supabase
      .from("holiday_overrides")
      .select("holiday_date, is_holiday, reason, ciclovia_override")
      .in("holiday_date", [bogotaNow.isoDate, bogotaTomorrow.isoDate])
  ]);

  const commutes = ((commutesRes.data ?? []) as CommutePlanCommuteRecord[]).sort((a, b) => {
    if (a.enabled !== b.enabled) {
      return a.enabled ? -1 : 1;
    }
    const anchorDiff = resolveCommuteAnchorSec(a) - resolveCommuteAnchorSec(b);
    if (anchorDiff !== 0) {
      return anchorDiff;
    }
    return a.name.localeCompare(b.name);
  });
  const enabledCommutes = commutes.filter((c) => c.enabled);
  const allLegs = (legsRes.data ?? []) as CommutePlanLegRecord[];

  const plansToday = (plansRes.data ?? []) as CommutePlanTodayRecord[];
  const planByCommuteId = new Map(plansToday.map((plan) => [plan.commute_id, plan]));

  const holidayOverrides = mapOverrideRecordsToCore(
    (overridesRes.data ?? []) as HolidayOverrideRecord[]
  );
  const serviceDay = resolveServiceDay(bogotaNow.isoDate, holidayOverrides);
  const nextServiceDay = resolveServiceDay(bogotaTomorrow.isoDate, holidayOverrides);
  const activeDayGroups = Array.from(new Set([serviceDay.dayGroup, nextServiceDay.dayGroup]));

  const enabledCommuteIds = new Set(enabledCommutes.map((c) => c.id));
  const legsByCommuteId = new Map<string, CommutePlanLegRecord[]>();
  const referencedRouteIds = new Set<string>();
  const referencedStopIds = new Set<string>();
  const transitLegIds: string[] = [];

  for (const leg of allLegs) {
    if (!enabledCommuteIds.has(leg.commute_id)) {
      continue;
    }
    const list = legsByCommuteId.get(leg.commute_id) ?? [];
    list.push(leg);
    legsByCommuteId.set(leg.commute_id, list);

    if (leg.route_id) {
      referencedRouteIds.add(leg.route_id);
    }
    if (leg.origin_stop_id) {
      referencedStopIds.add(leg.origin_stop_id);
    }
    if (leg.dest_stop_id) {
      referencedStopIds.add(leg.dest_stop_id);
    }
    if (leg.leg_type === "transit") {
      transitLegIds.push(leg.id);
    }
  }

  const routeIdList = Array.from(referencedRouteIds);
  const stopIdList = Array.from(referencedStopIds);

  const [routesRes, stopsRes, profilesRes, calibrationsRes, telemetryRes] = await Promise.all([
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
          .in("day_group", activeDayGroups)
          .in("route_id", routeIdList)
      : Promise.resolve({ data: [] as RouteLegProfileRecord[] }),
    transitLegIds.length > 0
      ? supabase
          .from("leg_calibration_state")
          .select(
            "leg_id, day_group, hour_bucket, n_valid, ewma_bias_min, robust_sigma_min, rolling_p85_min, updated_at"
          )
          .in("day_group", activeDayGroups)
          .in("leg_id", transitLegIds)
      : Promise.resolve({ data: [] as LegCalibrationStateRecord[] }),
    routeIdList.length > 0
      ? supabase
          .from("gtfsrt_leg_telemetry")
          .select(
            "route_id, direction_id, origin_stop_id, status, feed_timestamp, polled_at, active_vehicle_count, upstream_vehicle_count, nearest_upstream_stop_id, nearest_upstream_stop_name, nearest_upstream_stops_away, median_delay_sec, upstream_median_delay_sec, live_delay_adjustment_sec, active_alerts"
          )
          .in("route_id", routeIdList)
      : Promise.resolve({ data: [] as GtfsRtLegTelemetryRecord[] })
  ]);

  const liveTelemetryRows = (telemetryRes.data ?? []) as GtfsRtLegTelemetryRecord[];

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

  const profileLookup = buildProfileLookupRecord(
    (profilesRes.data ?? []) as RouteLegProfileRecord[]
  );
  const calibrationLookup = buildCalibrationLookupRecord(
    (calibrationsRes.data ?? []) as LegCalibrationStateRecord[]
  );

  // Assemble Today's Departure Plan cards cleanly (all cards collapsed at Level 1 by default)
  const todayPlanCards: DeparturePlanCardProps[] = enabledCommutes.map((commute) => {
    const activeToday = isCommuteActiveOnDay(commute.active_days_mask, serviceDay.dayOfWeek);
    const isForward =
      commute.schedule_mode === "forward" &&
      typeof commute.target_departure_sec === "number";
    const scheduleMode = isForward ? "forward" : "backward";
    const targetArrivalClock = secondsToClock(commute.target_arrival_sec);
    const targetDepartureClock = isForward ? secondsToClock(commute.target_departure_sec!) : null;
    const activeDaysSummary = formatActiveDaysSummaryLocalized(commute.active_days_mask, locale);
    const commuteLegs = legsByCommuteId.get(commute.id) ?? [];
    const legStripItems: CommuteLegStripItem[] = commuteLegs.map((leg) => {
      if (leg.leg_type === "walk" || leg.leg_type === "transfer") {
        return {
          id: leg.id,
          seq: leg.seq,
          legType: leg.leg_type,
          durationMin: Number(leg.default_minutes)
        };
      }
      const route = leg.route_id ? routesById[leg.route_id] : undefined;
      const originStop = leg.origin_stop_id ? stopsById[leg.origin_stop_id] : undefined;
      const destStop = leg.dest_stop_id ? stopsById[leg.dest_stop_id] : undefined;
      return {
        id: leg.id,
        seq: leg.seq,
        legType: "transit",
        routeShortName: route?.short_name ?? leg.route_id ?? "?",
        system: route?.system ?? null,
        originName: originStop?.name ?? leg.origin_stop_id ?? "?",
        destName: destStop?.name ?? leg.dest_stop_id ?? "?"
      };
    });

    if (!activeToday) {
      return {
        commuteId: commute.id,
        commuteName: commute.name,
        scheduleMode,
        targetArrivalClock,
        targetDepartureClock,
        activeDaysSummary,
        source: "not_scheduled",
        persistedMode: null,
        schedule: null,
        forwardEta: null,
        stopNamesById,
        legStripItems,
        nowSecOfDay: bogotaNow.secondsOfDay,
        defaultExpanded: false
      };
    }

    const persistedPlan = planByCommuteId.get(commute.id);
    if (persistedPlan) {
      if (isForward) {
        const parsedForward = parsePersistedForwardEtaResult(persistedPlan.breakdown_json);
        if (parsedForward) {
          const liveTelemetry = deriveCommuteLiveTelemetry({
            schedule: parsedForward,
            isScheduledToday: true,
            now,
            nowSecOfDay: bogotaNow.secondsOfDay,
            telemetryRows: liveTelemetryRows
          });
          return {
            commuteId: commute.id,
            commuteName: commute.name,
            scheduleMode: "forward",
            targetArrivalClock,
            targetDepartureClock,
            activeDaysSummary,
            source: "worker_plan",
            persistedMode: persistedPlan.mode,
            schedule: null,
            forwardEta: parsedForward,
            stopNamesById,
            legStripItems,
            liveTelemetry,
            nowSecOfDay: bogotaNow.secondsOfDay,
            defaultExpanded: false
          };
        }
      } else {
        const parsedBreakdown = parsePersistedScheduleResult(persistedPlan.breakdown_json);
        if (parsedBreakdown) {
          const liveTelemetry = deriveCommuteLiveTelemetry({
            schedule: parsedBreakdown,
            isScheduledToday: true,
            now,
            nowSecOfDay: bogotaNow.secondsOfDay,
            telemetryRows: liveTelemetryRows
          });
          return {
            commuteId: commute.id,
            commuteName: commute.name,
            scheduleMode: "backward",
            targetArrivalClock,
            targetDepartureClock: null,
            activeDaysSummary,
            source: "worker_plan",
            persistedMode: persistedPlan.mode,
            schedule: parsedBreakdown,
            forwardEta: null,
            stopNamesById,
            legStripItems,
            liveTelemetry,
            nowSecOfDay: bogotaNow.secondsOfDay,
            defaultExpanded: false
          };
        }
      }
    }

    const mapped = buildSchedulerLegsFromRecords(commuteLegs, routesById, stopsById);
    if (!mapped.ok) {
      return {
        commuteId: commute.id,
        commuteName: commute.name,
        scheduleMode,
        targetArrivalClock,
        targetDepartureClock,
        activeDaysSummary,
        source: "incomplete",
        persistedMode: null,
        schedule: null,
        forwardEta: null,
        stopNamesById,
        legStripItems,
        nowSecOfDay: bogotaNow.secondsOfDay,
        errorMessage: mapped.reason,
        defaultExpanded: false
      };
    }

    if (isForward) {
      let previewForwardEta: ForwardEtaResult;
      try {
        previewForwardEta = computeForwardEta(
          {
            departureSec: commute.target_departure_sec!,
            serviceDate: bogotaNow.isoDate,
            holidayOverrides,
            legs: mapped.legs,
            safetyMarginMin: commute.safety_margin_min,
            zSkew: Number(commute.z_skew)
          },
          profileLookup,
          calibrationLookup
        );
      } catch {
        return {
          commuteId: commute.id,
          commuteName: commute.name,
          scheduleMode: "forward",
          targetArrivalClock,
          targetDepartureClock,
          activeDaysSummary,
          source: "incomplete",
          persistedMode: null,
          schedule: null,
          forwardEta: null,
          stopNamesById,
          legStripItems,
          nowSecOfDay: bogotaNow.secondsOfDay,
          errorMessage: t("overview.livePreviewError"),
          defaultExpanded: false
        };
      }

      const liveTelemetry = deriveCommuteLiveTelemetry({
        schedule: previewForwardEta,
        isScheduledToday: true,
        now,
        nowSecOfDay: bogotaNow.secondsOfDay,
        telemetryRows: liveTelemetryRows
      });

      return {
        commuteId: commute.id,
        commuteName: commute.name,
        scheduleMode: "forward",
        targetArrivalClock,
        targetDepartureClock,
        activeDaysSummary,
        source: "live_preview",
        persistedMode: null,
        schedule: null,
        forwardEta: previewForwardEta,
        stopNamesById,
        legStripItems,
        liveTelemetry,
        nowSecOfDay: bogotaNow.secondsOfDay,
        defaultExpanded: false
      };
    }

    let previewSchedule: ScheduleResult;
    try {
      previewSchedule = computeBackwardSchedule(
        {
          targetArrivalSec: commute.target_arrival_sec,
          serviceDate: bogotaNow.isoDate,
          holidayOverrides,
          legs: mapped.legs,
          safetyMarginMin: commute.safety_margin_min,
          zSkew: Number(commute.z_skew)
        },
        profileLookup,
        calibrationLookup
      );
    } catch {
      return {
        commuteId: commute.id,
        commuteName: commute.name,
        scheduleMode: "backward",
        targetArrivalClock,
        targetDepartureClock: null,
        activeDaysSummary,
        source: "incomplete",
        persistedMode: null,
        schedule: null,
        forwardEta: null,
        stopNamesById,
        legStripItems,
        nowSecOfDay: bogotaNow.secondsOfDay,
        errorMessage: t("overview.livePreviewError"),
        defaultExpanded: false
      };
    }

    const liveTelemetry = deriveCommuteLiveTelemetry({
      schedule: previewSchedule,
      isScheduledToday: true,
      now,
      nowSecOfDay: bogotaNow.secondsOfDay,
      telemetryRows: liveTelemetryRows
    });

    return {
      commuteId: commute.id,
      commuteName: commute.name,
      scheduleMode: "backward",
      targetArrivalClock,
      targetDepartureClock: null,
      activeDaysSummary,
      source: "live_preview",
      persistedMode: null,
      schedule: previewSchedule,
      forwardEta: null,
      stopNamesById,
      legStripItems,
      liveTelemetry,
      nowSecOfDay: bogotaNow.secondsOfDay,
      defaultExpanded: false
    };
  });

  const hasLinkedTelegram = ((channelsRes.data ?? []) as NotificationChannelRecord[]).length > 0;

  return (
    <div className="space-y-6">
      {/* Header Strip */}
      <div className="flex flex-col gap-3 border-b border-line pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-faint">
            {t("overview.consumerEyebrow")}
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink-strong">
            {t("overview.title")}
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-2 font-mono text-xs tabular-nums">
          <span className="rounded border border-line bg-surface px-2.5 py-1 text-ink">
            {bogotaNow.isoDate} {formatLocalClock(bogotaNow.secondsOfDay)} COT
          </span>
          <span className="rounded border border-line bg-surface px-2.5 py-1 text-muted">
            {dayGroupLabel(serviceDay.dayGroup, t)}
          </span>
          {serviceDay.defaultCicloviaActive ? (
            <span className="rounded border border-amber-border bg-amber-bg px-2.5 py-1 text-amber-ink">
              {t("overview.cicloviaBadge")}
            </span>
          ) : null}
        </div>
      </div>

      {/* Compact Telegram Linking CTA Banner (shown ONLY when Telegram is not linked yet) */}
      {!hasLinkedTelegram ? (
        <aside
          aria-label={t("telegram.ctaTitle")}
          className="cards-callout cards-callout--warning flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="min-w-0">
            <p className="text-xs font-semibold text-amber-ink">{t("telegram.ctaTitle")}</p>
            <p className="mt-0.5 text-xs leading-relaxed text-ink">{t("telegram.ctaBody")}</p>
          </div>
          <Link
            href="/commutes#telegram"
            className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-md border border-line-strong bg-cta-bg px-3.5 py-2 font-mono text-xs font-semibold text-cta-ink transition hover:bg-cta-hover md:min-h-0 md:py-1.5"
          >
            {t("telegram.ctaAction")}
          </Link>
        </aside>
      ) : null}

      {/* Today's Departure Plans Section */}
      <section className="space-y-3.5">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold tracking-tight text-ink-strong">
              {t("overview.todayPlansTitle")}
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              {t("overview.todayPlansSubtitle", {
                date: bogotaNow.isoDate,
                holidayPrefix: serviceDay.holidayName ? `${serviceDay.holidayName} · ` : "",
                source: dayGroupLabel(serviceDay.dayGroup, t).toLowerCase()
              })}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/commutes/new"
              className="inline-flex min-h-[44px] items-center rounded-md border border-line bg-surface px-3 py-2 font-mono text-xs text-ink transition hover:border-line-strong hover:bg-elevated md:min-h-0 md:px-2.5 md:py-1.5 md:text-[11px]"
            >
              {t("common.newCommute")}
            </Link>
            <Link
              href="/holidays"
              className="inline-flex min-h-[44px] items-center rounded-md border border-line bg-surface px-3 py-2 font-mono text-xs text-muted transition hover:border-line-strong hover:text-ink-strong md:min-h-0 md:px-2.5 md:py-1.5 md:text-[11px]"
            >
              {t("overview.holidayOverridesLink")}
            </Link>
          </div>
        </div>

        {todayPlanCards.length === 0 ? (
          <div className="cards-card p-5">
            <p className="text-xs leading-relaxed text-muted">
              {commutes.length === 0 ? (
                <>
                  {t("overview.emptyNoCommutesBefore")}{" "}
                  <Link
                    href="/commutes/new"
                    className="text-ink underline underline-offset-4 hover:text-ink-strong"
                  >
                    {t("overview.emptyNoCommutesLink")}
                  </Link>{" "}
                  {t("overview.emptyNoCommutesAfter")}
                </>
              ) : (
                <>
                  {t("overview.emptyAllPausedBefore")}{" "}
                  <Link
                    href="/commutes"
                    className="text-ink underline underline-offset-4 hover:text-ink-strong"
                  >
                    {t("overview.emptyAllPausedLink")}
                  </Link>{" "}
                  {t("overview.emptyAllPausedAfter")}
                </>
              )}
            </p>
          </div>
        ) : (
          <div className="space-y-3.5">
            {todayPlanCards.map((card) => (
              <DeparturePlanCard key={card.commuteId} {...card} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
