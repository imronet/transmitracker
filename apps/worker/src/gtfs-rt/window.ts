import type { TrackedRoutePatternRow } from "@transmitracker/db";

/**
 * Active pre-departure window around a commute's deterministic baseline departure:
 * [recommendedLeaveAt - 45 min, recommendedLeaveAt + 15 min].
 */
export const PRE_DEPARTURE_WINDOW_BEFORE_SEC = 45 * 60;
export const PRE_DEPARTURE_WINDOW_AFTER_SEC = 15 * 60;

/**
 * Maximum acceptable protobuf header/vehicle/polled staleness in seconds (5 minutes).
 */
export const GTFSRT_MAX_STALENESS_SEC = 300;

/**
 * Empirical SPIKE-001 delay outlier bounds in seconds: [-15 min, +60 min].
 */
export const GTFSRT_MIN_VALID_DELAY_SEC = -900;
export const GTFSRT_MAX_VALID_DELAY_SEC = 3600;

/**
 * Deadband and upper cap for live departure delay adjustments:
 * - Delays < 120s produce 0 adjustment to avoid minute-to-minute alert jitter.
 * - Positive adjustments are capped at +1200s (+20 min) and floored at 0.
 */
export const GTFSRT_DEADBAND_DELAY_SEC = 120;
export const GTFSRT_MAX_LIVE_ADJUSTMENT_SEC = 1200;

export const GTFSRT_MAX_ACTIVE_ALERTS = 5;

export interface ResolvedCanonicalPattern {
  directionId: 0 | 1;
  stopIds: string[];
  originStopIndex: number | null;
}

/**
 * Returns true if `now` falls inside the commute's pre-departure monitoring window:
 * `[leaveAt - 45 min, leaveAt + 15 min]`.
 */
export function isInsidePreDepartureWindow(now: Date, leaveAt: Date): boolean {
  const deltaSec = (now.getTime() - leaveAt.getTime()) / 1000;
  return (
    deltaSec >= -PRE_DEPARTURE_WINDOW_BEFORE_SEC &&
    deltaSec <= PRE_DEPARTURE_WINDOW_AFTER_SEC
  );
}

/**
 * Resolves the canonical stop sequence and `direction_id` for a transit leg
 * `(originStopId -> destStopId)` from `public.tracked_route_patterns`.
 */
export function resolveCanonicalPatternForLeg(
  patterns: readonly TrackedRoutePatternRow[],
  originStopId: string,
  destStopId: string
): ResolvedCanonicalPattern {
  const sorted = [...patterns].sort((a, b) => a.direction_id - b.direction_id);

  let bestOrdered: {
    directionId: 0 | 1;
    stopIds: string[];
    originIdx: number;
    span: number;
  } | null = null;

  for (const pattern of sorted) {
    const originIdx = pattern.stop_ids.indexOf(originStopId);
    if (originIdx < 0) {
      continue;
    }
    const destIdx = pattern.stop_ids.indexOf(destStopId, originIdx + 1);
    if (destIdx > originIdx) {
      const span = destIdx - originIdx;
      if (bestOrdered === null || span < bestOrdered.span) {
        bestOrdered = {
          directionId: pattern.direction_id === 1 ? 1 : 0,
          stopIds: pattern.stop_ids,
          originIdx,
          span
        };
      }
    }
  }

  if (bestOrdered !== null) {
    return {
      directionId: bestOrdered.directionId,
      stopIds: bestOrdered.stopIds,
      originStopIndex: bestOrdered.originIdx
    };
  }

  for (const pattern of sorted) {
    const originIdx = pattern.stop_ids.indexOf(originStopId);
    if (originIdx >= 0) {
      return {
        directionId: pattern.direction_id === 1 ? 1 : 0,
        stopIds: pattern.stop_ids,
        originStopIndex: originIdx
      };
    }
  }

  return {
    directionId: 0,
    stopIds: [],
    originStopIndex: null
  };
}
