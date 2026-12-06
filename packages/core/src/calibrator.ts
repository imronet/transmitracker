import { z } from "zod";
import {
  LegCalibrationSnapshotSchema,
  type LegCalibrationSnapshot
} from "./scheduler.js";

/**
 * Default lower plausibility multiplier for the hard sanity gate (0.5 * schedMinutes).
 */
export const DEFAULT_MIN_PLAUSIBILITY_FACTOR = 0.5;

/**
 * Default upper plausibility multiplier for the hard sanity gate (2.5 * schedMinutes).
 */
export const DEFAULT_MAX_PLAUSIBILITY_FACTOR = 2.5;

/**
 * Default rolling window size (W) of valid effective travel-time observations.
 */
export const DEFAULT_CALIBRATION_WINDOW_SIZE = 20;

/**
 * Default minimum valid samples required before MAD winsorization and empirical sigma activate.
 */
export const DEFAULT_MIN_SAMPLES_FOR_ROBUST_STATS = 5;

/**
 * Gaussian consistency constant for Median Absolute Deviation (MAD -> sigma).
 */
export const DEFAULT_MAD_SCALE_FACTOR = 1.4826;

/**
 * Default floor for robust travel-time standard deviation (minutes).
 */
export const DEFAULT_MIN_ROBUST_SIGMA_MIN = 1.5;

/**
 * Default upper winsorization multiplier (median + 2.5 * sigma_rob).
 */
export const DEFAULT_WINSOR_MULTIPLIER = 2.5;

/**
 * Default asymptotic EWMA learning rate.
 */
export const DEFAULT_EWMA_ALPHA = 0.2;

/**
 * Default cold-start shrinkage weight (w_0).
 */
export const DEFAULT_COLD_START_WEIGHT = 4;

/**
 * Default initial bias prior (minutes) when no heuristic prior is supplied.
 */
export const DEFAULT_INITIAL_BIAS_MIN = 0;

/**
 * Observation classification status aligned with `leg_observations.status` in SQL.
 */
export const ObservationStatusSchema = z.enum([
  "accepted",
  "clamped",
  "rejected_outlier"
]);
export type ObservationStatus = z.infer<typeof ObservationStatusSchema>;

/**
 * Configuration parameters for the 4-step deterministic EWMA + MAD calibrator.
 */
export const CalibrationConfigSchema = z
  .object({
    minPlausibilityFactor: z
      .number()
      .finite()
      .positive()
      .default(DEFAULT_MIN_PLAUSIBILITY_FACTOR),
    maxPlausibilityFactor: z
      .number()
      .finite()
      .positive()
      .default(DEFAULT_MAX_PLAUSIBILITY_FACTOR),
    windowSize: z
      .number()
      .int()
      .min(1)
      .default(DEFAULT_CALIBRATION_WINDOW_SIZE),
    minSamplesForRobustStats: z
      .number()
      .int()
      .min(1)
      .default(DEFAULT_MIN_SAMPLES_FOR_ROBUST_STATS),
    madScaleFactor: z
      .number()
      .finite()
      .positive()
      .default(DEFAULT_MAD_SCALE_FACTOR),
    minRobustSigmaMin: z
      .number()
      .finite()
      .positive()
      .default(DEFAULT_MIN_ROBUST_SIGMA_MIN),
    winsorMultiplier: z
      .number()
      .finite()
      .positive()
      .default(DEFAULT_WINSOR_MULTIPLIER),
    alpha: z
      .number()
      .finite()
      .gt(0)
      .lte(1)
      .default(DEFAULT_EWMA_ALPHA),
    coldStartWeight: z
      .number()
      .finite()
      .min(0)
      .default(DEFAULT_COLD_START_WEIGHT),
    defaultInitialBiasMin: z
      .number()
      .finite()
      .default(DEFAULT_INITIAL_BIAS_MIN)
  })
  .superRefine((cfg, ctx) => {
    if (cfg.minPlausibilityFactor >= cfg.maxPlausibilityFactor) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "minPlausibilityFactor must be strictly less than maxPlausibilityFactor",
        path: ["minPlausibilityFactor"]
      });
    }
  });

export type CalibrationConfig = z.output<typeof CalibrationConfigSchema>;
export type CalibrationConfigInput = Partial<CalibrationConfig>;

/**
 * Input observation for a single completed transit leg.
 */
export const CalibrationObservationInputSchema = z.object({
  rawMinutes: z.number().finite().positive(),
  schedMinutes: z.number().finite().positive()
});
export type CalibrationObservationInput = z.infer<
  typeof CalibrationObservationInputSchema
>;

/**
 * Persistent calibration state aligned with `leg_calibration_state` columns
 * plus the rolling window of recent effective durations.
 */
