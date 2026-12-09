import {
  CALIBRATION_SIGMA_MIN_SAMPLES,
  SECONDS_PER_DAY,
  buildCalibrationKey,
  buildProfileKey,
  computeBackwardSchedule,
  computeForwardEta,
  formatClockWithDayOffset,
  resolveServiceDay,
  type CommuteLegInput,
  type DayGroup,
  type ForwardEtaResult,
  ForwardEtaResultSchema,
  type HolidayOverride,
  type LegCalibrationSnapshot,
  type LegProfileSnapshot,
  type LegType,
  type ObservationStatus,
  type ScheduleResult,
  ScheduleResultSchema,
  type ServiceDayInfo,
  type TransitSystem
} from "@transmitracker/core";

/**
 * Canonical non-holiday anchor dates for each GTFS service day group so dry-run
 * simulations can override dayGroup + Ciclovia deterministically via
 * `computeBackwardSchedule()`.
 */
export const SIMULATION_ANCHOR_DATES: Readonly<Record<DayGroup, string>> = {
  weekday: "2026-03-11",
  saturday: "2026-03-14",
  sunday_holiday: "2026-03-15"
};

export interface CommutePlanCommuteRecord {
  id: string;
  name: string;
  schedule_mode?: "backward" | "forward" | undefined;
  target_arrival_sec: number;
  target_departure_sec?: number | null | undefined;
  active_days_mask: number;
  safety_margin_min: number;
  z_skew: number | string;
  enabled: boolean;
}

export interface CommutePlanLegRecord {
  id: string;
  commute_id: string;
  seq: number;
  leg_type: LegType;
  route_id: string | null;
  origin_stop_id: string | null;
  dest_stop_id: string | null;
  default_minutes: number | string;
  cv_h_prior: number | string | null;
  initial_bias_min: number | string | null;
  ciclovia_surcharge_min: number | string | null;
}

export interface PlanTrackedRouteRecord {
  route_id: string;
  short_name: string;
  system: TransitSystem;
}

export interface PlanTrackedStopRecord {
  stop_id: string;
  code: string | null;
  name: string;
}

export interface RouteLegProfileRecord {
  route_id: string;
  origin_stop_id: string;
  dest_stop_id: string;
  day_group: DayGroup;
  hour_bucket: number;
  sched_headway_min: number | string | null;
  sched_runtime_min: number | string | null;
  first_dep_sec: number | null;
  last_dep_sec: number | null;
  operates: boolean;
}

export interface LegCalibrationStateRecord {
  leg_id: string;
  day_group: DayGroup;
  hour_bucket: number;
  n_valid: number;
  ewma_bias_min: number | string;
  robust_sigma_min: number | string;
  rolling_p85_min: number | string | null;
  updated_at: string;
}

export interface LegObservationRecord {
  id: string;
  plan_id: string | null;
  leg_id: string;
  day_group: DayGroup;
  hour_bucket: number;
  raw_minutes: number | string;
  sched_minutes: number | string;
  status: ObservationStatus;
  recorded_at: string;
}

/**
 * Matches worker `isCommuteActiveOnDay` bitmask convention:
 * `(activeDaysMask & (1 << dayOfWeek)) !== 0` where `0 = Sunday .. 6 = Saturday`.
 */
export function isCommuteActiveOnDay(activeDaysMask: number, dayOfWeek: number): boolean {
  if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
    throw new RangeError(`dayOfWeek must be an integer 0..6, received: ${String(dayOfWeek)}`);
  }
  return (activeDaysMask & (1 << dayOfWeek)) !== 0;
}

/**
 * Safely parses `commute_plans_today.breakdown_json` (whether returned as a JSONB
 * object or double-encoded string) against `ScheduleResultSchema`.
 */
