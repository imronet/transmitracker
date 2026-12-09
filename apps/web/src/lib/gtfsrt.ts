import type { ForwardEtaResult, ScheduleResult } from "@transmitracker/core";
import type { Locale } from "./i18n/index.js";

/**
 * Active pre-departure window around a commute's deterministic departure:
 * [recommendedLeave - 45 min, recommendedLeave + 15 min].
 */
export const PRE_DEPARTURE_WINDOW_BEFORE_SEC = 45 * 60;
export const PRE_DEPARTURE_WINDOW_AFTER_SEC = 15 * 60;

/**
 * Maximum acceptable GTFS-RT telemetry freshness age in seconds (5 minutes).
 */
export const GTFSRT_FRESHNESS_MAX_SEC = 300;

/**
 * Upper cap for summed live delay adjustments across legs (20 minutes).
 */
export const GTFSRT_MAX_LIVE_ADJUSTMENT_SEC = 1200;

/**
 * Maximum number of alert headers displayed inline on a plan card before collapsing.
 */
export const GTFSRT_MAX_DISPLAY_ALERTS = 2;

export type GtfsRtTelemetryStatus = "live" | "stale" | "no_vehicles" | "unavailable";

export interface GtfsRtLegTelemetryRecord {
  route_id: string;
  direction_id: number;
  origin_stop_id: string;
  status: GtfsRtTelemetryStatus;
  feed_timestamp: string | null;
  polled_at: string;
  active_vehicle_count: number;
  upstream_vehicle_count: number;
  nearest_upstream_stop_id: string | null;
  nearest_upstream_stop_name: string | null;
  nearest_upstream_stops_away: number | null;
  median_delay_sec: number | null;
  upstream_median_delay_sec: number | null;
  live_delay_adjustment_sec: number;
  active_alerts: unknown;
}

export type LiveTelemetryBadgeTone = "emerald" | "amber" | "crimson";

export interface LegLiveTelemetryChip {
  status: GtfsRtTelemetryStatus;
  delayMin: number;
  activeVehicleCount: number;
  upstreamVehicleCount: number;
  nearestUpstreamStopsAway: number | null;
  nearestUpstreamStopName: string | null;
  alertsCount: number;
}

export interface CommuteLiveTelemetryView {
  state: "active" | "waiting_window" | "hidden";
  status: GtfsRtTelemetryStatus | null;
  tone: LiveTelemetryBadgeTone;
  ageSec: number | null;
  delayMin: number;
  activeVehicleCount: number;
  upstreamVehicleCount: number;
  nearestUpstreamStopsAway: number | null;
  nearestUpstreamStopName: string | null;
  noVehiclesRoutes: string[];
  alerts: string[];
  extraAlertsCount: number;
  legTelemetryByKey: Record<string, LegLiveTelemetryChip>;
}

const HIDDEN_VIEW: CommuteLiveTelemetryView = {
  state: "hidden",
  status: null,
  tone: "emerald",
  ageSec: null,
  delayMin: 0,
  activeVehicleCount: 0,
  upstreamVehicleCount: 0,
  nearestUpstreamStopsAway: null,
  nearestUpstreamStopName: null,
  noVehiclesRoutes: [],
  alerts: [],
  extraAlertsCount: 0,
  legTelemetryByKey: {}
};

const WAITING_WINDOW_VIEW: CommuteLiveTelemetryView = {
  ...HIDDEN_VIEW,
  state: "waiting_window"
};

/**
 * Builds a lookup key for matching per-leg live telemetry chips in ScheduleBreakdown.
 */
export function buildLegTelemetryKey(routeId: string, originStopId: string): string {
  return `${routeId}|${originStopId}`;
}

/**
 * Extracts deduplicated, non-empty alert header strings from `active_alerts` JSONB.
 */
export function parseActiveAlertHeaders(raw: unknown): string[] {
  let current: unknown = raw;
  for (let depth = 0; depth < 2 && typeof current === "string"; depth += 1) {
    const trimmed = current.trim();
    if (!trimmed.startsWith("[") && !trimmed.startsWith("\"")) {
      break;
    }
    try {
      current = JSON.parse(trimmed) as unknown;
    } catch {
      break;
    }
  }

  if (!Array.isArray(current)) {
    return [];
  }

  const seen = new Set<string>();
  const headers: string[] = [];
  for (const item of current) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const header = (item as Record<string, unknown>).header;
    if (typeof header !== "string") {
      continue;
    }
    const cleaned = header.trim().replace(/\s+/g, " ");
    if (cleaned.length > 0 && !seen.has(cleaned)) {
      seen.add(cleaned);
      headers.push(cleaned);
    }
  }
  return headers;
}

/**
 * Checks whether a `public.gtfsrt_leg_telemetry` row is fresh (within 5 minutes)
 * and has an active operational status (`live` or `no_vehicles`).
 */
