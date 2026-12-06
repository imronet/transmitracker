import type postgres from "postgres";
import type { NotificationOutboxRow } from "./schema.js";

export type DbSql = postgres.Sql;

/**
 * Atomically claims up to `batchLimit` pending outbox rows whose `scheduled_for`
 * is due, using FOR UPDATE SKIP LOCKED via `public.claim_outbox_batch`.
 */
export async function claimOutboxBatch(
  sql: DbSql,
  batchLimit = 5
): Promise<NotificationOutboxRow[]> {
  const safeLimit = Math.max(0, Math.trunc(batchLimit));
  const rows = await sql<NotificationOutboxRow[]>`
    SELECT *
    FROM public.claim_outbox_batch(${safeLimit})
  `;
  return rows;
}

/**
 * Marks a processing outbox item as sent and clears its lock metadata.
 */
export async function markOutboxSent(
  sql: DbSql,
  id: string
): Promise<NotificationOutboxRow | null> {
  const rows = await sql<NotificationOutboxRow[]>`
    UPDATE public.notification_outbox
    SET
      status = 'sent',
      sent_at = now(),
      locked_at = NULL,
      last_error = NULL
    WHERE id = ${id}
      AND status = 'processing'
    RETURNING *
  `;
  return rows[0] ?? null;
}

/**
 * Records a delivery failure for a processing outbox item.
 * Requeues the item to `pending` with backoff while `attempts < max_attempts`,
 * or transitions it to `dead_letter` once retries are exhausted.
 */
export async function markOutboxFailed(
  sql: DbSql,
  id: string,
  errorMessage: string,
  retryDelaySeconds = 60
): Promise<NotificationOutboxRow | null> {
  const safeDelay = Math.max(0, Math.trunc(retryDelaySeconds));
  const rows = await sql<NotificationOutboxRow[]>`
    UPDATE public.notification_outbox
    SET
      status = CASE
        WHEN attempts < max_attempts THEN 'pending'
        ELSE 'dead_letter'
      END,
      scheduled_for = CASE
        WHEN attempts < max_attempts
          THEN GREATEST(scheduled_for, now() + make_interval(secs => ${safeDelay}))
        ELSE scheduled_for
      END,
      locked_at = NULL,
      last_error = ${errorMessage}
    WHERE id = ${id}
      AND status = 'processing'
    RETURNING *
  `;
  return rows[0] ?? null;
}

/**
 * Requeues stale `processing` rows or moves them to `dead_letter` when
 * `attempts >= max_attempts`, via `public.requeue_stale_outbox`.
 */
export async function requeueStaleOutbox(
  sql: DbSql,
  staleAfterSeconds = 120
): Promise<number> {
  const safeStaleSeconds = Math.max(0, Math.trunc(staleAfterSeconds));
  const rows = await sql<{ affected_count: number }[]>`
    SELECT public.requeue_stale_outbox(${safeStaleSeconds}) AS affected_count
  `;
  return Number(rows[0]?.affected_count ?? 0);
}