export function parsePersistedScheduleResult(raw: unknown): ScheduleResult | null {
  let candidate: unknown = raw;

  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
      if (typeof candidate === "string") {
        candidate = JSON.parse(candidate);
      }
    } catch {
      return null;
    }
  }

  const parsed = ScheduleResultSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/**
 * Safely parses `commute_plans_today.breakdown_json` for departure-anchored
 * (`schedule_mode = 'forward'`) commutes against `ForwardEtaResultSchema`.
 */
export function parsePersistedForwardEtaResult(raw: unknown): ForwardEtaResult | null {
  let candidate: unknown = raw;

  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
      if (typeof candidate === "string") {
        candidate = JSON.parse(candidate);
      }
    } catch {
      return null;
    }
  }

  const parsed = ForwardEtaResultSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/**
 * Converts database `commute_legs` rows + route/stop metadata into `CommuteLegInput[]`
 * consumed by `computeBackwardSchedule()`.
 */
export function buildSchedulerLegsFromRecords(
  legs: readonly CommutePlanLegRecord[],
  routesById: Readonly<Record<string, PlanTrackedRouteRecord>>,
  stopsById: Readonly<Record<string, PlanTrackedStopRecord>>
): { ok: true; legs: CommuteLegInput[] } | { ok: false; reason: string } {
  if (legs.length === 0) {
    return { ok: false, reason: "Commute has no legs configured." };
  }

  const ordered = [...legs].sort((a, b) => a.seq - b.seq);
  const mapped: CommuteLegInput[] = [];

  for (const leg of ordered) {
    const defaultMinutes = Number(leg.default_minutes);
    if (!Number.isFinite(defaultMinutes) || defaultMinutes < 0) {
      return { ok: false, reason: `Leg ${String(leg.seq)} has an invalid default_minutes value.` };
    }

    if (leg.leg_type === "walk" || leg.leg_type === "transfer") {
      mapped.push({
        id: leg.id,
        seq: leg.seq,
        legType: leg.leg_type,
        label: leg.leg_type === "walk" ? "Walk" : "Transfer",
        defaultMinutes
      });
      continue;
    }

    if (!leg.route_id || !leg.origin_stop_id || !leg.dest_stop_id) {
      return {
        ok: false,
        reason: `Transit leg ${String(leg.seq)} is missing route or stop references.`
      };
    }

    const route = routesById[leg.route_id];
    if (!route) {
      return {
        ok: false,
        reason: `Transit leg ${String(leg.seq)} references unknown route ${leg.route_id}.`
      };
    }

    const originName = stopsById[leg.origin_stop_id]?.name ?? leg.origin_stop_id;
    const destName = stopsById[leg.dest_stop_id]?.name ?? leg.dest_stop_id;

    const cvHPrior =
      leg.cv_h_prior !== null && Number.isFinite(Number(leg.cv_h_prior))
        ? Number(leg.cv_h_prior)
        : undefined;
    const initialBiasMin =
      leg.initial_bias_min !== null && Number.isFinite(Number(leg.initial_bias_min))
        ? Number(leg.initial_bias_min)
        : undefined;
    const cicloviaSurchargeMin =
      leg.ciclovia_surcharge_min !== null && Number.isFinite(Number(leg.ciclovia_surcharge_min))
        ? Number(leg.ciclovia_surcharge_min)
        : undefined;

    mapped.push({
      id: leg.id,
      seq: leg.seq,
      legType: "transit",
      label: `${route.short_name} (${originName} -> ${destName})`,
      routeId: leg.route_id,
      routeShortName: route.short_name,
      system: route.system,
      originStopId: leg.origin_stop_id,
      destStopId: leg.dest_stop_id,
      defaultMinutes,
      ...(cvHPrior !== undefined && cvHPrior > 0 ? { cvHPrior } : {}),
      ...(initialBiasMin !== undefined ? { initialBiasMin } : {}),
      ...(cicloviaSurchargeMin !== undefined && cicloviaSurchargeMin >= 0
        ? { cicloviaSurchargeMin }
        : {})
    });
  }

  return { ok: true, legs: mapped };
}

