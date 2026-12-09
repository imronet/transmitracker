import { toJsonbText } from "./jsonb.js";
import type { DbSql } from "./outbox.js";
import type {
  GtfsRtActiveAlert,
  GtfsRtLegTelemetryRow,
  GtfsRtTelemetryStatus,
  TrackedRoutePatternRow
} from "./schema.js";

export interface GtfsRtTelemetryKey {
  routeId: string;
  directionId: 0 | 1;
  originStopId: string;
}

export interface UpsertGtfsRtLegTelemetryInput {
  routeId: string;
  directionId: 0 | 1;
  originStopId: string;
  status: GtfsRtTelemetryStatus;
  feedTimestamp: Date | null;
  polledAt: Date;
  activeVehicleCount: number;
  upstreamVehicleCount: number;
  nearestUpstreamStopId: string | null;
  nearestUpstreamStopName: string | null;
  nearestUpstreamStopsAway: number | null;
  medianDelaySec: number | null;
  upstreamMedianDelaySec: number | null;
  liveDelayAdjustmentSec: number;
  activeAlerts: readonly GtfsRtActiveAlert[];
}

function normalizeActiveAlerts(value: unknown): GtfsRtActiveAlert[] {
  let current: unknown = value;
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

  const normalized: GtfsRtActiveAlert[] = [];
  for (const item of current) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id : "";
    const header = typeof obj.header === "string" ? obj.header : "";
    const description =
      typeof obj.description === "string" && obj.description.trim().length > 0
        ? obj.description
        : null;
    const effect = typeof obj.effect === "string" ? obj.effect : "UNKNOWN_EFFECT";
    const matchedByRaw = obj.matchedBy;
    const matchedBy: GtfsRtActiveAlert["matchedBy"] =
      matchedByRaw === "route" ||
      matchedByRaw === "stop" ||
      matchedByRaw === "route_and_stop"
        ? matchedByRaw
        : "route";
    if (header.length > 0) {
      normalized.push({ id, header, description, effect, matchedBy });
    }
  }
  return normalized;
}

function normalizeTelemetryRow(row: GtfsRtLegTelemetryRow): GtfsRtLegTelemetryRow {
  return {
    ...row,
    direction_id: row.direction_id === 1 ? 1 : 0,
    active_alerts: normalizeActiveAlerts(row.active_alerts)
  };
}

/**
 * Builds the canonical map key for a `public.gtfsrt_leg_telemetry` primary key tuple.
 */
export function buildGtfsRtTelemetryKey(key: GtfsRtTelemetryKey): string {
  return `${key.routeId}|${String(key.directionId)}|${key.originStopId}`;
}

/**
 * Upserts a batch of compact per-(route_id, direction_id, origin_stop_id) GTFS-RT
 * telemetry summaries into `public.gtfsrt_leg_telemetry` in place.
 */
export async function upsertGtfsRtLegTelemetry(
  sql: DbSql,
  items: readonly UpsertGtfsRtLegTelemetryInput[]
): Promise<GtfsRtLegTelemetryRow[]> {
  if (items.length === 0) {
    return [];
  }

  const deduped = new Map<string, UpsertGtfsRtLegTelemetryInput>();
  for (const item of items) {
    deduped.set(buildGtfsRtTelemetryKey(item), item);
  }

  const payload = Array.from(deduped.values()).map((item) => ({
    route_id: item.routeId,
    direction_id: item.directionId,
    origin_stop_id: item.originStopId,
    status: item.status,
    feed_timestamp: item.feedTimestamp ? item.feedTimestamp.toISOString() : null,
    polled_at: item.polledAt.toISOString(),
    active_vehicle_count: Math.max(0, Math.trunc(item.activeVehicleCount)),
    upstream_vehicle_count: Math.max(0, Math.trunc(item.upstreamVehicleCount)),
    nearest_upstream_stop_id: item.nearestUpstreamStopId,
    nearest_upstream_stop_name: item.nearestUpstreamStopName,
    nearest_upstream_stops_away:
      item.nearestUpstreamStopsAway !== null
        ? Math.max(0, Math.trunc(item.nearestUpstreamStopsAway))
        : null,
    median_delay_sec:
      item.medianDelaySec !== null ? Math.round(item.medianDelaySec) : null,
    upstream_median_delay_sec:
      item.upstreamMedianDelaySec !== null
        ? Math.round(item.upstreamMedianDelaySec)
        : null,
    live_delay_adjustment_sec: Math.max(0, Math.round(item.liveDelayAdjustmentSec)),
    active_alerts: item.activeAlerts.slice(0, 5)
  }));

  const jsonRows = toJsonbText(payload);

  const rows = await sql<GtfsRtLegTelemetryRow[]>`
    INSERT INTO public.gtfsrt_leg_telemetry (
      route_id,
      direction_id,
      origin_stop_id,
      status,
      feed_timestamp,
      polled_at,
      active_vehicle_count,
      upstream_vehicle_count,
      nearest_upstream_stop_id,
      nearest_upstream_stop_name,
      nearest_upstream_stops_away,
      median_delay_sec,
      upstream_median_delay_sec,
      live_delay_adjustment_sec,
      active_alerts,
      updated_at
    )
    SELECT
      x.route_id,
      x.direction_id,
      x.origin_stop_id,
      x.status,
      x.feed_timestamp,
      x.polled_at,
      x.active_vehicle_count,
      x.upstream_vehicle_count,
      x.nearest_upstream_stop_id,
      x.nearest_upstream_stop_name,
      x.nearest_upstream_stops_away,
      x.median_delay_sec,
      x.upstream_median_delay_sec,
      x.live_delay_adjustment_sec,
      COALESCE(x.active_alerts, '[]'::jsonb),
      now()
    FROM jsonb_to_recordset((${jsonRows}::text)::jsonb) AS x(
      route_id text,
      direction_id smallint,
      origin_stop_id text,
      status text,
      feed_timestamp timestamptz,
      polled_at timestamptz,
      active_vehicle_count integer,
      upstream_vehicle_count integer,
      nearest_upstream_stop_id text,
      nearest_upstream_stop_name text,
      nearest_upstream_stops_away integer,
      median_delay_sec integer,
      upstream_median_delay_sec integer,
      live_delay_adjustment_sec integer,
      active_alerts jsonb
    )
    ON CONFLICT (route_id, direction_id, origin_stop_id) DO UPDATE SET
      status = EXCLUDED.status,
      feed_timestamp = EXCLUDED.feed_timestamp,
      polled_at = EXCLUDED.polled_at,
      active_vehicle_count = EXCLUDED.active_vehicle_count,
      upstream_vehicle_count = EXCLUDED.upstream_vehicle_count,
      nearest_upstream_stop_id = EXCLUDED.nearest_upstream_stop_id,
      nearest_upstream_stop_name = EXCLUDED.nearest_upstream_stop_name,
      nearest_upstream_stops_away = EXCLUDED.nearest_upstream_stops_away,
      median_delay_sec = EXCLUDED.median_delay_sec,
      upstream_median_delay_sec = EXCLUDED.upstream_median_delay_sec,
      live_delay_adjustment_sec = EXCLUDED.live_delay_adjustment_sec,
      active_alerts = EXCLUDED.active_alerts,
      updated_at = now()
    RETURNING *
  `;

  return rows.map(normalizeTelemetryRow);
}

