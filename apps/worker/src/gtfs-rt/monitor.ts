import GtfsRealtimeBindings from "gtfs-realtime-bindings";
import {
  computeBackwardSchedule,
  computeForwardEta,
  computeMedian,
  resolveServiceDay,
  toBogotaDateParts,
  type DayGroup,
  type HolidayOverride,
  type ServiceDayInfo
} from "@transmitracker/core";
import {
  buildGtfsRtTelemetryKey,
  listHolidayOverrides,
  listTrackedRoutePatternsByRouteIds,
  listTrackedStopNamesByIds,
  loadEvaluationContext,
  upsertGtfsRtLegTelemetry,
  upsertWorkerHeartbeat,
  type DbSql,
  type GtfsRtActiveAlert,
  type GtfsRtAlertMatchedBy,
  type GtfsRtTelemetryStatus,
  type TrackedRoutePatternRow,
  type UpsertGtfsRtLegTelemetryInput
} from "@transmitracker/db";
import {
  bogotaServiceDateSecToUtcDate,
  buildCalibrationSnapshotMap,
  buildProfileSnapshotMap,
  isCommuteActiveOnDay,
  mapCommuteLegsToSchedulerInput
} from "../evaluator.js";
import type { WorkerLogger } from "../logger.js";
import {
  GTFSRT_DEADBAND_DELAY_SEC,
  GTFSRT_MAX_ACTIVE_ALERTS,
  GTFSRT_MAX_LIVE_ADJUSTMENT_SEC,
  GTFSRT_MAX_STALENESS_SEC,
  GTFSRT_MAX_VALID_DELAY_SEC,
  GTFSRT_MIN_VALID_DELAY_SEC,
  PRE_DEPARTURE_WINDOW_AFTER_SEC,
  PRE_DEPARTURE_WINDOW_BEFORE_SEC,
  isInsidePreDepartureWindow,
  resolveCanonicalPatternForLeg,
  type ResolvedCanonicalPattern
} from "./window.js";

export {
  GTFSRT_DEADBAND_DELAY_SEC,
  GTFSRT_MAX_ACTIVE_ALERTS,
  GTFSRT_MAX_LIVE_ADJUSTMENT_SEC,
  GTFSRT_MAX_STALENESS_SEC,
  GTFSRT_MAX_VALID_DELAY_SEC,
  GTFSRT_MIN_VALID_DELAY_SEC,
  PRE_DEPARTURE_WINDOW_AFTER_SEC,
  PRE_DEPARTURE_WINDOW_BEFORE_SEC,
  isInsidePreDepartureWindow,
  resolveCanonicalPatternForLeg,
  type ResolvedCanonicalPattern
};

const { transit_realtime } = GtfsRealtimeBindings;

export const GTFSRT_MONITOR_WORKER_NAME = "gtfsrt-monitor";

export const DEFAULT_GTFSRT_POSITIONS_URL = "https://gtfs.transmilenio.gov.co/positions.pb";
export const DEFAULT_GTFSRT_TRIPUPDATES_URL = "https://gtfs.transmilenio.gov.co/tripupdates.pb";
export const DEFAULT_GTFSRT_ALERTS_URL = "https://gtfs.transmilenio.gov.co/alerts.pb";

export const DEFAULT_GTFSRT_POLL_INTERVAL_MS = 60_000;
export const DEFAULT_GTFSRT_FETCH_TIMEOUT_MS = 10_000;

const MAX_ALERT_HEADER_LEN = 160;
const MAX_ALERT_DESC_LEN = 280;

export interface GtfsRtFeedUrls {
  positionsUrl: string;
  tripUpdatesUrl: string;
  alertsUrl: string;
}

export interface GtfsRtMonitorDependencies {
  sql: DbSql;
  logger?: WorkerLogger | undefined;
  workerName?: string | undefined;
  fetchFn?: typeof fetch | undefined;
  fetchTimeoutMs?: number | undefined;
  feedUrls?: Partial<GtfsRtFeedUrls> | undefined;
}

export interface GtfsRtMonitorTarget {
  routeId: string;
  directionId: 0 | 1;
  originStopId: string;
  destStopIds: Set<string>;
  stopIds: string[];
  originStopIndex: number | null;
}

export interface RawFeedFetchResult {
  ok: boolean;
  bytes: Uint8Array | null;
  status: number | null;
  error: string | null;
}

export interface GtfsRtMonitorTickSummary {
  mode: "idle" | "polling";
  serviceDate: string;
  activeWindowCommutesCount: number;
  activeTargetsCount: number;
  httpFetchesCount: number;
  upsertedCount: number;
  liveCount: number;
  noVehiclesCount: number;
  staleCount: number;
  unavailableCount: number;
  gtfsRtLive: boolean;
  positionsStalenessSec: number | null;
  tripUpdatesStalenessSec: number | null;
  alertsStalenessSec: number | null;
  durationMs: number;
}

interface DecodedFeedHeaderInfo {
  ok: boolean;
  headerTimestampSec: number | null;
  stalenessSec: number | null;
  isFresh: boolean;
  error: string | null;
}

interface FilteredVehicleRecord {
  vehicleId: string | null;
  tripId: string | null;
  routeId: string;
  directionId: number | null;
  stopId: string | null;
  timestampSec: number | null;
}

