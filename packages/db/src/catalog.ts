import { toJsonbText } from "./jsonb.js";
import type { DbSql } from "./outbox.js";
import type {
  DayGroup,
  GtfsSnapshotRow,
  TransitSystem
} from "./schema.js";

export const DEFAULT_CATALOG_BATCH_SIZE = 500;

export interface TransitLegTarget {
  routeId: string;
  originStopId: string;
  destStopId: string;
}

export interface GtfsSnapshotInput {
  versionDate: string;
  sourceUrl: string;
  sha256: string;
}

export interface TrackedRouteUpsertInput {
  routeId: string;
  shortName: string;
  longName: string | null;
  riderCodes: string[];
  system: TransitSystem;
  directionLabel: string | null;
}

export interface TrackedStopUpsertInput {
  stopId: string;
  code: string | null;
  name: string;
  lat: number;
  lon: number;
  parentStation: string | null;
}

export interface TrackedRoutePatternUpsertInput {
  routeId: string;
  directionId: 0 | 1;
  headsign: string | null;
  stopIds: string[];
}

export interface RouteLegProfileUpsertInput {
  routeId: string;
  originStopId: string;
  destStopId: string;
  dayGroup: DayGroup;
  hourBucket: number;
  schedHeadwayMin: number | null;
  schedRuntimeMin: number | null;
  firstDepSec: number | null;
  lastDepSec: number | null;
  operates: boolean;
}

export interface GtfsCatalogSyncPayload {
  snapshot: GtfsSnapshotInput;
  routes: TrackedRouteUpsertInput[];
  stops: TrackedStopUpsertInput[];
  routePatterns: TrackedRoutePatternUpsertInput[];
  legProfiles: RouteLegProfileUpsertInput[];
  batchSize?: number | undefined;
}

export interface GtfsCatalogSyncResult {
  snapshot: GtfsSnapshotRow;
  routesUpserted: number;
  stopsUpserted: number;
  routePatternsUpserted: number;
  legProfilesUpserted: number;
}

export interface UpsertRouteLegProfilesInput {
  snapshotId: string;
  legProfiles: readonly RouteLegProfileUpsertInput[];
  batchSize?: number | undefined;
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const safeSize = Math.max(1, Math.trunc(chunkSize));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    chunks.push(items.slice(i, i + safeSize));
  }
  return chunks;
}

function dedupeByKey<T>(items: readonly T[], getKey: (item: T) => string): T[] {
  const map = new Map<string, T>();
  for (const item of items) {
    map.set(getKey(item), item);
  }
  return Array.from(map.values());
}

async function runInTransaction<T>(
  sql: DbSql,
  work: (tx: DbSql) => Promise<T>
): Promise<T> {
  if (typeof sql.begin === "function") {
    const result = await sql.begin(async (tx) => work(tx as unknown as DbSql));
    return result as T;
  }
  return work(sql);
}

/**
 * Returns the currently active GTFS snapshot metadata row, or null if no snapshot is active.
 */
export async function getActiveGtfsSnapshot(sql: DbSql): Promise<GtfsSnapshotRow | null> {
  const rows = await sql<GtfsSnapshotRow[]>`
    SELECT
      id,
      version_date::text AS version_date,
      source_url,
      sha256,
      loaded_at,
      is_active
    FROM public.gtfs_snapshots
    WHERE is_active = true
    ORDER BY loaded_at DESC
    LIMIT 1
  `;
  return rows[0] ?? null;
}

/**
 * Returns distinct (routeId, originStopId, destStopId) tuples actively referenced by
 * transit legs in `public.commute_legs` across all non-suspended users.
 */