export function isTelemetryRowFresh(
  row: Pick<GtfsRtLegTelemetryRecord, "status" | "feed_timestamp" | "polled_at">,
  now: Date,
  maxStalenessSec: number = GTFSRT_FRESHNESS_MAX_SEC
): { fresh: boolean; ageSec: number | null } {
  if (row.status !== "live" && row.status !== "no_vehicles") {
    return { fresh: false, ageSec: null };
  }

  const nowMs = now.getTime();
  const polledMs = Date.parse(row.polled_at);
  if (!Number.isFinite(polledMs)) {
    return { fresh: false, ageSec: null };
  }
  const polledAgeSec = (nowMs - polledMs) / 1000;
  if (polledAgeSec > maxStalenessSec || polledAgeSec < -60) {
    return { fresh: false, ageSec: null };
  }

  if (row.feed_timestamp !== null) {
    const feedMs = Date.parse(row.feed_timestamp);
    if (!Number.isFinite(feedMs)) {
      return { fresh: false, ageSec: null };
    }
    const feedAgeSec = (nowMs - feedMs) / 1000;
    if (feedAgeSec > maxStalenessSec || feedAgeSec < -60) {
      return { fresh: false, ageSec: null };
    }
    return { fresh: true, ageSec: Math.max(0, Math.floor(feedAgeSec)) };
  }

  return { fresh: true, ageSec: Math.max(0, Math.floor(polledAgeSec)) };
}

/**
 * Returns the signed offset in seconds between `nowSecOfDay` and `recommendedLeaveSec`
 * (negative means before departure, positive means after departure).
 */
export function computeDepartureDeltaSec(
  nowSecOfDay: number,
  recommendedLeaveSec: number,
  previousDayOffset: number = 0
): number {
  const effectiveLeaveSec = previousDayOffset * 86400 + recommendedLeaveSec;
  return nowSecOfDay - effectiveLeaveSec;
}

/**
 * Returns true if `nowSecOfDay` is inside the pre-departure monitoring window
 * `[recommendedLeave - 45 min, recommendedLeave + 15 min]`.
 */
export function isInsidePreDepartureWindowSec(
  nowSecOfDay: number,
  recommendedLeaveSec: number,
  previousDayOffset: number = 0
): boolean {
  const deltaSec = computeDepartureDeltaSec(
    nowSecOfDay,
    recommendedLeaveSec,
    previousDayOffset
  );
  return (
    deltaSec >= -PRE_DEPARTURE_WINDOW_BEFORE_SEC &&
    deltaSec <= PRE_DEPARTURE_WINDOW_AFTER_SEC
  );
}

/**
 * Formats a freshness age in seconds as a concise localized string (e.g. `hace 45s` / `45s ago`).
 */
export function formatFreshnessAge(ageSec: number, locale: Locale): string {
  const safeSec = Math.max(0, Math.floor(ageSec));
  if (safeSec < 60) {
    return locale === "es" ? `hace ${String(safeSec)}s` : `${String(safeSec)}s ago`;
  }
  const minutes = Math.floor(safeSec / 60);
  return locale === "es" ? `hace ${String(minutes)}m` : `${String(minutes)}m ago`;
}

/**
 * Derives the live GTFS-RT presentation state for a single commute plan card.
 * Suppresses stale or outside-window telemetry cleanly to keep cards calm.
 */
