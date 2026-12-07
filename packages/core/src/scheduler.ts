import { z } from "zod";
import {
  DayGroupSchema,
  HolidayOverrideSchema,
  isCicloviaWindowActive,
  resolveServiceDay,
  type DayGroup,
  type ServiceDayInfo
} from "./holidays.js";
import {
  SECONDS_PER_DAY,
  formatLocalClock,
  secondsToHourBucket
} from "./time.js";

/**
 * Default headway threshold (minutes) above which the scheduler switches from
 * the Osuna-Newell frequency regime to the discrete-dispatch regime.
 */
export const DEFAULT_DISCRETE_HEADWAY_THRESHOLD_MIN = 15;

/**
 * Default earliness buffer (minutes) before a discrete scheduled departure.
 */
export const DEFAULT_DISCRETE_EARLINESS_MIN = 4;

/**
 * Default skewness-adjusted reliability multiplier (~P90 target reliability).
 */
export const DEFAULT_Z_SKEW = 1.4;

/**
 * Minimum allowed mean in-vehicle travel time (minutes) after bias adjustments.
 */
export const MIN_TRAVEL_MEAN_MIN = 0.5;

/**
 * Minimum valid empirical samples required before using robustSigmaMin.
 */
export const CALIBRATION_SIGMA_MIN_SAMPLES = 5;

/**
 * Minimum divisor floor for cancellation-rate headway inflation (1 - r_cancel >= 0.5).
 */
export const CANCELLATION_DIVISOR_FLOOR = 0.5;

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export const TransitSystemSchema = z.enum([
  "troncal",
  "zonal_urbano",
  "zonal_complementario",
  "zonal_especial",
  "alimentador",
  "dual",
  "transmicable"
]);
export type TransitSystem = z.infer<typeof TransitSystemSchema>;

export const LegTypeSchema = z.enum(["walk", "transfer", "transit"]);
export type LegType = z.infer<typeof LegTypeSchema>;

export const ScheduleModeSchema = z.enum([
  "calibrated_schedule",
  "theoretical_schedule",
  "inactive_service"
]);
export type ScheduleMode = z.infer<typeof ScheduleModeSchema>;

export const WaitRegimeSchema = z.enum([
  "none",
  "frequency",
  "discrete_dispatch"
]);
export type WaitRegime = z.infer<typeof WaitRegimeSchema>;

export interface SystemPrior {
  readonly defaultCvH: number;
  readonly defaultTravelSigmaRatio: number;
  readonly isZonal: boolean;
}

/**
 * Closed-form system priors by TransMilenio/SITP subsystem.
 */
export const SYSTEM_PRIORS: Readonly<Record<TransitSystem, SystemPrior>> = {
  troncal: {
    defaultCvH: 0.3,
    defaultTravelSigmaRatio: 0.12,
    isZonal: false
  },
  dual: {
    defaultCvH: 0.3,
    defaultTravelSigmaRatio: 0.12,
    isZonal: false
  },
  alimentador: {
    defaultCvH: 0.4,
    defaultTravelSigmaRatio: 0.15,
    isZonal: false
  },
  zonal_urbano: {
    defaultCvH: 0.55,
    defaultTravelSigmaRatio: 0.18,
    isZonal: true
  },
  zonal_complementario: {
    defaultCvH: 0.55,
    defaultTravelSigmaRatio: 0.18,
    isZonal: true
  },
  zonal_especial: {
    defaultCvH: 0.55,
    defaultTravelSigmaRatio: 0.18,
    isZonal: true
  },
  transmicable: {
    defaultCvH: 0.2,
    defaultTravelSigmaRatio: 0.08,
    isZonal: false
  }
};

/**
 * Returns true if the subsystem belongs to SITP zonal mixed-traffic service
 * (subject to Bogota Ciclovia surcharges).
 */
export function isZonalTransitSystem(system: TransitSystem): boolean {
  return SYSTEM_PRIORS[system].isZonal;
}

export const LegCalibrationSnapshotSchema = z.object({
  nValid: z.number().int().min(0),
  ewmaBiasMin: z.number().finite(),
  robustSigmaMin: z.number().finite().min(0),
  rollingP85Min: z.number().finite().positive().nullable().optional()
});
export type LegCalibrationSnapshot = z.infer<typeof LegCalibrationSnapshotSchema>;

export const LegProfileSnapshotSchema = z.object({
  routeId: z.string().min(1).optional(),
  originStopId: z.string().min(1).optional(),
  destStopId: z.string().min(1).optional(),
  dayGroup: DayGroupSchema.optional(),
  hourBucket: z.number().int().min(0).max(23).optional(),
  operates: z.boolean(),
  schedHeadwayMin: z.number().finite().positive().nullable().optional(),
  schedRuntimeMin: z.number().finite().positive().nullable().optional(),
  firstDepSec: z.number().int().min(0).nullable().optional(),
  lastDepSec: z.number().int().min(0).nullable().optional(),
  scheduledDeparturesSec: z.array(z.number().int().min(0)).optional(),
  cancellationRate: z.number().finite().min(0).max(1).optional()
});
export type LegProfileSnapshot = z.infer<typeof LegProfileSnapshotSchema>;

const WalkOrTransferLegBase = {
  id: z.string().min(1).optional(),
  seq: z.number().int().min(1),
  label: z.string().min(1).optional(),
  defaultMinutes: z.number().finite().min(0)
};

export const WalkLegInputSchema = z.object({
  ...WalkOrTransferLegBase,
  legType: z.literal("walk")
});
export type WalkLegInput = z.infer<typeof WalkLegInputSchema>;

export const TransferLegInputSchema = z.object({
  ...WalkOrTransferLegBase,
  legType: z.literal("transfer")
});
export type TransferLegInput = z.infer<typeof TransferLegInputSchema>;

export const WalkOrTransferLegInputSchema = z.discriminatedUnion("legType", [
  WalkLegInputSchema,
  TransferLegInputSchema
]);
export type WalkOrTransferLegInput = z.infer<typeof WalkOrTransferLegInputSchema>;

export const TransitLegInputSchema = z.object({
  id: z.string().min(1).optional(),
  seq: z.number().int().min(1),
  legType: z.literal("transit"),
  label: z.string().min(1).optional(),
  routeId: z.string().min(1),
  routeShortName: z.string().min(1).optional(),
  system: TransitSystemSchema,
  originStopId: z.string().min(1),
  destStopId: z.string().min(1),
  defaultMinutes: z.number().finite().min(0),
  cvHPrior: z.number().finite().positive().optional(),
  initialBiasMin: z.number().finite().optional(),
  travelSigmaOverrideMin: z.number().finite().positive().optional(),
  cicloviaSurchargeMin: z.number().finite().min(0).optional(),
  cancellationRate: z.number().finite().min(0).max(1).optional(),
  calibration: LegCalibrationSnapshotSchema.nullable().optional()
});
export type TransitLegInput = z.infer<typeof TransitLegInputSchema>;

export const CommuteLegInputSchema = z.discriminatedUnion("legType", [
  WalkLegInputSchema,
  TransferLegInputSchema,
  TransitLegInputSchema
]);
export type CommuteLegInput = z.infer<typeof CommuteLegInputSchema>;

