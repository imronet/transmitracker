import { createHash } from "node:crypto";
import GtfsRealtimeBindings from "gtfs-realtime-bindings";
import { computeMedian } from "@transmitracker/core";
import {
  DEFAULT_MANIFEST_TIMEOUT_MS,
  DEFAULT_MANIFEST_URL,
  downloadGtfsZip
} from "../gtfs/downloader.js";
import {
  findExistingDefaultGtfsZipPath,
  getDefaultGtfsDownloadPath,
  loadStaticGtfsIndex,
  resolveRouteFilters,
  type StaticGtfsIndex
} from "./catalog-index.js";

const { transit_realtime } = GtfsRealtimeBindings;

export const GTFS_RT_FEED_KINDS = ["positions", "tripupdates", "alerts"] as const;
export type GtfsRtFeedKind = (typeof GTFS_RT_FEED_KINDS)[number];

export type FeedChurnVerdict =
  | "LIVE_UPDATING"
  | "STATIC_OR_FROZEN"
  | "EMPTY"
  | "FETCH_ERROR";

export const BOGOTA_LAT_MIN = 4.4;
export const BOGOTA_LAT_MAX = 4.9;
export const BOGOTA_LON_MIN = -74.3;
export const BOGOTA_LON_MAX = -73.9;

export const DEFAULT_FEED_TIMEOUT_MS = 20_000;
export const MAX_UNMATCHED_SAMPLES = 10;
export const MAX_ALERT_HEADER_SAMPLES = 5;
export const MAX_ALERT_TEXT_LEN = 120;

export interface ManifestRtFeedMetadata {
  kind: GtfsRtFeedKind;
  fileName: string;
  url: string;
  discoveredInManifest: boolean;
  manifestLastModified: string | null;
  manifestSizeBytes: number | null;
  available: boolean | null;
}

export interface GtfsRtHttpMetadata {
  url: string;
  status: number | null;
  contentLength: number | null;
  bytesReceived: number;
  lastModified: string | null;
  etag: string | null;
  cacheControl: string | null;
  latencyMs: number;
  sha256: string | null;
  error: string | null;
}

export interface GtfsRtHeaderSummary {
  gtfsRealtimeVersion: string | null;
  incrementality: string | null;
  timestampEpochSec: number | null;
  timestampBogota: string | null;
  stalenessSec: number | null;
}

export interface PositionVehicleSnapshot {
  vehicleKey: string;
  vehicleId: string | null;
  vehicleLabel: string | null;
  routeId: string | null;
  tripId: string | null;
  stopId: string | null;
  latitude: number | null;
  longitude: number | null;
  bearing: number | null;
  speed: number | null;
  timestampEpochSec: number | null;
  timestampBogota: string | null;
  currentStatus: string | null;
}

export interface PositionsMetrics {
  totalVehicles: number;
  uniqueVehicleIds: number;
  uniqueRouteIds: number;
  uniqueTripIds: number;
  validBogotaCoordCount: number;
  validBogotaCoordPct: number;
  withRouteIdPct: number;
  withTripIdPct: number;
  withStopIdPct: number;
  withTimestampPct: number;
  vehicleTimestampMinEpochSec: number | null;
  vehicleTimestampMaxEpochSec: number | null;
  vehicleMinStalenessSec: number | null;
  vehicleMaxStalenessSec: number | null;
}

export interface TripStopTimeSnapshot {
  stopSequence: number | null;
  stopId: string | null;
  stopName: string | null;
  arrivalDelaySec: number | null;
  departureDelaySec: number | null;
  arrivalTimeEpochSec: number | null;
  departureTimeEpochSec: number | null;
  arrivalTimeBogota: string | null;
  departureTimeBogota: string | null;
}

export interface TripUpdateSnapshot {
  tripKey: string;
  tripId: string | null;
  routeId: string | null;
  vehicleId: string | null;
  timestampEpochSec: number | null;
  stopTimeUpdates: TripStopTimeSnapshot[];
  signature: string;
}

export interface TripUpdatesMetrics {
  totalTripUpdates: number;
  uniqueRouteIds: number;
  uniqueTripIds: number;
  totalStopTimeUpdates: number;
  withDelayPct: number;
  withAbsoluteTimePct: number;
  delaySampleCount: number;
  delayMinSec: number | null;
  delayMedianSec: number | null;
  delayMaxSec: number | null;
}

export interface AlertSnapshot {
  entityId: string;
  cause: string;
  effect: string;
  activePeriodsCount: number;
  headerText: string | null;
  routeIds: string[];
  stopIds: string[];
}

export interface AlertsMetrics {
  totalAlerts: number;
  totalActivePeriods: number;
  causes: Record<string, number>;
  effects: Record<string, number>;
  informedRouteCount: number;
  informedStopCount: number;
  sampleHeaderTexts: string[];
}

export interface GtfsRtFeedSample {
  sampleIndex: number;
  sampledAtIso: string;
  sampledAtBogota: string;
  sampledAtEpochSec: number;
  kind: GtfsRtFeedKind;
  http: GtfsRtHttpMetadata;
  header: GtfsRtHeaderSummary | null;
  entityCount: number;
  decodeError: string | null;
  positionsMetrics?: PositionsMetrics | undefined;
  tripUpdatesMetrics?: TripUpdatesMetrics | undefined;
  alertsMetrics?: AlertsMetrics | undefined;
  observedRouteIds: string[];
  observedTripIds: string[];
  observedStopIds: string[];
  // Internal snapshots retained for churn/filter computation and omitted from JSON report
  _vehicleSnapshots?: Map<string, PositionVehicleSnapshot> | undefined;
  _tripSnapshots?: Map<string, TripUpdateSnapshot> | undefined;
  _alertSnapshots?: AlertSnapshot[] | undefined;
}

export interface ChurnTransition {
  fromSample: number;
  toSample: number;
  bytesChanged: boolean;
  etagChanged: boolean;
  lastModifiedChanged: boolean;
  headerTimestampDeltaSec: number | null;
  vehiclesAdded?: number | undefined;
  vehiclesRemoved?: number | undefined;
  vehiclesMovedOrUpdated?: number | undefined;
  tripsAdded?: number | undefined;
  tripsRemoved?: number | undefined;
  tripsPredictionsChanged?: number | undefined;
}