export function deriveCommuteLiveTelemetry(params: {
  schedule: ScheduleResult | ForwardEtaResult | null;
  isScheduledToday: boolean;
  now: Date;
  nowSecOfDay: number;
  telemetryRows: readonly GtfsRtLegTelemetryRecord[];
}): CommuteLiveTelemetryView {
  const { schedule, isScheduledToday, now, nowSecOfDay, telemetryRows } = params;

  if (!isScheduledToday || schedule === null) {
    return HIDDEN_VIEW;
  }

  const isForward = "departureSec" in schedule;
  let anchorLeaveSec: number;
  let anchorDayOffset: number;

  if (isForward) {
    if (schedule.mode === "inactive_service" || schedule.expectedArrivalSec === null) {
      return HIDDEN_VIEW;
    }
    anchorLeaveSec = schedule.departureSec;
    anchorDayOffset = 0;
  } else {
    if (schedule.mode === "inactive_service" || schedule.recommendedLeaveSec === null) {
      return HIDDEN_VIEW;
    }
    anchorLeaveSec = schedule.recommendedLeaveSec;
    anchorDayOffset = schedule.previousDayOffset;
  }

  const transitLegs = schedule.legs.filter(
    (leg) =>
      leg.legType === "transit" &&
      leg.operates &&
      typeof leg.routeId === "string" &&
      leg.routeId.length > 0 &&
      typeof leg.originStopId === "string" &&
      leg.originStopId.length > 0
  );

  if (transitLegs.length === 0) {
    return HIDDEN_VIEW;
  }

  const deltaSec = computeDepartureDeltaSec(
    nowSecOfDay,
    anchorLeaveSec,
    anchorDayOffset
  );
  const insideWindow =
    deltaSec >= -PRE_DEPARTURE_WINDOW_BEFORE_SEC &&
    deltaSec <= PRE_DEPARTURE_WINDOW_AFTER_SEC;

  if (!insideWindow) {
    return deltaSec < -PRE_DEPARTURE_WINDOW_BEFORE_SEC ? WAITING_WINDOW_VIEW : HIDDEN_VIEW;
  }

  // Index freshest matching row per (route_id, origin_stop_id)
  const freshByRouteOrigin = new Map<
    string,
    { row: GtfsRtLegTelemetryRecord; ageSec: number }
  >();

  for (const row of telemetryRows) {
    const check = isTelemetryRowFresh(row, now);
    if (!check.fresh || check.ageSec === null) {
      continue;
    }
    const key = buildLegTelemetryKey(row.route_id, row.origin_stop_id);
    const existing = freshByRouteOrigin.get(key);
    if (!existing || check.ageSec < existing.ageSec) {
      freshByRouteOrigin.set(key, { row, ageSec: check.ageSec });
    }
  }

  let matchedCount = 0;
  let maxAgeSec = 0;
  let totalDelaySec = 0;
  let activeVehicleCount = 0;
  let upstreamVehicleCount = 0;
  let nearestUpstreamStopsAway: number | null = null;
  let nearestUpstreamStopName: string | null = null;
  const noVehiclesRoutes: string[] = [];
  const alertSet = new Set<string>();
  const legTelemetryByKey: Record<string, LegLiveTelemetryChip> = {};

  for (const leg of transitLegs) {
    const key = buildLegTelemetryKey(leg.routeId!, leg.originStopId!);
    const match = freshByRouteOrigin.get(key);
    if (!match) {
      continue;
    }

    matchedCount += 1;
    const { row, ageSec } = match;
    if (ageSec > maxAgeSec) {
      maxAgeSec = ageSec;
    }

    const legDelaySec = Math.max(0, row.live_delay_adjustment_sec);
    totalDelaySec += legDelaySec;
    activeVehicleCount += Math.max(0, row.active_vehicle_count);
    upstreamVehicleCount += Math.max(0, row.upstream_vehicle_count);

    if (
      row.nearest_upstream_stops_away !== null &&
      row.nearest_upstream_stops_away >= 0 &&
      (nearestUpstreamStopsAway === null ||
        row.nearest_upstream_stops_away < nearestUpstreamStopsAway)
    ) {
      nearestUpstreamStopsAway = row.nearest_upstream_stops_away;
      nearestUpstreamStopName = row.nearest_upstream_stop_name;
    }

    if (row.status === "no_vehicles") {
      const routeLabel = leg.routeShortName ?? leg.routeId!;
      if (!noVehiclesRoutes.includes(routeLabel)) {
        noVehiclesRoutes.push(routeLabel);
      }
    }

    const legAlerts = parseActiveAlertHeaders(row.active_alerts);
    for (const header of legAlerts) {
      alertSet.add(header);
    }

    legTelemetryByKey[key] = {
      status: row.status,
      delayMin: Math.round(legDelaySec / 60),
      activeVehicleCount: Math.max(0, row.active_vehicle_count),
      upstreamVehicleCount: Math.max(0, row.upstream_vehicle_count),
      nearestUpstreamStopsAway: row.nearest_upstream_stops_away,
      nearestUpstreamStopName: row.nearest_upstream_stop_name,
      alertsCount: legAlerts.length
    };
  }

  if (matchedCount === 0) {
    return HIDDEN_VIEW;
  }

  const cappedDelaySec = Math.min(GTFSRT_MAX_LIVE_ADJUSTMENT_SEC, totalDelaySec);
  const delayMin = Math.round(cappedDelaySec / 60);
  const allAlerts = Array.from(alertSet);
  const alerts = allAlerts.slice(0, GTFSRT_MAX_DISPLAY_ALERTS);
  const extraAlertsCount = Math.max(0, allAlerts.length - GTFSRT_MAX_DISPLAY_ALERTS);

  const status: GtfsRtTelemetryStatus =
    noVehiclesRoutes.length > 0 && activeVehicleCount === 0 ? "no_vehicles" : "live";

  let tone: LiveTelemetryBadgeTone = "emerald";
  if (noVehiclesRoutes.length > 0 || allAlerts.length > 0 || delayMin >= 10) {
    tone = "crimson";
  } else if (delayMin > 0) {
    tone = "amber";
  }

  return {
    state: "active",
    status,
    tone,
    ageSec: maxAgeSec,
    delayMin,
    activeVehicleCount,
    upstreamVehicleCount,
    nearestUpstreamStopsAway,
    nearestUpstreamStopName,
    noVehiclesRoutes,
    alerts,
    extraAlertsCount,
    legTelemetryByKey
  };
}