export async function getActiveTransitLegTargets(sql: DbSql): Promise<TransitLegTarget[]> {
  const rows = await sql<
    {
      route_id: string;
      origin_stop_id: string;
      dest_stop_id: string;
    }[]
  >`
    SELECT DISTINCT
      cl.route_id,
      cl.origin_stop_id,
      cl.dest_stop_id
    FROM public.commute_legs AS cl
    INNER JOIN public.commutes AS c
      ON c.id = cl.commute_id
    WHERE cl.leg_type = 'transit'
      AND cl.route_id IS NOT NULL
      AND cl.origin_stop_id IS NOT NULL
      AND cl.dest_stop_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.authorized_users AS u
        WHERE u.user_id = c.user_id
          AND u.status <> 'active'
      )
    ORDER BY cl.route_id ASC, cl.origin_stop_id ASC, cl.dest_stop_id ASC
  `;

  return rows.map((row) => ({
    routeId: row.route_id,
    originStopId: row.origin_stop_id,
    destStopId: row.dest_stop_id
  }));
}

/**
 * Returns distinct enabled transit leg tuples `(routeId, originStopId, destStopId)`
 * from `public.commute_legs` joined with enabled `public.commutes` across all active
 * (non-suspended) users that currently have zero rows in `public.route_leg_profiles`
 * for the specified active `snapshotId`.
 */
export async function getMissingTransitLegTargets(
  sql: DbSql,
  snapshotId: string
): Promise<TransitLegTarget[]> {
  const rows = await sql<
    {
      route_id: string;
      origin_stop_id: string;
      dest_stop_id: string;
    }[]
  >`
    SELECT DISTINCT
      cl.route_id,
      cl.origin_stop_id,
      cl.dest_stop_id
    FROM public.commute_legs AS cl
    INNER JOIN public.commutes AS c
      ON c.id = cl.commute_id
    WHERE c.enabled = true
      AND cl.leg_type = 'transit'
      AND cl.route_id IS NOT NULL
      AND cl.origin_stop_id IS NOT NULL
      AND cl.dest_stop_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.authorized_users AS u
        WHERE u.user_id = c.user_id
          AND u.status <> 'active'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.route_leg_profiles AS rlp
        WHERE rlp.route_id = cl.route_id
          AND rlp.origin_stop_id = cl.origin_stop_id
          AND rlp.dest_stop_id = cl.dest_stop_id
          AND rlp.snapshot_id = ${snapshotId}::uuid
      )
    ORDER BY cl.route_id ASC, cl.origin_stop_id ASC, cl.dest_stop_id ASC
  `;

  return rows.map((row) => ({
    routeId: row.route_id,
    originStopId: row.origin_stop_id,
    destStopId: row.dest_stop_id
  }));
}

async function upsertRouteLegProfileChunks(
  tx: DbSql,
  snapshotId: string,
  uniqueProfiles: readonly RouteLegProfileUpsertInput[],
  batchSize: number
): Promise<void> {
  for (const chunk of chunkArray(uniqueProfiles, batchSize)) {
    const jsonRows = toJsonbText(
      chunk.map((p) => ({
        route_id: p.routeId,
        origin_stop_id: p.originStopId,
        dest_stop_id: p.destStopId,
        day_group: p.dayGroup,
        hour_bucket: p.hourBucket,
        sched_headway_min: p.schedHeadwayMin,
        sched_runtime_min: p.schedRuntimeMin,
        first_dep_sec: p.firstDepSec,
        last_dep_sec: p.lastDepSec,
        operates: p.operates
      }))
    );

    await tx`
      INSERT INTO public.route_leg_profiles (
        route_id,
        origin_stop_id,
        dest_stop_id,
        day_group,
        hour_bucket,
        sched_headway_min,
        sched_runtime_min,
        first_dep_sec,
        last_dep_sec,
        operates,
        snapshot_id,
        updated_at
      )
      SELECT
        x.route_id,
        x.origin_stop_id,
        x.dest_stop_id,
        x.day_group,
        x.hour_bucket,
        x.sched_headway_min,
        x.sched_runtime_min,
        x.first_dep_sec,
        x.last_dep_sec,
        x.operates,
        ${snapshotId}::uuid,
        now()
      FROM jsonb_to_recordset((${jsonRows}::text)::jsonb) AS x(
        route_id text,
        origin_stop_id text,
        dest_stop_id text,
        day_group text,
        hour_bucket smallint,
        sched_headway_min numeric(6,2),
        sched_runtime_min numeric(6,2),
        first_dep_sec integer,
        last_dep_sec integer,
        operates boolean
      )
      ON CONFLICT (route_id, origin_stop_id, dest_stop_id, day_group, hour_bucket) DO UPDATE SET
        sched_headway_min = EXCLUDED.sched_headway_min,
        sched_runtime_min = EXCLUDED.sched_runtime_min,
        first_dep_sec = EXCLUDED.first_dep_sec,
        last_dep_sec = EXCLUDED.last_dep_sec,
        operates = EXCLUDED.operates,
        snapshot_id = EXCLUDED.snapshot_id,
        updated_at = now()
    `;
  }
}