/**
 * Builds a JSON-serializable profile lookup table keyed by `buildProfileKey()`.
 */
export function buildProfileLookupRecord(
  rows: readonly RouteLegProfileRecord[]
): Record<string, LegProfileSnapshot> {
  const map: Record<string, LegProfileSnapshot> = {};

  for (const row of rows) {
    const key = buildProfileKey({
      routeId: row.route_id,
      originStopId: row.origin_stop_id,
      destStopId: row.dest_stop_id,
      dayGroup: row.day_group,
      hourBucket: row.hour_bucket
    });

    const schedHeadwayMin =
      row.sched_headway_min !== null && Number(row.sched_headway_min) > 0
        ? Number(row.sched_headway_min)
        : null;
    const schedRuntimeMin =
      row.sched_runtime_min !== null && Number(row.sched_runtime_min) > 0
        ? Number(row.sched_runtime_min)
        : null;

    map[key] = {
      routeId: row.route_id,
      originStopId: row.origin_stop_id,
      destStopId: row.dest_stop_id,
      dayGroup: row.day_group,
      hourBucket: row.hour_bucket,
      operates: row.operates,
      schedHeadwayMin,
      schedRuntimeMin,
      firstDepSec: row.first_dep_sec,
      lastDepSec: row.last_dep_sec
    };
  }

  return map;
}

/**
 * Builds a JSON-serializable calibration lookup table keyed by `buildCalibrationKey()`.
 */
export function buildCalibrationLookupRecord(
  rows: readonly LegCalibrationStateRecord[]
): Record<string, LegCalibrationSnapshot> {
  const map: Record<string, LegCalibrationSnapshot> = {};

  for (const row of rows) {
    const key = buildCalibrationKey({
      legId: row.leg_id,
      dayGroup: row.day_group,
      hourBucket: row.hour_bucket
    });

    const rollingP85Min =
      row.rolling_p85_min !== null && Number(row.rolling_p85_min) > 0
        ? Number(row.rolling_p85_min)
        : null;

    map[key] = {
      nValid: row.n_valid,
      ewmaBiasMin: Number(row.ewma_bias_min),
      robustSigmaMin: Math.max(0, Number(row.robust_sigma_min)),
      rollingP85Min
    };
  }

  return map;
}

export interface DryRunSimulationParams {
  legs: readonly CommuteLegInput[];
  profileLookup: Readonly<Record<string, LegProfileSnapshot>>;
  calibrationLookup: Readonly<Record<string, LegCalibrationSnapshot>>;
  targetArrivalSec: number;
  dayGroup: DayGroup;
  cicloviaActive: boolean;
  safetyMarginMin: number;
  zSkew: number;
  useCalibration: boolean;
  serviceDate?: string | null | undefined;
  holidayOverrides?: readonly HolidayOverride[] | undefined;
}

export type SimulationDateResolutionReason =
  | "selected_date"
  | "empty_date"
  | "invalid_date"
  | "day_group_override";

export interface ResolvedSimulationDate {
  effectiveServiceDate: string;
  isSyntheticRepresentativeDate: boolean;
  reason: SimulationDateResolutionReason;
}

/**
 * Resolves the exact ISO service date passed into `computeBackwardSchedule()`
 * during dry-run simulation:
 * - Uses the user's exact selected `serviceDate` whenever it is a valid ISO
 *   date whose resolved Colombia service day group matches `dayGroup`.
 * - Falls back to `SIMULATION_ANCHOR_DATES[dayGroup]` only when the user
 *   clears/leaves the date empty, enters an invalid date, or explicitly toggles
 *   a `dayGroup` override that differs from the selected calendar date.
 */
