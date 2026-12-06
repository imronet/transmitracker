import {
  BOGOTA_UTC_OFFSET_MS,
  SECONDS_PER_DAY,
  buildCalibrationKey,
  buildProfileKey,
  computeBackwardSchedule,
  resolveServiceDay,
  toBogotaDateParts,
  type CommuteLegInput,
  type HolidayOverride,
  type InactiveLegReason,
  type LegCalibrationSnapshot,
  type LegProfileSnapshot,
  type LegType,
  type ScheduleResult,
  type ServiceDayInfo
} from "@transmitracker/core";
import {
  enqueueNotification,
  listHolidayOverrides,
  loadEvaluationContext,
  upsertCommutePlanToday,
  upsertWorkerHeartbeat,
  type CommuteWithLegs,
  type DbSql,
  type JsonObject,
  type PlanMode,
  type TrackedRouteInfo
} from "@transmitracker/db";
import type { WorkerLogger } from "./logger.js";

export const EVALUATOR_WORKER_NAME = "evaluator";

/**
 * Staggered departure alert stages relative to `recommendedLeaveAt`:
 * - `t30`: 30 minutes before recommended departure
 * - `t10`: 10 minutes before recommended departure
 * - `t0`: at recommended departure time
 */
export const ALERT_STAGE_OFFSETS_MIN = [
  { stage: "t30", minutesBeforeLeave: 30 },
  { stage: "t10", minutesBeforeLeave: 10 },
  { stage: "t0", minutesBeforeLeave: 0 }
] as const;

export type DepartureAlertStage = (typeof ALERT_STAGE_OFFSETS_MIN)[number]["stage"];
export type AlertStage = DepartureAlertStage | "inactive_service";

/**
 * Maximum catch-up grace window after `recommendedLeaveAt` (minutes).
 * Prevents stale departure alerts hours after departure while tolerating brief restarts.
 */
export const DEPARTURE_ALERT_GRACE_MIN = 5;

/**
 * Lead window before `targetArrivalSec` (minutes) during which an `inactive_service`
 * warning is enqueued once per commute/serviceDate/channel.
 */
export const INACTIVE_SERVICE_WARNING_LEAD_MIN = 90;

export interface AlertBreakdownLegSummary {
  seq: number;
  legType: LegType;
  operates: boolean;
  routeId: string | null;
  routeShortName: string | null;
  originStopId: string | null;
  destStopId: string | null;
  travelMeanMin: number;
  waitMeanMin: number;
  totalLegMeanMin: number;
  waitRegime: string;
}

export interface AlertTransitLegDescriptor {
  legId: string;
  seq: number;
  label: string;
  routeId: string;
  routeShortName: string;
}

export interface NotificationAlertPayload {
  planId: string;
  commuteId: string;
  commuteName: string;
  serviceDate: string;
  stage: AlertStage;
  mode: PlanMode;
  targetArrivalSec: number;
  recommendedLeaveSec: number | null;
  recommendedLeaveClock: string | null;
  totalBudgetedMin: number;
  transitLegs: AlertTransitLegDescriptor[];
  breakdown: {
    totalMeanMin: number;
    rssSigmaMin: number;
    reliabilityBufferMin: number;
    safetyMarginMin: number;
    legs: AlertBreakdownLegSummary[];
  };
  inactiveReasons: InactiveLegReason[];
}

export interface EvaluatorDependencies {
  sql: DbSql;
  logger?: WorkerLogger | undefined;
  workerName?: string | undefined;
}