export interface FeedChurnSummary {
  kind: GtfsRtFeedKind;
  samplesCollected: number;
  successfulSamples: number;
  bytesChangedCount: number;
  etagChangedCount: number;
  lastModifiedChangedCount: number;
  headerTimestampAdvancedCount: number;
  headerTimestampDeltasSec: number[];
  transitions: ChurnTransition[];
  verdict: FeedChurnVerdict;
}

export interface StaticCrossRefCategory {
  totalObserved: number;
  matchedCount: number;
  matchPct: number;
  unmatchedSamples: string[];
}

export interface StaticCrossReferenceSummary {
  gtfsZipPath: string;
  catalogStats: {
    routesIndexed: number;
    stopsIndexed: number;
    tripsIndexed: number;
  };
  routes: StaticCrossRefCategory;
  trips: StaticCrossRefCategory;
  stops: StaticCrossRefCategory;
}

export interface RouteFilterMatchReport {
  requestedToken: string;
  resolvedStaticRoutes: Array<{
    routeId: string;
    shortName: string;
    longName: string;
  }>;
  liveVehicles: PositionVehicleSnapshot[];
  liveTripUpdates: Array<{
    tripId: string | null;
    routeId: string | null;
    vehicleId: string | null;
    stopTimeUpdatesCount: number;
    sampleStopTimeUpdates: TripStopTimeSnapshot[];
  }>;
  liveAlerts: AlertSnapshot[];
}

export interface GtfsRtAuditReport {
  generatedAtIso: string;
  generatedAtBogota: string;
  manifestUrl: string;
  manifestFetchError: string | null;
  sampleCount: number;
  intervalSec: number;
  feeds: Record<GtfsRtFeedKind, ManifestRtFeedMetadata>;
  samplesByFeed: Record<GtfsRtFeedKind, GtfsRtFeedSample[]>;
  churnByFeed: Record<GtfsRtFeedKind, FeedChurnSummary>;
  staticCrossReference: StaticCrossReferenceSummary | null;
  staticCatalogNote: string | null;
  routeFilters: RouteFilterMatchReport[];
}

export interface RunGtfsRtAuditOptions {
  manifestUrl?: string | undefined;
  samples?: number | undefined;
  intervalSec?: number | undefined;
  gtfsZipPath?: string | undefined;
  downloadGtfs?: boolean | undefined;
  routes?: readonly string[] | undefined;
  manifestTimeoutMs?: number | undefined;
  feedTimeoutMs?: number | undefined;
  fetchFn?: typeof fetch | undefined;
  sleepFn?: ((ms: number) => Promise<void>) | undefined;
  now?: (() => Date) | undefined;
  onProgress?: ((message: string) => void) | undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function pct(part: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  return round2((part / total) * 100);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatEpochSecInBogota(epochSec: number): string {
  // America/Bogota is fixed UTC-5 year-round (no daylight saving time).
  const bogota = new Date((epochSec - 5 * 3600) * 1000);
  const yyyy = String(bogota.getUTCFullYear()).padStart(4, "0");
  const mm = pad2(bogota.getUTCMonth() + 1);
  const dd = pad2(bogota.getUTCDate());
  const hh = pad2(bogota.getUTCHours());
  const mi = pad2(bogota.getUTCMinutes());
  const ss = pad2(bogota.getUTCSeconds());
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss} COT`;
}

export function formatDateInBogota(date: Date): string {
  return formatEpochSecInBogota(Math.floor(date.getTime() / 1000));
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

function parsePositiveInteger(value: unknown): number | null {
  const n = toFiniteNumber(value);
  if (n !== null && Number.isInteger(n) && n > 0) {
    return n;
  }
  return null;
}

function resolveUrl(raw: string, baseUrl: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed, baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function classifyFeedKind(nameOrUrl: string): GtfsRtFeedKind | null {
  const lower = nameOrUrl.toLowerCase();
  if (/positions\.pb(\?|$)/.test(lower) || /vehicle[_-]?positions?\.pb(\?|$)/.test(lower)) {
    return "positions";
  }
  if (/trip[_-]?updates?\.pb(\?|$)/.test(lower)) {
    return "tripupdates";
  }
  if (/alerts?\.pb(\?|$)/.test(lower)) {
    return "alerts";
  }
  return null;
}

function extractLastModified(record: Record<string, unknown>): string | null {
  const keys = ["last_modified", "updated_at", "published_at", "generated_at", "date"];
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

function extractSizeBytes(record: Record<string, unknown>): number | null {
  const keys = ["size_bytes", "sizeBytes", "size", "file_size", "content_length", "bytes"];
  for (const key of keys) {
    const parsed = parsePositiveInteger(record[key]);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

/**
 * Extracts `positions.pb`, `tripupdates.pb`, and `alerts.pb` entries from
 * TransMilenio's `manifest.json`, with safe fallback URLs relative to the
 * manifest URL for any feed not explicitly listed.
 */
export function extractGtfsRtFeedsFromManifest(
  manifest: unknown,
  manifestUrl: string
): Record<GtfsRtFeedKind, ManifestRtFeedMetadata> {
  const defaultFileNames: Record<GtfsRtFeedKind, string> = {
    positions: "positions.pb",
    tripupdates: "tripupdates.pb",
    alerts: "alerts.pb"
  };

  const result: Record<GtfsRtFeedKind, ManifestRtFeedMetadata> = {
    positions: {
      kind: "positions",
      fileName: defaultFileNames.positions,
      url: new URL(defaultFileNames.positions, manifestUrl).toString(),
      discoveredInManifest: false,
      manifestLastModified: null,
      manifestSizeBytes: null,
      available: null
    },
    tripupdates: {
      kind: "tripupdates",
      fileName: defaultFileNames.tripupdates,
      url: new URL(defaultFileNames.tripupdates, manifestUrl).toString(),
      discoveredInManifest: false,
      manifestLastModified: null,
      manifestSizeBytes: null,
      available: null
    },
    alerts: {
      kind: "alerts",
      fileName: defaultFileNames.alerts,
      url: new URL(defaultFileNames.alerts, manifestUrl).toString(),
      discoveredInManifest: false,
      manifestLastModified: null,
      manifestSizeBytes: null,
      available: null
    }
  };

  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    return result;
  }

  const root = manifest as Record<string, unknown>;
  const rootLastMod = extractLastModified(root);

  if (Array.isArray(root.files)) {
    for (const item of root.files) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        continue;
      }
      const entry = item as Record<string, unknown>;
      const fileNameRaw =
        typeof entry.file_name === "string"
          ? entry.file_name
          : typeof entry.filename === "string"
            ? entry.filename
            : typeof entry.name === "string"
              ? entry.name
              : "";
      const urlRaw =
        typeof entry.url === "string"
          ? entry.url
          : typeof entry.download_url === "string"
            ? entry.download_url
            : typeof entry.href === "string"
              ? entry.href
              : fileNameRaw;

      const kind = classifyFeedKind(fileNameRaw) ?? classifyFeedKind(urlRaw);
      if (!kind) {
        continue;
      }

      const resolved = resolveUrl(urlRaw, manifestUrl);
      if (!resolved) {
        continue;
      }

      result[kind] = {
        kind,
        fileName: fileNameRaw || defaultFileNames[kind],
        url: resolved,
        discoveredInManifest: true,
        manifestLastModified: extractLastModified(entry) ?? rootLastMod,
        manifestSizeBytes: extractSizeBytes(entry),
        available: typeof entry.available === "boolean" ? entry.available : null
      };
    }
  }

  return result;
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${String(timeoutMs)}ms: ${url}`));
  }, timeoutMs);

  try {
    return await fetchFn(url, {
      method: "GET",
      signal: controller.signal,
      headers: {
        "User-Agent": "TransMiTracker-GtfsRtAudit/0.1"
      }
    });
  } finally {
    clearTimeout(timer);
  }
}