export function resolveSimulationServiceDate(params: {
  selectedServiceDate?: string | null | undefined;
  dayGroup: DayGroup;
  holidayOverrides?: readonly HolidayOverride[] | undefined;
}): ResolvedSimulationDate {
  const trimmed = params.selectedServiceDate?.trim() ?? "";
  if (trimmed.length === 0) {
    return {
      effectiveServiceDate: SIMULATION_ANCHOR_DATES[params.dayGroup],
      isSyntheticRepresentativeDate: true,
      reason: "empty_date"
    };
  }

  try {
    const resolved = resolveServiceDay(trimmed, params.holidayOverrides);
    if (resolved.dayGroup === params.dayGroup) {
      return {
        effectiveServiceDate: trimmed,
        isSyntheticRepresentativeDate: false,
        reason: "selected_date"
      };
    }

    return {
      effectiveServiceDate: SIMULATION_ANCHOR_DATES[params.dayGroup],
      isSyntheticRepresentativeDate: true,
      reason: "day_group_override"
    };
  } catch {
    return {
      effectiveServiceDate: SIMULATION_ANCHOR_DATES[params.dayGroup],
      isSyntheticRepresentativeDate: true,
      reason: "invalid_date"
    };
  }
}

interface SharedSimulationPrepParams {
  legs: readonly CommuteLegInput[];
  dayGroup: DayGroup;
  cicloviaActive: boolean;
  useCalibration: boolean;
  serviceDate?: string | null | undefined;
  holidayOverrides?: readonly HolidayOverride[] | undefined;
}

function prepareSimulationInputs(params: SharedSimulationPrepParams): {
  effectiveServiceDate: string;
  effectiveOverrides: HolidayOverride[] | undefined;
  sanitizedLegs: CommuteLegInput[];
} {
  const resolvedDate = resolveSimulationServiceDate({
    selectedServiceDate: params.serviceDate,
    dayGroup: params.dayGroup,
    holidayOverrides: params.holidayOverrides
  });

  let effectiveOverrides: HolidayOverride[] | undefined;
  if (!resolvedDate.isSyntheticRepresentativeDate) {
    const naturalServiceDay = resolveServiceDay(
      resolvedDate.effectiveServiceDate,
      params.holidayOverrides
    );
    if (naturalServiceDay.defaultCicloviaActive === params.cicloviaActive) {
      effectiveOverrides = params.holidayOverrides ? [...params.holidayOverrides] : undefined;
    } else {
      effectiveOverrides = [
        ...(params.holidayOverrides ?? []).filter(
          (entry) => entry.holidayDate !== resolvedDate.effectiveServiceDate
        ),
        {
          holidayDate: resolvedDate.effectiveServiceDate,
          isHoliday: naturalServiceDay.isHoliday,
          reason:
            naturalServiceDay.holidayName ??
            `Dry-run simulation Ciclovia override (${params.dayGroup})`,
          cicloviaOverride: params.cicloviaActive
        }
      ];
    }
  } else {
    effectiveOverrides = [
      ...(params.holidayOverrides ?? []).filter(
        (entry) => entry.holidayDate !== resolvedDate.effectiveServiceDate
      ),
      {
        holidayDate: resolvedDate.effectiveServiceDate,
        isHoliday: params.dayGroup === "sunday_holiday",
        reason: `Dry-run simulation (${params.dayGroup})`,
        cicloviaOverride: params.cicloviaActive
      }
    ];
  }

  const sanitizedLegs: CommuteLegInput[] = params.useCalibration
    ? [...params.legs]
    : params.legs.map((leg) => {
        if (leg.legType !== "transit") {
          return leg;
        }
        return {
          ...leg,
          calibration: null
        };
      });

  return {
    effectiveServiceDate: resolvedDate.effectiveServiceDate,
    effectiveOverrides,
    sanitizedLegs
  };
}

/**
 * Executes a pure client/server dry-run backward schedule simulation using
 * `@transmitracker/core` (`computeBackwardSchedule()`). Zero database writes.
 */
