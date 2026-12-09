import type postgres from "postgres";
import { normalizeJsonObject, toJsonbText } from "./jsonb.js";
import type {
  JsonObject,
  NotificationChannelRow,
  NotificationOutboxRow
} from "./schema.js";

export type DbSql = postgres.Sql;

function normalizeOutboxRow(row: NotificationOutboxRow): NotificationOutboxRow {
  return {
    ...row,
    payload_json: normalizeJsonObject(row.payload_json)
  };
}

function normalizeChannelRow(row: NotificationChannelRow): NotificationChannelRow {
  return {
    ...row,
    destination_json: normalizeJsonObject(row.destination_json)
  };
}

export interface EnqueueNotificationInput {
  userId?: string | undefined;
  dedupeKey: string;
  channelId: string;
  payloadJson: JsonObject;
  scheduledFor: Date;
  maxAttempts?: number | undefined;
}

/**
 * Idempotently inserts a notification into `public.notification_outbox`.
 * Returns the inserted row, or `null` if an item with the same `dedupeKey` already exists.
 */
export async function enqueueNotification(
  sql: DbSql,
  input: EnqueueNotificationInput
): Promise<NotificationOutboxRow | null> {
  const maxAttempts = Math.max(1, Math.trunc(input.maxAttempts ?? 5));
  const payloadJson = toJsonbText(input.payloadJson);
  const scheduledForIso = input.scheduledFor.toISOString();
  const explicitUserId = input.userId ?? null;

  const rows = await sql<NotificationOutboxRow[]>`
    INSERT INTO public.notification_outbox (
      user_id,
      dedupe_key,
      channel_id,
      payload_json,
      scheduled_for,
      max_attempts
    )
    VALUES (
      COALESCE(
        ${explicitUserId}::uuid,
        (SELECT nc.user_id FROM public.notification_channels AS nc WHERE nc.id = ${input.channelId}::uuid)
      ),
      ${input.dedupeKey},
      ${input.channelId}::uuid,
      (${payloadJson}::text)::jsonb,
      ${scheduledForIso}::timestamptz,
      ${maxAttempts}
    )
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING *
  `;
  const row = rows[0];
  return row ? normalizeOutboxRow(row) : null;
}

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
  return rows.map(normalizeOutboxRow);
}

/**
 * Loads notification channel metadata for the provided channel IDs.
 */