export function isValidBogotaCoordinate(lat: number | null, lon: number | null): boolean {
  if (lat === null || lon === null) {
    return false;
  }
  return (
    lat >= BOGOTA_LAT_MIN &&
    lat <= BOGOTA_LAT_MAX &&
    lon >= BOGOTA_LON_MIN &&
    lon <= BOGOTA_LON_MAX
  );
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

function extractTranslatedText(
  translated:
    | { translation?: Array<{ text?: string | null; language?: string | null }> | null }
    | null
    | undefined
): string | null {
  const list = translated?.translation;
  if (!Array.isArray(list) || list.length === 0) {
    return null;
  }
  const preferred =
    list.find((t) => (t.language ?? "").toLowerCase().startsWith("es")) ??
    list.find((t) => (t.language ?? "").toLowerCase().startsWith("en")) ??
    list[0];
  const raw = preferred?.text?.replace(/\s+/g, " ").trim() ?? "";
  if (!raw) {
    return null;
  }
  if (raw.length <= MAX_ALERT_TEXT_LEN) {
    return raw;
  }
  return `${raw.slice(0, MAX_ALERT_TEXT_LEN - 3)}...`;
}

/**
 * Decodes a raw GTFS-RT `.pb` payload and computes per-feed quality metrics
 * plus compact entity snapshots for churn analysis and route filtering.
 */
export function decodeGtfsRtPayload(params: {
  kind: GtfsRtFeedKind;
  bytes: Uint8Array;
  sampleIndex: number;
  sampledAt: Date;
  http: GtfsRtHttpMetadata;
  catalog: StaticGtfsIndex | null;
}): GtfsRtFeedSample {
  const { kind, bytes, sampleIndex, sampledAt, http, catalog } = params;
  const sampledAtEpochSec = Math.floor(sampledAt.getTime() / 1000);
  const sampledAtIso = sampledAt.toISOString();
  const sampledAtBogota = formatEpochSecInBogota(sampledAtEpochSec);

  let feed: GtfsRealtimeBindings.transit_realtime.FeedMessage;
  try {
    feed = transit_realtime.FeedMessage.decode(bytes);
  } catch (err: unknown) {
    return {
      sampleIndex,
      sampledAtIso,
      sampledAtBogota,
      sampledAtEpochSec,
      kind,
      http,
      header: null,
      entityCount: 0,
      decodeError: err instanceof Error ? err.message : String(err),
      observedRouteIds: [],
      observedTripIds: [],
      observedStopIds: []
    };
  }

  const headerTsRaw = toFiniteNumber(feed.header?.timestamp);
  const headerTs = headerTsRaw !== null && headerTsRaw > 0 ? Math.trunc(headerTsRaw) : null;
  const incrementality = enumName(
    transit_realtime.FeedHeader.Incrementality as unknown as Record<string, number | string>,
    feed.header?.incrementality,
    "UNKNOWN"
  );

  const header: GtfsRtHeaderSummary = {
    gtfsRealtimeVersion: feed.header?.gtfsRealtimeVersion ?? null,
    incrementality,
    timestampEpochSec: headerTs,
    timestampBogota: headerTs !== null ? formatEpochSecInBogota(headerTs) : null,
    stalenessSec: headerTs !== null ? sampledAtEpochSec - headerTs : null
  };

  const entities = feed.entity ?? [];
  const observedRouteIds = new Set<string>();
  const observedTripIds = new Set<string>();
  const observedStopIds = new Set<string>();

  if (kind === "positions") {
    let totalVehicles = 0;
    const uniqueVehicleIds = new Set<string>();
    const uniqueRouteIds = new Set<string>();
    const uniqueTripIds = new Set<string>();
    let validBogotaCoordCount = 0;
    let withRouteIdCount = 0;
    let withTripIdCount = 0;
    let withStopIdCount = 0;
    let withTimestampCount = 0;
    let minVehicleTs: number | null = null;
    let maxVehicleTs: number | null = null;

    const vehicleSnapshots = new Map<string, PositionVehicleSnapshot>();

    for (let idx = 0; idx < entities.length; idx += 1) {
      const entity = entities[idx];
      const v = entity?.vehicle;
      if (!v) {
        continue;
      }
      totalVehicles += 1;

      const vehicleId = v.vehicle?.id?.trim() || null;
      const vehicleLabel = v.vehicle?.label?.trim() || null;
      const routeId = v.trip?.routeId?.trim() || null;
      const tripId = v.trip?.tripId?.trim() || null;
      const stopId = v.stopId?.trim() || null;
      const lat = toFiniteNumber(v.position?.latitude);
      const lon = toFiniteNumber(v.position?.longitude);
      const bearing = toFiniteNumber(v.position?.bearing);
      const speed = toFiniteNumber(v.position?.speed);
      const vTsRaw = toFiniteNumber(v.timestamp);
      const vTs = vTsRaw !== null && vTsRaw > 0 ? Math.trunc(vTsRaw) : null;

      if (vehicleId) {
        uniqueVehicleIds.add(vehicleId);
      }
      if (routeId) {
        withRouteIdCount += 1;
        uniqueRouteIds.add(routeId);
        observedRouteIds.add(routeId);
      }
      if (tripId) {
        withTripIdCount += 1;
        uniqueTripIds.add(tripId);
        observedTripIds.add(tripId);
      }
      if (stopId) {
        withStopIdCount += 1;
        observedStopIds.add(stopId);
      }
      if (isValidBogotaCoordinate(lat, lon)) {
        validBogotaCoordCount += 1;
      }
      if (vTs !== null) {
        withTimestampCount += 1;
        if (minVehicleTs === null || vTs < minVehicleTs) {
          minVehicleTs = vTs;
        }
        if (maxVehicleTs === null || vTs > maxVehicleTs) {
          maxVehicleTs = vTs;
        }
      }

      const vehicleKey = vehicleId ?? entity?.id ?? `idx-${String(idx)}`;
      vehicleSnapshots.set(vehicleKey, {
        vehicleKey,
        vehicleId,
        vehicleLabel,
        routeId,
        tripId,
        stopId,
        latitude: lat !== null ? round2(lat * 1000) / 1000 : null,
        longitude: lon !== null ? round2(lon * 1000) / 1000 : null,
        bearing,
        speed,
        timestampEpochSec: vTs,
        timestampBogota: vTs !== null ? formatEpochSecInBogota(vTs) : null,
        currentStatus: enumName(
          transit_realtime.VehiclePosition.VehicleStopStatus as unknown as Record<
            string,
            number | string
          >,
          v.currentStatus,
          "UNKNOWN"
        )
      });
    }

    const positionsMetrics: PositionsMetrics = {
      totalVehicles,
      uniqueVehicleIds: uniqueVehicleIds.size,
      uniqueRouteIds: uniqueRouteIds.size,
      uniqueTripIds: uniqueTripIds.size,
      validBogotaCoordCount,
      validBogotaCoordPct: pct(validBogotaCoordCount, totalVehicles),
      withRouteIdPct: pct(withRouteIdCount, totalVehicles),
      withTripIdPct: pct(withTripIdCount, totalVehicles),
      withStopIdPct: pct(withStopIdCount, totalVehicles),
      withTimestampPct: pct(withTimestampCount, totalVehicles),
      vehicleTimestampMinEpochSec: minVehicleTs,
      vehicleTimestampMaxEpochSec: maxVehicleTs,
      vehicleMinStalenessSec: maxVehicleTs !== null ? sampledAtEpochSec - maxVehicleTs : null,
      vehicleMaxStalenessSec: minVehicleTs !== null ? sampledAtEpochSec - minVehicleTs : null
    };

    return {
      sampleIndex,
      sampledAtIso,
      sampledAtBogota,
      sampledAtEpochSec,
      kind,
      http,
      header,
      entityCount: entities.length,
      decodeError: null,
      positionsMetrics,
      observedRouteIds: Array.from(observedRouteIds),
      observedTripIds: Array.from(observedTripIds),
      observedStopIds: Array.from(observedStopIds),
      _vehicleSnapshots: vehicleSnapshots
    };
  }

  if (kind === "tripupdates") {
    let totalTripUpdates = 0;
    const uniqueRouteIds = new Set<string>();
    const uniqueTripIds = new Set<string>();
    let totalStopTimeUpdates = 0;
    let withDelayCount = 0;
    let withAbsoluteTimeCount = 0;
    const delaySamples: number[] = [];
    const tripSnapshots = new Map<string, TripUpdateSnapshot>();

    for (let idx = 0; idx < entities.length; idx += 1) {
      const entity = entities[idx];
      const tu = entity?.tripUpdate;
      if (!tu) {
        continue;
      }
      totalTripUpdates += 1;

      const tripId = tu.trip?.tripId?.trim() || null;
      const routeId = tu.trip?.routeId?.trim() || null;
      const vehicleId = tu.vehicle?.id?.trim() || null;
      const tuTsRaw = toFiniteNumber(tu.timestamp);
      const tuTs = tuTsRaw !== null && tuTsRaw > 0 ? Math.trunc(tuTsRaw) : null;

      if (routeId) {
        uniqueRouteIds.add(routeId);
        observedRouteIds.add(routeId);
      }
      if (tripId) {
        uniqueTripIds.add(tripId);
        observedTripIds.add(tripId);
      }

      const stus = tu.stopTimeUpdate ?? [];
      const stuSnapshots: TripStopTimeSnapshot[] = [];
      const sigParts: string[] = [];

      for (const stu of stus) {
        totalStopTimeUpdates += 1;
        const stopId = stu.stopId?.trim() || null;
        if (stopId) {
          observedStopIds.add(stopId);
        }

        const arrDelay = toFiniteNumber(stu.arrival?.delay);
        const depDelay = toFiniteNumber(stu.departure?.delay);
        const arrTimeRaw = toFiniteNumber(stu.arrival?.time);
        const depTimeRaw = toFiniteNumber(stu.departure?.time);
        const arrTime = arrTimeRaw !== null && arrTimeRaw > 0 ? Math.trunc(arrTimeRaw) : null;
        const depTime = depTimeRaw !== null && depTimeRaw > 0 ? Math.trunc(depTimeRaw) : null;

        if (arrDelay !== null || depDelay !== null) {
          withDelayCount += 1;
          if (arrDelay !== null) {
            delaySamples.push(arrDelay);
          }
          if (depDelay !== null) {
            delaySamples.push(depDelay);
          }
        }
        if (arrTime !== null || depTime !== null) {
          withAbsoluteTimeCount += 1;
        }

        const stopSeq = toFiniteNumber(stu.stopSequence);
        sigParts.push(
          `${stopId ?? ""}:${String(stopSeq ?? "")}:${String(arrDelay ?? "")}:${String(depDelay ?? "")}:${String(arrTime ?? "")}:${String(depTime ?? "")}`
        );

        stuSnapshots.push({
          stopSequence: stopSeq,
          stopId,
          stopName: stopId ? (catalog?.stops.get(stopId)?.stopName ?? null) : null,
          arrivalDelaySec: arrDelay,
          departureDelaySec: depDelay,
          arrivalTimeEpochSec: arrTime,
          departureTimeEpochSec: depTime,
          arrivalTimeBogota: arrTime !== null ? formatEpochSecInBogota(arrTime) : null,
          departureTimeBogota: depTime !== null ? formatEpochSecInBogota(depTime) : null
        });
      }

      const tripKey = tripId ?? entity?.id ?? `idx-${String(idx)}`;
      tripSnapshots.set(tripKey, {
        tripKey,
        tripId,
        routeId,
        vehicleId,
        timestampEpochSec: tuTs,
        stopTimeUpdates: stuSnapshots,
        signature: sigParts.join("|")
      });
    }

    delaySamples.sort((a, b) => a - b);
    const tripUpdatesMetrics: TripUpdatesMetrics = {
      totalTripUpdates,
      uniqueRouteIds: uniqueRouteIds.size,
      uniqueTripIds: uniqueTripIds.size,
      totalStopTimeUpdates,
      withDelayPct: pct(withDelayCount, totalStopTimeUpdates),
      withAbsoluteTimePct: pct(withAbsoluteTimeCount, totalStopTimeUpdates),
      delaySampleCount: delaySamples.length,
      delayMinSec: delaySamples.length > 0 ? delaySamples[0]! : null,
      delayMedianSec: delaySamples.length > 0 ? round2(computeMedian(delaySamples)) : null,
      delayMaxSec: delaySamples.length > 0 ? delaySamples[delaySamples.length - 1]! : null
    };

    return {
      sampleIndex,
      sampledAtIso,
      sampledAtBogota,
      sampledAtEpochSec,
      kind,
      http,
      header,
      entityCount: entities.length,
      decodeError: null,
      tripUpdatesMetrics,
      observedRouteIds: Array.from(observedRouteIds),
      observedTripIds: Array.from(observedTripIds),
      observedStopIds: Array.from(observedStopIds),
      _tripSnapshots: tripSnapshots
    };
  }

  // alerts
  let totalAlerts = 0;
  let totalActivePeriods = 0;
  const causes: Record<string, number> = {};
  const effects: Record<string, number> = {};
  let informedRouteCount = 0;
  let informedStopCount = 0;
  const sampleHeaderTexts: string[] = [];
  const alertSnapshots: AlertSnapshot[] = [];

  for (let idx = 0; idx < entities.length; idx += 1) {
    const entity = entities[idx];
    const alert = entity?.alert;
    if (!alert) {
      continue;
    }
    totalAlerts += 1;

    const activePeriodsCount = alert.activePeriod?.length ?? 0;
    totalActivePeriods += activePeriodsCount;

    const cause = enumName(
      transit_realtime.Alert.Cause as unknown as Record<string, number | string>,
      alert.cause,
      "UNKNOWN_CAUSE"
    );
    const effect = enumName(
      transit_realtime.Alert.Effect as unknown as Record<string, number | string>,
      alert.effect,
      "UNKNOWN_EFFECT"
    );
    causes[cause] = (causes[cause] ?? 0) + 1;
    effects[effect] = (effects[effect] ?? 0) + 1;

    const alertRouteIds = new Set<string>();
    const alertStopIds = new Set<string>();
    for (const ie of alert.informedEntity ?? []) {
      const rId = ie.routeId?.trim() || ie.trip?.routeId?.trim() || null;
      const tId = ie.trip?.tripId?.trim() || null;
      const sId = ie.stopId?.trim() || null;
      if (rId) {
        informedRouteCount += 1;
        alertRouteIds.add(rId);
        observedRouteIds.add(rId);
      }
      if (tId) {
        observedTripIds.add(tId);
      }
      if (sId) {
        informedStopCount += 1;
        alertStopIds.add(sId);
        observedStopIds.add(sId);
      }
    }

    const headerText = extractTranslatedText(alert.headerText);
    if (headerText && sampleHeaderTexts.length < MAX_ALERT_HEADER_SAMPLES) {
      sampleHeaderTexts.push(headerText);
    }

    alertSnapshots.push({
      entityId: entity?.id ?? `alert-${String(idx)}`,
      cause,
      effect,
      activePeriodsCount,
      headerText,
      routeIds: Array.from(alertRouteIds),
      stopIds: Array.from(alertStopIds)
    });
  }

  const alertsMetrics: AlertsMetrics = {
    totalAlerts,
    totalActivePeriods,
    causes,
    effects,
    informedRouteCount,
    informedStopCount,
    sampleHeaderTexts
  };

  return {
    sampleIndex,
    sampledAtIso,
    sampledAtBogota,
    sampledAtEpochSec,
    kind,
    http,
    header,
    entityCount: entities.length,
    decodeError: null,
    alertsMetrics,
    observedRouteIds: Array.from(observedRouteIds),
    observedTripIds: Array.from(observedTripIds),
    observedStopIds: Array.from(observedStopIds),
    _alertSnapshots: alertSnapshots
  };
}

/**
 * Computes multi-sample churn statistics and assigns a deterministic verdict
 * (`LIVE_UPDATING`, `STATIC_OR_FROZEN`, `EMPTY`, or `FETCH_ERROR`).
 */
export function computeFeedChurn(
  kind: GtfsRtFeedKind,
  samples: readonly GtfsRtFeedSample[]
): FeedChurnSummary {
  const successful = samples.filter((s) => s.http.error === null && s.decodeError === null);
  let bytesChangedCount = 0;
  let etagChangedCount = 0;
  let lastModifiedChangedCount = 0;
  let headerTimestampAdvancedCount = 0;
  const headerTimestampDeltasSec: number[] = [];
  const transitions: ChurnTransition[] = [];
  let totalEntityChanges = 0;

  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1]!;
    const curr = samples[i]!;

    const bytesChanged =
      prev.http.sha256 !== null &&
      curr.http.sha256 !== null &&
      prev.http.sha256 !== curr.http.sha256;
    if (bytesChanged) {
      bytesChangedCount += 1;
    }

    const etagChanged =
      prev.http.etag !== null && curr.http.etag !== null && prev.http.etag !== curr.http.etag;
    if (etagChanged) {
      etagChangedCount += 1;
    }

    const lastModifiedChanged =
      prev.http.lastModified !== null &&
      curr.http.lastModified !== null &&
      prev.http.lastModified !== curr.http.lastModified;
    if (lastModifiedChanged) {
      lastModifiedChangedCount += 1;
    }

    const prevTs = prev.header?.timestampEpochSec ?? null;
    const currTs = curr.header?.timestampEpochSec ?? null;
    const headerTimestampDeltaSec =
      prevTs !== null && currTs !== null ? currTs - prevTs : null;
    if (headerTimestampDeltaSec !== null) {
      headerTimestampDeltasSec.push(headerTimestampDeltaSec);
      if (headerTimestampDeltaSec > 0) {
        headerTimestampAdvancedCount += 1;
      }
    }

    const transition: ChurnTransition = {
      fromSample: prev.sampleIndex,
      toSample: curr.sampleIndex,
      bytesChanged,
      etagChanged,
      lastModifiedChanged,
      headerTimestampDeltaSec
    };

    if (kind === "positions" && prev._vehicleSnapshots && curr._vehicleSnapshots) {
      let added = 0;
      let removed = 0;
      let movedOrUpdated = 0;

      for (const [key, currVeh] of curr._vehicleSnapshots) {
        const prevVeh = prev._vehicleSnapshots.get(key);
        if (!prevVeh) {
          added += 1;
        } else if (
          prevVeh.latitude !== currVeh.latitude ||
          prevVeh.longitude !== currVeh.longitude ||
          prevVeh.timestampEpochSec !== currVeh.timestampEpochSec
        ) {
          movedOrUpdated += 1;
        }
      }
      for (const key of prev._vehicleSnapshots.keys()) {
        if (!curr._vehicleSnapshots.has(key)) {
          removed += 1;
        }
      }

      transition.vehiclesAdded = added;
      transition.vehiclesRemoved = removed;
      transition.vehiclesMovedOrUpdated = movedOrUpdated;
      totalEntityChanges += added + removed + movedOrUpdated;
    }

    if (kind === "tripupdates" && prev._tripSnapshots && curr._tripSnapshots) {
      let added = 0;
      let removed = 0;
      let predictionsChanged = 0;

      for (const [key, currTrip] of curr._tripSnapshots) {
        const prevTrip = prev._tripSnapshots.get(key);
        if (!prevTrip) {
          added += 1;
        } else if (prevTrip.signature !== currTrip.signature) {
          predictionsChanged += 1;
        }
      }
      for (const key of prev._tripSnapshots.keys()) {
        if (!curr._tripSnapshots.has(key)) {
          removed += 1;
        }
      }

      transition.tripsAdded = added;
      transition.tripsRemoved = removed;
      transition.tripsPredictionsChanged = predictionsChanged;
      totalEntityChanges += added + removed + predictionsChanged;
    }

    transitions.push(transition);
  }

  let verdict: FeedChurnVerdict;
  if (successful.length === 0) {
    verdict = "FETCH_ERROR";
  } else if (successful.every((s) => s.entityCount === 0)) {
    verdict = "EMPTY";
  } else if (samples.length === 1) {
    const only = successful[0]!;
    const staleness = only.header?.stalenessSec ?? null;
    verdict = staleness !== null && staleness <= 300 ? "LIVE_UPDATING" : "STATIC_OR_FROZEN";
  } else if (
    bytesChangedCount > 0 ||
    headerTimestampAdvancedCount > 0 ||
    totalEntityChanges > 0
  ) {
    verdict = "LIVE_UPDATING";
  } else {
    verdict = "STATIC_OR_FROZEN";
  }

  return {
    kind,
    samplesCollected: samples.length,
    successfulSamples: successful.length,
    bytesChangedCount,
    etagChangedCount,
    lastModifiedChangedCount,
    headerTimestampAdvancedCount,
    headerTimestampDeltasSec,
    transitions,
    verdict
  };
}