export function simulateCommuteSchedule(params: DryRunSimulationParams): ScheduleResult {
  const prepared = prepareSimulationInputs(params);

  return computeBackwardSchedule(
    {
      targetArrivalSec: params.targetArrivalSec,
      serviceDate: prepared.effectiveServiceDate,
      ...(prepared.effectiveOverrides !== undefined
        ? { holidayOverrides: prepared.effectiveOverrides }
        : {}),
      legs: prepared.sanitizedLegs,
      safetyMarginMin: params.safetyMarginMin,
      zSkew: params.zSkew
    },
    params.profileLookup,
    params.useCalibration ? params.calibrationLookup : {}
  );
}

export interface ForwardEtaSimulationParams {
  legs: readonly CommuteLegInput[];
  profileLookup: Readonly<Record<string, LegProfileSnapshot>>;
  calibrationLookup: Readonly<Record<string, LegCalibrationSnapshot>>;
  departureSec: number;
  dayGroup: DayGroup;
  cicloviaActive: boolean;
  safetyMarginMin: number;
  zSkew: number;
  useCalibration: boolean;
  serviceDate?: string | null | undefined;
  holidayOverrides?: readonly HolidayOverride[] | undefined;
}

/**
 * Executes a pure client/server dry-run forward ETA simulation using
 * `@transmitracker/core` (`computeForwardEta()`). Zero database writes.
 */