export interface EvaluatorTickSummary {
  serviceDate: string;
  dayGroup: ServiceDayInfo["dayGroup"];
  dayOfWeek: number;
  enabledCommutesCount: number;
  activeCommutesCount: number;
  plansUpsertedCount: number;
  notificationsEvaluatedCount: number;
  notificationsEnqueuedCount: number;
  notificationsDeduplicatedCount: number;
  skippedCommutesCount: number;
  activeChannelsCount: number;
  durationMs: number;
}

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Checks whether a commute is scheduled to run on the given Bogota day of week.
 *
 * Bitmask convention for `public.commutes.active_days_mask`:
 * Each bit corresponds to `(1 << dayOfWeek)`, where `dayOfWeek` matches
 * `toBogotaDateParts(now).dayOfWeek`:
 * - bit 0 (1):  Sunday
 * - bit 1 (2):  Monday
 * - bit 2 (4):  Tuesday
 * - bit 3 (8):  Wednesday
 * - bit 4 (16): Thursday
 * - bit 5 (32): Friday
 * - bit 6 (64): Saturday
 *
 * Example: Monday through Friday = `0b0111110` = `62`.
 */
export function isCommuteActiveOnDay(activeDaysMask: number, dayOfWeek: number): boolean {
  if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
    throw new RangeError(`dayOfWeek must be an integer 0..6, received: ${String(dayOfWeek)}`);
  }
  return (activeDaysMask & (1 << dayOfWeek)) !== 0;
}

/**
 * Converts a local time-of-day (`secondsOfDay`) on a Bogota `serviceDate` ("YYYY-MM-DD")
 * plus an optional `dayOffset` (such as `previousDayOffset = -1` for overnight departures)
 * into an exact UTC `Date` instance.
 */
