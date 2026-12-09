import type { Metadata } from "next";
import Link from "next/link";
import {
  computeBackwardSchedule,
  formatLocalClock,
  resolveServiceDay,
  toBogotaDateParts,
  type ScheduleResult
} from "@transmitracker/core";
import {
  DeparturePlanCard,
  type DeparturePlanCardProps
} from "@/components/departure-plan-card";
import { TelegramPairingPanel } from "@/components/telegram-pairing-panel";
import { requireAuthorizedUser } from "@/lib/auth";
import { secondsToClock } from "@/lib/commutes";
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
  type TranslationKey,
  type Translator
} from "@/lib/i18n";
import { getServerLocale } from "@/lib/i18n/server";
import {
  buildCalibrationLookupRecord,
  buildProfileLookupRecord,
  buildSchedulerLegsFromRecords,
  isCommuteActiveOnDay,
  parsePersistedScheduleResult,
  type CommutePlanCommuteRecord,
  type CommutePlanLegRecord,
  type LegCalibrationStateRecord,
  type PlanTrackedRouteRecord,
  type PlanTrackedStopRecord,
  type RouteLegProfileRecord
} from "@/lib/plans";
import {
  classifyWorkerHeartbeat,
  EXPECTED_WORKERS,
  formatBogotaTimestamp,
  formatChannelDestination,
  formatShortSha256,
  type WorkerHealthStatus
} from "@/lib/status";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const metadata: Metadata = {
  title: "Overview"
};

export const dynamic = "force-dynamic";

interface GtfsSnapshotRecord {
  id: string;
  version_date: string;
  source_url: string;
  sha256: string;
  loaded_at: string;
  is_active: boolean;
}

interface WorkerHeartbeatRecord {
  worker_name: string;
  last_seen_at: string;
  gtfs_rt_live: boolean;
  gtfs_version: string | null;
}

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
  type: string;
  destination_json: unknown;
  verified: boolean;
  active: boolean;
  pairing_expires_at: string | null;
  last_error: string | null;
  updated_at: string;
}

function workerBadgeClasses(status: WorkerHealthStatus): string {
  switch (status) {
    case "healthy":
      return "border-emerald-border bg-emerald-bg text-emerald-ink";
    case "stale":
      return "border-amber-border bg-amber-bg text-amber-ink";
    case "missing":
      return "border-crimson-border bg-crimson-bg text-crimson-ink";
  }
}

function workerDotClasses(status: WorkerHealthStatus): string {
  switch (status) {
    case "healthy":
      return "bg-emerald-signal";
    case "stale":
      return "bg-amber-signal";
    case "missing":
      return "bg-crimson";
  }
}