export function simulateForwardEta(params: ForwardEtaSimulationParams): ForwardEtaResult {
  const prepared = prepareSimulationInputs(params);

  return computeForwardEta(
    {
      departureSec: params.departureSec,
      serviceDate: prepared.effectiveServiceDate,
      ...(prepared.effectiveOverrides !== undefined
        ? { holidayOverrides: prepared.effectiveOverrides }
        : {}),
      legs: prepared.sanitizedLegs,
      safetyMarginMin: params.safetyMarginMin,
      zSkew: params.zSkew
    },
    params.profileLookup,
    params.useCalibration ? params.calibrationLookup : {}
  );
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function addDaysIsoDate(isoDate: string, days: number): string {
  const match = ISO_DATE_RE.exec(isoDate);
  if (!match) {
    throw new RangeError(`Invalid ISO date "${isoDate}". Expected YYYY-MM-DD.`);
  }
  const date = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  );
  date.setUTCDate(date.getUTCDate() + days);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function preferredDayGroupFromMask(activeDaysMask: number): DayGroup {
  if ((activeDaysMask & 62) !== 0) {
    return "weekday";
  }
  if ((activeDaysMask & 64) !== 0) {
    return "saturday";
  }
  return "sunday_holiday";
}

function isScheduledOperatingDay(
  activeDaysMask: number,
  serviceDay: ServiceDayInfo
): boolean {
  if (!isCommuteActiveOnDay(activeDaysMask, serviceDay.dayOfWeek)) {
    return false;
  }
  // Treat statutory/overridden holidays as non-scheduled for weekday/Saturday-only commutes
  if (serviceDay.isHoliday && !isCommuteActiveOnDay(activeDaysMask, 0)) {
    return false;
  }
  return true;
}

export interface SimulatorBaselineContext {
  serviceDate: string;
  serviceDay: ServiceDayInfo;
  dayGroup: DayGroup;
  cicloviaActive: boolean;
  usedFallbackScheduledDay: boolean;
}

/**
 * Resolves the active baseline calendar date and service day for the simulator.
 * When opened on a non-scheduled day (e.g., Sunday for a Mon-Fri commute),
 * advances cleanly to the commute's next scheduled active day so baseline
 * comparisons stay meaningful.
 */
export function resolveSimulatorBaselineContext(params: {
  todayIsoDate: string;
  activeDaysMask: number;
  holidayOverrides?: readonly HolidayOverride[] | undefined;
}): SimulatorBaselineContext {
  const todayInfo = resolveServiceDay(params.todayIsoDate, params.holidayOverrides);

  if (isScheduledOperatingDay(params.activeDaysMask, todayInfo)) {
    return {
      serviceDate: params.todayIsoDate,
      serviceDay: todayInfo,
      dayGroup: todayInfo.dayGroup,
      cicloviaActive: todayInfo.defaultCicloviaActive,
      usedFallbackScheduledDay: false
    };
  }

  for (let offset = 1; offset <= 14; offset += 1) {
    const candidateDate = addDaysIsoDate(params.todayIsoDate, offset);
    const candidateInfo = resolveServiceDay(candidateDate, params.holidayOverrides);
    if (isScheduledOperatingDay(params.activeDaysMask, candidateInfo)) {
      return {
        serviceDate: candidateDate,
        serviceDay: candidateInfo,
        dayGroup: candidateInfo.dayGroup,
        cicloviaActive: candidateInfo.defaultCicloviaActive,
        usedFallbackScheduledDay: true
      };
    }
  }

  const fallbackDayGroup = preferredDayGroupFromMask(params.activeDaysMask);
  const fallbackDate = SIMULATION_ANCHOR_DATES[fallbackDayGroup];
  const fallbackInfo = resolveServiceDay(fallbackDate, params.holidayOverrides);

  return {
    serviceDate: fallbackDate,
    serviceDay: fallbackInfo,
    dayGroup: fallbackDayGroup,
    cicloviaActive: fallbackDayGroup === "sunday_holiday",
    usedFallbackScheduledDay: true
  };
}

export interface SimulatorBaselineScheduleParams {
  legs: readonly CommuteLegInput[];
  profileLookup: Readonly<Record<string, LegProfileSnapshot>>;
  calibrationLookup: Readonly<Record<string, LegCalibrationSnapshot>>;
  baselineTargetArrivalSec: number;
  baselineDayGroup: DayGroup;
  baselineCicloviaActive: boolean;
  baselineSafetyMarginMin: number;
  baselineZSkew: number;
  baselineServiceDate?: string | null | undefined;
  activeDaysMask?: number | undefined;
  selectedDayGroup?: DayGroup | undefined;
  selectedCicloviaActive?: boolean | undefined;
  selectedServiceDate?: string | null | undefined;
  holidayOverrides?: readonly HolidayOverride[] | undefined;
}

/**
 * Computes the backward simulator baseline schedule resiliently:
 * 1. If `activeDaysMask` and a valid `baselineServiceDate` are provided, resolves
 *    against the commute's active scheduled day (avoiding inactive Sunday baselines
 *    on Mon-Fri commutes).
 * 2. If the primary baseline still evaluates to `inactive_service` while the
 *    currently selected simulator service day has active profiles, computes the
 *    baseline on the selected service day using the commute's saved rule parameters
 *    so `vs baseline` deltas remain informative.
 */
export function computeSimulatorBaselineSchedule(
  params: SimulatorBaselineScheduleParams
): ScheduleResult {
  let primaryServiceDate = params.baselineServiceDate;
  let primaryDayGroup = params.baselineDayGroup;
  let primaryCicloviaActive = params.baselineCicloviaActive;

  if (
    params.activeDaysMask !== undefined &&
    params.baselineServiceDate &&
    ISO_DATE_RE.test(params.baselineServiceDate.trim())
  ) {
    try {
      const ctx = resolveSimulatorBaselineContext({
        todayIsoDate: params.baselineServiceDate.trim(),
        activeDaysMask: params.activeDaysMask,
        holidayOverrides: params.holidayOverrides
      });
      primaryServiceDate = ctx.serviceDate;
      primaryDayGroup = ctx.dayGroup;
      primaryCicloviaActive = ctx.cicloviaActive;
    } catch {
      // Fall back to explicit baseline params when date is invalid
    }
  }

  const primary = simulateCommuteSchedule({
    legs: params.legs,
    profileLookup: params.profileLookup,
    calibrationLookup: params.calibrationLookup,
    targetArrivalSec: params.baselineTargetArrivalSec,
    dayGroup: primaryDayGroup,
    cicloviaActive: primaryCicloviaActive,
    safetyMarginMin: params.baselineSafetyMarginMin,
    zSkew: params.baselineZSkew,
    useCalibration: true,
    serviceDate: primaryServiceDate,
    holidayOverrides: params.holidayOverrides
  });

  if (primary.mode !== "inactive_service") {
    return primary;
  }

  // Fallback to selected service day so baseline delta stays meaningful when active profiles exist there
  if (params.selectedDayGroup !== undefined) {
    const selectedFallback = simulateCommuteSchedule({
      legs: params.legs,
      profileLookup: params.profileLookup,
      calibrationLookup: params.calibrationLookup,
      targetArrivalSec: params.baselineTargetArrivalSec,
      dayGroup: params.selectedDayGroup,
      cicloviaActive:
        params.selectedCicloviaActive ?? params.selectedDayGroup === "sunday_holiday",
      safetyMarginMin: params.baselineSafetyMarginMin,
      zSkew: params.baselineZSkew,
      useCalibration: true,
      serviceDate: params.selectedServiceDate,
      holidayOverrides: params.holidayOverrides
    });

    if (selectedFallback.mode !== "inactive_service") {
      return selectedFallback;
    }
  }

  return primary;
}

export { formatClockWithDayOffset };

/**
 * Formats a minute duration cleanly with fixed decimals (e.g. "12.5m").
 */
export function formatMinutesDecimal(value: number, decimals = 1): string {
  if (!Number.isFinite(value)) {
    return "--";
  }
  return `${value.toFixed(decimals)}m`;
}

/**
 * Formats a signed minute bias or residual delta (e.g. "+2.4m", "-1.1m", "0.0m").
 */
export function formatSignedMinutes(value: number, decimals = 1): string {
  if (!Number.isFinite(value)) {
    return "--";
  }
  const rounded = Number(value.toFixed(decimals));
  if (Object.is(rounded, -0) || rounded === 0) {
    return `0.${"0".repeat(decimals)}m`;
  }
  const sign = rounded > 0 ? "+" : "-";
  return `${sign}${Math.abs(rounded).toFixed(decimals)}m`;
}

export interface ScheduleLeaveDelta {
  deltaMin: number | null;
  label: string;
  direction: "earlier" | "later" | "same" | "unavailable";
}

/**
 * Computes the signed departure time difference (simulated - baseline) in minutes.
 * Negative values mean leaving earlier; positive values mean leaving later.
 */
export function computeLeaveTimeDelta(
  simulated: Pick<ScheduleResult, "recommendedLeaveSec" | "previousDayOffset">,
  baseline: Pick<ScheduleResult, "recommendedLeaveSec" | "previousDayOffset">
): ScheduleLeaveDelta {
  if (
    simulated.recommendedLeaveSec === null ||
    baseline.recommendedLeaveSec === null
  ) {
    return {
      deltaMin: null,
      label: "N/A",
      direction: "unavailable"
    };
  }

  const simTotalSec =
    simulated.previousDayOffset * SECONDS_PER_DAY + simulated.recommendedLeaveSec;
  const baseTotalSec =
    baseline.previousDayOffset * SECONDS_PER_DAY + baseline.recommendedLeaveSec;
  const deltaMin = (simTotalSec - baseTotalSec) / 60;
  const rounded = Math.round(deltaMin * 10) / 10;

  if (Math.abs(rounded) < 0.05) {
    return {
      deltaMin: 0,
      label: "0.0m (same)",
      direction: "same"
    };
  }

  if (rounded < 0) {
    return {
      deltaMin: rounded,
      label: `${rounded.toFixed(1)}m earlier`,
      direction: "earlier"
    };
  }

  return {
    deltaMin: rounded,
    label: `+${rounded.toFixed(1)}m later`,
    direction: "later"
  };
}

/**
 * Formats an unbounded local seconds-of-day value (which may be negative or >= 86400
 * during overnight backward propagation) as "HH:MM".
 */
export function formatNormalizedClockHHMM(seconds: number): string {
  if (!Number.isFinite(seconds)) {
    return "--:--";
  }
  const floored = Math.floor(seconds);
  const mod = ((floored % SECONDS_PER_DAY) + SECONDS_PER_DAY) % SECONDS_PER_DAY;
  const hours = Math.floor(mod / 3600);
  const minutes = Math.floor((mod % 3600) / 60);
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

export interface CalibrationDashboardSummary {
  totalTransitLegs: number;
  calibratedLegsCount: number;
  warmingLegsCount: number;
  theoreticalOnlyLegsCount: number;
  minSamplesThreshold: number;
  totalObservationsCount: number;
  statusCounts: {
    accepted: number;
    clamped: number;
    rejected_outlier: number;
  };
}

/**
 * Aggregates per-leg calibration readiness and observation classification counts
 * for the `/calibration` dashboard using `@transmitracker/core`'s exact
 * `CALIBRATION_SIGMA_MIN_SAMPLES` threshold.
 */
export function summarizeCalibrationDashboard(
  transitLegIds: readonly string[],
  calibrationStates: readonly Pick<LegCalibrationStateRecord, "leg_id" | "n_valid">[],
  observations: readonly Pick<LegObservationRecord, "status">[],
  totalObservationsOverride?: number
): CalibrationDashboardSummary {
  const maxNValidByLeg = new Map<string, number>();

  for (const state of calibrationStates) {
    const prev = maxNValidByLeg.get(state.leg_id) ?? 0;
    if (state.n_valid > prev) {
      maxNValidByLeg.set(state.leg_id, state.n_valid);
    }
  }

  let calibratedLegsCount = 0;
  let warmingLegsCount = 0;
  let theoreticalOnlyLegsCount = 0;

  for (const legId of transitLegIds) {
    const bestN = maxNValidByLeg.get(legId) ?? 0;
    if (bestN >= CALIBRATION_SIGMA_MIN_SAMPLES) {
      calibratedLegsCount += 1;
    } else if (bestN > 0) {
      warmingLegsCount += 1;
    } else {
      theoreticalOnlyLegsCount += 1;
    }
  }

  const statusCounts = {
    accepted: 0,
    clamped: 0,
    rejected_outlier: 0
  };

  for (const obs of observations) {
    if (obs.status === "accepted") {
      statusCounts.accepted += 1;
    } else if (obs.status === "clamped") {
      statusCounts.clamped += 1;
    } else if (obs.status === "rejected_outlier") {
      statusCounts.rejected_outlier += 1;
    }
  }

  return {
    totalTransitLegs: transitLegIds.length,
    calibratedLegsCount,
    warmingLegsCount,
    theoreticalOnlyLegsCount,
    minSamplesThreshold: CALIBRATION_SIGMA_MIN_SAMPLES,
    totalObservationsCount:
      totalObservationsOverride !== undefined
        ? Math.max(totalObservationsOverride, observations.length)
        : observations.length,
    statusCounts
  };
}

export type SimulatorDirection = "backward" | "forward";

export interface SimulatorQueryParams {
  mode: SimulatorDirection;
  leaveNow: boolean;
}

function firstQueryValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

/**
 * Parses URL search parameters for `/commutes/[id]/simulator`:
 * - `mode=forward` -> `"forward"`, any other or missing value -> `"backward"`
 * - `now=1` -> `leaveNow: true` (only effective when combined with `mode=forward`)
 */
export function parseSimulatorQueryParams(
  searchParams?: {
    mode?: string | string[] | undefined;
    now?: string | string[] | undefined;
  } | null
): SimulatorQueryParams {
  const rawMode = firstQueryValue(searchParams?.mode)?.trim().toLowerCase();
  const rawNow = firstQueryValue(searchParams?.now)?.trim().toLowerCase();

  const mode: SimulatorDirection = rawMode === "forward" ? "forward" : "backward";
  const leaveNow = mode === "forward" && rawNow === "1";

  return { mode, leaveNow };
}