/**
 * Loads matching `public.gtfsrt_leg_telemetry` rows for the requested
 * `(routeId, directionId, originStopId)` keys.
 */
export async function listGtfsRtLegTelemetryForKeys(
  sql: DbSql,
  keys: readonly GtfsRtTelemetryKey[]
): Promise<GtfsRtLegTelemetryRow[]> {
  if (keys.length === 0) {
    return [];
  }

  const deduped = new Map<string, GtfsRtTelemetryKey>();
  for (const key of keys) {
    deduped.set(buildGtfsRtTelemetryKey(key), key);
  }

  const keysJson = toJsonbText(
    Array.from(deduped.values()).map((k) => ({
      route_id: k.routeId,
      direction_id: k.directionId,
      origin_stop_id: k.originStopId
    }))
  );

  const rows = await sql<GtfsRtLegTelemetryRow[]>`
    SELECT t.*
    FROM public.gtfsrt_leg_telemetry AS t
    INNER JOIN jsonb_to_recordset((${keysJson}::text)::jsonb) AS k(
      route_id text,
      direction_id smallint,
      origin_stop_id text
    )
      ON t.route_id = k.route_id
     AND t.direction_id = k.direction_id
     AND t.origin_stop_id = k.origin_stop_id
    ORDER BY t.route_id ASC, t.direction_id ASC, t.origin_stop_id ASC
  `;

  return rows.map(normalizeTelemetryRow);
}

/**
 * Lists canonical `public.tracked_route_patterns` rows for the specified `routeIds`.
 */
export async function listTrackedRoutePatternsByRouteIds(
  sql: DbSql,
  routeIds: readonly string[]
): Promise<TrackedRoutePatternRow[]> {
  const uniqueIds = Array.from(new Set(routeIds.filter((id) => id.trim().length > 0)));
  if (uniqueIds.length === 0) {
    return [];
  }

  const routeIdsJson = toJsonbText(uniqueIds);
  const rows = await sql<TrackedRoutePatternRow[]>`
    SELECT route_id, direction_id, headsign, stop_ids, updated_at
    FROM public.tracked_route_patterns
    WHERE route_id IN (
      SELECT value
      FROM jsonb_array_elements_text((${routeIdsJson}::text)::jsonb)
    )
    ORDER BY route_id ASC, direction_id ASC
  `;

  return rows.map((row) => ({
    ...row,
    direction_id: row.direction_id === 1 ? 1 : 0,
    stop_ids: Array.isArray(row.stop_ids) ? row.stop_ids : []
  }));
}

/**
 * Loads a compact `stop_id -> name` lookup map from `public.tracked_stops`
 * for the requested `stopIds`.
 */
export async function listTrackedStopNamesByIds(
  sql: DbSql,
  stopIds: readonly string[]
): Promise<Record<string, string>> {
  const uniqueIds = Array.from(new Set(stopIds.filter((id) => id.trim().length > 0)));
  if (uniqueIds.length === 0) {
    return {};
  }

  const stopIdsJson = toJsonbText(uniqueIds);
  const rows = await sql<{ stop_id: string; name: string }[]>`
    SELECT stop_id, name
    FROM public.tracked_stops
    WHERE stop_id IN (
      SELECT value
      FROM jsonb_array_elements_text((${stopIdsJson}::text)::jsonb)
    )
  `;

  const result: Record<string, string> = {};
  for (const row of rows) {
    result[row.stop_id] = row.name;
  }
  return result;
}