export const SchedulerInputSchema = z
  .object({
    targetArrivalSec: z.number().int().min(0).max(SECONDS_PER_DAY - 1),
    serviceDate: z.string().regex(ISO_DATE_PATTERN, "Expected YYYY-MM-DD date"),
    holidayOverrides: z.array(HolidayOverrideSchema).optional(),
    legs: z.array(CommuteLegInputSchema).min(1),
    safetyMarginMin: z.number().finite().min(0).default(0),
    zSkew: z.number().finite().positive().default(DEFAULT_Z_SKEW),
    discreteHeadwayThresholdMin: z
      .number()
      .finite()
      .positive()
      .default(DEFAULT_DISCRETE_HEADWAY_THRESHOLD_MIN),
    discreteEarlinessMin: z
      .number()
      .finite()
      .min(0)
      .default(DEFAULT_DISCRETE_EARLINESS_MIN)
  })
  .superRefine((data, ctx) => {
    const seenSeq = new Set<number>();
    for (let index = 0; index < data.legs.length; index += 1) {
      const leg = data.legs[index];
      if (!leg) {
        continue;
      }
      if (seenSeq.has(leg.seq)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate leg seq value: ${String(leg.seq)}`,
          path: ["legs", index, "seq"]
        });
      }
      seenSeq.add(leg.seq);
    }
  });

export type SchedulerInput = z.input<typeof SchedulerInputSchema>;
export type ParsedSchedulerInput = z.output<typeof SchedulerInputSchema>;

export const ServiceDayInfoSchema = z.object({
  serviceDate: z.string().regex(ISO_DATE_PATTERN),
  dayOfWeek: z.number().int().min(0).max(6),
  dayGroup: DayGroupSchema,
  isHoliday: z.boolean(),
  holidayName: z.string().nullable(),
  source: z.enum(["override", "statutory", "regular"]),
  defaultCicloviaActive: z.boolean()
});

export const InactiveLegReasonCodeSchema = z.enum([
  "missing_profile",
  "route_not_operating",
  "missing_headway",
  "before_first_departure",
  "after_last_departure",
  "no_feasible_departure"
]);
export type InactiveLegReasonCode = z.infer<typeof InactiveLegReasonCodeSchema>;

export const InactiveLegReasonSchema = z.object({
  seq: z.number().int().min(1),
  legId: z.string().nullable(),
  routeId: z.string().min(1),
  routeShortName: z.string().nullable(),
  originStopId: z.string().min(1),
  destStopId: z.string().min(1),
  serviceDate: z.string().regex(ISO_DATE_PATTERN).optional(),
  dayGroup: DayGroupSchema,
  hourBucket: z.number().int().min(0).max(23),
  code: InactiveLegReasonCodeSchema,
  message: z.string().min(1)
});
export type InactiveLegReason = z.infer<typeof InactiveLegReasonSchema>;

export const LegBreakdownSchema = z.object({
  seq: z.number().int().min(1),
  legId: z.string().nullable(),
  legType: LegTypeSchema,
  label: z.string().nullable(),
  operates: z.boolean(),
  requiredArrivalSec: z.number().finite(),
  requiredStartSec: z.number().finite(),
  travelMeanMin: z.number().finite().min(0),
  travelSigmaMin: z.number().finite().min(0),
  travelVarianceMin2: z.number().finite().min(0),
  waitRegime: WaitRegimeSchema,
  waitMeanMin: z.number().finite().min(0),
  waitSigmaMin: z.number().finite().min(0),
  waitVarianceMin2: z.number().finite().min(0),
  earlinessBufferMin: z.number().finite().min(0),
  scheduleSlackMin: z.number().finite().min(0),
  totalLegMeanMin: z.number().finite().min(0),
  routeId: z.string().nullable(),
  routeShortName: z.string().nullable(),
  system: TransitSystemSchema.nullable(),
  originStopId: z.string().nullable(),
  destStopId: z.string().nullable(),
  hourBucket: z.number().int().min(0).max(23).nullable(),
  schedHeadwayMin: z.number().finite().positive().nullable(),
  cancellationRate: z.number().finite().min(0).max(1).nullable(),
  effectiveHeadwayMin: z.number().finite().positive().nullable(),
  cvHUsed: z.number().finite().positive().nullable(),
  baseTravelMin: z.number().finite().min(0).nullable(),
  biasMin: z.number().finite().nullable(),
  cicloviaSurchargeMin: z.number().finite().min(0).nullable(),
  cicloviaApplied: z.boolean(),
  usedCalibrationBias: z.boolean(),
  usedCalibrationSigma: z.boolean(),
  selectedDepartureSec: z.number().finite().nullable()
});
export type LegBreakdown = z.infer<typeof LegBreakdownSchema>;

export const ScheduleResultSchema = z.object({
  mode: ScheduleModeSchema,
  serviceDay: ServiceDayInfoSchema,
  targetArrivalSec: z.number().int().min(0).max(SECONDS_PER_DAY - 1),
  recommendedLeaveSec: z.number().int().min(0).max(SECONDS_PER_DAY - 1).nullable(),
  recommendedLeaveClock: z.string().nullable(),
  previousDayOffset: z.number().int(),
  totalMeanMin: z.number().finite().min(0),
  rssSigmaMin: z.number().finite().min(0),
  reliabilityBufferMin: z.number().finite().min(0),
  safetyMarginMin: z.number().finite().min(0),
  totalBudgetedMin: z.number().finite().min(0),
  zSkew: z.number().finite().positive(),
  legs: z.array(LegBreakdownSchema),
  inactiveReasons: z.array(InactiveLegReasonSchema)
});
export type ScheduleResult = z.infer<typeof ScheduleResultSchema>;

export const ForwardEtaModeSchema = z.enum([
  "calibrated",
  "theoretical",
  "inactive_service"
]);
export type ForwardEtaMode = z.infer<typeof ForwardEtaModeSchema>;

export const ForwardEtaInputSchema = z
  .object({
    departureSec: z.number().int().min(0).max(SECONDS_PER_DAY - 1),
    serviceDate: z.string().regex(ISO_DATE_PATTERN, "Expected YYYY-MM-DD date"),
    holidayOverrides: z.array(HolidayOverrideSchema).optional(),
    legs: z.array(CommuteLegInputSchema).min(1),
    safetyMarginMin: z.number().finite().min(0).default(0),
    zSkew: z.number().finite().positive().default(DEFAULT_Z_SKEW),
    discreteHeadwayThresholdMin: z
      .number()
      .finite()
      .positive()
      .default(DEFAULT_DISCRETE_HEADWAY_THRESHOLD_MIN),
    discreteEarlinessMin: z
      .number()
      .finite()
      .min(0)
      .default(DEFAULT_DISCRETE_EARLINESS_MIN)
  })
  .superRefine((data, ctx) => {
    const seenSeq = new Set<number>();
    for (let index = 0; index < data.legs.length; index += 1) {
      const leg = data.legs[index];
      if (!leg) {
        continue;
      }
      if (seenSeq.has(leg.seq)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate leg seq value: ${String(leg.seq)}`,
          path: ["legs", index, "seq"]
        });
      }
      seenSeq.add(leg.seq);
    }
  });

export type ForwardEtaInput = z.input<typeof ForwardEtaInputSchema>;
export type ParsedForwardEtaInput = z.output<typeof ForwardEtaInputSchema>;

export const ForwardLegBreakdownSchema = z.object({
  seq: z.number().int().min(1),
  legId: z.string().nullable(),
  legType: LegTypeSchema,
  label: z.string().nullable(),
  operates: z.boolean(),
  startSec: z.number().finite(),
  endSec: z.number().finite(),
  startClock: z.string(),
  endClock: z.string(),
  startDayOffset: z.number().int().min(0),
  endDayOffset: z.number().int().min(0),
  travelMeanMin: z.number().finite().min(0),
  travelSigmaMin: z.number().finite().min(0),
  travelVarianceMin2: z.number().finite().min(0),
  waitRegime: WaitRegimeSchema,
  waitMeanMin: z.number().finite().min(0),
  waitSigmaMin: z.number().finite().min(0),
  waitVarianceMin2: z.number().finite().min(0),
  earlinessBufferMin: z.number().finite().min(0),
  scheduleSlackMin: z.number().finite().min(0),
  totalLegMeanMin: z.number().finite().min(0),
  routeId: z.string().nullable(),
  routeShortName: z.string().nullable(),
  system: TransitSystemSchema.nullable(),
  originStopId: z.string().nullable(),
  destStopId: z.string().nullable(),
  resolvedServiceDate: z.string().regex(ISO_DATE_PATTERN).nullable(),
  resolvedDayGroup: DayGroupSchema.nullable(),
  hourBucket: z.number().int().min(0).max(23).nullable(),
  schedHeadwayMin: z.number().finite().positive().nullable(),
  cancellationRate: z.number().finite().min(0).max(1).nullable(),
  effectiveHeadwayMin: z.number().finite().positive().nullable(),
  cvHUsed: z.number().finite().positive().nullable(),
  baseTravelMin: z.number().finite().min(0).nullable(),
  biasMin: z.number().finite().nullable(),
  cicloviaSurchargeMin: z.number().finite().min(0).nullable(),
  cicloviaApplied: z.boolean(),
  usedCalibrationBias: z.boolean(),
  usedCalibrationSigma: z.boolean(),
  selectedDepartureSec: z.number().finite().nullable()
});
export type ForwardLegBreakdown = z.infer<typeof ForwardLegBreakdownSchema>;

