import { normalizeJsonObject, toJsonbText } from "./jsonb.js";
import type { DbSql } from "./outbox.js";
import type { JsonObject, WorkerHeartbeatRow } from "./schema.js";

function normalizeHeartbeatRow(row: WorkerHeartbeatRow): WorkerHeartbeatRow {
  return {
    ...row,
    meta_json: normalizeJsonObject(row.meta_json)
  };
}

export interface UpsertWorkerHeartbeatInput {
  workerName: string;
  gtfsRtLive?: boolean | undefined;
  gtfsVersion?: string | null | undefined;
  metaJson?: JsonObject | undefined;
}

/**
 * Loads a worker heartbeat row by `workerName`, or `null` if none exists yet.
 */
export async function getWorkerHeartbeat(
  sql: DbSql,
  workerName: string
): Promise<WorkerHeartbeatRow | null> {
  const rows = await sql<WorkerHeartbeatRow[]>`
    SELECT *
    FROM public.worker_heartbeats
    WHERE worker_name = ${workerName}
    LIMIT 1
  `;
  const row = rows[0];
  return row ? normalizeHeartbeatRow(row) : null;
}

/**
 * Inserts or updates a worker heartbeat record in `public.worker_heartbeats`.
 */
export async function upsertWorkerHeartbeat(
  sql: DbSql,
  input: UpsertWorkerHeartbeatInput
): Promise<WorkerHeartbeatRow> {
  const gtfsRtLive = input.gtfsRtLive ?? false;
  const gtfsVersion = input.gtfsVersion ?? null;
  const metaJson = toJsonbText(input.metaJson ?? {});

  const rows = await sql<WorkerHeartbeatRow[]>`
    INSERT INTO public.worker_heartbeats (
      worker_name,
      last_seen_at,
      gtfs_rt_live,
      gtfs_version,
      meta_json
    )
    VALUES (
      ${input.workerName},
      now(),
      ${gtfsRtLive},
      ${gtfsVersion},
      (${metaJson}::text)::jsonb
    )
    ON CONFLICT (worker_name) DO UPDATE SET
      last_seen_at = now(),
      gtfs_rt_live = EXCLUDED.gtfs_rt_live,
      gtfs_version = EXCLUDED.gtfs_version,
      meta_json = EXCLUDED.meta_json
    RETURNING *
  `;

  const row = rows[0];
  if (!row) {
    throw new Error(`Failed to upsert worker heartbeat for ${input.workerName}.`);
  }
  return normalizeHeartbeatRow(row);
}
