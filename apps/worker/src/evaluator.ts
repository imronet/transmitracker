import {
  BOGOTA_UTC_OFFSET_MS,
  SECONDS_PER_DAY,
  buildCalibrationKey,
  buildProfileKey,
  computeBackwardSchedule,
  computeForwardEta,
  formatLocalClock,
  formatSecondsToClock,
  resolveServiceDay,
  toBogotaDateParts,
  type CommuteLegInput,
  type ForwardEtaResult,
  type ForwardLegBreakdown,
  type HolidayOverride,
  type InactiveLegReason,
  type LegCalibrationSnapshot,
  type LegProfileSnapshot,
  type LegType,
  type ScheduleResult,
  type ServiceDayInfo
} from "@transmitracker/core";
import {
  DEFAULT_ALERT_LEAD_MIN,
  buildGtfsRtTelemetryKey,
  deletePendingOutboxRowsByIds,
  enqueueNotification,
  listGtfsRtLegTelemetryForKeys,
  listHolidayOverrides,
  listPendingOutboxForCommuteDate,
  listTrackedRoutePatternsByRouteIds,
  loadEvaluationContext,
  reschedulePendingOutboxRow,
  upsertCommutePlanToday,
  upsertWorkerHeartbeat
} from "@transmitracker/db";
import type {
  CommuteScheduleMode,
  CommuteWithLegs,
  DayGroup,
  DbSql,
  GtfsRtLegTelemetryRow,
  GtfsRtTelemetryKey,
  GtfsRtTelemetryStatus,
  JsonObject,
  LegCalibrationStateRow,
  NotificationChannelRow,
  NotificationOutboxRow,
  PlanMode,
  RouteLegProfileRow,
  TrackedRouteInfo,
  TrackedRoutePatternRow
} from "@transmitracker/db";
import {
  GTFSRT_MAX_ACTIVE_ALERTS,
  GTFSRT_MAX_LIVE_ADJUSTMENT_SEC,
  GTFSRT_MAX_STALENESS_SEC,
  isInsidePreDepartureWindow,
  resolveCanonicalPatternForLeg
} from "./gtfs-rt/window.js";
import type { WorkerLogger } from "./logger.js";

export { DEFAULT_ALERT_LEAD_MIN };
export const EVALUATOR_WORKER_NAME = "evaluator";

/**
 * Staggered departure alert stages relative to `recommendedLeaveAt`:
 * - `t30`: 30 minutes before recommended departure (default primary lead)
 * - `t10`: 10 minutes before recommended departure
 * - `t0`: at recommended departure time
 */
export const ALERT_STAGE_OFFSETS_MIN = [
  { stage: "t30", minutesBeforeLeave: 30 },
  { stage: "t10", minutesBeforeLeave: 10 },
  { stage: "t0", minutesBeforeLeave: 0 }
] as const;

export type DepartureAlertStage =
  | (typeof ALERT_STAGE_OFFSETS_MIN)[number]["stage"]
  | "scheduled";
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

/**
 * Minimum live-departure shift (seconds) required before rescheduling an existing
 * pending outbox alert when commute configuration itself has not changed (3 minutes).
 */
export const LIVE_RESCHEDULE_DEBOUNCE_SEC = 180;

export interface PlanLiveTelemetryLegSummary {
  seq: number;
  routeId: string;
  routeShortName: string;
  directionId: 0 | 1;
  originStopId: string;
  status: GtfsRtTelemetryStatus;
  liveDelayAdjustmentSec: number;
  activeVehicleCount: number;
  upstreamVehicleCount: number;
  nearestUpstreamStopId: string | null;
  nearestUpstreamStopName: string | null;
  nearestUpstreamStopsAway: number | null;
  medianDelaySec: number | null;
  upstreamMedianDelaySec: number | null;
  activeAlertsCount: number;
}

export interface PlanLiveTelemetrySummary {
  status: GtfsRtTelemetryStatus;
  feedTimestamp: string;
  polledAt: string;
  totalLiveDelayAdjustmentSec: number;
  approachingVehicleCount: number;
  activeVehicleCount: number;
  activeAlertsCount: number;
  activeAlertHeaders: string[];
  legs: PlanLiveTelemetryLegSummary[];
}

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
  scheduleMode?: CommuteScheduleMode | undefined;
  targetArrivalSec: number;
  targetDepartureSec?: number | null | undefined;
  recommendedLeaveSec: number | null;
  recommendedLeaveClock: string | null;
  expectedArrivalSec?: number | null | undefined;
  expectedArrivalClock?: string | null | undefined;
  expectedArrivalDayOffset?: number | undefined;
  bufferedArrivalSec?: number | null | undefined;
  bufferedArrivalClock?: string | null | undefined;
  bufferedArrivalDayOffset?: number | undefined;
  safeArrivalSec?: number | null | undefined;
  safeArrivalClock?: string | null | undefined;
  safeArrivalDayOffset?: number | undefined;
  totalBudgetedMin: number;
  alertLeadMin?: number | undefined;
  alertFixedSec?: number | null | undefined;
  transitLegs: AlertTransitLegDescriptor[];
  breakdown: {
    totalMeanMin: number;
    rssSigmaMin: number;
    reliabilityBufferMin: number;
    safetyMarginMin: number;
    legs: AlertBreakdownLegSummary[];
  };
  inactiveReasons: InactiveLegReason[];
  liveTelemetry?: PlanLiveTelemetrySummary | undefined;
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
  notificationsRescheduledCount: number;
  skippedCommutesCount: number;
  activeChannelsCount: number;
  durationMs: number;
}

export interface ComputedAlertSchedule {
  mode: "fixed" | "dynamic";
  scheduledAlertAt: Date;
  scheduledAlertClock: string;
  scheduledAlertDayOffset: number;
  alertLeadMin: number;
  alertFixedSec: number | null;
}

export interface PlannedAlertStage {
  stage: AlertStage;
  scheduledFor: Date;
  isPrimary: boolean;
  graceCutoffMs: number;
  exclusiveCutoff?: boolean | undefined;
}

/**
 * Computes the primary scheduled notification timestamp for an active commute on
 * `serviceDate` ("YYYY-MM-DD" in America/Bogota):
 * - Fixed mode (`alertFixedSec !== null`): today's Bogota service date at `alertFixedSec`.
 * - Dynamic mode (`alertFixedSec === null`): `computedLeaveAt - alertLeadMin * 60s`.
 */
export function computeScheduledAlertAt(params: {
  serviceDate: string;
  computedLeaveAt: Date;
  alertLeadMin: number;
  alertFixedSec: number | null;
}): ComputedAlertSchedule {
  const leadMin = Number.isInteger(params.alertLeadMin)
    ? params.alertLeadMin
    : DEFAULT_ALERT_LEAD_MIN;

  if (params.alertFixedSec !== null) {
    const scheduledAlertAt = bogotaServiceDateSecToUtcDate(
      params.serviceDate,
      params.alertFixedSec,
      0
    );
    return {
      mode: "fixed",
      scheduledAlertAt,
      scheduledAlertClock: formatSecondsToClock(params.alertFixedSec).slice(0, 5),
      scheduledAlertDayOffset: 0,
      alertLeadMin: leadMin,
      alertFixedSec: params.alertFixedSec
    };
  }

  const scheduledAlertAt = new Date(params.computedLeaveAt.getTime() - leadMin * 60_000);
  const bogotaParts = toBogotaDateParts(scheduledAlertAt);
  const scheduledAlertDayOffset =
    bogotaParts.isoDate < params.serviceDate
      ? -1
      : bogotaParts.isoDate > params.serviceDate
        ? 1
        : 0;

  return {
    mode: "dynamic",
    scheduledAlertAt,
    scheduledAlertClock: formatSecondsToClock(bogotaParts.secondsOfDay).slice(0, 5),
    scheduledAlertDayOffset,
    alertLeadMin: leadMin,
    alertFixedSec: null
  };
}