export const ForwardEtaResultSchema = z.object({
  mode: ForwardEtaModeSchema,
  serviceDay: ServiceDayInfoSchema,
  departureSec: z.number().int().min(0).max(SECONDS_PER_DAY - 1),
  departureClock: z.string(),
  expectedArrivalSec: z.number().int().min(0).max(SECONDS_PER_DAY - 1).nullable(),
  expectedArrivalClock: z.string().nullable(),
  expectedArrivalDayOffset: z.number().int().min(0),
  bufferedArrivalSec: z.number().int().min(0).max(SECONDS_PER_DAY - 1).nullable(),
  bufferedArrivalClock: z.string().nullable(),
  bufferedArrivalDayOffset: z.number().int().min(0),
  safeArrivalSec: z.number().int().min(0).max(SECONDS_PER_DAY - 1).nullable(),
  safeArrivalClock: z.string().nullable(),
  safeArrivalDayOffset: z.number().int().min(0),
  totalExpectedMin: z.number().finite().min(0),
  rssSigmaMin: z.number().finite().min(0),
  rssBufferMin: z.number().finite().min(0),
  safetyMarginMin: z.number().finite().min(0),
  totalBudgetMin: z.number().finite().min(0),
  zSkew: z.number().finite().positive(),
  legs: z.array(ForwardLegBreakdownSchema),
  inactiveReasons: z.array(InactiveLegReasonSchema)
});
export type ForwardEtaResult = z.infer<typeof ForwardEtaResultSchema>;

export interface ProfileLookupKey {
  readonly routeId: string;
  readonly originStopId: string;
  readonly destStopId: string;
  readonly dayGroup: DayGroup;
  readonly hourBucket: number;
}

export type ProfileLookupFn = (
  key: ProfileLookupKey
) => LegProfileSnapshot | null | undefined;

export type ProfileLookup =
  | ProfileLookupFn
  | ReadonlyMap<string, LegProfileSnapshot>
  | Readonly<Record<string, LegProfileSnapshot | undefined>>;

export interface CalibrationLookupKey {
  readonly legId: string;
  readonly dayGroup: DayGroup;
  readonly hourBucket: number;
}

export type CalibrationLookupFn = (
  key: CalibrationLookupKey
) => LegCalibrationSnapshot | null | undefined;

export type CalibrationLookup =
  | CalibrationLookupFn
  | ReadonlyMap<string, LegCalibrationSnapshot>
  | Readonly<Record<string, LegCalibrationSnapshot | undefined>>;

/**
 * Builds the canonical map key for route leg profiles.
 */
export function buildProfileKey(key: ProfileLookupKey): string {
  return `${key.routeId}|${key.originStopId}|${key.destStopId}|${key.dayGroup}|${String(key.hourBucket)}`;
}

/**
 * Builds the canonical map key for leg calibration snapshots.
 */
export function buildCalibrationKey(key: CalibrationLookupKey): string {
  return `${key.legId}|${key.dayGroup}|${String(key.hourBucket)}`;
}

/**
 * Computes closed-form Osuna-Newell / Gamma inspection-paradox wait mean,
 * variance, and standard deviation (all in minutes / minutes^2).
 */
export function computeOsunaNewellWait(
  effectiveHeadwayMin: number,
  cvH: number
): { meanMin: number; varianceMin2: number; sigmaMin: number } {
  if (!Number.isFinite(effectiveHeadwayMin) || effectiveHeadwayMin <= 0) {
    throw new RangeError(
      `effectiveHeadwayMin must be a positive finite number, received: ${String(effectiveHeadwayMin)}`
    );
  }
  if (!Number.isFinite(cvH) || cvH <= 0) {
    throw new RangeError(`cvH must be a positive finite number, received: ${String(cvH)}`);
  }

  const cvSq = cvH * cvH;
  const meanMin = (effectiveHeadwayMin / 2) * (1 + cvSq);
  const varianceMin2 =
    (effectiveHeadwayMin * effectiveHeadwayMin * (1 + cvSq) * (1 + 5 * cvSq)) / 12;
  const sigmaMin = Math.sqrt(varianceMin2);

  return { meanMin, varianceMin2, sigmaMin };
}

function normalizeSecondsOfDay(seconds: number): number {
  const mod = seconds % SECONDS_PER_DAY;
  return mod < 0 ? mod + SECONDS_PER_DAY : mod;
}

/**
 * Formats an HH:MM clock string with an optional day-offset suffix
 * (e.g., "00:20 (+1d)" or "23:40 (-1d)").
 */
export function formatClockWithDayOffset(clock: string, dayOffset: number): string {
  if (dayOffset > 0) {
    return `${clock} (+${String(dayOffset)}d)`;
  }
  if (dayOffset < 0) {
    return `${clock} (${String(dayOffset)}d)`;
  }
  return clock;
}