function workerStatusLabel(status: WorkerHealthStatus, t: Translator): string {
  switch (status) {
    case "healthy":
      return t("overview.workerStatusLive");
    case "stale":
      return t("overview.workerStatusStale");
    case "missing":
      return t("overview.workerStatusOffline");
  }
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
  const { isOwner } = await requireAuthorizedUser();
  const locale = await getServerLocale();
  const t = createTranslator(locale);

  const now = new Date();
  const bogotaNow = toBogotaDateParts(now);
  const supabase = await createSupabaseServerClient();

  const [
    snapshotRes,
    routesCountRes,
    stopsCountRes,
    patternsCountRes,
    heartbeatsRes,
    commutesRes,
    legsRes,
    plansRes,
    channelsRes,
    overridesRes
  ] = await Promise.all([
    supabase
      .from("gtfs_snapshots")
      .select("id, version_date, source_url, sha256, loaded_at, is_active")
      .eq("is_active", true)
      .order("loaded_at", { ascending: false })
      .limit(1)
      .maybeSingle<GtfsSnapshotRecord>(),
    supabase.from("tracked_routes").select("*", { count: "exact", head: true }),
    supabase.from("tracked_stops").select("*", { count: "exact", head: true }),
    supabase.from("tracked_route_patterns").select("*", { count: "exact", head: true }),
    isOwner
      ? supabase
          .from("worker_heartbeats")
          .select("worker_name, last_seen_at, gtfs_rt_live, gtfs_version")
          .order("worker_name", { ascending: true })
      : Promise.resolve({ data: [] as WorkerHeartbeatRecord[] }),
    supabase
      .from("commutes")
      .select(
        "id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled"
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
      .select(
        "id, type, destination_json, verified, active, pairing_expires_at, last_error, updated_at"
      )
      .order("updated_at", { ascending: false }),
    supabase
      .from("holiday_overrides")
      .select("holiday_date, is_holiday, reason, ciclovia_override")
      .eq("holiday_date", bogotaNow.isoDate)
  ]);

  const snapshot = snapshotRes.data ?? null;
  const routesCount = routesCountRes.count ?? 0;
  const stopsCount = stopsCountRes.count ?? 0;
  const patternsCount = patternsCountRes.count ?? 0;

  const heartbeatRows = (heartbeatsRes.data ?? []) as WorkerHeartbeatRecord[];
  const heartbeatByName = new Map(heartbeatRows.map((row) => [row.worker_name, row]));

  const workerRows = EXPECTED_WORKERS.map((spec) => {
    const row = heartbeatByName.get(spec.workerName);
    const classification = classifyWorkerHeartbeat(spec.workerName, row?.last_seen_at, now);
    return {
      spec,
      row: row ?? null,
      classification
    };
  });

  const healthyWorkersCount = workerRows.filter(
    (w) => w.classification.status === "healthy"
  ).length;

  const commutes = (commutesRes.data ?? []) as CommutePlanCommuteRecord[];
  const enabledCommutes = commutes.filter((c) => c.enabled);
  const allLegs = (legsRes.data ?? []) as CommutePlanLegRecord[];

  const plansToday = (plansRes.data ?? []) as CommutePlanTodayRecord[];
  const planByCommuteId = new Map(plansToday.map((plan) => [plan.commute_id, plan]));

  const holidayOverrides = mapOverrideRecordsToCore(
    (overridesRes.data ?? []) as HolidayOverrideRecord[]
  );
  const serviceDay = resolveServiceDay(bogotaNow.isoDate, holidayOverrides);

  // Load referenced routes, stops, today's day_group profiles, and leg calibration states
  // for enabled commutes so we can render full stop names and compute live preview fallbacks.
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
          .eq("day_group", serviceDay.dayGroup)
          .in("route_id", routeIdList)
      : Promise.resolve({ data: [] as RouteLegProfileRecord[] }),
    transitLegIds.length > 0
      ? supabase
          .from("leg_calibration_state")
          .select(
            "leg_id, day_group, hour_bucket, n_valid, ewma_bias_min, robust_sigma_min, rolling_p85_min, updated_at"
          )
          .eq("day_group", serviceDay.dayGroup)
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

  // Assemble Today's Departure Plan cards for every enabled commute
  const todayPlanCards: DeparturePlanCardProps[] = enabledCommutes.map((commute, idx) => {
    const activeToday = isCommuteActiveOnDay(commute.active_days_mask, serviceDay.dayOfWeek);
    const targetArrivalClock = secondsToClock(commute.target_arrival_sec);
    const activeDaysSummary = formatActiveDaysSummaryLocalized(commute.active_days_mask, locale);

    if (!activeToday) {
      return {
        commuteId: commute.id,
        commuteName: commute.name,
        targetArrivalClock,
        activeDaysSummary,
        source: "not_scheduled",
        persistedMode: null,
        updatedAtLabel: null,
        schedule: null,
        stopNamesById,
        defaultExpanded: false
      };
    }

    const persistedPlan = planByCommuteId.get(commute.id);
    if (persistedPlan) {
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
          targetArrivalClock,
          activeDaysSummary,
          source: "worker_plan",
          persistedMode: persistedPlan.mode,
          updatedAtLabel: formatBogotaTimestamp(persistedPlan.updated_at),
          schedule: parsedBreakdown,
          stopNamesById,
          liveTelemetry,
          defaultExpanded: idx === 0
        };
      }
    }

    // Fallback: compute live deterministic preview when worker has not written today's plan yet
    const commuteLegs = legsByCommuteId.get(commute.id) ?? [];
    const mapped = buildSchedulerLegsFromRecords(commuteLegs, routesById, stopsById);
    if (!mapped.ok) {
      return {
        commuteId: commute.id,
        commuteName: commute.name,
        targetArrivalClock,
        activeDaysSummary,
        source: "incomplete",
        persistedMode: null,
        updatedAtLabel: null,
        schedule: null,
        stopNamesById,
        errorMessage: mapped.reason,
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
        targetArrivalClock,
        activeDaysSummary,
        source: "incomplete",
        persistedMode: null,
        updatedAtLabel: null,
        schedule: null,
        stopNamesById,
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
      targetArrivalClock,
      activeDaysSummary,
      source: "live_preview",
      persistedMode: null,
      updatedAtLabel: null,
      schedule: previewSchedule,
      stopNamesById,
      liveTelemetry,
      defaultExpanded: idx === 0
    };
  });

  const calibratedPlansCount = todayPlanCards.filter(
    (card) =>
      card.source !== "not_scheduled" &&
      (card.persistedMode === "calibrated_schedule" ||
        card.persistedMode === "live_adjusted" ||
        card.schedule?.mode === "calibrated_schedule")
  ).length;
  const theoreticalPlansCount = todayPlanCards.filter(
    (card) =>
      card.source !== "not_scheduled" &&
      card.persistedMode !== "calibrated_schedule" &&
      card.persistedMode !== "live_adjusted" &&
      (card.persistedMode === "theoretical_schedule" ||
        card.schedule?.mode === "theoretical_schedule")
  ).length;
  const inactivePlansCount = todayPlanCards.filter(
    (card) =>
      card.source !== "not_scheduled" &&
      (card.persistedMode === "inactive_service" || card.schedule?.mode === "inactive_service")
  ).length;

  const channels = (channelsRes.data ?? []) as NotificationChannelRecord[];
  const verifiedTelegramCount = channels.filter(
    (ch) => ch.type === "telegram" && ch.verified && ch.active
  ).length;

  return (
    <div className="space-y-6">
      {/* Header Strip */}
      <div className="flex flex-col gap-3 border-b border-line pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-faint">
            {t("overview.eyebrow")}
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink-strong">
            {t("overview.title")}
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-2 font-mono text-xs tabular-nums">
          <span className="rounded-md border border-line bg-surface px-2.5 py-1 text-ink">
            {bogotaNow.isoDate} {formatLocalClock(bogotaNow.secondsOfDay)} COT
          </span>
          <span className="rounded-md border border-line bg-surface px-2.5 py-1 text-muted">
            {dayGroupLabel(serviceDay.dayGroup, t)}
          </span>
          {serviceDay.defaultCicloviaActive ? (
            <span className="rounded-md border border-amber-border bg-amber-bg px-2.5 py-1 text-amber-ink">
              {t("overview.cicloviaBadge")}
            </span>
          ) : null}
        </div>
      </div>

      {/* Today's Departure Plans Section */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold tracking-tight text-ink-strong">
              {t("overview.todayPlansTitle")}
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              {t("overview.todayPlansSubtitle", {
                date: bogotaNow.isoDate,
                holidayPrefix: serviceDay.holidayName ? `${serviceDay.holidayName} / ` : "",
                source: serviceDay.source
              })}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/commutes/new"
              className="rounded-md border border-line bg-surface px-2.5 py-1.5 font-mono text-[11px] text-ink transition hover:border-line-strong hover:bg-elevated"
            >
              {t("common.newCommute")}
            </Link>
            <Link
              href="/holidays"
              className="rounded-md border border-line bg-surface px-2.5 py-1.5 font-mono text-[11px] text-muted transition hover:border-line-strong hover:text-ink-strong"
            >
              {t("overview.holidayOverridesLink")}
            </Link>
          </div>
        </div>

        {todayPlanCards.length === 0 ? (
          <div className="rounded-xl border border-line bg-surface p-5">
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
          <div className="space-y-3">
            {todayPlanCards.map((card) => (
              <DeparturePlanCard key={card.commuteId} {...card} />
            ))}
          </div>
        )}
      </section>

      {/* Primary Grid: GTFS Snapshot + Commutes Summary */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Active GTFS Snapshot Card */}
        <section className="rounded-xl border border-line bg-surface p-5">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
              {t("overview.gtfsTitle")}
            </h2>
            {snapshot ? (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-emerald-border bg-emerald-bg px-2 py-0.5 font-mono text-[11px] text-emerald-ink">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-signal" aria-hidden="true" />
                {t("overview.gtfsActive")}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-border bg-amber-bg px-2 py-0.5 font-mono text-[11px] text-amber-ink">
                <span className="h-1.5 w-1.5 rounded-full bg-amber-signal" aria-hidden="true" />
                {t("overview.gtfsNotSynced")}
              </span>
            )}
          </div>

          {snapshot ? (
            <dl className="mt-4 grid grid-cols-2 gap-3 text-xs">
              <div className="rounded-lg border border-line bg-subtle px-3 py-2.5">
                <dt className="font-mono text-[10px] uppercase tracking-wider text-faint">
                  {t("overview.gtfsVersionDate")}
                </dt>
                <dd className="mt-1 font-mono text-sm font-medium tabular-nums text-ink-strong">
                  {snapshot.version_date}
                </dd>
              </div>
              <div className="rounded-lg border border-line bg-subtle px-3 py-2.5">
                <dt className="font-mono text-[10px] uppercase tracking-wider text-faint">
                  {t("overview.gtfsShaPrefix")}
                </dt>
                <dd className="mt-1 font-mono text-sm font-medium tabular-nums text-ink">
                  {formatShortSha256(snapshot.sha256)}
                </dd>
              </div>
              <div className="col-span-2 rounded-lg border border-line bg-subtle px-3 py-2.5">
                <dt className="font-mono text-[10px] uppercase tracking-wider text-faint">
                  {t("overview.gtfsLoadedAt")}
                </dt>
                <dd className="mt-1 font-mono text-xs tabular-nums text-ink">
                  {formatBogotaTimestamp(snapshot.loaded_at)}
                </dd>
              </div>
            </dl>
          ) : (
            <p className="mt-4 rounded-lg border border-line bg-subtle px-3.5 py-3 text-xs leading-relaxed text-muted">
              {t("overview.gtfsEmpty")}
            </p>
          )}

          <div className="mt-4 grid grid-cols-3 gap-2.5">
            <div className="rounded-lg border border-line bg-elevated px-3 py-2.5">
              <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
                {t("overview.gtfsRoutes")}
              </p>
              <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-ink-strong">
                {routesCount}
              </p>
            </div>
            <div className="rounded-lg border border-line bg-elevated px-3 py-2.5">
              <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
                {t("overview.gtfsStops")}
              </p>
              <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-ink-strong">
                {stopsCount}
              </p>
            </div>
            <div className="rounded-lg border border-line bg-elevated px-3 py-2.5">
              <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
                {t("overview.gtfsPatterns")}
              </p>
              <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-ink-strong">
                {patternsCount}
              </p>
            </div>
          </div>
        </section>

        {/* Active Commutes & Today's Plans Summary Card */}
        <section className="flex flex-col justify-between rounded-xl border border-line bg-surface p-5">
          <div>
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
                {t("overview.telemetryTitle")}
              </h2>
              <span className="font-mono text-[11px] tabular-nums text-faint">
                {bogotaNow.isoDate}
              </span>
            </div>

            <div className="mt-4 grid grid-cols-2 gap-3">
              <div className="rounded-lg border border-line bg-subtle px-3.5 py-3">
                <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
                  {t("overview.activeCommutes")}
                </p>
                <p className="mt-1 font-mono text-2xl font-semibold tabular-nums text-ink-strong">
                  {enabledCommutes.length}
                  <span className="ml-1 text-sm font-normal text-faint">
                    / {commutes.length}
                  </span>
                </p>
              </div>
              <div className="rounded-lg border border-line bg-subtle px-3.5 py-3">
                <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
                  {t("overview.workerPlansSaved")}
                </p>
                <p className="mt-1 font-mono text-2xl font-semibold tabular-nums text-ink-strong">
                  {plansToday.length}
                </p>
              </div>
            </div>

            {commutes.length > 0 ? (
              <div className="mt-4 flex flex-wrap gap-2 font-mono text-[11px] tabular-nums">
                <span className="rounded-md border border-emerald-border bg-emerald-bg px-2.5 py-1 text-emerald-ink">
                  {t("overview.calibratedCount", { count: calibratedPlansCount })}
                </span>
                <span className="rounded-md border border-amber-border bg-amber-bg px-2.5 py-1 text-amber-ink">
                  {t("overview.theoreticalCount", { count: theoreticalPlansCount })}
                </span>
                <span className="rounded-md border border-crimson-border bg-crimson-bg px-2.5 py-1 text-crimson-ink">
                  {t("overview.inactiveCount", { count: inactivePlansCount })}
                </span>
              </div>
            ) : null}
          </div>

          <div className="mt-4 flex items-center justify-between border-t border-line pt-3 font-mono text-[11px] text-faint">
            <span>{t("overview.serviceDaySource", { source: serviceDay.source })}</span>
            <span>
              {serviceDay.isHoliday ? t("overview.holidayActive") : t("overview.regularService")}
            </span>
          </div>
        </section>
      </div>

      {/* Worker Health Card (owner-only ops telemetry) */}
      {isOwner ? (
        <section className="rounded-xl border border-line bg-surface p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
                {t("overview.workerHealthTitle")}
              </h2>
              <p className="mt-0.5 text-xs text-muted">
                {t("overview.workerHealthSubtitle")}
              </p>
            </div>
            <span className="font-mono text-xs tabular-nums text-muted">
              {t("overview.workersLive", {
                healthy: healthyWorkersCount,
                total: workerRows.length
              })}
            </span>
          </div>

          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            {workerRows.map(({ spec, row, classification }) => (
              <div
                key={spec.workerName}
                className="rounded-lg border border-line bg-subtle p-3.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-mono text-xs font-medium text-ink-strong">
                      {spec.workerName}
                    </p>
                    <p className="mt-0.5 text-[11px] text-faint">
                      {spec.label} / {spec.cadenceLabel}
                    </p>
                  </div>
                  <span
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[10px] tracking-wider ${workerBadgeClasses(classification.status)}`}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 rounded-full ${workerDotClasses(classification.status)}`}
                    />
                    {workerStatusLabel(classification.status, t)}
                  </span>
                </div>

                <div className="mt-3 flex items-center justify-between border-t border-line-subtle pt-2.5 font-mono text-[11px] tabular-nums text-muted">
                  <span>{classification.ageLabel}</span>
                  <span className="text-faint">
                    {row ? formatBogotaTimestamp(row.last_seen_at) : t("overview.noHeartbeat")}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* Notification Channels Card */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
              {t("overview.channelsTitle")}
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              {t("overview.channelsSubtitle")}
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-muted">
            {t("overview.verifiedTelegram", { count: verifiedTelegramCount })}
          </span>
        </div>

        {channels.length === 0 ? (
          <p className="mt-4 rounded-lg border border-line bg-subtle px-3.5 py-3 text-xs leading-relaxed text-muted">
            {t("overview.channelsEmpty")}
          </p>
        ) : (
          <div className="mt-4 space-y-2.5">
            {channels.map((channel) => {
              const formatted = formatChannelDestination(channel.type, channel.destination_json);
              const badgeClass =
                channel.verified && channel.active
                  ? "border-emerald-border bg-emerald-bg text-emerald-ink"
                  : !channel.active
                    ? "border-crimson-border bg-crimson-bg text-crimson-ink"
                    : "border-amber-border bg-amber-bg text-amber-ink";
              const statusKey: TranslationKey =
                channel.verified && channel.active
                  ? "overview.channelVerified"
                  : !channel.active
                    ? "overview.channelInactive"
                    : "overview.channelPending";

              return (
                <div
                  key={channel.id}
                  className="flex flex-col gap-2 rounded-lg border border-line bg-subtle px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-medium uppercase text-ink">
                        {channel.type}
                      </span>
                      <span className="text-xs text-ink-strong">{formatted.label}</span>
                      <span className="font-mono text-[11px] tabular-nums text-faint">
                        {formatted.maskedTarget}
                      </span>
                    </div>
                    {channel.last_error ? (
                      <p className="mt-1 truncate font-mono text-[11px] text-crimson-ink">
                        {t("overview.lastError", { error: channel.last_error })}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="font-mono text-[11px] tabular-nums text-faint">
                      {formatBogotaTimestamp(channel.updated_at)}
                    </span>
                    <span
                      className={`rounded-md border px-2 py-0.5 font-mono text-[10px] tracking-wider ${badgeClass}`}
                    >
                      {t(statusKey)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <TelegramPairingPanel />
      </section>
    </div>
  );
}