function buildCrossRefCategory(
  observed: ReadonlySet<string>,
  hasId: (id: string) => boolean
): StaticCrossRefCategory {
  let matchedCount = 0;
  const unmatchedSamples: string[] = [];

  for (const id of observed) {
    if (hasId(id)) {
      matchedCount += 1;
    } else if (unmatchedSamples.length < MAX_UNMATCHED_SAMPLES) {
      unmatchedSamples.push(id);
    }
  }

  return {
    totalObserved: observed.size,
    matchedCount,
    matchPct: pct(matchedCount, observed.size),
    unmatchedSamples
  };
}

/**
 * Cross-references all unique GTFS-RT `route_id`, `trip_id`, and `stop_id`
 * values observed across samples against the loaded static GTFS index.
 */
export function computeStaticCrossReference(
  samplesByFeed: Record<GtfsRtFeedKind, GtfsRtFeedSample[]>,
  catalog: StaticGtfsIndex
): StaticCrossReferenceSummary {
  const allRoutes = new Set<string>();
  const allTrips = new Set<string>();
  const allStops = new Set<string>();

  for (const kind of GTFS_RT_FEED_KINDS) {
    for (const sample of samplesByFeed[kind]) {
      for (const r of sample.observedRouteIds) allRoutes.add(r);
      for (const t of sample.observedTripIds) allTrips.add(t);
      for (const s of sample.observedStopIds) allStops.add(s);
    }
  }

  return {
    gtfsZipPath: catalog.zipPath,
    catalogStats: catalog.stats,
    routes: buildCrossRefCategory(allRoutes, (id) => catalog.routes.has(id)),
    trips: buildCrossRefCategory(allTrips, (id) => catalog.tripToRouteId.has(id)),
    stops: buildCrossRefCategory(allStops, (id) => catalog.stops.has(id))
  };
}