export function bogotaServiceDateSecToUtcDate(
  serviceDate: string,
  secondsOfDay: number,
  dayOffset = 0
): Date {
  const match = ISO_DATE_PATTERN.exec(serviceDate);
  if (!match) {
    throw new Error(`Invalid Bogota serviceDate "${serviceDate}". Expected "YYYY-MM-DD".`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const bogotaMidnightUtcMs = Date.UTC(year, month - 1, day) - BOGOTA_UTC_OFFSET_MS;
  const totalOffsetSec = dayOffset * SECONDS_PER_DAY + secondsOfDay;
  return new Date(bogotaMidnightUtcMs + totalOffsetSec * 1000);
}

/**
 * Builds the deterministic idempotency key for an evaluated notification stage.
 */
export function buildNotificationDedupeKey(
  commuteId: string,
  serviceDate: string,
  stage: AlertStage,
  channelId: string
): string {
  return `${commuteId}:${serviceDate}:${stage}:${channelId}`;
}

function mapCommuteLegsToSchedulerInput(
  entry: CommuteWithLegs,
  routesById: Readonly<Record<string, TrackedRouteInfo>>
): { ok: true; legs: CommuteLegInput[] } | { ok: false; reason: string } {
  if (entry.legs.length === 0) {
    return { ok: false, reason: "commute_has_no_legs" };
  }

  const mapped: CommuteLegInput[] = [];
  for (const leg of entry.legs) {
    const defaultMinutes = Number(leg.default_minutes);
    if (leg.leg_type === "walk" || leg.leg_type === "transfer") {
      mapped.push({
        id: leg.id,
        seq: leg.seq,
        legType: leg.leg_type,
        defaultMinutes
      });
      continue;
    }

    if (
      leg.route_id === null ||
      leg.origin_stop_id === null ||
      leg.dest_stop_id === null
    ) {
      return {
        ok: false,
        reason: `transit_leg_missing_stop_or_route_seq_${String(leg.seq)}`
      };
    }

    const routeInfo = routesById[leg.route_id];
    if (!routeInfo) {
      return {
        ok: false,
        reason: `transit_leg_unknown_tracked_route_${leg.route_id}`
      };
    }

    const cvHPrior = leg.cv_h_prior !== null ? Number(leg.cv_h_prior) : undefined;
    mapped.push({
      id: leg.id,
      seq: leg.seq,
      legType: "transit",
      routeId: leg.route_id,
      routeShortName: routeInfo.short_name,
      system: routeInfo.system,
      originStopId: leg.origin_stop_id,
      destStopId: leg.dest_stop_id,
      defaultMinutes,
      ...(cvHPrior !== undefined ? { cvHPrior } : {})
    });
  }

  return { ok: true, legs: mapped };
}

function buildAlertPayload(
  planId: string,
  commuteId: string,
  commuteName: string,
  serviceDate: string,
  stage: AlertStage,
  schedule: ScheduleResult,
  entry: CommuteWithLegs,
  routesById: Readonly<Record<string, TrackedRouteInfo>>
): NotificationAlertPayload {
  const transitLegs: AlertTransitLegDescriptor[] = [];
  for (const leg of entry.legs) {
    if (leg.leg_type !== "transit" || leg.route_id === null) {
      continue;
    }
    const routeShortName = routesById[leg.route_id]?.short_name ?? leg.route_id;
    transitLegs.push({
      legId: leg.id,
      seq: leg.seq,
      label: routeShortName,
      routeId: leg.route_id,
      routeShortName
    });
  }

  return {
    planId,
    commuteId,
    commuteName,
    serviceDate,
    stage,
    mode: schedule.mode,
    targetArrivalSec: schedule.targetArrivalSec,
    recommendedLeaveSec: schedule.recommendedLeaveSec,
    recommendedLeaveClock: schedule.recommendedLeaveClock,
    totalBudgetedMin: schedule.totalBudgetedMin,
    transitLegs,
    breakdown: {
      totalMeanMin: schedule.totalMeanMin,
      rssSigmaMin: schedule.rssSigmaMin,
      reliabilityBufferMin: schedule.reliabilityBufferMin,
      safetyMarginMin: schedule.safetyMarginMin,
      legs: schedule.legs.map((leg) => ({
        seq: leg.seq,
        legType: leg.legType,
        operates: leg.operates,
        routeId: leg.routeId,
        routeShortName: leg.routeShortName,
        originStopId: leg.originStopId,
        destStopId: leg.destStopId,
        travelMeanMin: leg.travelMeanMin,
        waitMeanMin: leg.waitMeanMin,
        totalLegMeanMin: leg.totalLegMeanMin,
        waitRegime: leg.waitRegime
      }))
    },
    inactiveReasons: schedule.inactiveReasons
  };
}

/**
 * Executes a single deterministic schedule evaluation tick:
 * 1. Computes current Bogota date/time via `toBogotaDateParts(now)`.
 * 2. Resolves `ServiceDayInfo` via `resolveServiceDay(serviceDate, holidayOverrides)`.
 * 3. Loads evaluation context for `serviceDay.dayGroup`.
 * 4. For each enabled commute active on `serviceDay.dayOfWeek`:
 *    - Runs `computeBackwardSchedule()` from `@transmitracker/core`.
 *    - Upserts `public.commute_plans_today` (for `inactive_service`, stores target arrival
 *      timestamp as `computed_leave_at` since the column is NOT NULL and `breakdown_json`
 *      explicitly carries `mode: "inactive_service"` and `recommendedLeaveSec: null`).
 *    - Enqueues idempotent staged alerts (`t30`, `t10`, `t0`, or `inactive_service`)
 *      for every active and verified notification channel.
 * 5. Upserts `public.worker_heartbeats` for `worker_name = 'evaluator'`.
 */
export async function runEvaluatorTick(
  deps: EvaluatorDependencies,
  now: Date = new Date()
): Promise<EvaluatorTickSummary> {
  const startedAt = Date.now();
  const workerName = deps.workerName ?? EVALUATOR_WORKER_NAME;
  const bogota = toBogotaDateParts(now);
  const serviceDate = bogota.isoDate;

  const rawOverrides = await listHolidayOverrides(deps.sql);
  const holidayOverrides: HolidayOverride[] = rawOverrides.map((row) => ({
    holidayDate: row.holiday_date,
    isHoliday: row.is_holiday,
    reason: row.reason,
    cicloviaOverride: row.ciclovia_override
  }));

  const serviceDay = resolveServiceDay(serviceDate, holidayOverrides);
  const ctx = await loadEvaluationContext(deps.sql, serviceDay.dayGroup, serviceDate);
  const skippedCommuteIds = new Set<string>(ctx.skippedCommuteIds);

  const profileMap = new Map<string, LegProfileSnapshot>();
  for (const row of ctx.legProfiles) {
    const key = buildProfileKey({
      routeId: row.route_id,
      originStopId: row.origin_stop_id,
      destStopId: row.dest_stop_id,
      dayGroup: row.day_group,
      hourBucket: row.hour_bucket
    });
    profileMap.set(key, {
      routeId: row.route_id,
      originStopId: row.origin_stop_id,
      destStopId: row.dest_stop_id,
      dayGroup: row.day_group,
      hourBucket: row.hour_bucket,
      operates: row.operates,
      schedHeadwayMin:
        row.sched_headway_min !== null ? Number(row.sched_headway_min) : null,
      schedRuntimeMin:
        row.sched_runtime_min !== null ? Number(row.sched_runtime_min) : null,
      firstDepSec: row.first_dep_sec,
      lastDepSec: row.last_dep_sec
    });
  }

  const calibrationMap = new Map<string, LegCalibrationSnapshot>();
  for (const row of ctx.calibrationStates) {
    const key = buildCalibrationKey({
      legId: row.leg_id,
      dayGroup: row.day_group,
      hourBucket: row.hour_bucket
    });
    calibrationMap.set(key, {
      nValid: row.n_valid,
      ewmaBiasMin: Number(row.ewma_bias_min),
      robustSigmaMin: Number(row.robust_sigma_min),
      rollingP85Min:
        row.rolling_p85_min !== null ? Number(row.rolling_p85_min) : null
    });
  }

  let activeCommutesCount = 0;
  let plansUpsertedCount = 0;
  let notificationsEvaluatedCount = 0;
  let notificationsEnqueuedCount = 0;
  let notificationsDeduplicatedCount = 0;
  let skippedCommutesCount = 0;

  const nowMs = now.getTime();

  for (const entry of ctx.commutes) {
    const { commute } = entry;
    if (!isCommuteActiveOnDay(commute.active_days_mask, serviceDay.dayOfWeek)) {
      continue;
    }

    activeCommutesCount += 1;
    const mappedLegsResult = mapCommuteLegsToSchedulerInput(entry, ctx.routesById);
    if (!mappedLegsResult.ok) {
      skippedCommutesCount += 1;
      deps.logger?.warn("evaluator", "Skipping commute with incomplete leg definitions", {
        commuteId: commute.id,
        commuteName: commute.name,
        reason: mappedLegsResult.reason
      });
      continue;
    }

    const schedule = computeBackwardSchedule(
      {
        targetArrivalSec: commute.target_arrival_sec,
        serviceDate,
        holidayOverrides,
        legs: mappedLegsResult.legs,
        safetyMarginMin: commute.safety_margin_min,
        zSkew: Number(commute.z_skew)
      },
      profileMap,
      calibrationMap
    );

    const targetArrivalUtc = bogotaServiceDateSecToUtcDate(
      serviceDate,
      commute.target_arrival_sec,
      0
    );

    const computedLeaveAt =
      schedule.mode === "inactive_service" || schedule.recommendedLeaveSec === null
        ? targetArrivalUtc
        : bogotaServiceDateSecToUtcDate(
            serviceDate,
            schedule.recommendedLeaveSec,
            schedule.previousDayOffset
          );

    const upsertedPlan = await upsertCommutePlanToday(deps.sql, {
      commuteId: commute.id,
      serviceDate,
      computedLeaveAt,
      mode: schedule.mode,
      breakdownJson: schedule as unknown as JsonObject
    });
    plansUpsertedCount += 1;

    if (skippedCommuteIds.has(commute.id)) {
      deps.logger?.info("evaluator", "Skipping alerts for commute marked skipped today", {
        commuteId: commute.id,
        planId: upsertedPlan.id,
        serviceDate
      });
      continue;
    }

    if (ctx.activeChannels.length === 0) {
      continue;
    }

    const stagesToTrigger: AlertStage[] = [];
    if (schedule.mode === "inactive_service" || schedule.recommendedLeaveSec === null) {
      const windowStartMs =
        targetArrivalUtc.getTime() - INACTIVE_SERVICE_WARNING_LEAD_MIN * 60 * 1000;
      const windowEndMs = targetArrivalUtc.getTime();
      if (nowMs >= windowStartMs && nowMs < windowEndMs) {
        stagesToTrigger.push("inactive_service");
      }
    } else {
      const leaveAtMs = computedLeaveAt.getTime();
      const graceCutoffMs = leaveAtMs + DEPARTURE_ALERT_GRACE_MIN * 60 * 1000;
      if (nowMs <= graceCutoffMs) {
        for (const stageDef of ALERT_STAGE_OFFSETS_MIN) {
          const stageTimeMs = leaveAtMs - stageDef.minutesBeforeLeave * 60 * 1000;
          if (nowMs >= stageTimeMs) {
            stagesToTrigger.push(stageDef.stage);
          }
        }
      }
    }

    for (const stage of stagesToTrigger) {
      const payload = buildAlertPayload(
        upsertedPlan.id,
        commute.id,
        commute.name,
        serviceDate,
        stage,
        schedule,
        entry,
        ctx.routesById
      );

      for (const channel of ctx.activeChannels) {
        notificationsEvaluatedCount += 1;
        const dedupeKey = buildNotificationDedupeKey(
          commute.id,
          serviceDate,
          stage,
          channel.id
        );
        const inserted = await enqueueNotification(deps.sql, {
          dedupeKey,
          channelId: channel.id,
          payloadJson: payload as unknown as JsonObject,
          scheduledFor: now
        });

        if (inserted !== null) {
          notificationsEnqueuedCount += 1;
        } else {
          notificationsDeduplicatedCount += 1;
        }
      }
    }
  }

  const durationMs = Date.now() - startedAt;

  await upsertWorkerHeartbeat(deps.sql, {
    workerName,
    gtfsRtLive: false,
    metaJson: {
      service_date: serviceDate,
      day_group: serviceDay.dayGroup,
      day_of_week: serviceDay.dayOfWeek,
      enabled_commutes: ctx.commutes.length,
      active_commutes: activeCommutesCount,
      plans_upserted: plansUpsertedCount,
      notifications_enqueued: notificationsEnqueuedCount,
      notifications_deduplicated: notificationsDeduplicatedCount,
      skipped_commutes: skippedCommutesCount,
      active_channels: ctx.activeChannels.length,
      duration_ms: durationMs
    }
  });

  const summary: EvaluatorTickSummary = {
    serviceDate,
    dayGroup: serviceDay.dayGroup,
    dayOfWeek: serviceDay.dayOfWeek,
    enabledCommutesCount: ctx.commutes.length,
    activeCommutesCount,
    plansUpsertedCount,
    notificationsEvaluatedCount,
    notificationsEnqueuedCount,
    notificationsDeduplicatedCount,
    skippedCommutesCount,
    activeChannelsCount: ctx.activeChannels.length,
    durationMs
  };

  deps.logger?.info("evaluator", "Completed schedule evaluation tick", {
    serviceDate: summary.serviceDate,
    dayGroup: summary.dayGroup,
    activeCommutesCount: summary.activeCommutesCount,
    plansUpsertedCount: summary.plansUpsertedCount,
    notificationsEnqueuedCount: summary.notificationsEnqueuedCount,
    notificationsDeduplicatedCount: summary.notificationsDeduplicatedCount,
    durationMs: summary.durationMs
  });

  return summary;
}
