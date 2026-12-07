import { z } from "zod";

export const CORE_VERSION = "0.1.0";

export type ArchitecturePlane = "web" | "db" | "worker";

export const ServiceHealthSchema = z.object({
  status: z.enum(["ok", "degraded", "down"]),
  service: z.string().min(1),
  version: z.string().min(1),
  timestamp: z.string().datetime()
});

export type ServiceHealth = z.infer<typeof ServiceHealthSchema>;

export function createServiceHealth(service: string): ServiceHealth {
  return ServiceHealthSchema.parse({
    status: "ok",
    service,
    version: CORE_VERSION,
    timestamp: new Date().toISOString()
  });
}

export {
  BOGOTA_UTC_OFFSET_MS,
  SECONDS_PER_DAY,
  formatLocalClock,
  formatSecondsToClock,
  parseGtfsTimeToSeconds,
  secondsToHourBucket,
  toBogotaDateParts,
  type BogotaDateParts
} from "./time.js";

export {
  CICLOVIA_END_SEC,
  CICLOVIA_START_SEC,
  DayGroupSchema,
  HolidayOverrideSchema,
  computeEasterSunday,
  getColombiaHolidays,
  isCicloviaWindowActive,
  nextMonday,
  resolveServiceDay,
  type ColombiaHoliday,
  type ColombiaHolidayOptions,
  type ColombiaHolidayRule,
  type DayGroup,
  type HolidayOverride,
  type ServiceDayInfo,
  type ServiceDaySource
} from "./holidays.js";

export {
  CALIBRATION_SIGMA_MIN_SAMPLES,
  CANCELLATION_DIVISOR_FLOOR,
  DEFAULT_DISCRETE_EARLINESS_MIN,
  DEFAULT_DISCRETE_HEADWAY_THRESHOLD_MIN,
  DEFAULT_Z_SKEW,
  MIN_TRAVEL_MEAN_MIN,
  SYSTEM_PRIORS,
  CommuteLegInputSchema,
  ForwardEtaInputSchema,
  ForwardEtaModeSchema,
  ForwardEtaResultSchema,
  ForwardLegBreakdownSchema,
  InactiveLegReasonCodeSchema,
  InactiveLegReasonSchema,
  LegBreakdownSchema,
  LegCalibrationSnapshotSchema,
  LegProfileSnapshotSchema,
  LegTypeSchema,
  ScheduleModeSchema,
  ScheduleResultSchema,
  SchedulerInputSchema,
  ServiceDayInfoSchema,
  TransferLegInputSchema,
  TransitLegInputSchema,
  TransitSystemSchema,
  WaitRegimeSchema,
  WalkLegInputSchema,
  WalkOrTransferLegInputSchema,
  buildCalibrationKey,
  buildProfileKey,
  computeBackwardSchedule,
  computeForwardEta,
  computeOsunaNewellWait,
  formatClockWithDayOffset,
  isZonalTransitSystem,
  type CalibrationLookup,
  type CalibrationLookupFn,
  type CalibrationLookupKey,
  type CommuteLegInput,
  type ForwardEtaInput,
  type ForwardEtaMode,
  type ForwardEtaResult,
  type ForwardLegBreakdown,
  type InactiveLegReason,
  type InactiveLegReasonCode,
  type LegBreakdown,
  type LegCalibrationSnapshot,
  type LegProfileSnapshot,
  type LegType,
  type ParsedForwardEtaInput,
  type ParsedSchedulerInput,
  type ProfileLookup,
  type ProfileLookupFn,
  type ProfileLookupKey,
  type ScheduleMode,
  type ScheduleResult,
  type SchedulerInput,
  type SystemPrior,
  type TransferLegInput,
  type TransitLegInput,
  type TransitSystem,
  type WaitRegime,
  type WalkLegInput,
  type WalkOrTransferLegInput
} from "./scheduler.js";

export {
  DEFAULT_CALIBRATION_WINDOW_SIZE,
  DEFAULT_COLD_START_WEIGHT,
  DEFAULT_EWMA_ALPHA,
  DEFAULT_INITIAL_BIAS_MIN,
  DEFAULT_MAD_SCALE_FACTOR,
  DEFAULT_MAX_PLAUSIBILITY_FACTOR,
  DEFAULT_MIN_PLAUSIBILITY_FACTOR,
  DEFAULT_MIN_ROBUST_SIGMA_MIN,
  DEFAULT_MIN_SAMPLES_FOR_ROBUST_STATS,
  DEFAULT_WINSOR_MULTIPLIER,
  CalibrationConfigSchema,
  CalibrationObservationInputSchema,
  CalibrationStateSchema,
  CalibrationUpdateResultSchema,
  ObservationStatusSchema,
  applyCalibrationObservation,
  computeMadSigma,
  computeMedian,
  computePercentile,
  createInitialCalibrationState,
  recomputeCalibrationFromHistory,
  toLegCalibrationSnapshot,
  type CalibrationConfig,
  type CalibrationConfigInput,
  type CalibrationObservationInput,
  type CalibrationState,
  type CalibrationUpdateResult,
  type ObservationStatus
} from "./calibrator.js";