/**
 * Filters the latest successful sample of each feed for user-specified route
 * codes or IDs (e.g. `GG536`, `B11`, `H635`).
 */
export function buildRouteFilterReports(
  routeTokens: readonly string[],
  samplesByFeed: Record<GtfsRtFeedKind, GtfsRtFeedSample[]>,
  catalog: StaticGtfsIndex | null
): RouteFilterMatchReport[] {
  const resolvedFilters = resolveRouteFilters(routeTokens, catalog);
  if (resolvedFilters.length === 0) {
    return [];
  }

  const latestSuccessful = (kind: GtfsRtFeedKind): GtfsRtFeedSample | null => {
    const list = samplesByFeed[kind];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const s = list[i]!;
      if (s.http.error === null && s.decodeError === null) {
        return s;
      }
    }
    return null;
  };

  const latestPositions = latestSuccessful("positions");
  const latestTripUpdates = latestSuccessful("tripupdates");
  const latestAlerts = latestSuccessful("alerts");

  return resolvedFilters.map((filter) => {
    const matchesRouteId = (routeId: string | null): boolean => {
      if (!routeId) {
        return false;
      }
      if (routeId.toUpperCase() === filter.normalizedToken) {
        return true;
      }
      if (filter.matchedRouteIds.has(routeId)) {
        return true;
      }
      return false;
    };

    const resolvedStaticRoutes = Array.from(filter.matchedRouteIds)
      .map((id) => catalog?.routes.get(id))
      .filter((r): r is NonNullable<typeof r> => r !== undefined)
      .map((r) => ({
        routeId: r.routeId,
        shortName: r.shortName,
        longName: r.longName
      }));

    const liveVehicles: PositionVehicleSnapshot[] = [];
    if (latestPositions?._vehicleSnapshots) {
      for (const veh of latestPositions._vehicleSnapshots.values()) {
        if (matchesRouteId(veh.routeId)) {
          liveVehicles.push(veh);
        }
      }
    }

    const liveTripUpdates: RouteFilterMatchReport["liveTripUpdates"] = [];
    if (latestTripUpdates?._tripSnapshots) {
      for (const tu of latestTripUpdates._tripSnapshots.values()) {
        if (matchesRouteId(tu.routeId)) {
          liveTripUpdates.push({
            tripId: tu.tripId,
            routeId: tu.routeId,
            vehicleId: tu.vehicleId,
            stopTimeUpdatesCount: tu.stopTimeUpdates.length,
            sampleStopTimeUpdates: tu.stopTimeUpdates.slice(0, 5)
          });
        }
      }
    }

    const liveAlerts: AlertSnapshot[] = [];
    if (latestAlerts?._alertSnapshots) {
      for (const alert of latestAlerts._alertSnapshots) {
        if (alert.routeIds.some((rId) => matchesRouteId(rId))) {
          liveAlerts.push(alert);
        }
      }
    }

    return {
      requestedToken: filter.token,
      resolvedStaticRoutes,
      liveVehicles,
      liveTripUpdates,
      liveAlerts
    };
  });
}