export const CalibrationStateSchema = z.object({
  nValid: z.number().int().min(0),
  ewmaBiasMin: z.number().finite(),
  robustSigmaMin: z.number().finite().positive(),
  rollingP85Min: z.number().finite().positive().nullable(),
  recentWindowMinutes: z.array(z.number().finite().positive())
});
export type CalibrationState = z.infer<typeof CalibrationStateSchema>;

/**
 * Output of a single deterministic calibration update step.
 */
export const CalibrationUpdateResultSchema = z.object({
  status: ObservationStatusSchema,
  effectiveMinutes: z.number().finite().positive().nullable(),
  rawMinutes: z.number().finite().positive(),
  schedMinutes: z.number().finite().positive(),
  observedBiasMin: z.number().finite().nullable(),
  clampCeilingMin: z.number().finite().positive().nullable(),
  alphaEffective: z.number().finite().positive().nullable(),
  state: CalibrationStateSchema
});
export type CalibrationUpdateResult = z.infer<
  typeof CalibrationUpdateResultSchema
>;

function resolveConfig(config?: CalibrationConfigInput): CalibrationConfig {
  return CalibrationConfigSchema.parse(config ?? {});
}

function validateNonEmptyFiniteValues(
  values: readonly number[],
  fnName: string
): number[] {
  if (values.length === 0) {
    throw new RangeError(`${fnName} requires at least one numeric value.`);
  }
  const copy: number[] = new Array<number>(values.length);
  for (let i = 0; i < values.length; i += 1) {
    const val = values[i];
    if (val === undefined || !Number.isFinite(val)) {
      throw new RangeError(
        `${fnName} encountered a non-finite value at index ${String(i)}.`
      );
    }
    copy[i] = val;
  }
  return copy;
}

/**
 * Creates an initial cold-start calibration state with an optional heuristic
 * bias prior (for example +2.0 min for zonal peak or +1.0 min for troncal).
 */
export function createInitialCalibrationState(
  initialBiasMin?: number,
  config?: CalibrationConfigInput
): CalibrationState {
  const resolved = resolveConfig(config);
  const bias = initialBiasMin ?? resolved.defaultInitialBiasMin;
  if (!Number.isFinite(bias)) {
    throw new RangeError(
      `initialBiasMin must be a finite number, received: ${String(bias)}`
    );
  }

  return CalibrationStateSchema.parse({
    nValid: 0,
    ewmaBiasMin: bias,
    robustSigmaMin: resolved.minRobustSigmaMin,
    rollingP85Min: null,
    recentWindowMinutes: []
  });
}

/**
 * Computes the deterministic sample median over a non-empty array of finite numbers.
 */
export function computeMedian(values: readonly number[]): number {
  const sorted = validateNonEmptyFiniteValues(values, "computeMedian").sort(
    (a, b) => a - b
  );
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] as number;
  }
  return ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/**
 * Computes the robust standard deviation estimate using Median Absolute Deviation:
 * `max(madScaleFactor * median(|x_i - median(x)|), minRobustSigmaMin)`.
 */
export function computeMadSigma(
  values: readonly number[],
  config?: CalibrationConfigInput
): number {
  const resolved = resolveConfig(config);
  const med = computeMedian(values);
  const absDeviations = values.map((v) => Math.abs(v - med));
  const mad = computeMedian(absDeviations);
  return Math.max(resolved.madScaleFactor * mad, resolved.minRobustSigmaMin);
}

/**
 * Computes a deterministic percentile using linear interpolation (NIST / R-7 method)
 * over sorted values for `percentile` in `[0, 1]`.
 */
export function computePercentile(
  values: readonly number[],
  percentile: number
): number {
  if (!Number.isFinite(percentile) || percentile < 0 || percentile > 1) {
    throw new RangeError(
      `percentile must be a finite number in [0, 1], received: ${String(percentile)}`
    );
  }
  const sorted = validateNonEmptyFiniteValues(values, "computePercentile").sort(
    (a, b) => a - b
  );
  if (sorted.length === 1) {
    return sorted[0] as number;
  }

  const index = percentile * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) {
    return sorted[lower] as number;
  }
  const weight = index - lower;
  const lowerVal = sorted[lower] as number;
  const upperVal = sorted[upper] as number;
  return lowerVal + weight * (upperVal - lowerVal);
}

/**
 * Applies a single travel-time observation through the 4-step deterministic
 * calibration pipeline:
 * 1. Hard sanity gate (`[minPlausibilityFactor, maxPlausibilityFactor] * schedMinutes`).
 * 2. Robust Median/MAD upper-tail winsorization once `recentWindowMinutes.length >= minSamplesForRobustStats`.
 * 3. Cold-start shrunk EWMA update on bias (`effectiveMinutes - schedMinutes`).
 * 4. Rolling window eviction (size W), empirical MAD sigma, and rolling P85 update.
 *
 * Pure function with zero I/O; never mutates `prevState`.
 */