export async function getNotificationChannelsByIds(
  sql: DbSql,
  channelIds: readonly string[]
): Promise<NotificationChannelRow[]> {
  const uniqueIds = Array.from(new Set(channelIds));
  if (uniqueIds.length === 0) {
    return [];
  }

  const idsJson = toJsonbText(uniqueIds);
  const rows = await sql<NotificationChannelRow[]>`
    SELECT *
    FROM public.notification_channels
    WHERE id IN (
      SELECT value::uuid
      FROM jsonb_array_elements_text((${idsJson}::text)::jsonb)
    )
  `;
  return rows.map(normalizeChannelRow);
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
    WHERE id = ${id}::uuid
      AND status = 'processing'
    RETURNING *
  `;
  const row = rows[0];
  return row ? normalizeOutboxRow(row) : null;
}

/**
 * Transitions a claimed `processing` outbox row back to `pending` for a future retry
 * at `nextScheduledFor`, clearing `locked_at` and recording `errorMessage`.
 */
export async function rescheduleOutboxRetry(
  sql: DbSql,
  id: string,
  nextScheduledFor: Date,
  errorMessage: string
): Promise<NotificationOutboxRow | null> {
  const nextScheduledIso = nextScheduledFor.toISOString();
  const rows = await sql<NotificationOutboxRow[]>`
    UPDATE public.notification_outbox
    SET
      status = 'pending',
      scheduled_for = ${nextScheduledIso}::timestamptz,
      locked_at = NULL,
      last_error = ${errorMessage}
    WHERE id = ${id}::uuid
      AND status = 'processing'
    RETURNING *
  `;
  const row = rows[0];
  return row ? normalizeOutboxRow(row) : null;
}

/**
 * Marks a claimed `processing` outbox row as `dead_letter`, clearing `locked_at`
 * and recording the terminal `errorMessage`.
 */
export async function markOutboxDeadLetter(
  sql: DbSql,
  id: string,
  errorMessage: string
): Promise<NotificationOutboxRow | null> {
  const rows = await sql<NotificationOutboxRow[]>`
    UPDATE public.notification_outbox
    SET
      status = 'dead_letter',
      locked_at = NULL,
      last_error = ${errorMessage}
    WHERE id = ${id}::uuid
      AND status = 'processing'
    RETURNING *
  `;
  const row = rows[0];
  return row ? normalizeOutboxRow(row) : null;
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
    WHERE id = ${id}::uuid
      AND status = 'processing'
    RETURNING *
  `;
  const row = rows[0];
  return row ? normalizeOutboxRow(row) : null;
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

export interface ReschedulePendingOutboxInput {
  id: string;
  dedupeKey: string;
  payloadJson: JsonObject;
  scheduledFor: Date;
}

/**
 * Lists unsent `pending` outbox rows belonging to `(commuteId, serviceDate)`
 * using the deterministic dedupe key prefix `<commuteId>:<serviceDate>:`.
 * Never returns `sent`, `processing`, or `dead_letter` rows.
 */
export async function listPendingOutboxForCommuteDate(
  sql: DbSql,
  commuteId: string,
  serviceDate: string,
  userId?: string
): Promise<NotificationOutboxRow[]> {
  const prefix = `${commuteId}:${serviceDate}:`;
  const rows =
    userId !== undefined
      ? await sql<NotificationOutboxRow[]>`
          SELECT *
          FROM public.notification_outbox
          WHERE status = 'pending'
            AND sent_at IS NULL
            AND user_id = ${userId}::uuid
            AND left(dedupe_key, ${prefix.length}) = ${prefix}
          ORDER BY scheduled_for ASC, created_at ASC, id ASC
        `
      : await sql<NotificationOutboxRow[]>`
          SELECT *
          FROM public.notification_outbox
          WHERE status = 'pending'
            AND sent_at IS NULL
            AND left(dedupe_key, ${prefix.length}) = ${prefix}
          ORDER BY scheduled_for ASC, created_at ASC, id ASC
        `;
  return rows.map(normalizeOutboxRow);
}

/**
 * Safely updates an unsent `pending` outbox row in place with a new `dedupe_key`,
 * `payload_json`, and `scheduled_for`.
 * Returns `null` if the row is no longer `pending`, was already sent, or if another
 * row already owns `dedupeKey` (preventing duplicates and preserving already-sent rows).
 */
export async function reschedulePendingOutboxRow(
  sql: DbSql,
  input: ReschedulePendingOutboxInput
): Promise<NotificationOutboxRow | null> {
  const payloadJson = toJsonbText(input.payloadJson);
  const scheduledForIso = input.scheduledFor.toISOString();

  const rows = await sql<NotificationOutboxRow[]>`
    UPDATE public.notification_outbox
    SET
      dedupe_key = ${input.dedupeKey},
      payload_json = (${payloadJson}::text)::jsonb,
      scheduled_for = ${scheduledForIso}::timestamptz
    WHERE id = ${input.id}::uuid
      AND status = 'pending'
      AND sent_at IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.notification_outbox AS existing
        WHERE existing.dedupe_key = ${input.dedupeKey}
          AND existing.id <> ${input.id}::uuid
      )
    RETURNING *
  `;
  const row = rows[0];
  return row ? normalizeOutboxRow(row) : null;
}

/**
 * Deletes only unsent `pending` outbox rows matching the given IDs.
 * Never alters or removes `processing`, `sent`, or `dead_letter` rows.
 */
export async function deletePendingOutboxRowsByIds(
  sql: DbSql,
  ids: readonly string[]
): Promise<number> {
  const uniqueIds = Array.from(new Set(ids));
  if (uniqueIds.length === 0) {
    return 0;
  }

  const idsJson = toJsonbText(uniqueIds);
  const rows = await sql<{ id: string }[]>`
    DELETE FROM public.notification_outbox
    WHERE status = 'pending'
      AND sent_at IS NULL
      AND id IN (
        SELECT value::uuid
        FROM jsonb_array_elements_text((${idsJson}::text)::jsonb)
      )
    RETURNING id
  `;
  return rows.length;
}

/**
 * Deletes all unsent `pending` outbox rows for `(commuteId, serviceDate)`.
 * Never alters or removes `processing`, `sent`, or `dead_letter` rows.
 */
export async function deletePendingOutboxForCommuteDate(
  sql: DbSql,
  commuteId: string,
  serviceDate: string,
  userId?: string
): Promise<number> {
  const prefix = `${commuteId}:${serviceDate}:`;
  const rows =
    userId !== undefined
      ? await sql<{ id: string }[]>`
          DELETE FROM public.notification_outbox
          WHERE status = 'pending'
            AND sent_at IS NULL
            AND user_id = ${userId}::uuid
            AND left(dedupe_key, ${prefix.length}) = ${prefix}
          RETURNING id
        `
      : await sql<{ id: string }[]>`
          DELETE FROM public.notification_outbox
          WHERE status = 'pending'
            AND sent_at IS NULL
            AND left(dedupe_key, ${prefix.length}) = ${prefix}
          RETURNING id
        `;
  return rows.length;
}