async function fetchAndDecodeFeedSample(params: {
  feed: ManifestRtFeedMetadata;
  sampleIndex: number;
  timeoutMs: number;
  fetchFn: typeof fetch;
  now: () => Date;
  catalog: StaticGtfsIndex | null;
}): Promise<GtfsRtFeedSample> {
  const { feed, sampleIndex, timeoutMs, fetchFn, now, catalog } = params;
  const startedAt = Date.now();
  const sampledAt = now();
  const sampledAtEpochSec = Math.floor(sampledAt.getTime() / 1000);

  try {
    const response = await fetchWithTimeout(fetchFn, feed.url, timeoutMs);
    const latencyMs = Date.now() - startedAt;
    const contentLengthHeader = response.headers.get("content-length");
    const contentLength = parsePositiveInteger(contentLengthHeader);
    const lastModified = response.headers.get("last-modified");
    const etag = response.headers.get("etag");
    const cacheControl = response.headers.get("cache-control");

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return {
        sampleIndex,
        sampledAtIso: sampledAt.toISOString(),
        sampledAtBogota: formatEpochSecInBogota(sampledAtEpochSec),
        sampledAtEpochSec,
        kind: feed.kind,
        http: {
          url: feed.url,
          status: response.status,
          contentLength,
          bytesReceived: 0,
          lastModified,
          etag,
          cacheControl,
          latencyMs,
          sha256: null,
          error: `HTTP ${String(response.status)} ${response.statusText}`.trim()
        },
        header: null,
        entityCount: 0,
        decodeError: null,
        observedRouteIds: [],
        observedTripIds: [],
        observedStopIds: []
      };
    }

    const arrayBuffer = await response.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    const http: GtfsRtHttpMetadata = {
      url: feed.url,
      status: response.status,
      contentLength,
      bytesReceived: bytes.byteLength,
      lastModified,
      etag,
      cacheControl,
      latencyMs,
      sha256,
      error: null
    };

    return decodeGtfsRtPayload({
      kind: feed.kind,
      bytes,
      sampleIndex,
      sampledAt,
      http,
      catalog
    });
  } catch (err: unknown) {
    const latencyMs = Date.now() - startedAt;
    return {
      sampleIndex,
      sampledAtIso: sampledAt.toISOString(),
      sampledAtBogota: formatEpochSecInBogota(sampledAtEpochSec),
      sampledAtEpochSec,
      kind: feed.kind,
      http: {
        url: feed.url,
        status: null,
        contentLength: null,
        bytesReceived: 0,
        lastModified: null,
        etag: null,
        cacheControl: null,
        latencyMs,
        sha256: null,
        error: err instanceof Error ? err.message : String(err)
      },
      header: null,
      entityCount: 0,
      decodeError: null,
      observedRouteIds: [],
      observedTripIds: [],
      observedStopIds: []
    };
  }
}