function addDaysToIsoDate(isoDate: string, days: number): string {
  const match = ISO_DATE_PATTERN.exec(isoDate);
  if (!match) {
    throw new Error(`Invalid ISO date format: "${isoDate}". Expected "YYYY-MM-DD".`);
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

function toForwardClockParts(rawSec: number): {
  normalizedSec: number;
  clock: string;
  dayOffset: number;
} {
  const floored = Math.floor(rawSec + 1e-6);
  const dayOffset = Math.max(0, Math.floor(floored / SECONDS_PER_DAY));
  const normalizedSec = normalizeSecondsOfDay(floored);
  return {
    normalizedSec,
    clock: formatLocalClock(normalizedSec),
    dayOffset
  };
}

function resolveProfile(
  lookup: ProfileLookup,
  key: ProfileLookupKey
): LegProfileSnapshot | null {
  const raw =
    typeof lookup === "function"
      ? lookup(key)
      : lookup instanceof Map
        ? lookup.get(buildProfileKey(key))
        : (lookup as Readonly<Record<string, LegProfileSnapshot | undefined>>)[
            buildProfileKey(key)
          ];

  if (raw === null || raw === undefined) {
    return null;
  }

  return LegProfileSnapshotSchema.parse(raw);
}

function resolveCalibration(
  leg: TransitLegInput,
  dayGroup: DayGroup,
  hourBucket: number,
  calibrationLookup?: CalibrationLookup
): LegCalibrationSnapshot | null {
  if (calibrationLookup && leg.id !== undefined) {
    const key: CalibrationLookupKey = {
      legId: leg.id,
      dayGroup,
      hourBucket
    };
    const raw =
      typeof calibrationLookup === "function"
        ? calibrationLookup(key)
        : calibrationLookup instanceof Map
          ? calibrationLookup.get(buildCalibrationKey(key))
          : (calibrationLookup as Readonly<Record<string, LegCalibrationSnapshot | undefined>>)[
              buildCalibrationKey(key)
            ];

    if (raw !== null && raw !== undefined) {
      return LegCalibrationSnapshotSchema.parse(raw);
    }
  }

  return leg.calibration ?? null;
}

function buildInactiveReason(
  leg: TransitLegInput,
  serviceDay: ServiceDayInfo,
  hourBucket: number,
  code: InactiveLegReasonCode,
  detail: string
): InactiveLegReason {
  const routeDisplay = leg.routeShortName ?? leg.routeId;
  return {
    seq: leg.seq,
    legId: leg.id ?? null,
    routeId: leg.routeId,
    routeShortName: leg.routeShortName ?? null,
    originStopId: leg.originStopId,
    destStopId: leg.destStopId,
    serviceDate: serviceDay.serviceDate,
    dayGroup: serviceDay.dayGroup,
    hourBucket,
    code,
    message: `Route ${routeDisplay} (${leg.originStopId} -> ${leg.destStopId}) on ${serviceDay.serviceDate} [${serviceDay.dayGroup}, hour ${String(hourBucket)}]: ${detail}`
  };
}

function buildInactiveTransitBreakdown(
  leg: TransitLegInput,
  hourBucket: number,
  cursorSec: number
): LegBreakdown {
  const fallbackStartSec = cursorSec - leg.defaultMinutes * 60;
  return {
    seq: leg.seq,
    legId: leg.id ?? null,
    legType: "transit",
    label: leg.label ?? null,
    operates: false,
    requiredArrivalSec: cursorSec,
    requiredStartSec: fallbackStartSec,
    travelMeanMin: 0,
    travelSigmaMin: 0,
    travelVarianceMin2: 0,
    waitRegime: "none",
    waitMeanMin: 0,
    waitSigmaMin: 0,
    waitVarianceMin2: 0,
    earlinessBufferMin: 0,
    scheduleSlackMin: 0,
    totalLegMeanMin: 0,
    routeId: leg.routeId,
    routeShortName: leg.routeShortName ?? null,
    system: leg.system,
    originStopId: leg.originStopId,
    destStopId: leg.destStopId,
    hourBucket,
    schedHeadwayMin: null,
    cancellationRate: null,
    effectiveHeadwayMin: null,
    cvHUsed: null,
    baseTravelMin: null,
    biasMin: null,
    cicloviaSurchargeMin: null,
    cicloviaApplied: false,
    usedCalibrationBias: false,
    usedCalibrationSigma: false,
    selectedDepartureSec: null
  };
}

function selectDiscreteDeparture(
  requiredDepartureSec: number,
  profile: LegProfileSnapshot,
  effectiveHeadwayMin: number
): number | null {
  const minDepSec = profile.firstDepSec ?? 0;
  const maxDepSec = profile.lastDepSec ?? Number.POSITIVE_INFINITY;

  if (profile.scheduledDeparturesSec !== undefined) {
    let best: number | null = null;
    for (const dep of profile.scheduledDeparturesSec) {
      if (dep < minDepSec || dep > maxDepSec) {
        continue;
      }
      if (dep <= requiredDepartureSec && (best === null || dep > best)) {
        best = dep;
      }
    }
    return best;
  }

  const stepSec = effectiveHeadwayMin * 60;
  const effectiveUpperSec = Math.min(requiredDepartureSec, maxDepSec);
  if (profile.firstDepSec !== null && profile.firstDepSec !== undefined) {
    if (effectiveUpperSec < profile.firstDepSec) {
      return null;
    }
    const stepIndex = Math.floor((effectiveUpperSec - profile.firstDepSec) / stepSec + 1e-9);
    const candidate = profile.firstDepSec + stepIndex * stepSec;
    if (candidate > maxDepSec) {
      return null;
    }
    return candidate;
  }

  // No explicit firstDepSec: synthesize regular grid anchored at midnight (00:00:00).
  const stepIndex = Math.floor(effectiveUpperSec / stepSec + 1e-9);
  const candidate = stepIndex * stepSec;
  if (candidate > maxDepSec) {
    return null;
  }
  return candidate;
}

/**
 * Computes a deterministic multi-leg backward departure schedule using
 * closed-form Osuna-Newell wait dynamics, discrete-dispatch synchronization,
 * and Root-Sum-of-Squares (RSS) uncertainty aggregation.
 *
 * Pure function with zero network or database I/O.
 */
export function computeBackwardSchedule(
  input: SchedulerInput,
  profileLookup: ProfileLookup,
  calibrationLookup?: CalibrationLookup
): ScheduleResult {
  const parsed = SchedulerInputSchema.parse(input);
  const serviceDay = resolveServiceDay(parsed.serviceDate, parsed.holidayOverrides);

  const orderedLegs = [...parsed.legs].sort((a, b) => a.seq - b.seq);

  let cursorSec = parsed.targetArrivalSec;
  let totalMeanMin = 0;
  let totalVarianceMin2 = 0;
  let anyLegUsedCalibration = false;

  const reverseBreakdowns: LegBreakdown[] = [];
  const reverseInactiveReasons: InactiveLegReason[] = [];

  for (let i = orderedLegs.length - 1; i >= 0; i -= 1) {
    const leg = orderedLegs[i];
    if (!leg) {
      continue;
    }

    if (leg.legType !== "transit") {
      const meanMinutes = leg.defaultMinutes;
      const nextCursorSec = cursorSec - meanMinutes * 60;

      reverseBreakdowns.push({
        seq: leg.seq,
        legId: leg.id ?? null,
        legType: leg.legType,
        label: leg.label ?? null,
        operates: true,
        requiredArrivalSec: cursorSec,
        requiredStartSec: nextCursorSec,
        travelMeanMin: meanMinutes,
        travelSigmaMin: 0,
        travelVarianceMin2: 0,
        waitRegime: "none",
        waitMeanMin: 0,
        waitSigmaMin: 0,
        waitVarianceMin2: 0,
        earlinessBufferMin: 0,
        scheduleSlackMin: 0,
        totalLegMeanMin: meanMinutes,
        routeId: null,
        routeShortName: null,
        system: null,
        originStopId: null,
        destStopId: null,
        hourBucket: null,
        schedHeadwayMin: null,
        cancellationRate: null,
        effectiveHeadwayMin: null,
        cvHUsed: null,
        baseTravelMin: null,
        biasMin: null,
        cicloviaSurchargeMin: null,
        cicloviaApplied: false,
        usedCalibrationBias: false,
        usedCalibrationSigma: false,
        selectedDepartureSec: null
      });

      totalMeanMin += meanMinutes;
      cursorSec = nextCursorSec;
      continue;
    }

    // Transit leg: initial profile lookup at required arrival hour bucket
    const initialBucket = secondsToHourBucket(normalizeSecondsOfDay(cursorSec));
    const initialProfile = resolveProfile(profileLookup, {
      routeId: leg.routeId,
      originStopId: leg.originStopId,
      destStopId: leg.destStopId,
      dayGroup: serviceDay.dayGroup,
      hourBucket: initialBucket
    });

    const initialCalibration = resolveCalibration(
      leg,
      serviceDay.dayGroup,
      initialBucket,
      calibrationLookup
    );
    const initialHasCalibration =
      initialCalibration !== null && initialCalibration.nValid > 0;
    const preliminaryBaseMin = initialProfile?.schedRuntimeMin ?? leg.defaultMinutes;
    const preliminaryBiasMin = initialHasCalibration
      ? initialCalibration.ewmaBiasMin
      : (leg.initialBiasMin ?? 0);
    const estimatedTravelSec =
      Math.max(MIN_TRAVEL_MEAN_MIN, preliminaryBaseMin + preliminaryBiasMin) * 60;

    const refinedBucket = secondsToHourBucket(
      normalizeSecondsOfDay(cursorSec - estimatedTravelSec)
    );

    let activeBucket = initialBucket;
    let activeProfile = initialProfile;

    // One-step refinement when travel time crosses an hour boundary
    if (refinedBucket !== initialBucket) {
      activeBucket = refinedBucket;
      activeProfile = resolveProfile(profileLookup, {
        routeId: leg.routeId,
        originStopId: leg.originStopId,
        destStopId: leg.destStopId,
        dayGroup: serviceDay.dayGroup,
        hourBucket: refinedBucket
      });
    }

    if (activeProfile === null) {
      reverseInactiveReasons.push(
        buildInactiveReason(
          leg,
          serviceDay,
          activeBucket,
          "missing_profile",
          "No route leg profile found for the resolved service day and hour bucket."
        )
      );
      const inactiveBreakdown = buildInactiveTransitBreakdown(leg, activeBucket, cursorSec);
      reverseBreakdowns.push(inactiveBreakdown);
      cursorSec = inactiveBreakdown.requiredStartSec;
      continue;
    }

    if (!activeProfile.operates) {
      reverseInactiveReasons.push(
        buildInactiveReason(
          leg,
          serviceDay,
          activeBucket,
          "route_not_operating",
          "Service does not operate on the resolved service day."
        )
      );
      const inactiveBreakdown = buildInactiveTransitBreakdown(leg, activeBucket, cursorSec);
      reverseBreakdowns.push(inactiveBreakdown);
      cursorSec = inactiveBreakdown.requiredStartSec;
      continue;
    }

    const schedHeadwayMin = activeProfile.schedHeadwayMin ?? null;
    if (schedHeadwayMin === null || schedHeadwayMin <= 0) {
      reverseInactiveReasons.push(
        buildInactiveReason(
          leg,
          serviceDay,
          activeBucket,
          "missing_headway",
          "Route leg profile is missing a positive scheduled headway."
        )
      );
      const inactiveBreakdown = buildInactiveTransitBreakdown(leg, activeBucket, cursorSec);
      reverseBreakdowns.push(inactiveBreakdown);
      cursorSec = inactiveBreakdown.requiredStartSec;
      continue;
    }

    const calibration = resolveCalibration(
      leg,
      serviceDay.dayGroup,
      activeBucket,
      calibrationLookup
    );
    const hasActiveCalibration = calibration !== null && calibration.nValid > 0;
    if (hasActiveCalibration) {
      anyLegUsedCalibration = true;
    }

    const prior = SYSTEM_PRIORS[leg.system];
    const baseTravelMin = activeProfile.schedRuntimeMin ?? leg.defaultMinutes;
    const biasMin = hasActiveCalibration
      ? calibration.ewmaBiasMin
      : (leg.initialBiasMin ?? 0);

    const preCicloviaTravelSec = Math.max(MIN_TRAVEL_MEAN_MIN, baseTravelMin + biasMin) * 60;
    const tentativeBoardingSec = cursorSec - preCicloviaTravelSec;
    const cicloviaApplied =
      prior.isZonal &&
      isCicloviaWindowActive(serviceDay, normalizeSecondsOfDay(tentativeBoardingSec));
    const cicloviaSurchargeMin = cicloviaApplied ? (leg.cicloviaSurchargeMin ?? 0) : 0;

    const travelMeanMin = Math.max(
      MIN_TRAVEL_MEAN_MIN,
      baseTravelMin + biasMin + cicloviaSurchargeMin
    );

    const requiredDepartureSec = cursorSec - travelMeanMin * 60;

    // Validate operating window [firstDepSec, lastDepSec] when defined
    if (
      activeProfile.firstDepSec !== null &&
      activeProfile.firstDepSec !== undefined &&
      requiredDepartureSec < activeProfile.firstDepSec
    ) {
      reverseInactiveReasons.push(
        buildInactiveReason(
          leg,
          serviceDay,
          activeBucket,
          "before_first_departure",
          `Required departure (${formatLocalClock(normalizeSecondsOfDay(Math.floor(requiredDepartureSec)))}) precedes first scheduled departure (${formatLocalClock(activeProfile.firstDepSec)}).`
        )
      );
      const inactiveBreakdown = buildInactiveTransitBreakdown(leg, activeBucket, cursorSec);
      reverseBreakdowns.push(inactiveBreakdown);
      cursorSec = inactiveBreakdown.requiredStartSec;
      continue;
    }

    if (
      activeProfile.lastDepSec !== null &&
      activeProfile.lastDepSec !== undefined &&
      requiredDepartureSec > activeProfile.lastDepSec
    ) {
      reverseInactiveReasons.push(
        buildInactiveReason(
          leg,
          serviceDay,
          activeBucket,
          "after_last_departure",
          `Required departure (${formatLocalClock(normalizeSecondsOfDay(Math.floor(requiredDepartureSec)))}) is after last scheduled departure (${formatLocalClock(activeProfile.lastDepSec)}).`
        )
      );
      const inactiveBreakdown = buildInactiveTransitBreakdown(leg, activeBucket, cursorSec);
      reverseBreakdowns.push(inactiveBreakdown);
      cursorSec = inactiveBreakdown.requiredStartSec;
      continue;
    }

    // In-vehicle travel standard deviation
    let travelSigmaMin: number;
    let usedCalibrationSigma = false;
    if (
      calibration !== null &&
      calibration.nValid >= CALIBRATION_SIGMA_MIN_SAMPLES &&
      calibration.robustSigmaMin > 0
    ) {
      travelSigmaMin = calibration.robustSigmaMin;
      usedCalibrationSigma = true;
    } else if (leg.travelSigmaOverrideMin !== undefined) {
      travelSigmaMin = leg.travelSigmaOverrideMin;
    } else {
      travelSigmaMin = travelMeanMin * prior.defaultTravelSigmaRatio;
    }
    const travelVarianceMin2 = travelSigmaMin * travelSigmaMin;

    // Headway inflation for cancellation rate
    const cancellationRate = leg.cancellationRate ?? activeProfile.cancellationRate ?? 0;
    const cancellationDivisor = Math.max(CANCELLATION_DIVISOR_FLOOR, 1 - cancellationRate);
    const effectiveHeadwayMin = schedHeadwayMin / cancellationDivisor;

    if (effectiveHeadwayMin <= parsed.discreteHeadwayThresholdMin) {
      // Frequency regime: Osuna-Newell / Gamma inspection-paradox wait model
      const cvHUsed = leg.cvHPrior ?? prior.defaultCvH;
      const wait = computeOsunaNewellWait(effectiveHeadwayMin, cvHUsed);
      const nextCursorSec = cursorSec - (travelMeanMin + wait.meanMin) * 60;

      reverseBreakdowns.push({
        seq: leg.seq,
        legId: leg.id ?? null,
        legType: "transit",
        label: leg.label ?? null,
        operates: true,
        requiredArrivalSec: cursorSec,
        requiredStartSec: nextCursorSec,
        travelMeanMin,
        travelSigmaMin,
        travelVarianceMin2,
        waitRegime: "frequency",
        waitMeanMin: wait.meanMin,
        waitSigmaMin: wait.sigmaMin,
        waitVarianceMin2: wait.varianceMin2,
        earlinessBufferMin: 0,
        scheduleSlackMin: 0,
        totalLegMeanMin: travelMeanMin + wait.meanMin,
        routeId: leg.routeId,
        routeShortName: leg.routeShortName ?? null,
        system: leg.system,
        originStopId: leg.originStopId,
        destStopId: leg.destStopId,
        hourBucket: activeBucket,
        schedHeadwayMin,
        cancellationRate,
        effectiveHeadwayMin,
        cvHUsed,
        baseTravelMin,
        biasMin,
        cicloviaSurchargeMin,
        cicloviaApplied,
        usedCalibrationBias: hasActiveCalibration,
        usedCalibrationSigma,
        selectedDepartureSec: null
      });

      totalMeanMin += travelMeanMin + wait.meanMin;
      totalVarianceMin2 += wait.varianceMin2 + travelVarianceMin2;
      cursorSec = nextCursorSec;
    } else {
      // Discrete-dispatch regime: anchor to latest feasible departure d* <= requiredDepartureSec
      const selectedDepartureSec = selectDiscreteDeparture(
        requiredDepartureSec,
        activeProfile,
        effectiveHeadwayMin
      );

      if (selectedDepartureSec === null) {
        reverseInactiveReasons.push(
          buildInactiveReason(
            leg,
            serviceDay,
            activeBucket,
            "no_feasible_departure",
            "No feasible discrete departure exists before the required boarding deadline."
          )
        );
        const inactiveBreakdown = buildInactiveTransitBreakdown(leg, activeBucket, cursorSec);
        reverseBreakdowns.push(inactiveBreakdown);
        cursorSec = inactiveBreakdown.requiredStartSec;
        continue;
      }

      const scheduleSlackMin = Math.max(0, (requiredDepartureSec - selectedDepartureSec) / 60);
      const earlinessBufferMin = parsed.discreteEarlinessMin;
      const waitMeanMin = earlinessBufferMin + scheduleSlackMin;
      const nextCursorSec = selectedDepartureSec - earlinessBufferMin * 60;

      reverseBreakdowns.push({
        seq: leg.seq,
        legId: leg.id ?? null,
        legType: "transit",
        label: leg.label ?? null,
        operates: true,
        requiredArrivalSec: cursorSec,
        requiredStartSec: nextCursorSec,
        travelMeanMin,
        travelSigmaMin,
        travelVarianceMin2,
        waitRegime: "discrete_dispatch",
        waitMeanMin,
        waitSigmaMin: 0,
        waitVarianceMin2: 0,
        earlinessBufferMin,
        scheduleSlackMin,
        totalLegMeanMin: travelMeanMin + waitMeanMin,
        routeId: leg.routeId,
        routeShortName: leg.routeShortName ?? null,
        system: leg.system,
        originStopId: leg.originStopId,
        destStopId: leg.destStopId,
        hourBucket: activeBucket,
        schedHeadwayMin,
        cancellationRate,
        effectiveHeadwayMin,
        cvHUsed: null,
        baseTravelMin,
        biasMin,
        cicloviaSurchargeMin,
        cicloviaApplied,
        usedCalibrationBias: hasActiveCalibration,
        usedCalibrationSigma,
        selectedDepartureSec
      });

      totalMeanMin += travelMeanMin + waitMeanMin;
      totalVarianceMin2 += travelVarianceMin2;
      cursorSec = nextCursorSec;
    }
  }

  const forwardLegs = reverseBreakdowns.reverse();
  const forwardInactiveReasons = reverseInactiveReasons.reverse();

  if (forwardInactiveReasons.length > 0) {
    return ScheduleResultSchema.parse({
      mode: "inactive_service",
      serviceDay,
      targetArrivalSec: parsed.targetArrivalSec,
      recommendedLeaveSec: null,
      recommendedLeaveClock: null,
      previousDayOffset: 0,
      totalMeanMin: 0,
      rssSigmaMin: 0,
      reliabilityBufferMin: 0,
      safetyMarginMin: parsed.safetyMarginMin,
      totalBudgetedMin: 0,
      zSkew: parsed.zSkew,
      legs: forwardLegs,
      inactiveReasons: forwardInactiveReasons
    });
  }

  const rssSigmaMin = Math.sqrt(totalVarianceMin2);
  const reliabilityBufferMin = parsed.zSkew * rssSigmaMin;
  const totalBudgetedMin = totalMeanMin + reliabilityBufferMin + parsed.safetyMarginMin;

  // Subtract RSS reliability buffer and safety margin cleanly from the backward-propagated
  // cursor without double-counting any discrete-dispatch schedule slack.
  const rawLeaveSec = Math.floor(
    cursorSec - (reliabilityBufferMin + parsed.safetyMarginMin) * 60
  );
  const previousDayOffset =
    rawLeaveSec < 0 ? Math.floor(rawLeaveSec / SECONDS_PER_DAY) : 0;
  const normalizedLeaveSec = normalizeSecondsOfDay(rawLeaveSec);
  const recommendedLeaveClock = formatLocalClock(normalizedLeaveSec);

  const mode: ScheduleMode = anyLegUsedCalibration
    ? "calibrated_schedule"
    : "theoretical_schedule";

  return ScheduleResultSchema.parse({
    mode,
    serviceDay,
    targetArrivalSec: parsed.targetArrivalSec,
    recommendedLeaveSec: normalizedLeaveSec,
    recommendedLeaveClock,
    previousDayOffset,
    totalMeanMin,
    rssSigmaMin,
    reliabilityBufferMin,
    safetyMarginMin: parsed.safetyMarginMin,
    totalBudgetedMin,
    zSkew: parsed.zSkew,
    legs: forwardLegs,
    inactiveReasons: []
  });
}

function buildInactiveForwardTransitBreakdown(
  leg: TransitLegInput,
  legServiceDay: ServiceDayInfo,
  hourBucket: number,
  cursorSec: number
): ForwardLegBreakdown {
  const fallbackEndSec = cursorSec + leg.defaultMinutes * 60;
  const startParts = toForwardClockParts(cursorSec);
  const endParts = toForwardClockParts(fallbackEndSec);

  return {
    seq: leg.seq,
    legId: leg.id ?? null,
    legType: "transit",
    label: leg.label ?? null,
    operates: false,
    startSec: cursorSec,
    endSec: fallbackEndSec,
    startClock: startParts.clock,
    endClock: endParts.clock,
    startDayOffset: startParts.dayOffset,
    endDayOffset: endParts.dayOffset,
    travelMeanMin: 0,
    travelSigmaMin: 0,
    travelVarianceMin2: 0,
    waitRegime: "none",
    waitMeanMin: 0,
    waitSigmaMin: 0,
    waitVarianceMin2: 0,
    earlinessBufferMin: 0,
    scheduleSlackMin: 0,
    totalLegMeanMin: 0,
    routeId: leg.routeId,
    routeShortName: leg.routeShortName ?? null,
    system: leg.system,
    originStopId: leg.originStopId,
    destStopId: leg.destStopId,
    resolvedServiceDate: legServiceDay.serviceDate,
    resolvedDayGroup: legServiceDay.dayGroup,
    hourBucket,
    schedHeadwayMin: null,
    cancellationRate: null,
    effectiveHeadwayMin: null,
    cvHUsed: null,
    baseTravelMin: null,
    biasMin: null,
    cicloviaSurchargeMin: null,
    cicloviaApplied: false,
    usedCalibrationBias: false,
    usedCalibrationSigma: false,
    selectedDepartureSec: null
  };
}

function selectForwardDiscreteDeparture(
  stopArrivalSec: number,
  profile: LegProfileSnapshot,
  effectiveHeadwayMin: number
): number | null {
  const minDepSec = profile.firstDepSec ?? 0;
  const maxDepSec = profile.lastDepSec ?? Number.POSITIVE_INFINITY;

  if (profile.scheduledDeparturesSec !== undefined) {
    let earliest: number | null = null;
    for (const dep of profile.scheduledDeparturesSec) {
      if (dep < minDepSec || dep > maxDepSec) {
        continue;
      }
      if (dep >= stopArrivalSec && (earliest === null || dep < earliest)) {
        earliest = dep;
      }
    }
    return earliest;
  }

  if (stopArrivalSec > maxDepSec) {
    return null;
  }

  const stepSec = effectiveHeadwayMin * 60;
  if (profile.firstDepSec !== null && profile.firstDepSec !== undefined) {
    const baseSec = Math.max(stopArrivalSec, profile.firstDepSec);
    const stepIndex = Math.max(
      0,
      Math.ceil((baseSec - profile.firstDepSec) / stepSec - 1e-9)
    );
    const candidate = profile.firstDepSec + stepIndex * stepSec;
    if (candidate > maxDepSec) {
      return null;
    }
    return candidate;
  }

  // No explicit firstDepSec: synthesize regular grid anchored at midnight (00:00:00).
  const stepIndex = Math.max(0, Math.ceil(stopArrivalSec / stepSec - 1e-9));
  const candidate = stepIndex * stepSec;
  if (candidate > maxDepSec) {
    return null;
  }
  return candidate;
}

/**
 * Computes a deterministic multi-leg forward ETA starting from `departureSec`,
 * propagating chronologically across walk, transfer, and transit legs with
 * hour-bucket transitions, Ciclovia surcharges, Osuna-Newell wait dynamics,
 * discrete-dispatch synchronization, EWMA/MAD calibration, and RSS uncertainty
 * combination.
 *
 * Pure function with zero network or database I/O.
 */
export function computeForwardEta(
  input: ForwardEtaInput,
  profileLookup: ProfileLookup,
  calibrationLookup?: CalibrationLookup
): ForwardEtaResult {
  const parsed = ForwardEtaInputSchema.parse(input);
  const serviceDay = resolveServiceDay(parsed.serviceDate, parsed.holidayOverrides);
  const departureClock = formatLocalClock(parsed.departureSec);

  const orderedLegs = [...parsed.legs].sort((a, b) => a.seq - b.seq);

  let cursorSec: number = parsed.departureSec;
  let totalExpectedMin = 0;
  let totalVarianceMin2 = 0;
  let anyLegUsedCalibration = false;

  const serviceDayCache = new Map<number, ServiceDayInfo>([[0, serviceDay]]);
  const resolveDayForOffset = (dayOffset: number): ServiceDayInfo => {
    const cached = serviceDayCache.get(dayOffset);
    if (cached) {
      return cached;
    }
    const rolledDate = addDaysToIsoDate(parsed.serviceDate, dayOffset);
    const resolved = resolveServiceDay(rolledDate, parsed.holidayOverrides);
    serviceDayCache.set(dayOffset, resolved);
    return resolved;
  };

  const breakdowns: ForwardLegBreakdown[] = [];
  const inactiveReasons: InactiveLegReason[] = [];

  for (const leg of orderedLegs) {
    if (leg.legType !== "transit") {
      const meanMinutes = leg.defaultMinutes;
      const startSec = cursorSec;
      const endSec = cursorSec + meanMinutes * 60;
      const startParts = toForwardClockParts(startSec);
      const endParts = toForwardClockParts(endSec);

      breakdowns.push({
        seq: leg.seq,
        legId: leg.id ?? null,
        legType: leg.legType,
        label: leg.label ?? null,
        operates: true,
        startSec,
        endSec,
        startClock: startParts.clock,
        endClock: endParts.clock,
        startDayOffset: startParts.dayOffset,
        endDayOffset: endParts.dayOffset,
        travelMeanMin: meanMinutes,
        travelSigmaMin: 0,
        travelVarianceMin2: 0,
        waitRegime: "none",
        waitMeanMin: 0,
        waitSigmaMin: 0,
        waitVarianceMin2: 0,
        earlinessBufferMin: 0,
        scheduleSlackMin: 0,
        totalLegMeanMin: meanMinutes,
        routeId: null,
        routeShortName: null,
        system: null,
        originStopId: null,
        destStopId: null,
        resolvedServiceDate: null,
        resolvedDayGroup: null,
        hourBucket: null,
        schedHeadwayMin: null,
        cancellationRate: null,
        effectiveHeadwayMin: null,
        cvHUsed: null,
        baseTravelMin: null,
        biasMin: null,
        cicloviaSurchargeMin: null,
        cicloviaApplied: false,
        usedCalibrationBias: false,
        usedCalibrationSigma: false,
        selectedDepartureSec: null
      });

      totalExpectedMin += meanMinutes;
      cursorSec = endSec;
      continue;
    }

    const startSec = cursorSec;
    const startParts = toForwardClockParts(startSec);
    const legServiceDay = resolveDayForOffset(startParts.dayOffset);
    const localStopArrivalSec = normalizeSecondsOfDay(startSec);
    const activeBucket = secondsToHourBucket(localStopArrivalSec);

    const activeProfile = resolveProfile(profileLookup, {
      routeId: leg.routeId,
      originStopId: leg.originStopId,
      destStopId: leg.destStopId,
      dayGroup: legServiceDay.dayGroup,
      hourBucket: activeBucket
    });

    if (activeProfile === null) {
      inactiveReasons.push(
        buildInactiveReason(
          leg,
          legServiceDay,
          activeBucket,
          "missing_profile",
          "No route leg profile found for the resolved service day and hour bucket."
        )
      );
      const inactiveBreakdown = buildInactiveForwardTransitBreakdown(
        leg,
        legServiceDay,
        activeBucket,
        startSec
      );
      breakdowns.push(inactiveBreakdown);
      cursorSec = inactiveBreakdown.endSec;
      continue;
    }

    if (!activeProfile.operates) {
      inactiveReasons.push(
        buildInactiveReason(
          leg,
          legServiceDay,
          activeBucket,
          "route_not_operating",
          "Service does not operate on the resolved service day."
        )
      );
      const inactiveBreakdown = buildInactiveForwardTransitBreakdown(
        leg,
        legServiceDay,
        activeBucket,
        startSec
      );
      breakdowns.push(inactiveBreakdown);
      cursorSec = inactiveBreakdown.endSec;
      continue;
    }

    const schedHeadwayMin = activeProfile.schedHeadwayMin ?? null;
    if (schedHeadwayMin === null || schedHeadwayMin <= 0) {
      inactiveReasons.push(
        buildInactiveReason(
          leg,
          legServiceDay,
          activeBucket,
          "missing_headway",
          "Route leg profile is missing a positive scheduled headway."
        )
      );
      const inactiveBreakdown = buildInactiveForwardTransitBreakdown(
        leg,
        legServiceDay,
        activeBucket,
        startSec
      );
      breakdowns.push(inactiveBreakdown);
      cursorSec = inactiveBreakdown.endSec;
      continue;
    }

    // Validate operating window [firstDepSec, lastDepSec] at the stop-arrival clock
    if (
      activeProfile.firstDepSec !== null &&
      activeProfile.firstDepSec !== undefined &&
      localStopArrivalSec < activeProfile.firstDepSec
    ) {
      inactiveReasons.push(
        buildInactiveReason(
          leg,
          legServiceDay,
          activeBucket,
          "before_first_departure",
          `Stop arrival (${formatLocalClock(Math.floor(localStopArrivalSec))}) precedes first scheduled departure (${formatLocalClock(activeProfile.firstDepSec)}).`
        )
      );
      const inactiveBreakdown = buildInactiveForwardTransitBreakdown(
        leg,
        legServiceDay,
        activeBucket,
        startSec
      );
      breakdowns.push(inactiveBreakdown);
      cursorSec = inactiveBreakdown.endSec;
      continue;
    }

    if (
      activeProfile.lastDepSec !== null &&
      activeProfile.lastDepSec !== undefined &&
      localStopArrivalSec > activeProfile.lastDepSec
    ) {
      inactiveReasons.push(
        buildInactiveReason(
          leg,
          legServiceDay,
          activeBucket,
          "after_last_departure",
          `Stop arrival (${formatLocalClock(Math.floor(localStopArrivalSec))}) is after last scheduled departure (${formatLocalClock(activeProfile.lastDepSec)}).`
        )
      );
      const inactiveBreakdown = buildInactiveForwardTransitBreakdown(
        leg,
        legServiceDay,
        activeBucket,
        startSec
      );
      breakdowns.push(inactiveBreakdown);
      cursorSec = inactiveBreakdown.endSec;
      continue;
    }

    const prior = SYSTEM_PRIORS[leg.system];
    const cancellationRate = leg.cancellationRate ?? activeProfile.cancellationRate ?? 0;
    const cancellationDivisor = Math.max(CANCELLATION_DIVISOR_FLOOR, 1 - cancellationRate);
    const effectiveHeadwayMin = schedHeadwayMin / cancellationDivisor;

    let waitRegime: WaitRegime;
    let waitMeanMin: number;
    let waitSigmaMin: number;
    let waitVarianceMin2: number;
    let earlinessBufferMin: number;
    let scheduleSlackMin: number;
    let cvHUsed: number | null;
    let selectedDepartureSec: number | null;
    let boardingSec: number;

    if (effectiveHeadwayMin <= parsed.discreteHeadwayThresholdMin) {
      const cvH = leg.cvHPrior ?? prior.defaultCvH;
      const wait = computeOsunaNewellWait(effectiveHeadwayMin, cvH);
      waitRegime = "frequency";
      waitMeanMin = wait.meanMin;
      waitSigmaMin = wait.sigmaMin;
      waitVarianceMin2 = wait.varianceMin2;
      earlinessBufferMin = 0;
      scheduleSlackMin = 0;
      cvHUsed = cvH;
      selectedDepartureSec = null;
      boardingSec = startSec + wait.meanMin * 60;
    } else {
      const nextDepSec = selectForwardDiscreteDeparture(
        localStopArrivalSec,
        activeProfile,
        effectiveHeadwayMin
      );

      if (nextDepSec === null) {
        inactiveReasons.push(
          buildInactiveReason(
            leg,
            legServiceDay,
            activeBucket,
            "no_feasible_departure",
            "No feasible discrete departure exists at or after the stop arrival time."
          )
        );
        const inactiveBreakdown = buildInactiveForwardTransitBreakdown(
          leg,
          legServiceDay,
          activeBucket,
          startSec
        );
        breakdowns.push(inactiveBreakdown);
        cursorSec = inactiveBreakdown.endSec;
        continue;
      }

      waitRegime = "discrete_dispatch";
      scheduleSlackMin = Math.max(0, (nextDepSec - localStopArrivalSec) / 60);
      earlinessBufferMin = 0;
      waitMeanMin = scheduleSlackMin;
      waitSigmaMin = 0;
      waitVarianceMin2 = 0;
      cvHUsed = null;
      selectedDepartureSec = nextDepSec;
      boardingSec = startParts.dayOffset * SECONDS_PER_DAY + nextDepSec;
    }

    const calibration = resolveCalibration(
      leg,
      legServiceDay.dayGroup,
      activeBucket,
      calibrationLookup
    );
    const hasActiveCalibration = calibration !== null && calibration.nValid > 0;
    if (hasActiveCalibration) {
      anyLegUsedCalibration = true;
    }

    const baseTravelMin = activeProfile.schedRuntimeMin ?? leg.defaultMinutes;
    const biasMin = hasActiveCalibration
      ? calibration.ewmaBiasMin
      : (leg.initialBiasMin ?? 0);

    const boardingParts = toForwardClockParts(boardingSec);
    const boardingServiceDay = resolveDayForOffset(boardingParts.dayOffset);
    const cicloviaApplied =
      prior.isZonal &&
      isCicloviaWindowActive(boardingServiceDay, normalizeSecondsOfDay(boardingSec));
    const cicloviaSurchargeMin = cicloviaApplied ? (leg.cicloviaSurchargeMin ?? 0) : 0;

    const travelMeanMin = Math.max(
      MIN_TRAVEL_MEAN_MIN,
      baseTravelMin + biasMin + cicloviaSurchargeMin
    );

    let travelSigmaMin: number;
    let usedCalibrationSigma = false;
    if (
      calibration !== null &&
      calibration.nValid >= CALIBRATION_SIGMA_MIN_SAMPLES &&
      calibration.robustSigmaMin > 0
    ) {
      travelSigmaMin = calibration.robustSigmaMin;
      usedCalibrationSigma = true;
    } else if (leg.travelSigmaOverrideMin !== undefined) {
      travelSigmaMin = leg.travelSigmaOverrideMin;
    } else {
      travelSigmaMin = travelMeanMin * prior.defaultTravelSigmaRatio;
    }
    const travelVarianceMin2 = travelSigmaMin * travelSigmaMin;

    const totalLegMeanMin = waitMeanMin + travelMeanMin;
    const endSec = startSec + totalLegMeanMin * 60;
    const endParts = toForwardClockParts(endSec);

    breakdowns.push({
      seq: leg.seq,
      legId: leg.id ?? null,
      legType: "transit",
      label: leg.label ?? null,
      operates: true,
      startSec,
      endSec,
      startClock: startParts.clock,
      endClock: endParts.clock,
      startDayOffset: startParts.dayOffset,
      endDayOffset: endParts.dayOffset,
      travelMeanMin,
      travelSigmaMin,
      travelVarianceMin2,
      waitRegime,
      waitMeanMin,
      waitSigmaMin,
      waitVarianceMin2,
      earlinessBufferMin,
      scheduleSlackMin,
      totalLegMeanMin,
      routeId: leg.routeId,
      routeShortName: leg.routeShortName ?? null,
      system: leg.system,
      originStopId: leg.originStopId,
      destStopId: leg.destStopId,
      resolvedServiceDate: legServiceDay.serviceDate,
      resolvedDayGroup: legServiceDay.dayGroup,
      hourBucket: activeBucket,
      schedHeadwayMin,
      cancellationRate,
      effectiveHeadwayMin,
      cvHUsed,
      baseTravelMin,
      biasMin,
      cicloviaSurchargeMin,
      cicloviaApplied,
      usedCalibrationBias: hasActiveCalibration,
      usedCalibrationSigma,
      selectedDepartureSec
    });

    totalExpectedMin += totalLegMeanMin;
    totalVarianceMin2 += waitVarianceMin2 + travelVarianceMin2;
    cursorSec = endSec;
  }

  if (inactiveReasons.length > 0) {
    return ForwardEtaResultSchema.parse({
      mode: "inactive_service",
      serviceDay,
      departureSec: parsed.departureSec,
      departureClock,
      expectedArrivalSec: null,
      expectedArrivalClock: null,
      expectedArrivalDayOffset: 0,
      bufferedArrivalSec: null,
      bufferedArrivalClock: null,
      bufferedArrivalDayOffset: 0,
      safeArrivalSec: null,
      safeArrivalClock: null,
      safeArrivalDayOffset: 0,
      totalExpectedMin: 0,
      rssSigmaMin: 0,
      rssBufferMin: 0,
      safetyMarginMin: parsed.safetyMarginMin,
      totalBudgetMin: 0,
      zSkew: parsed.zSkew,
      legs: breakdowns,
      inactiveReasons
    });
  }

  const rssSigmaMin = Math.sqrt(totalVarianceMin2);
  const rssBufferMin = parsed.zSkew * rssSigmaMin;
  const totalBudgetMin = totalExpectedMin + rssBufferMin + parsed.safetyMarginMin;

  const rawExpectedArrivalSec = Math.ceil(cursorSec - 1e-9);
  const rawBufferedArrivalSec = Math.ceil(cursorSec + rssBufferMin * 60 - 1e-9);
  const rawSafeArrivalSec = Math.ceil(
    cursorSec + (rssBufferMin + parsed.safetyMarginMin) * 60 - 1e-9
  );

  const expectedParts = toForwardClockParts(rawExpectedArrivalSec);
  const bufferedParts = toForwardClockParts(rawBufferedArrivalSec);
  const safeParts = toForwardClockParts(rawSafeArrivalSec);

  const mode: ForwardEtaMode = anyLegUsedCalibration ? "calibrated" : "theoretical";

  return ForwardEtaResultSchema.parse({
    mode,
    serviceDay,
    departureSec: parsed.departureSec,
    departureClock,
    expectedArrivalSec: expectedParts.normalizedSec,
    expectedArrivalClock: expectedParts.clock,
    expectedArrivalDayOffset: expectedParts.dayOffset,
    bufferedArrivalSec: bufferedParts.normalizedSec,
    bufferedArrivalClock: bufferedParts.clock,
    bufferedArrivalDayOffset: bufferedParts.dayOffset,
    safeArrivalSec: safeParts.normalizedSec,
    safeArrivalClock: safeParts.clock,
    safeArrivalDayOffset: safeParts.dayOffset,
    totalExpectedMin,
    rssSigmaMin,
    rssBufferMin,
    safetyMarginMin: parsed.safetyMarginMin,
    totalBudgetMin,
    zSkew: parsed.zSkew,
    legs: breakdowns,
    inactiveReasons: []
  });
}