export function applyCalibrationObservation(
  prevState: CalibrationState,
  observation: CalibrationObservationInput,
  config?: CalibrationConfigInput
): CalibrationUpdateResult {
  const resolved = resolveConfig(config);
  const state = CalibrationStateSchema.parse(prevState);
  const obs = CalibrationObservationInputSchema.parse(observation);

  // Step 1: Hard Sanity Gate
  const minAllowed = resolved.minPlausibilityFactor * obs.schedMinutes;
  const maxAllowed = resolved.maxPlausibilityFactor * obs.schedMinutes;
  if (obs.rawMinutes < minAllowed || obs.rawMinutes > maxAllowed) {
    const unchangedState: CalibrationState = {
      nValid: state.nValid,
      ewmaBiasMin: state.ewmaBiasMin,
      robustSigmaMin: state.robustSigmaMin,
      rollingP85Min: state.rollingP85Min,
      recentWindowMinutes: [...state.recentWindowMinutes]
    };

    return {
      status: "rejected_outlier",
      effectiveMinutes: null,
      rawMinutes: obs.rawMinutes,
      schedMinutes: obs.schedMinutes,
      observedBiasMin: null,
      clampCeilingMin: null,
      alphaEffective: null,
      state: unchangedState
    };
  }

  // Step 2: Robust Median/MAD Winsorization (upper tail)
  let status: ObservationStatus;
  let effectiveMinutes: number;
  let clampCeilingMin: number | null;

  if (state.recentWindowMinutes.length >= resolved.minSamplesForRobustStats) {
    const med = computeMedian(state.recentWindowMinutes);
    const sigmaPrev = computeMadSigma(state.recentWindowMinutes, resolved);
    clampCeilingMin = med + resolved.winsorMultiplier * sigmaPrev;

    if (obs.rawMinutes > clampCeilingMin) {
      effectiveMinutes = clampCeilingMin;
      status = "clamped";
    } else {
      effectiveMinutes = obs.rawMinutes;
      status = "accepted";
    }
  } else {
    clampCeilingMin = null;
    effectiveMinutes = obs.rawMinutes;
    status = "accepted";
  }

  // Step 3: Cold-start Shrunk EWMA on Bias (relative to schedMinutes)
  const nextNValid = state.nValid + 1;
  const denom = nextNValid + resolved.coldStartWeight;
  const alphaEffective = resolved.alpha * (nextNValid / denom) + 1 / denom;
  const observedBiasMin = effectiveMinutes - obs.schedMinutes;
  const nextEwmaBiasMin =
    (1 - alphaEffective) * state.ewmaBiasMin + alphaEffective * observedBiasMin;

  // Step 4: Rolling Window, Empirical Sigma, and Rolling P85
  const nextWindow = [...state.recentWindowMinutes, effectiveMinutes].slice(
    -resolved.windowSize
  );
  const nextRobustSigmaMin =
    nextWindow.length >= resolved.minSamplesForRobustStats
      ? computeMadSigma(nextWindow, resolved)
      : state.robustSigmaMin;
  const nextRollingP85Min = computePercentile(nextWindow, 0.85);

  const nextState: CalibrationState = {
    nValid: nextNValid,
    ewmaBiasMin: nextEwmaBiasMin,
    robustSigmaMin: nextRobustSigmaMin,
    rollingP85Min: nextRollingP85Min,
    recentWindowMinutes: nextWindow
  };

  return {
    status,
    effectiveMinutes,
    rawMinutes: obs.rawMinutes,
    schedMinutes: obs.schedMinutes,
    observedBiasMin,
    clampCeilingMin,
    alphaEffective,
    state: nextState
  };
}

/**
 * Replays an ordered sequence of observations from an initial cold-start state,
 * returning both the final calibration state and every step result.
 */
export function recomputeCalibrationFromHistory(
  observations: readonly CalibrationObservationInput[],
  initialBiasMin?: number,
  config?: CalibrationConfigInput
): { state: CalibrationState; results: CalibrationUpdateResult[] } {
  const resolved = resolveConfig(config);
  let state = createInitialCalibrationState(initialBiasMin, resolved);
  const results: CalibrationUpdateResult[] = [];

  for (const obs of observations) {
    const result = applyCalibrationObservation(state, obs, resolved);
    results.push(result);
    state = result.state;
  }

  return { state, results };
}

/**
 * Adapts a `CalibrationState` into the `LegCalibrationSnapshot` contract
 * consumed by `computeBackwardSchedule()`.
 */
export function toLegCalibrationSnapshot(
  state: CalibrationState
): LegCalibrationSnapshot {
  const parsed = CalibrationStateSchema.parse(state);
  return LegCalibrationSnapshotSchema.parse({
    nValid: parsed.nValid,
    ewmaBiasMin: parsed.ewmaBiasMin,
    robustSigmaMin: parsed.robustSigmaMin,
    rollingP85Min: parsed.rollingP85Min
  });
}