/**
 * Executes a complete read-only GTFS-RT audit run:
 * 1. Discovers feeds from TransMilenio's official `manifest.json`.
 * 2. Optionally loads (or downloads) the local static `GTFS.zip` index.
 * 3. Collects `samples` snapshots separated by `intervalSec`.
 * 4. Computes churn verdicts, static cross-reference rates, and route filters.
 */
export async function runGtfsRtAudit(
  options: RunGtfsRtAuditOptions = {}
): Promise<GtfsRtAuditReport> {
  const manifestUrl = options.manifestUrl ?? DEFAULT_MANIFEST_URL;
  const sampleCount = Math.max(1, Math.trunc(options.samples ?? 1));
  const intervalSec = Math.max(0, Math.trunc(options.intervalSec ?? 30));
  const manifestTimeoutMs = options.manifestTimeoutMs ?? DEFAULT_MANIFEST_TIMEOUT_MS;
  const feedTimeoutMs = options.feedTimeoutMs ?? DEFAULT_FEED_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const now = options.now ?? (() => new Date());
  const log = options.onProgress ?? (() => undefined);

  // 1. Discover feeds from manifest.json
  let manifestFetchError: string | null = null;
  let manifestPayload: unknown = null;
  log(`Fetching manifest from ${manifestUrl}...`);
  try {
    const res = await fetchWithTimeout(fetchFn, manifestUrl, manifestTimeoutMs);
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      manifestFetchError = `HTTP ${String(res.status)} ${res.statusText}`.trim();
    } else {
      manifestPayload = await res.json();
    }
  } catch (err: unknown) {
    manifestFetchError = err instanceof Error ? err.message : String(err);
  }

  const feeds = extractGtfsRtFeedsFromManifest(manifestPayload, manifestUrl);

  // 2. Optional static GTFS catalog indexing
  let catalog: StaticGtfsIndex | null = null;
  let staticCatalogNote: string | null = null;
  let resolvedZipPath = options.gtfsZipPath?.trim() || (await findExistingDefaultGtfsZipPath());

  if (!resolvedZipPath && options.downloadGtfs) {
    const destPath = getDefaultGtfsDownloadPath();
    log(`Downloading static GTFS.zip to ${destPath}...`);
    try {
      const downloaded = await downloadGtfsZip({
        destPath,
        manifestUrl,
        fetchFn,
        sleepFn,
        now
      });
      resolvedZipPath = downloaded.filePath;
    } catch (err: unknown) {
      staticCatalogNote = `Failed to download static GTFS.zip: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (resolvedZipPath) {
    log(`Indexing static GTFS catalog from ${resolvedZipPath}...`);
    try {
      catalog = await loadStaticGtfsIndex(resolvedZipPath);
    } catch (err: unknown) {
      staticCatalogNote = `Failed to index static GTFS.zip (${resolvedZipPath}): ${err instanceof Error ? err.message : String(err)}`;
    }
  } else if (!staticCatalogNote) {
    staticCatalogNote =
      "No local GTFS.zip found. Pass --gtfs-zip <path> or --download-gtfs to enable static cross-referencing.";
  }

  // 3. Collect multi-sample snapshots
  const samplesByFeed: Record<GtfsRtFeedKind, GtfsRtFeedSample[]> = {
    positions: [],
    tripupdates: [],
    alerts: []
  };

  for (let sampleIdx = 1; sampleIdx <= sampleCount; sampleIdx += 1) {
    log(`Collecting sample ${String(sampleIdx)}/${String(sampleCount)}...`);
    const sampleResults = await Promise.all(
      GTFS_RT_FEED_KINDS.map((kind) =>
        fetchAndDecodeFeedSample({
          feed: feeds[kind],
          sampleIndex: sampleIdx,
          timeoutMs: feedTimeoutMs,
          fetchFn,
          now,
          catalog
        })
      )
    );

    for (const sample of sampleResults) {
      samplesByFeed[sample.kind].push(sample);
    }

    if (sampleIdx < sampleCount && intervalSec > 0) {
      log(`Waiting ${String(intervalSec)}s before next sample...`);
      await sleepFn(intervalSec * 1000);
    }
  }

  // 4. Churn analysis, static cross-reference, and route filtering
  const churnByFeed: Record<GtfsRtFeedKind, FeedChurnSummary> = {
    positions: computeFeedChurn("positions", samplesByFeed.positions),
    tripupdates: computeFeedChurn("tripupdates", samplesByFeed.tripupdates),
    alerts: computeFeedChurn("alerts", samplesByFeed.alerts)
  };

  const staticCrossReference = catalog
    ? computeStaticCrossReference(samplesByFeed, catalog)
    : null;

  const routeFilters = buildRouteFilterReports(options.routes ?? [], samplesByFeed, catalog);

  const generatedAt = now();
  return {
    generatedAtIso: generatedAt.toISOString(),
    generatedAtBogota: formatDateInBogota(generatedAt),
    manifestUrl,
    manifestFetchError,
    sampleCount,
    intervalSec,
    feeds,
    samplesByFeed,
    churnByFeed,
    staticCrossReference,
    staticCatalogNote,
    routeFilters
  };
}