/**
 * Upserts a filtered batch of `public.route_leg_profiles` rows linked to an
 * existing active GTFS snapshot without creating a new `gtfs_snapshots` row or
 * rewriting `tracked_routes`/`tracked_stops`.
 */
export async function upsertRouteLegProfiles(
  sql: DbSql,
  input: UpsertRouteLegProfilesInput
): Promise<number> {
  const uniqueProfiles = dedupeByKey(
    input.legProfiles,
    (p) =>
      `${p.routeId}|${p.originStopId}|${p.destStopId}|${p.dayGroup}|${String(p.hourBucket)}`
  );
  if (uniqueProfiles.length === 0) {
    return 0;
  }

  const batchSize = Math.max(
    1,
    Math.trunc(input.batchSize ?? DEFAULT_CATALOG_BATCH_SIZE)
  );

  await runInTransaction(sql, async (tx) => {
    await upsertRouteLegProfileChunks(tx, input.snapshotId, uniqueProfiles, batchSize);
  });

  return uniqueProfiles.length;
}

/**
 * Atomically records a new active GTFS snapshot and upserts the filtered catalog
 * (tracked_routes, tracked_stops, tracked_route_patterns, and route_leg_profiles)
 * in bounded chunks so Postgres Nano parameter and memory limits are never exceeded.
 */