/**
 * Computes the ordered alert stages for a commute on `serviceDate` based on its
 * configured `alert_lead_min` / `alert_fixed_sec` and evaluated schedule (`ScheduleResult`
 * or `ForwardEtaResult`).
 */
export function computePlannedAlertStages(params: {
  serviceDate: string;
  targetArrivalUtc: Date;
  computedLeaveAt: Date;
  schedule: ScheduleResult | ForwardEtaResult;
  alertLeadMin: number;
  alertFixedSec: number | null;
}): PlannedAlertStage[] {
  const isForward = "departureSec" in params.schedule;
  const isInactive =
    "departureSec" in params.schedule
      ? params.schedule.mode === "inactive_service" || params.schedule.expectedArrivalSec === null
      : params.schedule.mode === "inactive_service" || params.schedule.recommendedLeaveSec === null;

  if (isInactive) {
    const inactiveAnchorUtc = isForward ? params.computedLeaveAt : params.targetArrivalUtc;
    const windowStartMs =
      inactiveAnchorUtc.getTime() - INACTIVE_SERVICE_WARNING_LEAD_MIN * 60 * 1000;
    return [
      {
        stage: "inactive_service",
        scheduledFor: new Date(windowStartMs),
        isPrimary: true,
        graceCutoffMs: inactiveAnchorUtc.getTime(),
        exclusiveCutoff: true
      }
    ];
  }

  const primary = computeScheduledAlertAt({
    serviceDate: params.serviceDate,
    computedLeaveAt: params.computedLeaveAt,
    alertLeadMin: params.alertLeadMin,
    alertFixedSec: params.alertFixedSec
  });

  if (primary.mode === "fixed") {
    return [
      {
        stage: "scheduled",
        scheduledFor: primary.scheduledAlertAt,
        isPrimary: true,
        graceCutoffMs: primary.scheduledAlertAt.getTime() + DEPARTURE_ALERT_GRACE_MIN * 60 * 1000
      }
    ];
  }

  const leaveAtMs = params.computedLeaveAt.getTime();
  const graceCutoffMs = leaveAtMs + DEPARTURE_ALERT_GRACE_MIN * 60 * 1000;
  const leadMin = primary.alertLeadMin;

  if (leadMin === 30) {
    return [
      {
        stage: "t30",
        scheduledFor: new Date(leaveAtMs - 30 * 60 * 1000),
        isPrimary: true,
        graceCutoffMs
      },
      {
        stage: "t10",
        scheduledFor: new Date(leaveAtMs - 10 * 60 * 1000),
        isPrimary: false,
        graceCutoffMs
      },
      {
        stage: "t0",
        scheduledFor: new Date(leaveAtMs),
        isPrimary: false,
        graceCutoffMs
      }
    ];
  }

  if (leadMin === 10) {
    return [
      {
        stage: "t10",
        scheduledFor: new Date(leaveAtMs - 10 * 60 * 1000),
        isPrimary: true,
        graceCutoffMs
      },
      {
        stage: "t0",
        scheduledFor: new Date(leaveAtMs),
        isPrimary: false,
        graceCutoffMs
      }
    ];
  }

  if (leadMin === 0) {
    return [
      {
        stage: "t0",
        scheduledFor: new Date(leaveAtMs),
        isPrimary: true,
        graceCutoffMs
      }
    ];
  }

  const stages: PlannedAlertStage[] = [
    {
      stage: "scheduled",
      scheduledFor: primary.scheduledAlertAt,
      isPrimary: true,
      graceCutoffMs
    }
  ];
  if (leadMin > 10) {
    stages.push({
      stage: "t10",
      scheduledFor: new Date(leaveAtMs - 10 * 60 * 1000),
      isPrimary: false,
      graceCutoffMs
    });
  }
  stages.push({
    stage: "t0",
    scheduledFor: new Date(leaveAtMs),
    isPrimary: false,
    graceCutoffMs
  });
  return stages;
}

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function addDaysToIsoDate(isoDate: string, days: number): string {
  const match = ISO_DATE_PATTERN.exec(isoDate);
  if (!match) {
    throw new Error(`Invalid Bogota serviceDate "${isoDate}". Expected "YYYY-MM-DD".`);
  }
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  date.setUTCDate(date.getUTCDate() + days);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function mapForwardEtaModeToPlanMode(mode: ForwardEtaResult["mode"]): PlanMode {
  switch (mode) {
    case "calibrated":
      return "calibrated_schedule";
    case "theoretical":
      return "theoretical_schedule";
    case "inactive_service":
      return "inactive_service";
  }
}

function toForwardClockPartsSec(rawSec: number): {
  normalizedSec: number;
  clock: string;
  dayOffset: number;
} {
  const floored = Math.floor(rawSec + 1e-6);
  const dayOffset = Math.max(0, Math.floor(floored / SECONDS_PER_DAY));
  const mod = floored % SECONDS_PER_DAY;
  const normalizedSec = mod < 0 ? mod + SECONDS_PER_DAY : mod;
  return {
    normalizedSec,
    clock: formatLocalClock(normalizedSec),
    dayOffset
  };
}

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

export function mapCommuteLegsToSchedulerInput(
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

export function buildProfileSnapshotMap(
  legProfiles: readonly RouteLegProfileRow[]
): Map<string, LegProfileSnapshot> {
  const profileMap = new Map<string, LegProfileSnapshot>();
  for (const row of legProfiles) {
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
  return profileMap;
}

export function buildCalibrationSnapshotMap(
  calibrationStates: readonly LegCalibrationStateRow[]
): Map<string, LegCalibrationSnapshot> {
  const calibrationMap = new Map<string, LegCalibrationSnapshot>();
  for (const row of calibrationStates) {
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
  return calibrationMap;
}

function buildAlertPayload(
  planId: string,
  commuteId: string,
  commuteName: string,
  serviceDate: string,
  stage: AlertStage,
  planMode: PlanMode,
  schedule: ScheduleResult,
  entry: CommuteWithLegs,
  routesById: Readonly<Record<string, TrackedRouteInfo>>,
  liveTelemetry: PlanLiveTelemetrySummary | null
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
    mode: planMode,
    scheduleMode: "backward",
    targetArrivalSec: schedule.targetArrivalSec,
    targetDepartureSec: null,
    recommendedLeaveSec: schedule.recommendedLeaveSec,
    recommendedLeaveClock: schedule.recommendedLeaveClock,
    totalBudgetedMin: schedule.totalBudgetedMin,
    alertLeadMin: entry.commute.alert_lead_min,
    alertFixedSec: entry.commute.alert_fixed_sec,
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
    inactiveReasons: schedule.inactiveReasons,
    ...(liveTelemetry !== null ? { liveTelemetry } : {})
  };
}

function buildForwardAlertPayload(
  planId: string,
  commuteId: string,
  commuteName: string,
  serviceDate: string,
  stage: AlertStage,
  planMode: PlanMode,
  forwardEta: ForwardEtaResult,
  entry: CommuteWithLegs,
  routesById: Readonly<Record<string, TrackedRouteInfo>>,
  liveTelemetry: PlanLiveTelemetrySummary | null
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

  const isInactive = forwardEta.mode === "inactive_service" || forwardEta.expectedArrivalSec === null;

  return {
    planId,
    commuteId,
    commuteName,
    serviceDate,
    stage,
    mode: planMode,
    scheduleMode: "forward",
    targetArrivalSec: forwardEta.expectedArrivalSec ?? entry.commute.target_arrival_sec,
    targetDepartureSec: forwardEta.departureSec,
    recommendedLeaveSec: isInactive ? null : forwardEta.departureSec,
    recommendedLeaveClock: isInactive ? null : forwardEta.departureClock,
    expectedArrivalSec: forwardEta.expectedArrivalSec,
    expectedArrivalClock: forwardEta.expectedArrivalClock,
    expectedArrivalDayOffset: forwardEta.expectedArrivalDayOffset,
    bufferedArrivalSec: forwardEta.bufferedArrivalSec,
    bufferedArrivalClock: forwardEta.bufferedArrivalClock,
    bufferedArrivalDayOffset: forwardEta.bufferedArrivalDayOffset,
    safeArrivalSec: forwardEta.safeArrivalSec,
    safeArrivalClock: forwardEta.safeArrivalClock,
    safeArrivalDayOffset: forwardEta.safeArrivalDayOffset,
    totalBudgetedMin: forwardEta.totalBudgetMin,
    alertLeadMin: entry.commute.alert_lead_min,
    alertFixedSec: entry.commute.alert_fixed_sec,
    transitLegs,
    breakdown: {
      totalMeanMin: forwardEta.totalExpectedMin,
      rssSigmaMin: forwardEta.rssSigmaMin,
      reliabilityBufferMin: forwardEta.rssBufferMin,
      safetyMarginMin: forwardEta.safetyMarginMin,
      legs: forwardEta.legs.map((leg) => ({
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
    inactiveReasons: forwardEta.inactiveReasons,
    ...(liveTelemetry !== null ? { liveTelemetry } : {})
  };
}

/**
 * Checks whether a persisted `public.gtfsrt_leg_telemetry` row is fresh and usable
 * at `now`: both `polled_at` and `feed_timestamp` must be within 300s and status
 * must not be `'stale'` or `'unavailable'`.
 */
export function isFreshGtfsRtTelemetryRow(
  row: GtfsRtLegTelemetryRow,
  now: Date
): boolean {
  if (row.status === "stale" || row.status === "unavailable") {
    return false;
  }
  if (row.feed_timestamp === null) {
    return false;
  }
  const nowMs = now.getTime();
  const polledAtMs = new Date(row.polled_at).getTime();
  const feedTimestampMs = new Date(row.feed_timestamp).getTime();
  if (!Number.isFinite(polledAtMs) || !Number.isFinite(feedTimestampMs)) {
    return false;
  }
  const maxStalenessMs = GTFSRT_MAX_STALENESS_SEC * 1000;
  return (
    nowMs - polledAtMs <= maxStalenessMs &&
    nowMs - feedTimestampMs <= maxStalenessMs
  );
}

/**
 * Applies bounded fresh GTFS-RT live delay adjustments to a deterministic baseline
 * `ScheduleResult` without breaking `ScheduleResultSchema` compatibility.
 *
 * - Keeps `schedule.mode` as the deterministic base mode so existing `ScheduleResultSchema`
 *   parsers continue to succeed without changes.
 * - Returns `planMode = 'live_adjusted'` when `totalLiveDelayAdjustmentSec > 0`.
 * - Never pushes departure later than the deterministic baseline.
 */
export function applyLiveTelemetryToSchedule(params: {
  baselineSchedule: ScheduleResult;
  entry: CommuteWithLegs;
  routesById: Readonly<Record<string, TrackedRouteInfo>>;
  freshTelemetryByLegSeq: ReadonlyMap<number, GtfsRtLegTelemetryRow>;
}): {
  schedule: ScheduleResult;
  planMode: PlanMode;
  liveTelemetry: PlanLiveTelemetrySummary | null;
} {
  const { baselineSchedule, entry, routesById, freshTelemetryByLegSeq } = params;
  if (
    baselineSchedule.mode === "inactive_service" ||
    baselineSchedule.recommendedLeaveSec === null ||
    freshTelemetryByLegSeq.size === 0
  ) {
    return {
      schedule: baselineSchedule,
      planMode: baselineSchedule.mode,
      liveTelemetry: null
    };
  }

  const legSummaries: PlanLiveTelemetryLegSummary[] = [];
  const rawLegDelaySecBySeq = new Map<number, number>();
  const alertHeadersDedup = new Set<string>();
  const activeAlertHeaders: string[] = [];
  let approachingVehicleCount = 0;
  let activeVehicleCount = 0;
  let hasLiveStatus = false;
  let newestFeedMs = -1;
  let newestPolledMs = -1;
  let rawSumDelaySec = 0;

  for (const leg of entry.legs) {
    const telemetry = freshTelemetryByLegSeq.get(leg.seq);
    if (!telemetry || leg.route_id === null || leg.origin_stop_id === null) {
      continue;
    }

    const boundedLegDelaySec = Math.min(
      GTFSRT_MAX_LIVE_ADJUSTMENT_SEC,
      Math.max(0, Math.round(telemetry.live_delay_adjustment_sec))
    );
    rawLegDelaySecBySeq.set(leg.seq, boundedLegDelaySec);
    rawSumDelaySec += boundedLegDelaySec;

    approachingVehicleCount += Math.max(0, telemetry.upstream_vehicle_count);
    activeVehicleCount += Math.max(0, telemetry.active_vehicle_count);
    if (telemetry.status === "live") {
      hasLiveStatus = true;
    }

    if (telemetry.feed_timestamp !== null) {
      const feedMs = new Date(telemetry.feed_timestamp).getTime();
      if (feedMs > newestFeedMs) {
        newestFeedMs = feedMs;
      }
    }
    const polledMs = new Date(telemetry.polled_at).getTime();
    if (polledMs > newestPolledMs) {
      newestPolledMs = polledMs;
    }

    for (const alert of telemetry.active_alerts) {
      const key = alert.header.toLowerCase();
      if (!alertHeadersDedup.has(key) && activeAlertHeaders.length < GTFSRT_MAX_ACTIVE_ALERTS) {
        alertHeadersDedup.add(key);
        activeAlertHeaders.push(alert.header);
      }
    }

    const routeShortName = routesById[leg.route_id]?.short_name ?? leg.route_id;
    legSummaries.push({
      seq: leg.seq,
      routeId: leg.route_id,
      routeShortName,
      directionId: telemetry.direction_id,
      originStopId: leg.origin_stop_id,
      status: telemetry.status,
      liveDelayAdjustmentSec: boundedLegDelaySec,
      activeVehicleCount: telemetry.active_vehicle_count,
      upstreamVehicleCount: telemetry.upstream_vehicle_count,
      nearestUpstreamStopId: telemetry.nearest_upstream_stop_id,
      nearestUpstreamStopName: telemetry.nearest_upstream_stop_name,
      nearestUpstreamStopsAway: telemetry.nearest_upstream_stops_away,
      medianDelaySec: telemetry.median_delay_sec,
      upstreamMedianDelaySec: telemetry.upstream_median_delay_sec,
      activeAlertsCount: telemetry.active_alerts.length
    });
  }

  if (legSummaries.length === 0) {
    return {
      schedule: baselineSchedule,
      planMode: baselineSchedule.mode,
      liveTelemetry: null
    };
  }

  const totalLiveDelayAdjustmentSec = Math.min(
    GTFSRT_MAX_LIVE_ADJUSTMENT_SEC,
    Math.max(0, rawSumDelaySec)
  );

  const liveTelemetry: PlanLiveTelemetrySummary = {
    status: hasLiveStatus ? "live" : "no_vehicles",
    feedTimestamp: new Date(newestFeedMs).toISOString(),
    polledAt: new Date(newestPolledMs).toISOString(),
    totalLiveDelayAdjustmentSec,
    approachingVehicleCount,
    activeVehicleCount,
    activeAlertsCount: activeAlertHeaders.length,
    activeAlertHeaders,
    legs: legSummaries
  };

  if (totalLiveDelayAdjustmentSec === 0) {
    return {
      schedule: baselineSchedule,
      planMode: baselineSchedule.mode,
      liveTelemetry
    };
  }

  // Allocate bounded delay per leg summing strictly to totalLiveDelayAdjustmentSec.
  const scale = rawSumDelaySec > 0 ? totalLiveDelayAdjustmentSec / rawSumDelaySec : 0;
  let remainingDelaySec = totalLiveDelayAdjustmentSec;
  const allocatedDelaySecBySeq = new Map<number, number>();
  const positiveSeqs = Array.from(rawLegDelaySecBySeq.entries()).filter(([, d]) => d > 0);
  for (let i = 0; i < positiveSeqs.length; i += 1) {
    const [seq, rawDelay] = positiveSeqs[i]!;
    const allocated =
      i === positiveSeqs.length - 1
        ? remainingDelaySec
        : Math.min(remainingDelaySec, Math.round(rawDelay * scale));
    allocatedDelaySecBySeq.set(seq, allocated);
    remainingDelaySec -= allocated;
  }

  // Shift affected legs and upstream legs backward consistently.
  let cumulativeShiftSec = 0;
  const adjustedLegsReverse = [...baselineSchedule.legs].reverse().map((leg) => {
    const legDelaySec = allocatedDelaySecBySeq.get(leg.seq) ?? 0;
    const legDelayMin = legDelaySec / 60;
    const requiredArrivalSec = leg.requiredArrivalSec - cumulativeShiftSec;
    cumulativeShiftSec += legDelaySec;
    const requiredStartSec = leg.requiredStartSec - cumulativeShiftSec;

    if (legDelaySec === 0) {
      return {
        ...leg,
        requiredArrivalSec,
        requiredStartSec
      };
    }

    return {
      ...leg,
      requiredArrivalSec,
      requiredStartSec,
      waitMeanMin: leg.waitMeanMin + legDelayMin,
      totalLegMeanMin: leg.totalLegMeanMin + legDelayMin
    };
  });

  const totalLiveDelayMin = totalLiveDelayAdjustmentSec / 60;
  const baselineAbsLeaveSec =
    baselineSchedule.previousDayOffset * SECONDS_PER_DAY +
    baselineSchedule.recommendedLeaveSec;
  const adjustedAbsLeaveSec = baselineAbsLeaveSec - totalLiveDelayAdjustmentSec;
  const previousDayOffset =
    adjustedAbsLeaveSec < 0 ? Math.floor(adjustedAbsLeaveSec / SECONDS_PER_DAY) : 0;
  const mod = adjustedAbsLeaveSec % SECONDS_PER_DAY;
  const recommendedLeaveSec = mod < 0 ? mod + SECONDS_PER_DAY : mod;
  const recommendedLeaveClock = formatLocalClock(recommendedLeaveSec);

  const adjustedSchedule: ScheduleResult = {
    ...baselineSchedule,
    recommendedLeaveSec,
    recommendedLeaveClock,
    previousDayOffset,
    totalMeanMin: baselineSchedule.totalMeanMin + totalLiveDelayMin,
    totalBudgetedMin: baselineSchedule.totalBudgetedMin + totalLiveDelayMin,
    legs: adjustedLegsReverse.reverse()
  };

  return {
    schedule: adjustedSchedule,
    planMode: "live_adjusted",
    liveTelemetry
  };
}

/**
 * Applies bounded fresh GTFS-RT live delay adjustments to a deterministic baseline
 * `ForwardEtaResult`. Because departure is anchored at `target_departure_sec`,
 * positive live delays shift downstream legs and arrival estimates later by up to
 * `GTFSRT_MAX_LIVE_ADJUSTMENT_SEC` (+20 min) without modifying `departureSec`.
 */
export function applyLiveTelemetryToForwardEta(params: {
  baselineForwardEta: ForwardEtaResult;
  entry: CommuteWithLegs;
  routesById: Readonly<Record<string, TrackedRouteInfo>>;
  freshTelemetryByLegSeq: ReadonlyMap<number, GtfsRtLegTelemetryRow>;
}): {
  forwardEta: ForwardEtaResult;
  planMode: PlanMode;
  liveTelemetry: PlanLiveTelemetrySummary | null;
} {
  const { baselineForwardEta, entry, routesById, freshTelemetryByLegSeq } = params;
  const basePlanMode = mapForwardEtaModeToPlanMode(baselineForwardEta.mode);
  if (
    baselineForwardEta.mode === "inactive_service" ||
    baselineForwardEta.expectedArrivalSec === null ||
    freshTelemetryByLegSeq.size === 0
  ) {
    return {
      forwardEta: baselineForwardEta,
      planMode: basePlanMode,
      liveTelemetry: null
    };
  }

  const legSummaries: PlanLiveTelemetryLegSummary[] = [];
  const rawLegDelaySecBySeq = new Map<number, number>();
  const alertHeadersDedup = new Set<string>();
  const activeAlertHeaders: string[] = [];
  let approachingVehicleCount = 0;
  let activeVehicleCount = 0;
  let hasLiveStatus = false;
  let newestFeedMs = -1;
  let newestPolledMs = -1;
  let rawSumDelaySec = 0;

  for (const leg of entry.legs) {
    const telemetry = freshTelemetryByLegSeq.get(leg.seq);
    if (!telemetry || leg.route_id === null || leg.origin_stop_id === null) {
      continue;
    }

    const boundedLegDelaySec = Math.min(
      GTFSRT_MAX_LIVE_ADJUSTMENT_SEC,
      Math.max(0, Math.round(telemetry.live_delay_adjustment_sec))
    );
    rawLegDelaySecBySeq.set(leg.seq, boundedLegDelaySec);
    rawSumDelaySec += boundedLegDelaySec;

    approachingVehicleCount += Math.max(0, telemetry.upstream_vehicle_count);
    activeVehicleCount += Math.max(0, telemetry.active_vehicle_count);
    if (telemetry.status === "live") {
      hasLiveStatus = true;
    }

    if (telemetry.feed_timestamp !== null) {
      const feedMs = new Date(telemetry.feed_timestamp).getTime();
      if (feedMs > newestFeedMs) {
        newestFeedMs = feedMs;
      }
    }
    const polledMs = new Date(telemetry.polled_at).getTime();
    if (polledMs > newestPolledMs) {
      newestPolledMs = polledMs;
    }

    for (const alert of telemetry.active_alerts) {
      const key = alert.header.toLowerCase();
      if (!alertHeadersDedup.has(key) && activeAlertHeaders.length < GTFSRT_MAX_ACTIVE_ALERTS) {
        alertHeadersDedup.add(key);
        activeAlertHeaders.push(alert.header);
      }
    }

    const routeShortName = routesById[leg.route_id]?.short_name ?? leg.route_id;
    legSummaries.push({
      seq: leg.seq,
      routeId: leg.route_id,
      routeShortName,
      directionId: telemetry.direction_id,
      originStopId: leg.origin_stop_id,
      status: telemetry.status,
      liveDelayAdjustmentSec: boundedLegDelaySec,
      activeVehicleCount: telemetry.active_vehicle_count,
      upstreamVehicleCount: telemetry.upstream_vehicle_count,
      nearestUpstreamStopId: telemetry.nearest_upstream_stop_id,
      nearestUpstreamStopName: telemetry.nearest_upstream_stop_name,
      nearestUpstreamStopsAway: telemetry.nearest_upstream_stops_away,
      medianDelaySec: telemetry.median_delay_sec,
      upstreamMedianDelaySec: telemetry.upstream_median_delay_sec,
      activeAlertsCount: telemetry.active_alerts.length
    });
  }

  if (legSummaries.length === 0) {
    return {
      forwardEta: baselineForwardEta,
      planMode: basePlanMode,
      liveTelemetry: null
    };
  }

  const totalLiveDelayAdjustmentSec = Math.min(
    GTFSRT_MAX_LIVE_ADJUSTMENT_SEC,
    Math.max(0, rawSumDelaySec)
  );

  const liveTelemetry: PlanLiveTelemetrySummary = {
    status: hasLiveStatus ? "live" : "no_vehicles",
    feedTimestamp: new Date(newestFeedMs).toISOString(),
    polledAt: new Date(newestPolledMs).toISOString(),
    totalLiveDelayAdjustmentSec,
    approachingVehicleCount,
    activeVehicleCount,
    activeAlertsCount: activeAlertHeaders.length,
    activeAlertHeaders,
    legs: legSummaries
  };

  if (totalLiveDelayAdjustmentSec === 0) {
    return {
      forwardEta: baselineForwardEta,
      planMode: basePlanMode,
      liveTelemetry
    };
  }

  const scale = rawSumDelaySec > 0 ? totalLiveDelayAdjustmentSec / rawSumDelaySec : 0;
  let remainingDelaySec = totalLiveDelayAdjustmentSec;
  const allocatedDelaySecBySeq = new Map<number, number>();
  const positiveSeqs = Array.from(rawLegDelaySecBySeq.entries()).filter(([, d]) => d > 0);
  for (let i = 0; i < positiveSeqs.length; i += 1) {
    const [seq, rawDelay] = positiveSeqs[i]!;
    const allocated =
      i === positiveSeqs.length - 1
        ? remainingDelaySec
        : Math.min(remainingDelaySec, Math.round(rawDelay * scale));
    allocatedDelaySecBySeq.set(seq, allocated);
    remainingDelaySec -= allocated;
  }

  let cumulativeShiftSec = 0;
  const adjustedLegs: ForwardLegBreakdown[] = baselineForwardEta.legs.map((leg) => {
    const legDelaySec = allocatedDelaySecBySeq.get(leg.seq) ?? 0;
    const legDelayMin = legDelaySec / 60;
    const startSec = leg.startSec + cumulativeShiftSec;
    cumulativeShiftSec += legDelaySec;
    const endSec = leg.endSec + cumulativeShiftSec;
    const startParts = toForwardClockPartsSec(startSec);
    const endParts = toForwardClockPartsSec(endSec);

    if (legDelaySec === 0) {
      return {
        ...leg,
        startSec,
        endSec,
        startClock: startParts.clock,
        endClock: endParts.clock,
        startDayOffset: startParts.dayOffset,
        endDayOffset: endParts.dayOffset
      };
    }

    return {
      ...leg,
      startSec,
      endSec,
      startClock: startParts.clock,
      endClock: endParts.clock,
      startDayOffset: startParts.dayOffset,
      endDayOffset: endParts.dayOffset,
      waitMeanMin: leg.waitMeanMin + legDelayMin,
      totalLegMeanMin: leg.totalLegMeanMin + legDelayMin
    };
  });

  const totalLiveDelayMin = totalLiveDelayAdjustmentSec / 60;
  const shiftForwardClock = (
    sec: number | null,
    dayOffset: number
  ): { normalizedSec: number | null; clock: string | null; dayOffset: number } => {
    if (sec === null) {
      return { normalizedSec: null, clock: null, dayOffset: 0 };
    }
    const raw = dayOffset * SECONDS_PER_DAY + sec + totalLiveDelayAdjustmentSec;
    return toForwardClockPartsSec(raw);
  };

  const expectedParts = shiftForwardClock(
    baselineForwardEta.expectedArrivalSec,
    baselineForwardEta.expectedArrivalDayOffset
  );
  const bufferedParts = shiftForwardClock(
    baselineForwardEta.bufferedArrivalSec,
    baselineForwardEta.bufferedArrivalDayOffset
  );
  const safeParts = shiftForwardClock(
    baselineForwardEta.safeArrivalSec,
    baselineForwardEta.safeArrivalDayOffset
  );

  const adjustedForwardEta: ForwardEtaResult = {
    ...baselineForwardEta,
    expectedArrivalSec: expectedParts.normalizedSec,
    expectedArrivalClock: expectedParts.clock,
    expectedArrivalDayOffset: expectedParts.dayOffset,
    bufferedArrivalSec: bufferedParts.normalizedSec,
    bufferedArrivalClock: bufferedParts.clock,
    bufferedArrivalDayOffset: bufferedParts.dayOffset,
    safeArrivalSec: safeParts.normalizedSec,
    safeArrivalClock: safeParts.clock,
    safeArrivalDayOffset: safeParts.dayOffset,
    totalExpectedMin: baselineForwardEta.totalExpectedMin + totalLiveDelayMin,
    totalBudgetMin: baselineForwardEta.totalBudgetMin + totalLiveDelayMin,
    legs: adjustedLegs
  };

  return {
    forwardEta: adjustedForwardEta,
    planMode: "live_adjusted",
    liveTelemetry
  };
}

function shouldRescheduleExactPendingRow(params: {
  existing: NotificationOutboxRow;
  plannedScheduledFor: Date;
  commute: CommuteWithLegs["commute"];
  planMode: PlanMode;
}): boolean {
  const prevPayload = params.existing.payload_json as Partial<NotificationAlertPayload>;
  const prevAlertFixedSec =
    typeof prevPayload.alertFixedSec === "number" ? prevPayload.alertFixedSec : null;
  const prevScheduleMode: CommuteScheduleMode =
    prevPayload.scheduleMode === "forward" ? "forward" : "backward";
  const prevTargetDepartureSec =
    typeof prevPayload.targetDepartureSec === "number" ? prevPayload.targetDepartureSec : null;
  const prevInactive = prevPayload.mode === "inactive_service";
  const nextInactive = params.planMode === "inactive_service";

  const anchorChanged =
    params.commute.schedule_mode === "forward"
      ? prevTargetDepartureSec !== params.commute.target_departure_sec
      : prevPayload.targetArrivalSec !== params.commute.target_arrival_sec;

  const configOrServiceChanged =
    prevScheduleMode !== params.commute.schedule_mode ||
    anchorChanged ||
    prevPayload.alertLeadMin !== params.commute.alert_lead_min ||
    prevAlertFixedSec !== params.commute.alert_fixed_sec ||
    prevInactive !== nextInactive;

  if (configOrServiceChanged) {
    return true;
  }

  const prevScheduledMs = new Date(params.existing.scheduled_for).getTime();
  const nextScheduledMs = params.plannedScheduledFor.getTime();
  const shiftMs = Math.abs(nextScheduledMs - prevScheduledMs);
  return shiftMs >= LIVE_RESCHEDULE_DEBOUNCE_SEC * 1000;
}

/**
 * Executes a single multi-tenant deterministic schedule evaluation tick:
 * 1. Computes current Bogota date/time via `toBogotaDateParts(now)`.
 * 2. Loads per-user `holiday_overrides`, resolves each user's `ServiceDayInfo`,
 *    and collects the distinct `dayGroup`s required across all active users.
 * 3. Loads shared GTFS route/profile data alongside per-user commutes, calibration states,
 *    and verified notification channels in one compact batch.
 * 4. For each enabled commute active on its owner's `serviceDay.dayOfWeek`:
 *    - Runs `computeBackwardSchedule()` using that user's own `holiday_overrides` and
 *      `leg_calibration_state` plus the shared global `route_leg_profiles`.
 *    - Upserts `public.commute_plans_today` stamped with `commute.user_id`.
 *    - Enqueues idempotent staged alerts (`t30`, `t10`, `t0`, `scheduled`, or
 *      `inactive_service`) strictly to THAT user's active & verified channels.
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
  const overridesByUserId = new Map<string, HolidayOverride[]>();
  for (const row of rawOverrides) {
    const list = overridesByUserId.get(row.user_id) ?? [];
    list.push({
      holidayDate: row.holiday_date,
      isHoliday: row.is_holiday,
      reason: row.reason,
      cicloviaOverride: row.ciclovia_override
    });
    overridesByUserId.set(row.user_id, list);
  }

  const nextServiceDate = addDaysToIsoDate(serviceDate, 1);
  const defaultServiceDay = resolveServiceDay(serviceDate, []);
  const defaultNextServiceDay = resolveServiceDay(nextServiceDate, []);
  const serviceDayByUserId = new Map<string, ServiceDayInfo>();
  const distinctDayGroups = new Set<DayGroup>([
    defaultServiceDay.dayGroup,
    defaultNextServiceDay.dayGroup
  ]);
  for (const [userId, userOverrides] of overridesByUserId.entries()) {
    const userServiceDay = resolveServiceDay(serviceDate, userOverrides);
    const userNextServiceDay = resolveServiceDay(nextServiceDate, userOverrides);
    serviceDayByUserId.set(userId, userServiceDay);
    distinctDayGroups.add(userServiceDay.dayGroup);
    distinctDayGroups.add(userNextServiceDay.dayGroup);
  }

  const ctx = await loadEvaluationContext(
    deps.sql,
    Array.from(distinctDayGroups),
    serviceDate
  );
  const skippedCommuteIds = new Set<string>(ctx.skippedCommuteIds);

  const activeChannelsByUserId = new Map<string, NotificationChannelRow[]>();
  for (const channel of ctx.activeChannels) {
    const list = activeChannelsByUserId.get(channel.user_id) ?? [];
    list.push(channel);
    activeChannelsByUserId.set(channel.user_id, list);
  }

  const profileMap = buildProfileSnapshotMap(ctx.legProfiles);
  const calibrationMap = buildCalibrationSnapshotMap(ctx.calibrationStates);

  let activeCommutesCount = 0;
  let plansUpsertedCount = 0;
  let notificationsEvaluatedCount = 0;
  let notificationsEnqueuedCount = 0;
  let notificationsDeduplicatedCount = 0;
  let notificationsRescheduledCount = 0;
  let skippedCommutesCount = 0;
  let liveAdjustedPlansCount = 0;
  let liveTelemetryAppliedCount = 0;

  const nowMs = now.getTime();

  // Pass 1: compute per-user deterministic baseline schedules and identify commutes inside pre-departure window.
  type EvaluatedBaselineCommute =
    | {
        kind: "backward";
        entry: CommuteWithLegs;
        baselineSchedule: ScheduleResult;
        targetArrivalUtc: Date;
        baselineLeaveAt: Date;
        inPreDepartureWindow: boolean;
      }
    | {
        kind: "forward";
        entry: CommuteWithLegs;
        baselineForwardEta: ForwardEtaResult;
        targetArrivalUtc: Date;
        baselineLeaveAt: Date;
        inPreDepartureWindow: boolean;
      };

  const evaluatedCommutes: EvaluatedBaselineCommute[] = [];
  const windowRouteIds = new Set<string>();

  for (const entry of ctx.commutes) {
    const { commute } = entry;
    const userOverrides = overridesByUserId.get(commute.user_id) ?? [];
    const userServiceDay = serviceDayByUserId.get(commute.user_id) ?? defaultServiceDay;

    if (!isCommuteActiveOnDay(commute.active_days_mask, userServiceDay.dayOfWeek)) {
      continue;
    }

    activeCommutesCount += 1;
    const mappedLegsResult = mapCommuteLegsToSchedulerInput(entry, ctx.routesById);
    if (!mappedLegsResult.ok) {
      skippedCommutesCount += 1;
      deps.logger?.warn("evaluator", "Skipping commute with incomplete leg definitions", {
        commuteId: commute.id,
        userId: commute.user_id,
        commuteName: commute.name,
        reason: mappedLegsResult.reason
      });
      continue;
    }

    if (commute.schedule_mode === "forward" && commute.target_departure_sec !== null) {
      const baselineForwardEta = computeForwardEta(
        {
          departureSec: commute.target_departure_sec,
          serviceDate,
          holidayOverrides: userOverrides,
          legs: mappedLegsResult.legs,
          safetyMarginMin: commute.safety_margin_min,
          zSkew: Number(commute.z_skew)
        },
        profileMap,
        calibrationMap
      );

      const baselineLeaveAt = bogotaServiceDateSecToUtcDate(
        serviceDate,
        commute.target_departure_sec,
        0
      );

      const targetArrivalUtc =
        baselineForwardEta.expectedArrivalSec !== null
          ? bogotaServiceDateSecToUtcDate(
              serviceDate,
              baselineForwardEta.expectedArrivalSec,
              baselineForwardEta.expectedArrivalDayOffset
            )
          : baselineLeaveAt;

      const inPreDepartureWindow =
        baselineForwardEta.mode !== "inactive_service" &&
        baselineForwardEta.expectedArrivalSec !== null &&
        isInsidePreDepartureWindow(now, baselineLeaveAt);

      if (inPreDepartureWindow) {
        for (const leg of entry.legs) {
          if (leg.leg_type === "transit" && leg.route_id !== null) {
            windowRouteIds.add(leg.route_id);
          }
        }
      }

      evaluatedCommutes.push({
        kind: "forward",
        entry,
        baselineForwardEta,
        targetArrivalUtc,
        baselineLeaveAt,
        inPreDepartureWindow
      });
      continue;
    }

    const baselineSchedule = computeBackwardSchedule(
      {
        targetArrivalSec: commute.target_arrival_sec,
        serviceDate,
        holidayOverrides: userOverrides,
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

    const baselineLeaveAt =
      baselineSchedule.mode === "inactive_service" ||
      baselineSchedule.recommendedLeaveSec === null
        ? targetArrivalUtc
        : bogotaServiceDateSecToUtcDate(
            serviceDate,
            baselineSchedule.recommendedLeaveSec,
            baselineSchedule.previousDayOffset
          );

    const inPreDepartureWindow =
      baselineSchedule.mode !== "inactive_service" &&
      baselineSchedule.recommendedLeaveSec !== null &&
      isInsidePreDepartureWindow(now, baselineLeaveAt);

    if (inPreDepartureWindow) {
      for (const leg of entry.legs) {
        if (leg.leg_type === "transit" && leg.route_id !== null) {
          windowRouteIds.add(leg.route_id);
        }
      }
    }

    evaluatedCommutes.push({
      kind: "backward",
      entry,
      baselineSchedule,
      targetArrivalUtc,
      baselineLeaveAt,
      inPreDepartureWindow
    });
  }

  // Batch-load canonical route patterns and fresh GTFS-RT telemetry only when commutes are inside window.
  const patternsByRouteId = new Map<string, TrackedRoutePatternRow[]>();
  const telemetryByKey = new Map<string, GtfsRtLegTelemetryRow>();

  if (windowRouteIds.size > 0) {
    const patterns = await listTrackedRoutePatternsByRouteIds(
      deps.sql,
      Array.from(windowRouteIds)
    );
    for (const pattern of patterns) {
      const list = patternsByRouteId.get(pattern.route_id) ?? [];
      list.push(pattern);
      patternsByRouteId.set(pattern.route_id, list);
    }

    const telemetryKeys: GtfsRtTelemetryKey[] = [];
    for (const item of evaluatedCommutes) {
      if (!item.inPreDepartureWindow) {
        continue;
      }
      for (const leg of item.entry.legs) {
        if (
          leg.leg_type !== "transit" ||
          leg.route_id === null ||
          leg.origin_stop_id === null ||
          leg.dest_stop_id === null
        ) {
          continue;
        }
        const resolved = resolveCanonicalPatternForLeg(
          patternsByRouteId.get(leg.route_id) ?? [],
          leg.origin_stop_id,
          leg.dest_stop_id
        );
        telemetryKeys.push({
          routeId: leg.route_id,
          directionId: resolved.directionId,
          originStopId: leg.origin_stop_id
        });
      }
    }

    if (telemetryKeys.length > 0) {
      const rows = await listGtfsRtLegTelemetryForKeys(deps.sql, telemetryKeys);
      for (const row of rows) {
        if (isFreshGtfsRtTelemetryRow(row, now)) {
          telemetryByKey.set(
            buildGtfsRtTelemetryKey({
              routeId: row.route_id,
              directionId: row.direction_id,
              originStopId: row.origin_stop_id
            }),
            row
          );
        }
      }
    }
  }

  // Pass 2: apply live telemetry (if fresh inside window), persist plan, and reconcile outbox.
  for (const item of evaluatedCommutes) {
    const { entry, targetArrivalUtc, baselineLeaveAt, inPreDepartureWindow } = item;
    const { commute } = entry;

    const freshTelemetryByLegSeq = new Map<number, GtfsRtLegTelemetryRow>();
    if (inPreDepartureWindow && telemetryByKey.size > 0) {
      for (const leg of entry.legs) {
        if (
          leg.leg_type !== "transit" ||
          leg.route_id === null ||
          leg.origin_stop_id === null ||
          leg.dest_stop_id === null
        ) {
          continue;
        }
        const resolved = resolveCanonicalPatternForLeg(
          patternsByRouteId.get(leg.route_id) ?? [],
          leg.origin_stop_id,
          leg.dest_stop_id
        );
        const key = buildGtfsRtTelemetryKey({
          routeId: leg.route_id,
          directionId: resolved.directionId,
          originStopId: leg.origin_stop_id
        });
        const telemetryRow = telemetryByKey.get(key);
        if (telemetryRow) {
          freshTelemetryByLegSeq.set(leg.seq, telemetryRow);
        }
      }
    }

    let planMode: PlanMode;
    let liveTelemetry: PlanLiveTelemetrySummary | null;
    let computedLeaveAt: Date;
    let breakdownPayload: JsonObject;
    let evaluatedResult: ScheduleResult | ForwardEtaResult;
    let forwardEtaApplied: ForwardEtaResult | null = null;
    let backwardScheduleApplied: ScheduleResult | null = null;

    if (item.kind === "forward") {
      const applied = applyLiveTelemetryToForwardEta({
        baselineForwardEta: item.baselineForwardEta,
        entry,
        routesById: ctx.routesById,
        freshTelemetryByLegSeq
      });

      forwardEtaApplied = applied.forwardEta;
      evaluatedResult = applied.forwardEta;
      planMode = applied.planMode;
      liveTelemetry = applied.liveTelemetry;
      computedLeaveAt = baselineLeaveAt;
      breakdownPayload = (
        liveTelemetry !== null
          ? { ...applied.forwardEta, scheduleMode: "forward", liveTelemetry }
          : { ...applied.forwardEta, scheduleMode: "forward" }
      ) as unknown as JsonObject;
    } else {
      const applied = applyLiveTelemetryToSchedule({
        baselineSchedule: item.baselineSchedule,
        entry,
        routesById: ctx.routesById,
        freshTelemetryByLegSeq
      });

      backwardScheduleApplied = applied.schedule;
      evaluatedResult = applied.schedule;
      planMode = applied.planMode;
      liveTelemetry = applied.liveTelemetry;
      computedLeaveAt =
        applied.schedule.mode === "inactive_service" || applied.schedule.recommendedLeaveSec === null
          ? targetArrivalUtc
          : liveTelemetry !== null && liveTelemetry.totalLiveDelayAdjustmentSec > 0
            ? bogotaServiceDateSecToUtcDate(
                serviceDate,
                applied.schedule.recommendedLeaveSec,
                applied.schedule.previousDayOffset
              )
            : baselineLeaveAt;
      breakdownPayload =
        liveTelemetry !== null
          ? ({ ...applied.schedule, liveTelemetry } as unknown as JsonObject)
          : (applied.schedule as unknown as JsonObject);
    }

    if (liveTelemetry !== null) {
      liveTelemetryAppliedCount += 1;
    }
    if (planMode === "live_adjusted") {
      liveAdjustedPlansCount += 1;
    }

    const upsertedPlan = await upsertCommutePlanToday(deps.sql, {
      userId: commute.user_id,
      commuteId: commute.id,
      serviceDate,
      computedLeaveAt,
      mode: planMode,
      breakdownJson: breakdownPayload
    });
    plansUpsertedCount += 1;

    if (skippedCommuteIds.has(commute.id)) {
      deps.logger?.info("evaluator", "Skipping alerts for commute marked skipped today", {
        commuteId: commute.id,
        userId: commute.user_id,
        planId: upsertedPlan.id,
        serviceDate
      });
      continue;
    }

    const pendingRows = await listPendingOutboxForCommuteDate(
      deps.sql,
      commute.id,
      serviceDate,
      commute.user_id
    );

    const userChannels = activeChannelsByUserId.get(commute.user_id) ?? [];

    if (userChannels.length === 0) {
      if (pendingRows.length > 0) {
        await deletePendingOutboxRowsByIds(
          deps.sql,
          pendingRows.map((row) => row.id)
        );
      }
      continue;
    }

    const plannedStages = computePlannedAlertStages({
      serviceDate,
      targetArrivalUtc,
      computedLeaveAt,
      schedule: evaluatedResult,
      alertLeadMin: commute.alert_lead_min,
      alertFixedSec: commute.alert_fixed_sec
    });

    const pendingByChannel = new Map<string, NotificationOutboxRow[]>();
    for (const row of pendingRows) {
      const list = pendingByChannel.get(row.channel_id) ?? [];
      list.push(row);
      pendingByChannel.set(row.channel_id, list);
    }

    const retainedPendingIds = new Set<string>();

    for (const channel of userChannels) {
      const channelPending = pendingByChannel.get(channel.id) ?? [];
      const pendingByDedupeKey = new Map<string, NotificationOutboxRow>();
      for (const row of channelPending) {
        pendingByDedupeKey.set(row.dedupe_key, row);
      }

      const activeChannelDedupeKeys = new Set<string>();
      for (const planned of plannedStages) {
        const isPast = planned.exclusiveCutoff
          ? nowMs >= planned.graceCutoffMs
          : nowMs > planned.graceCutoffMs;
        if (!isPast) {
          activeChannelDedupeKeys.add(
            buildNotificationDedupeKey(commute.id, serviceDate, planned.stage, channel.id)
          );
        }
      }

      const consumedChannelPendingIds = new Set<string>();

      for (const planned of plannedStages) {
        const isPast = planned.exclusiveCutoff
          ? nowMs >= planned.graceCutoffMs
          : nowMs > planned.graceCutoffMs;
        if (isPast) {
          continue;
        }

        const dueNow = nowMs >= planned.scheduledFor.getTime();
        const dedupeKey = buildNotificationDedupeKey(
          commute.id,
          serviceDate,
          planned.stage,
          channel.id
        );
        const payload =
          forwardEtaApplied !== null
            ? buildForwardAlertPayload(
                upsertedPlan.id,
                commute.id,
                commute.name,
                serviceDate,
                planned.stage,
                planMode,
                forwardEtaApplied,
                entry,
                ctx.routesById,
                liveTelemetry
              )
            : buildAlertPayload(
                upsertedPlan.id,
                commute.id,
                commute.name,
                serviceDate,
                planned.stage,
                planMode,
                backwardScheduleApplied!,
                entry,
                ctx.routesById,
                liveTelemetry
              );

        const exactPending = pendingByDedupeKey.get(dedupeKey);
        if (exactPending) {
          consumedChannelPendingIds.add(exactPending.id);
          retainedPendingIds.add(exactPending.id);

          if (
            shouldRescheduleExactPendingRow({
              existing: exactPending,
              plannedScheduledFor: planned.scheduledFor,
              commute,
              planMode
            })
          ) {
            const prevScheduledMs = new Date(exactPending.scheduled_for).getTime();
            const nextScheduledMs = planned.scheduledFor.getTime();
            const rescheduled = await reschedulePendingOutboxRow(deps.sql, {
              id: exactPending.id,
              dedupeKey,
              payloadJson: payload as unknown as JsonObject,
              scheduledFor: planned.scheduledFor
            });
            if (rescheduled !== null && prevScheduledMs !== nextScheduledMs) {
              notificationsRescheduledCount += 1;
            }
          }

          if (dueNow) {
            notificationsEvaluatedCount += 1;
            notificationsDeduplicatedCount += 1;
          }
          continue;
        }

        if (planned.isPrimary) {
          const reusablePending = channelPending.find(
            (row) =>
              !consumedChannelPendingIds.has(row.id) &&
              !activeChannelDedupeKeys.has(row.dedupe_key)
          );
          if (reusablePending) {
            const rescheduled = await reschedulePendingOutboxRow(deps.sql, {
              id: reusablePending.id,
              dedupeKey,
              payloadJson: payload as unknown as JsonObject,
              scheduledFor: planned.scheduledFor
            });
            if (rescheduled !== null) {
              consumedChannelPendingIds.add(reusablePending.id);
              retainedPendingIds.add(reusablePending.id);
              notificationsRescheduledCount += 1;
              if (dueNow) {
                notificationsEvaluatedCount += 1;
                notificationsDeduplicatedCount += 1;
              }
              continue;
            }

            // Target dedupeKey already exists (e.g. already sent); do not duplicate
            // and allow the obsolete pending row to be cleaned up below.
            if (dueNow) {
              notificationsEvaluatedCount += 1;
              notificationsDeduplicatedCount += 1;
            }
            continue;
          }
        }

        if (dueNow) {
          notificationsEvaluatedCount += 1;
          const inserted = await enqueueNotification(deps.sql, {
            userId: commute.user_id,
            dedupeKey,
            channelId: channel.id,
            payloadJson: payload as unknown as JsonObject,
            scheduledFor: planned.scheduledFor
          });

          if (inserted !== null) {
            notificationsEnqueuedCount += 1;
          } else {
            notificationsDeduplicatedCount += 1;
          }
        }
      }
    }

    const obsoletePendingIds = pendingRows
      .filter((row) => !retainedPendingIds.has(row.id))
      .map((row) => row.id);
    if (obsoletePendingIds.length > 0) {
      await deletePendingOutboxRowsByIds(deps.sql, obsoletePendingIds);
    }
  }

  const durationMs = Date.now() - startedAt;

  await upsertWorkerHeartbeat(deps.sql, {
    workerName,
    gtfsRtLive: liveTelemetryAppliedCount > 0,
    metaJson: {
      service_date: serviceDate,
      day_group: defaultServiceDay.dayGroup,
      day_of_week: defaultServiceDay.dayOfWeek,
      enabled_commutes: ctx.commutes.length,
      active_commutes: activeCommutesCount,
      plans_upserted: plansUpsertedCount,
      live_telemetry_applied: liveTelemetryAppliedCount,
      live_adjusted_plans: liveAdjustedPlansCount,
      notifications_enqueued: notificationsEnqueuedCount,
      notifications_deduplicated: notificationsDeduplicatedCount,
      notifications_rescheduled: notificationsRescheduledCount,
      skipped_commutes: skippedCommutesCount,
      active_channels: ctx.activeChannels.length,
      duration_ms: durationMs
    }
  });

  const summary: EvaluatorTickSummary = {
    serviceDate,
    dayGroup: defaultServiceDay.dayGroup,
    dayOfWeek: defaultServiceDay.dayOfWeek,
    enabledCommutesCount: ctx.commutes.length,
    activeCommutesCount,
    plansUpsertedCount,
    notificationsEvaluatedCount,
    notificationsEnqueuedCount,
    notificationsDeduplicatedCount,
    notificationsRescheduledCount,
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