interface FilteredStopTimeDelay {
  stopId: string | null;
  arrivalDelaySec: number;
}

interface FilteredTripUpdateRecord {
  tripId: string | null;
  routeId: string;
  directionId: number | null;
  vehicleId: string | null;
  timestampSec: number | null;
  validDelays: FilteredStopTimeDelay[];
}

interface FilteredAlertRecord {
  id: string;
  header: string;
  description: string | null;
  effect: string;
  routeIds: Set<string>;
  stopIds: Set<string>;
}

/**
 * Computes the conservative, bounded positive departure delay adjustment (seconds):
 * - Returns 0 when feed is stale, delay is missing, or delay < 120s (anti-jitter deadband).
 * - Never pushes departure later than deterministic baseline (clamped floor at 0).
 * - Capped at +1200s (+20 min) maximum.
 */
export function computeBoundedLiveDelayAdjustmentSec(params: {
  isFresh: boolean;
  upstreamMedianDelaySec: number | null;
  medianDelaySec: number | null;
}): number {
  if (!params.isFresh) {
    return 0;
  }
  const selectedDelaySec = params.upstreamMedianDelaySec ?? params.medianDelaySec;
  if (selectedDelaySec === null || !Number.isFinite(selectedDelaySec)) {
    return 0;
  }
  if (selectedDelaySec < GTFSRT_DEADBAND_DELAY_SEC) {
    return 0;
  }
  return Math.min(GTFSRT_MAX_LIVE_ADJUSTMENT_SEC, Math.max(0, Math.round(selectedDelaySec)));
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  if (
    value !== null &&
    typeof value === "object" &&
    "toNumber" in value &&
    typeof (value as { toNumber: unknown }).toNumber === "function"
  ) {
    const parsed = (value as { toNumber: () => number }).toNumber();
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function toPositiveEpochSec(value: unknown): number | null {
  const n = toFiniteNumber(value);
  if (n !== null && n > 0) {
    return Math.trunc(n);
  }
  return null;
}

function hasOwn(obj: unknown, key: string): boolean {
  return obj !== null && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key);
}

function extractExplicitDirectionId(trip: unknown): number | null {
  if (!hasOwn(trip, "directionId")) {
    return null;
  }
  const raw = toFiniteNumber((trip as { directionId?: unknown }).directionId);
  if (raw === 0 || raw === 1) {
    return raw;
  }
  return null;
}

function extractExplicitArrivalDelay(arrival: unknown): number | null {
  if (!hasOwn(arrival, "delay")) {
    return null;
  }
  return toFiniteNumber((arrival as { delay?: unknown }).delay);
}

function enumName(
  enumObj: Record<string, number | string>,
  value: number | null | undefined,
  fallback: string
): string {
  if (value === null || value === undefined) {
    return fallback;
  }
  const label = enumObj[String(value)];
  return typeof label === "string" ? label : String(value);
}

function extractLocalizedText(
  translated:
    | { translation?: Array<{ text?: string | null; language?: string | null }> | null }
    | null
    | undefined,
  maxLen: number
): string | null {
  const list = translated?.translation;
  if (!Array.isArray(list) || list.length === 0) {
    return null;
  }
  const preferred =
    list.find((t) => (t.language ?? "").toLowerCase().startsWith("es")) ??
    list.find((t) => (t.language ?? "").toLowerCase().startsWith("en")) ??
    list[0];
  const collapsed = preferred?.text?.replace(/\s+/g, " ").trim() ?? "";
  if (collapsed.length === 0) {
    return null;
  }
  if (collapsed.length <= maxLen) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxLen - 3)}...`;
}

/**
 * Evaluates whether a GTFS-RT alert's `activePeriod` ranges cover `nowEpochSec`.
 * Per GTFS-RT spec, an empty `activePeriod` list is treated as currently active.
 */
export function isAlertActiveAt(
  activePeriods: readonly { start?: unknown; end?: unknown }[] | null | undefined,
  nowEpochSec: number
): boolean {
  if (!activePeriods || activePeriods.length === 0) {
    return true;
  }
  for (const period of activePeriods) {
    const startVal = hasOwn(period, "start") ? toPositiveEpochSec(period.start) : null;
    const endVal = hasOwn(period, "end") ? toPositiveEpochSec(period.end) : null;
    const startSec = startVal ?? Number.NEGATIVE_INFINITY;
    const endSec = endVal ?? Number.POSITIVE_INFINITY;
    if (nowEpochSec >= startSec && nowEpochSec <= endSec) {
      return true;
    }
  }
  return false;
}

async function fetchPbWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  timeoutMs: number
): Promise<RawFeedFetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`GTFS-RT request timed out after ${String(timeoutMs)}ms`));
  }, timeoutMs);

  try {
    const response = await fetchFn(url, {
      method: "GET",
      signal: controller.signal,
      headers: {
        "User-Agent": "TransMiTracker-GtfsRtMonitor/0.1"
      }
    });

    if (!response.ok) {
      return {
        ok: false,
        bytes: null,
        status: response.status,
        error: `HTTP ${String(response.status)}`
      };
    }

    const buf = new Uint8Array(await response.arrayBuffer());
    return {
      ok: true,
      bytes: buf,
      status: response.status,
      error: null
    };
  } catch (err: unknown) {
    return {
      ok: false,
      bytes: null,
      status: null,
      error: err instanceof Error ? err.message : String(err)
    };
  } finally {
    clearTimeout(timer);
  }
}

function buildHeaderInfo(
  feed: GtfsRealtimeBindings.transit_realtime.FeedMessage,
  nowEpochSec: number
): DecodedFeedHeaderInfo {
  const headerTimestampSec = toPositiveEpochSec(feed.header?.timestamp);
  const stalenessSec =
    headerTimestampSec !== null ? nowEpochSec - headerTimestampSec : null;
  const isFresh =
    headerTimestampSec !== null &&
    stalenessSec !== null &&
    stalenessSec <= GTFSRT_MAX_STALENESS_SEC;

  return {
    ok: true,
    headerTimestampSec,
    stalenessSec,
    isFresh,
    error: null
  };
}

function decodeAndFilterPositions(
  raw: RawFeedFetchResult,
  activeRouteIds: ReadonlySet<string>,
  nowEpochSec: number
): { header: DecodedFeedHeaderInfo; vehicles: FilteredVehicleRecord[] } {
  if (!raw.ok || raw.bytes === null) {
    return {
      header: {
        ok: false,
        headerTimestampSec: null,
        stalenessSec: null,
        isFresh: false,
        error: raw.error ?? "fetch_failed"
      },
      vehicles: []
    };
  }

  let feed: GtfsRealtimeBindings.transit_realtime.FeedMessage;
  try {
    feed = transit_realtime.FeedMessage.decode(raw.bytes);
  } catch (err: unknown) {
    return {
      header: {
        ok: false,
        headerTimestampSec: null,
        stalenessSec: null,
        isFresh: false,
        error: err instanceof Error ? err.message : String(err)
      },
      vehicles: []
    };
  }

  const header = buildHeaderInfo(feed, nowEpochSec);
  if (!header.isFresh) {
    return { header, vehicles: [] };
  }

  const vehicles: FilteredVehicleRecord[] = [];
  for (const entity of feed.entity ?? []) {
    const v = entity?.vehicle;
    if (!v) {
      continue;
    }
    const routeId = v.trip?.routeId?.trim() || null;
    if (routeId === null || !activeRouteIds.has(routeId)) {
      continue;
    }

    const vTs = toPositiveEpochSec(v.timestamp) ?? header.headerTimestampSec;
    if (vTs === null || nowEpochSec - vTs > GTFSRT_MAX_STALENESS_SEC) {
      continue;
    }

    vehicles.push({
      vehicleId: v.vehicle?.id?.trim() || null,
      tripId: v.trip?.tripId?.trim() || null,
      routeId,
      directionId: extractExplicitDirectionId(v.trip),
      stopId: v.stopId?.trim() || null,
      timestampSec: vTs
    });
  }

  return { header, vehicles };
}

function decodeAndFilterTripUpdates(
  raw: RawFeedFetchResult,
  activeRouteIds: ReadonlySet<string>,
  nowEpochSec: number
): { header: DecodedFeedHeaderInfo; tripUpdates: FilteredTripUpdateRecord[] } {
  if (!raw.ok || raw.bytes === null) {
    return {
      header: {
        ok: false,
        headerTimestampSec: null,
        stalenessSec: null,
        isFresh: false,
        error: raw.error ?? "fetch_failed"
      },
      tripUpdates: []
    };
  }

  let feed: GtfsRealtimeBindings.transit_realtime.FeedMessage;
  try {
    feed = transit_realtime.FeedMessage.decode(raw.bytes);
  } catch (err: unknown) {
    return {
      header: {
        ok: false,
        headerTimestampSec: null,
        stalenessSec: null,
        isFresh: false,
        error: err instanceof Error ? err.message : String(err)
      },
      tripUpdates: []
    };
  }

  const header = buildHeaderInfo(feed, nowEpochSec);
  if (!header.isFresh) {
    return { header, tripUpdates: [] };
  }

  const tripUpdates: FilteredTripUpdateRecord[] = [];
  for (const entity of feed.entity ?? []) {
    const tu = entity?.tripUpdate;
    if (!tu) {
      continue;
    }

    const routeId = tu.trip?.routeId?.trim() || null;
    if (routeId === null || !activeRouteIds.has(routeId)) {
      continue;
    }

    const stus = tu.stopTimeUpdate ?? [];
    // SPIKE-001 finding: ghost tripUpdate records with stopTimeUpdates=0 must be ignored.
    if (stus.length === 0) {
      continue;
    }

    const tuTs = toPositiveEpochSec(tu.timestamp) ?? header.headerTimestampSec;
    if (tuTs === null || nowEpochSec - tuTs > GTFSRT_MAX_STALENESS_SEC) {
      continue;
    }

    const validDelays: FilteredStopTimeDelay[] = [];
    for (const stu of stus) {
      const arrDelay = extractExplicitArrivalDelay(stu.arrival);
      if (arrDelay === null) {
        continue;
      }
      // SPIKE-001 finding: filter extreme outliers strictly to [-900s, +3600s].
      if (arrDelay < GTFSRT_MIN_VALID_DELAY_SEC || arrDelay > GTFSRT_MAX_VALID_DELAY_SEC) {
        continue;
      }
      validDelays.push({
        stopId: stu.stopId?.trim() || null,
        arrivalDelaySec: arrDelay
      });
    }

    if (validDelays.length === 0) {
      continue;
    }

    tripUpdates.push({
      tripId: tu.trip?.tripId?.trim() || null,
      routeId,
      directionId: extractExplicitDirectionId(tu.trip),
      vehicleId: tu.vehicle?.id?.trim() || null,
      timestampSec: tuTs,
      validDelays
    });
  }

  return { header, tripUpdates };
}

function decodeAndFilterAlerts(
  raw: RawFeedFetchResult,
  activeRouteIds: ReadonlySet<string>,
  activeStopIds: ReadonlySet<string>,
  nowEpochSec: number
): { header: DecodedFeedHeaderInfo; alerts: FilteredAlertRecord[] } {
  if (!raw.ok || raw.bytes === null) {
    return {
      header: {
        ok: false,
        headerTimestampSec: null,
        stalenessSec: null,
        isFresh: false,
        error: raw.error ?? "fetch_failed"
      },
      alerts: []
    };
  }

  let feed: GtfsRealtimeBindings.transit_realtime.FeedMessage;
  try {
    feed = transit_realtime.FeedMessage.decode(raw.bytes);
  } catch (err: unknown) {
    return {
      header: {
        ok: false,
        headerTimestampSec: null,
        stalenessSec: null,
        isFresh: false,
        error: err instanceof Error ? err.message : String(err)
      },
      alerts: []
    };
  }

  const header = buildHeaderInfo(feed, nowEpochSec);
  if (!header.isFresh) {
    return { header, alerts: [] };
  }

  const alerts: FilteredAlertRecord[] = [];
  const entities = feed.entity ?? [];
  for (let idx = 0; idx < entities.length; idx += 1) {
    const entity = entities[idx];
    const alert = entity?.alert;
    if (!alert) {
      continue;
    }

    if (!isAlertActiveAt(alert.activePeriod, nowEpochSec)) {
      continue;
    }

    const routeIds = new Set<string>();
    const stopIds = new Set<string>();
    let matchedAnyTarget = false;

    for (const ie of alert.informedEntity ?? []) {
      const rId = ie.routeId?.trim() || ie.trip?.routeId?.trim() || null;
      const sId = ie.stopId?.trim() || null;
      if (rId !== null && activeRouteIds.has(rId)) {
        routeIds.add(rId);
        matchedAnyTarget = true;
      }
      if (sId !== null && activeStopIds.has(sId)) {
        stopIds.add(sId);
        matchedAnyTarget = true;
      }
    }

    if (!matchedAnyTarget) {
      continue;
    }

    const effect = enumName(
      transit_realtime.Alert.Effect as unknown as Record<string, number | string>,
      alert.effect,
      "UNKNOWN_EFFECT"
    );
    const headerText = extractLocalizedText(alert.headerText, MAX_ALERT_HEADER_LEN);
    const descriptionText = extractLocalizedText(alert.descriptionText, MAX_ALERT_DESC_LEN);
    const resolvedHeader = headerText ?? descriptionText ?? effect;
    const resolvedDescription =
      descriptionText !== null && descriptionText !== resolvedHeader ? descriptionText : null;

    alerts.push({
      id: entity?.id?.trim() || `alert-${String(idx)}`,
      header: resolvedHeader,
      description: resolvedDescription,
      effect,
      routeIds,
      stopIds
    });
  }

  return { header, alerts };
}

function mergeMatchedBy(
  existing: GtfsRtAlertMatchedBy,
  incoming: GtfsRtAlertMatchedBy
): GtfsRtAlertMatchedBy {
  if (existing === incoming) {
    return existing;
  }
  return "route_and_stop";
}

function matchAlertsForTarget(
  target: GtfsRtMonitorTarget,
  alerts: readonly FilteredAlertRecord[]
): GtfsRtActiveAlert[] {
  const dedupedByHeader = new Map<string, GtfsRtActiveAlert>();

  for (const alert of alerts) {
    const matchesRoute = alert.routeIds.has(target.routeId);
    let matchesStop = alert.stopIds.has(target.originStopId);
    if (!matchesStop) {
      for (const destId of target.destStopIds) {
        if (alert.stopIds.has(destId)) {
          matchesStop = true;
          break;
        }
      }
    }

    if (!matchesRoute && !matchesStop) {
      continue;
    }

    const matchedBy: GtfsRtAlertMatchedBy =
      matchesRoute && matchesStop
        ? "route_and_stop"
        : matchesRoute
          ? "route"
          : "stop";

    const dedupeKey = alert.header.toLowerCase();
    const existing = dedupedByHeader.get(dedupeKey);
    if (existing) {
      existing.matchedBy = mergeMatchedBy(existing.matchedBy, matchedBy);
      continue;
    }

    if (dedupedByHeader.size >= GTFSRT_MAX_ACTIVE_ALERTS) {
      continue;
    }

    dedupedByHeader.set(dedupeKey, {
      id: alert.id,
      header: alert.header,
      description: alert.description,
      effect: alert.effect,
      matchedBy
    });
  }

  return Array.from(dedupedByHeader.values());
}

/**
 * Pure, deterministic evaluator that decodes raw `.pb` feed payloads in memory,
 * filters strictly for active targets, and produces compact telemetry rows ready
 * for upsert into `public.gtfsrt_leg_telemetry`.
 */
export function evaluateGtfsRtTargetsFromPayloads(params: {
  targets: readonly GtfsRtMonitorTarget[];
  stopNamesById: Readonly<Record<string, string>>;
  positionsRaw: RawFeedFetchResult;
  tripUpdatesRaw: RawFeedFetchResult;
  alertsRaw: RawFeedFetchResult;
  now: Date;
}): {
  rows: UpsertGtfsRtLegTelemetryInput[];
  positionsHeader: DecodedFeedHeaderInfo;
  tripUpdatesHeader: DecodedFeedHeaderInfo;
  alertsHeader: DecodedFeedHeaderInfo;
  gtfsRtLive: boolean;
} {
  const nowEpochSec = Math.floor(params.now.getTime() / 1000);

  const activeRouteIds = new Set<string>();
  const activeStopIds = new Set<string>();
  for (const target of params.targets) {
    activeRouteIds.add(target.routeId);
    activeStopIds.add(target.originStopId);
    for (const destId of target.destStopIds) {
      activeStopIds.add(destId);
    }
  }

  const positions = decodeAndFilterPositions(params.positionsRaw, activeRouteIds, nowEpochSec);
  const tripUpdates = decodeAndFilterTripUpdates(
    params.tripUpdatesRaw,
    activeRouteIds,
    nowEpochSec
  );
  const alerts = decodeAndFilterAlerts(
    params.alertsRaw,
    activeRouteIds,
    activeStopIds,
    nowEpochSec
  );

  const vehiclesByRoute = new Map<string, FilteredVehicleRecord[]>();
  for (const vehicle of positions.vehicles) {
    const list = vehiclesByRoute.get(vehicle.routeId) ?? [];
    list.push(vehicle);
    vehiclesByRoute.set(vehicle.routeId, list);
  }

  const tripUpdatesByRoute = new Map<string, FilteredTripUpdateRecord[]>();
  for (const tu of tripUpdates.tripUpdates) {
    const list = tripUpdatesByRoute.get(tu.routeId) ?? [];
    list.push(tu);
    tripUpdatesByRoute.set(tu.routeId, list);
  }

  const candidateFeedTimestamps = [
    positions.header.headerTimestampSec,
    tripUpdates.header.headerTimestampSec
  ].filter((ts): ts is number => ts !== null);
  const newestFeedTsSec =
    candidateFeedTimestamps.length > 0
      ? Math.max(...candidateFeedTimestamps)
      : alerts.header.headerTimestampSec;
  const feedTimestamp =
    newestFeedTsSec !== null ? new Date(newestFeedTsSec * 1000) : null;

  const coreFeedsOk = positions.header.ok || tripUpdates.header.ok;
  const positionsFresh = positions.header.ok && positions.header.isFresh;
  const tripUpdatesFresh = tripUpdates.header.ok && tripUpdates.header.isFresh;
  const anyCoreFeedFresh = positionsFresh || tripUpdatesFresh;

  const rows: UpsertGtfsRtLegTelemetryInput[] = [];

  for (const target of params.targets) {
    const activeAlerts = alerts.header.isFresh
      ? matchAlertsForTarget(target, alerts.alerts)
      : [];

    if (!coreFeedsOk) {
      rows.push({
        routeId: target.routeId,
        directionId: target.directionId,
        originStopId: target.originStopId,
        status: "unavailable",
        feedTimestamp,
        polledAt: params.now,
        activeVehicleCount: 0,
        upstreamVehicleCount: 0,
        nearestUpstreamStopId: null,
        nearestUpstreamStopName: null,
        nearestUpstreamStopsAway: null,
        medianDelaySec: null,
        upstreamMedianDelaySec: null,
        liveDelayAdjustmentSec: 0,
        activeAlerts
      });
      continue;
    }

    if (!anyCoreFeedFresh) {
      rows.push({
        routeId: target.routeId,
        directionId: target.directionId,
        originStopId: target.originStopId,
        status: "stale",
        feedTimestamp,
        polledAt: params.now,
        activeVehicleCount: 0,
        upstreamVehicleCount: 0,
        nearestUpstreamStopId: null,
        nearestUpstreamStopName: null,
        nearestUpstreamStopsAway: null,
        medianDelaySec: null,
        upstreamMedianDelaySec: null,
        liveDelayAdjustmentSec: 0,
        activeAlerts
      });
      continue;
    }

    const stopIndexByStopId = new Map<string, number>();
    for (let i = 0; i < target.stopIds.length; i += 1) {
      const stopId = target.stopIds[i];
      if (stopId !== undefined && !stopIndexByStopId.has(stopId)) {
        stopIndexByStopId.set(stopId, i);
      }
    }

    let activeVehicleCount = 0;
    let upstreamVehicleCount = 0;
    let nearestUpstreamStopId: string | null = null;
    let nearestUpstreamStopName: string | null = null;
    let nearestUpstreamStopsAway: number | null = null;
    let nearestUpstreamTsSec = -1;
    const upstreamVehicleIds = new Set<string>();
    const upstreamTripIds = new Set<string>();

    if (positionsFresh) {
      const routeVehicles = vehiclesByRoute.get(target.routeId) ?? [];
      for (const vehicle of routeVehicles) {
        if (vehicle.directionId !== null && vehicle.directionId !== target.directionId) {
          continue;
        }
        activeVehicleCount += 1;

        if (target.originStopIndex !== null && vehicle.stopId !== null) {
          const vStopIdx = stopIndexByStopId.get(vehicle.stopId);
          if (vStopIdx !== undefined && vStopIdx <= target.originStopIndex) {
            upstreamVehicleCount += 1;
            if (vehicle.vehicleId !== null) {
              upstreamVehicleIds.add(vehicle.vehicleId);
            }
            if (vehicle.tripId !== null) {
              upstreamTripIds.add(vehicle.tripId);
            }
            const stopsAway = target.originStopIndex - vStopIdx;
            const vTs = vehicle.timestampSec ?? 0;
            if (
              nearestUpstreamStopsAway === null ||
              stopsAway < nearestUpstreamStopsAway ||
              (stopsAway === nearestUpstreamStopsAway && vTs > nearestUpstreamTsSec)
            ) {
              nearestUpstreamStopsAway = stopsAway;
              nearestUpstreamStopId = vehicle.stopId;
              nearestUpstreamStopName = params.stopNamesById[vehicle.stopId] ?? null;
              nearestUpstreamTsSec = vTs;
            }
          }
        }
      }
    }

    const routeDelaySamples: number[] = [];
    const upstreamDelaySamples: number[] = [];

    if (tripUpdatesFresh) {
      const routeTripUpdates = tripUpdatesByRoute.get(target.routeId) ?? [];
      for (const tu of routeTripUpdates) {
        if (tu.directionId !== null && tu.directionId !== target.directionId) {
          continue;
        }

        const tripDelayValues = tu.validDelays.map((d) => d.arrivalDelaySec);
        if (tripDelayValues.length === 0) {
          continue;
        }
        const tripRepresentativeDelay = computeMedian(tripDelayValues);
        routeDelaySamples.push(tripRepresentativeDelay);

        if (target.originStopIndex !== null) {
          let bestUpstreamIdx = -1;
          let bestUpstreamDelay: number | null = null;
          for (const stu of tu.validDelays) {
            if (stu.stopId === null) {
              continue;
            }
            const stuIdx = stopIndexByStopId.get(stu.stopId);
            if (
              stuIdx !== undefined &&
              stuIdx <= target.originStopIndex &&
              stuIdx > bestUpstreamIdx
            ) {
              bestUpstreamIdx = stuIdx;
              bestUpstreamDelay = stu.arrivalDelaySec;
            }
          }

          if (bestUpstreamDelay !== null) {
            upstreamDelaySamples.push(bestUpstreamDelay);
          } else if (
            (tu.vehicleId !== null && upstreamVehicleIds.has(tu.vehicleId)) ||
            (tu.tripId !== null && upstreamTripIds.has(tu.tripId))
          ) {
            upstreamDelaySamples.push(tripRepresentativeDelay);
          }
        }
      }
    }

    const medianDelaySec =
      routeDelaySamples.length > 0 ? Math.round(computeMedian(routeDelaySamples)) : null;
    const upstreamMedianDelaySec =
      upstreamDelaySamples.length > 0
        ? Math.round(computeMedian(upstreamDelaySamples))
        : null;

    const liveDelayAdjustmentSec = computeBoundedLiveDelayAdjustmentSec({
      isFresh: tripUpdatesFresh,
      upstreamMedianDelaySec,
      medianDelaySec
    });

    let status: GtfsRtTelemetryStatus;
    if (positionsFresh && activeVehicleCount === 0) {
      status = "no_vehicles";
    } else if (!positionsFresh && routeDelaySamples.length === 0) {
      status = "no_vehicles";
    } else {
      status = "live";
    }

    rows.push({
      routeId: target.routeId,
      directionId: target.directionId,
      originStopId: target.originStopId,
      status,
      feedTimestamp,
      polledAt: params.now,
      activeVehicleCount,
      upstreamVehicleCount,
      nearestUpstreamStopId,
      nearestUpstreamStopName,
      nearestUpstreamStopsAway,
      medianDelaySec,
      upstreamMedianDelaySec,
      liveDelayAdjustmentSec,
      activeAlerts
    });
  }

  return {
    rows,
    positionsHeader: positions.header,
    tripUpdatesHeader: tripUpdates.header,
    alertsHeader: alerts.header,
    gtfsRtLive: anyCoreFeedFresh
  };
}

/**
 * Executes a single window-gated GTFS-RT monitoring tick:
 * 1. Resolves active enabled commutes for today in America/Bogota.
 * 2. Checks whether at least one non-skipped commute is inside its pre-departure
 *    window (`[recommendedLeaveSec - 45 min, recommendedLeaveSec + 15 min]`).
 * 3. Outside active windows: emits zero HTTP requests and records a clean idle heartbeat.
 * 4. Inside active windows: fetches `positions.pb`, `tripupdates.pb`, and `alerts.pb`
 *    concurrently in RAM, filters strictly for active legs, computes bounded medians/alerts,
 *    upserts compact rows into `public.gtfsrt_leg_telemetry`, and updates the heartbeat.
 */
export async function runGtfsRtMonitorTick(
  deps: GtfsRtMonitorDependencies,
  now: Date = new Date()
): Promise<GtfsRtMonitorTickSummary> {
  const startedAt = Date.now();
  const workerName = deps.workerName ?? GTFSRT_MONITOR_WORKER_NAME;
  const fetchFn = deps.fetchFn ?? fetch;
  const fetchTimeoutMs = Math.max(
    100,
    Math.trunc(deps.fetchTimeoutMs ?? DEFAULT_GTFSRT_FETCH_TIMEOUT_MS)
  );
  const feedUrls: GtfsRtFeedUrls = {
    positionsUrl: deps.feedUrls?.positionsUrl ?? DEFAULT_GTFSRT_POSITIONS_URL,
    tripUpdatesUrl: deps.feedUrls?.tripUpdatesUrl ?? DEFAULT_GTFSRT_TRIPUPDATES_URL,
    alertsUrl: deps.feedUrls?.alertsUrl ?? DEFAULT_GTFSRT_ALERTS_URL
  };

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

  const nextDateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(serviceDate);
  const nextServiceDate = nextDateMatch
    ? (() => {
        const d = new Date(
          Date.UTC(Number(nextDateMatch[1]), Number(nextDateMatch[2]) - 1, Number(nextDateMatch[3]))
        );
        d.setUTCDate(d.getUTCDate() + 1);
        return `${String(d.getUTCFullYear()).padStart(4, "0")}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
      })()
    : serviceDate;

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
  const profileMap = buildProfileSnapshotMap(ctx.legProfiles);
  const calibrationMap = buildCalibrationSnapshotMap(ctx.calibrationStates);

  let activeWindowCommutesCount = 0;
  const activeTransitLegs: Array<{
    routeId: string;
    originStopId: string;
    destStopId: string;
  }> = [];

  for (const entry of ctx.commutes) {
    const { commute } = entry;
    if (skippedCommuteIds.has(commute.id)) {
      continue;
    }
    const userOverrides = overridesByUserId.get(commute.user_id) ?? [];
    const userServiceDay = serviceDayByUserId.get(commute.user_id) ?? defaultServiceDay;

    if (!isCommuteActiveOnDay(commute.active_days_mask, userServiceDay.dayOfWeek)) {
      continue;
    }

    const mapped = mapCommuteLegsToSchedulerInput(entry, ctx.routesById);
    if (!mapped.ok) {
      continue;
    }

    let baselineLeaveAt: Date;

    if (commute.schedule_mode === "forward" && commute.target_departure_sec !== null) {
      const baselineForward = computeForwardEta(
        {
          departureSec: commute.target_departure_sec,
          serviceDate,
          holidayOverrides: userOverrides,
          legs: mapped.legs,
          safetyMarginMin: commute.safety_margin_min,
          zSkew: Number(commute.z_skew)
        },
        profileMap,
        calibrationMap
      );

      if (
        baselineForward.mode === "inactive_service" ||
        baselineForward.expectedArrivalSec === null
      ) {
        continue;
      }

      baselineLeaveAt = bogotaServiceDateSecToUtcDate(
        serviceDate,
        commute.target_departure_sec,
        0
      );
    } else {
      const baseline = computeBackwardSchedule(
        {
          targetArrivalSec: commute.target_arrival_sec,
          serviceDate,
          holidayOverrides: userOverrides,
          legs: mapped.legs,
          safetyMarginMin: commute.safety_margin_min,
          zSkew: Number(commute.z_skew)
        },
        profileMap,
        calibrationMap
      );

      if (baseline.mode === "inactive_service" || baseline.recommendedLeaveSec === null) {
        continue;
      }

      baselineLeaveAt = bogotaServiceDateSecToUtcDate(
        serviceDate,
        baseline.recommendedLeaveSec,
        baseline.previousDayOffset
      );
    }

    if (!isInsidePreDepartureWindow(now, baselineLeaveAt)) {
      continue;
    }

    activeWindowCommutesCount += 1;
    for (const leg of entry.legs) {
      if (
        leg.leg_type === "transit" &&
        leg.route_id !== null &&
        leg.origin_stop_id !== null &&
        leg.dest_stop_id !== null
      ) {
        activeTransitLegs.push({
          routeId: leg.route_id,
          originStopId: leg.origin_stop_id,
          destStopId: leg.dest_stop_id
        });
      }
    }
  }

  if (activeTransitLegs.length === 0) {
    const durationMs = Date.now() - startedAt;
    await upsertWorkerHeartbeat(deps.sql, {
      workerName,
      gtfsRtLive: false,
      metaJson: {
        mode: "idle",
        service_date: serviceDate,
        active_window_commutes: activeWindowCommutesCount,
        active_targets: 0,
        http_fetches: 0,
        duration_ms: durationMs
      }
    });

    return {
      mode: "idle",
      serviceDate,
      activeWindowCommutesCount,
      activeTargetsCount: 0,
      httpFetchesCount: 0,
      upsertedCount: 0,
      liveCount: 0,
      noVehiclesCount: 0,
      staleCount: 0,
      unavailableCount: 0,
      gtfsRtLive: false,
      positionsStalenessSec: null,
      tripUpdatesStalenessSec: null,
      alertsStalenessSec: null,
      durationMs
    };
  }

  const routeIds = Array.from(new Set(activeTransitLegs.map((l) => l.routeId)));
  const patterns = await listTrackedRoutePatternsByRouteIds(deps.sql, routeIds);
  const patternsByRouteId = new Map<string, TrackedRoutePatternRow[]>();
  for (const pattern of patterns) {
    const list = patternsByRouteId.get(pattern.route_id) ?? [];
    list.push(pattern);
    patternsByRouteId.set(pattern.route_id, list);
  }

  const targetsMap = new Map<string, GtfsRtMonitorTarget>();
  const stopIdsToLookup = new Set<string>();

  for (const leg of activeTransitLegs) {
    const routePatterns = patternsByRouteId.get(leg.routeId) ?? [];
    const resolved = resolveCanonicalPatternForLeg(
      routePatterns,
      leg.originStopId,
      leg.destStopId
    );
    const key = buildGtfsRtTelemetryKey({
      routeId: leg.routeId,
      directionId: resolved.directionId,
      originStopId: leg.originStopId
    });

    const existing = targetsMap.get(key);
    if (existing) {
      existing.destStopIds.add(leg.destStopId);
    } else {
      targetsMap.set(key, {
        routeId: leg.routeId,
        directionId: resolved.directionId,
        originStopId: leg.originStopId,
        destStopIds: new Set([leg.destStopId]),
        stopIds: resolved.stopIds,
        originStopIndex: resolved.originStopIndex
      });
    }

    stopIdsToLookup.add(leg.originStopId);
    stopIdsToLookup.add(leg.destStopId);
    for (const sid of resolved.stopIds) {
      stopIdsToLookup.add(sid);
    }
  }

  const targets = Array.from(targetsMap.values());
  const stopNamesById = await listTrackedStopNamesByIds(
    deps.sql,
    Array.from(stopIdsToLookup)
  );

  // Fetch all 3 .pb feeds concurrently with bounded timeouts; raw bytes stay strictly in RAM.
  const [positionsRaw, tripUpdatesRaw, alertsRaw] = await Promise.all([
    fetchPbWithTimeout(fetchFn, feedUrls.positionsUrl, fetchTimeoutMs),
    fetchPbWithTimeout(fetchFn, feedUrls.tripUpdatesUrl, fetchTimeoutMs),
    fetchPbWithTimeout(fetchFn, feedUrls.alertsUrl, fetchTimeoutMs)
  ]);

  const evaluated = evaluateGtfsRtTargetsFromPayloads({
    targets,
    stopNamesById,
    positionsRaw,
    tripUpdatesRaw,
    alertsRaw,
    now
  });

  const upserted = await upsertGtfsRtLegTelemetry(deps.sql, evaluated.rows);

  let liveCount = 0;
  let noVehiclesCount = 0;
  let staleCount = 0;
  let unavailableCount = 0;
  for (const row of evaluated.rows) {
    if (row.status === "live") {
      liveCount += 1;
    } else if (row.status === "no_vehicles") {
      noVehiclesCount += 1;
    } else if (row.status === "stale") {
      staleCount += 1;
    } else {
      unavailableCount += 1;
    }
  }

  const durationMs = Date.now() - startedAt;

  await upsertWorkerHeartbeat(deps.sql, {
    workerName,
    gtfsRtLive: evaluated.gtfsRtLive,
    metaJson: {
      mode: "polling",
      service_date: serviceDate,
      active_window_commutes: activeWindowCommutesCount,
      active_targets: targets.length,
      http_fetches: 3,
      live_targets: liveCount,
      no_vehicles_targets: noVehiclesCount,
      stale_targets: staleCount,
      unavailable_targets: unavailableCount,
      positions_staleness_sec: evaluated.positionsHeader.stalenessSec,
      tripupdates_staleness_sec: evaluated.tripUpdatesHeader.stalenessSec,
      alerts_staleness_sec: evaluated.alertsHeader.stalenessSec,
      positions_error: evaluated.positionsHeader.error,
      tripupdates_error: evaluated.tripUpdatesHeader.error,
      alerts_error: evaluated.alertsHeader.error,
      duration_ms: durationMs
    }
  });

  const summary: GtfsRtMonitorTickSummary = {
    mode: "polling",
    serviceDate,
    activeWindowCommutesCount,
    activeTargetsCount: targets.length,
    httpFetchesCount: 3,
    upsertedCount: upserted.length,
    liveCount,
    noVehiclesCount,
    staleCount,
    unavailableCount,
    gtfsRtLive: evaluated.gtfsRtLive,
    positionsStalenessSec: evaluated.positionsHeader.stalenessSec,
    tripUpdatesStalenessSec: evaluated.tripUpdatesHeader.stalenessSec,
    alertsStalenessSec: evaluated.alertsHeader.stalenessSec,
    durationMs
  };

  deps.logger?.info("gtfsrt-monitor", "Completed GTFS-RT live monitor tick", {
    serviceDate: summary.serviceDate,
    activeWindowCommutesCount: summary.activeWindowCommutesCount,
    activeTargetsCount: summary.activeTargetsCount,
    liveCount: summary.liveCount,
    noVehiclesCount: summary.noVehiclesCount,
    staleCount: summary.staleCount,
    unavailableCount: summary.unavailableCount,
    gtfsRtLive: summary.gtfsRtLive,
    durationMs: summary.durationMs
  });

  return summary;
}
