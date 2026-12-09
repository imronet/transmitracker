import { CALIBRATION_SIGMA_MIN_SAMPLES } from "@transmitracker/core";
import type { Translator } from "./i18n/index.js";

export interface InactiveReasonInput {
  seq: number;
  code: string;
  message: string;
}

export interface LegRouteHint {
  seq: number;
  routeShortName?: string | null;
}

/**
 * Maps internal scheduler `inactiveReasons` (codes, raw route IDs, hour buckets)
 * into calm, actionable commuter copy with zero infrastructure jargon.
 */
export function formatHumanInactiveReason(
  reason: InactiveReasonInput,
  legs: readonly LegRouteHint[],
  t: Translator
): string {
  const matchedLeg = legs.find((leg) => leg.seq === reason.seq);
  const routeName = matchedLeg?.routeShortName?.trim() || null;

  const code = reason.code.toLowerCase();

  if (
    code.includes("after_last") ||
    code.includes("late") ||
    code.includes("cutoff") ||
    code.includes("no_dispatch")
  ) {
    return routeName
      ? t("plan.inactiveAfterHoursRoute", { route: routeName })
      : t("plan.inactiveAfterHoursGeneric");
  }

  if (code.includes("before_first") || code.includes("early")) {
    return routeName
      ? t("plan.inactiveBeforeHoursRoute", { route: routeName })
      : t("plan.inactiveBeforeHoursGeneric");
  }

  if (code.includes("missing_profile") || code.includes("no_profile")) {
    return routeName
      ? t("plan.inactiveSyncingRoute", { route: routeName })
      : t("plan.inactiveSyncingGeneric");
  }

  return routeName
    ? t("plan.inactiveGenericRoute", { route: routeName })
    : t("plan.inactiveGeneric");
}

export interface CalibrationStateSample {
  n_valid: number;
  ewma_bias_min: number | string;
  updated_at: string;
}

export type CalibrationInsightKind = "empty" | "learning" | "on_schedule" | "slower" | "faster";

export interface CalibrationLegInsight {
  kind: CalibrationInsightKind;
  bestSamples: number;
  minSamples: number;
  progressRatio: number;
  isCalibrated: boolean;
  avgBiasMin: number;
  roundedDeltaMin: number;
  latestUpdatedAt: string | null;
}

/**
 * Summarizes per-leg EWMA/MAD calibration state into a plain-language
 * commuter insight and progress ratio (0..1).
 */
export function summarizeCalibrationLegInsight(
  states: readonly CalibrationStateSample[],
  minSamples: number = CALIBRATION_SIGMA_MIN_SAMPLES
): CalibrationLegInsight {
  const safeMin = Math.max(1, minSamples);
  if (states.length === 0) {
    return {
      kind: "empty",
      bestSamples: 0,
      minSamples: safeMin,
      progressRatio: 0,
      isCalibrated: false,
      avgBiasMin: 0,
      roundedDeltaMin: 0,
      latestUpdatedAt: null
    };
  }

  let bestSamples = 0;
  let weightedBiasSum = 0;
  let totalWeight = 0;
  let latestUpdatedAt: string | null = null;

  for (const state of states) {
    const n = Math.max(0, Number(state.n_valid) || 0);
    if (n > bestSamples) {
      bestSamples = n;
    }
    const bias = Number(state.ewma_bias_min);
    if (Number.isFinite(bias) && n > 0) {
      weightedBiasSum += bias * n;
      totalWeight += n;
    }
    if (state.updated_at && (!latestUpdatedAt || state.updated_at > latestUpdatedAt)) {
      latestUpdatedAt = state.updated_at;
    }
  }

  const avgBiasMin = totalWeight > 0 ? weightedBiasSum / totalWeight : 0;
  const roundedDeltaMin = Math.round(Math.abs(avgBiasMin));
  const isCalibrated = bestSamples >= safeMin;
  const progressRatio = Math.min(1, bestSamples / safeMin);

  if (!isCalibrated) {
    return {
      kind: bestSamples === 0 ? "empty" : "learning",
      bestSamples,
      minSamples: safeMin,
      progressRatio,
      isCalibrated: false,
      avgBiasMin,
      roundedDeltaMin,
      latestUpdatedAt
    };
  }

  if (Math.abs(avgBiasMin) < 1.0) {
    return {
      kind: "on_schedule",
      bestSamples,
      minSamples: safeMin,
      progressRatio: 1,
      isCalibrated: true,
      avgBiasMin,
      roundedDeltaMin: 0,
      latestUpdatedAt
    };
  }

  return {
    kind: avgBiasMin > 0 ? "slower" : "faster",
    bestSamples,
    minSamples: safeMin,
    progressRatio: 1,
    isCalibrated: true,
    avgBiasMin,
    roundedDeltaMin: Math.max(1, roundedDeltaMin),
    latestUpdatedAt
  };
}