export async function upsertGtfsCatalogSync(
  sql: DbSql,
  payload: GtfsCatalogSyncPayload
): Promise<GtfsCatalogSyncResult> {
  const batchSize = Math.max(
    1,
    Math.trunc(payload.batchSize ?? DEFAULT_CATALOG_BATCH_SIZE)
  );

  const uniqueRoutes = dedupeByKey(payload.routes, (r) => r.routeId);
  const uniqueStops = dedupeByKey(payload.stops, (s) => s.stopId);
  const uniquePatterns = dedupeByKey(
    payload.routePatterns,
    (p) => `${p.routeId}|${String(p.directionId)}`
  );
  const uniqueProfiles = dedupeByKey(
    payload.legProfiles,
    (p) =>
      `${p.routeId}|${p.originStopId}|${p.destStopId}|${p.dayGroup}|${String(p.hourBucket)}`
  );

  return runInTransaction(sql, async (tx) => {
    await tx`
      UPDATE public.gtfs_snapshots
      SET is_active = false
      WHERE is_active = true
    `;

    const snapshotRows = await tx<GtfsSnapshotRow[]>`
      INSERT INTO public.gtfs_snapshots (
        version_date,
        source_url,
        sha256,
        is_active
      )
      VALUES (
        ${payload.snapshot.versionDate}::date,
        ${payload.snapshot.sourceUrl},
        ${payload.snapshot.sha256},
        true
      )
      RETURNING
        id,
        version_date::text AS version_date,
        source_url,
        sha256,
        loaded_at,
        is_active
    `;

    const snapshot = snapshotRows[0];
    if (!snapshot) {
      throw new Error("Failed to insert active GTFS snapshot row.");
    }

    for (const chunk of chunkArray(uniqueRoutes, batchSize)) {
      const jsonRows = toJsonbText(
        chunk.map((r) => ({
          route_id: r.routeId,
          short_name: r.shortName,
          long_name: r.longName,
          rider_codes: r.riderCodes,
          system: r.system,
          direction_label: r.directionLabel
        }))
      );

      await tx`
        INSERT INTO public.tracked_routes (
          route_id,
          short_name,
          long_name,
          rider_codes,
          system,
          direction_label,
          updated_at
        )
        SELECT
          x.route_id,
          x.short_name,
          x.long_name,
          COALESCE(x.rider_codes, '{}'::text[]),
          x.system,
          x.direction_label,
          now()
        FROM jsonb_to_recordset((${jsonRows}::text)::jsonb) AS x(
          route_id text,
          short_name text,
          long_name text,
          rider_codes text[],
          system text,
          direction_label text
        )
        ON CONFLICT (route_id) DO UPDATE SET
          short_name = EXCLUDED.short_name,
          long_name = EXCLUDED.long_name,
          rider_codes = EXCLUDED.rider_codes,
          system = EXCLUDED.system,
          direction_label = EXCLUDED.direction_label,
          updated_at = now()
      `;
    }

    for (const chunk of chunkArray(uniqueStops, batchSize)) {
      const jsonRows = toJsonbText(
        chunk.map((s) => ({
          stop_id: s.stopId,
          code: s.code,
          name: s.name,
          lat: s.lat,
          lon: s.lon,
          parent_station: s.parentStation
        }))
      );

      await tx`
        INSERT INTO public.tracked_stops (
          stop_id,
          code,
          name,
          lat,
          lon,
          parent_station,
          updated_at
        )
        SELECT
          x.stop_id,
          x.code,
          x.name,
          x.lat,
          x.lon,
          x.parent_station,
          now()
        FROM jsonb_to_recordset((${jsonRows}::text)::jsonb) AS x(
          stop_id text,
          code text,
          name text,
          lat double precision,
          lon double precision,
          parent_station text
        )
        ON CONFLICT (stop_id) DO UPDATE SET
          code = EXCLUDED.code,
          name = EXCLUDED.name,
          lat = EXCLUDED.lat,
          lon = EXCLUDED.lon,
          parent_station = EXCLUDED.parent_station,
          updated_at = now()
      `;
    }

    for (const chunk of chunkArray(uniquePatterns, batchSize)) {
      const jsonRows = toJsonbText(
        chunk.map((p) => ({
          route_id: p.routeId,
          direction_id: p.directionId,
          headsign: p.headsign,
          stop_ids: p.stopIds
        }))
      );

      await tx`
        INSERT INTO public.tracked_route_patterns (
          route_id,
          direction_id,
          headsign,
          stop_ids,
          updated_at
        )
        SELECT
          x.route_id,
          x.direction_id,
          x.headsign,
          COALESCE(x.stop_ids, '{}'::text[]),
          now()
        FROM jsonb_to_recordset((${jsonRows}::text)::jsonb) AS x(
          route_id text,
          direction_id smallint,
          headsign text,
          stop_ids text[]
        )
        ON CONFLICT (route_id, direction_id) DO UPDATE SET
          headsign = EXCLUDED.headsign,
          stop_ids = EXCLUDED.stop_ids,
          updated_at = now()
      `;
    }

    await upsertRouteLegProfileChunks(tx, snapshot.id, uniqueProfiles, batchSize);

    return {
      snapshot,
      routesUpserted: uniqueRoutes.length,
      stopsUpserted: uniqueStops.length,
      routePatternsUpserted: uniquePatterns.length,
      legProfilesUpserted: uniqueProfiles.length
    };
  });
}
