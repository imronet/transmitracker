import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  recomputeCalibrationFromHistory,
  resolveServiceDay,
  type CalibrationConfigInput,
  type CalibrationObservationInput,
  type CalibrationUpdateResult,
  type HolidayOverride
} from "@transmitracker/core";
import { listHolidayOverrides } from "./commutes.js";
import { normalizeJsonObject, toJsonbText } from "./jsonb.js";
import type { DbSql } from "./outbox.js";
import type {
  CommuteLegRow,
  CommutePlanTodayRow,
  DayGroup,
  LegCalibrationStateRow,
  LegObservationRow,
  NotificationChannelRow,
  RouteLegProfileRow,
  TelegramPairTokenRow,
  TransitSystem,
  TripCheckinRow
} from "./schema.js";

export const DEFAULT_PAIRING_TTL_MINUTES = 15;
export const PAIRING_CODE_LENGTH = 8;
export const SELF_SERVICE_PAIRING_TTL_MINUTES = 10;
export const SELF_SERVICE_PAIRING_CODE_LENGTH = 6;

// 32-character unambiguous uppercase alphabet (excludes 0/O and 1/I).
// Because 256 is an exact multiple of 32, `(byte & 31)` is strictly uniform.
const PAIRING_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export interface TelegramPairingRequest {
  channelId: string;
  pairingCode: string;
  expiresAt: Date;
}

export interface TelegramPairTokenResult {
  code: string;
  tokenHash: string;
  expiresAt: Date;
}

export interface TelegramPairingChatInfo {
  chatId: string;
  username?: string | null | undefined;
  firstName?: string | null | undefined;
}

export interface RecordTripCheckinInput {
  userId?: string | undefined;
  planId: string;
  eventKey: string;
  legId?: string | null | undefined;
  recordedAt?: Date | undefined;
  telegramCallbackId?: string | null | undefined;
}

export interface RecordTripCheckinResult {
  inserted: boolean;
  row: TripCheckinRow;
}

export interface PlanCheckinRouteInfo {
  route_id: string;
  short_name: string;
  rider_codes: string[];
  system: TransitSystem;
}

export interface PlanCheckinContext {
  plan: CommutePlanTodayRow;
  commuteName: string;
  dayGroup: DayGroup;
  legs: CommuteLegRow[];
  routesById: Record<string, PlanCheckinRouteInfo>;
  legProfiles: RouteLegProfileRow[];
}

export interface RecordLegObservationInput {
  userId?: string | undefined;
  planId?: string | null | undefined;
  legId: string;
  dayGroup: DayGroup;
  hourBucket: number;
  rawMinutes: number;
  schedMinutes: number;
  recordedAt?: Date | undefined;
  initialBiasMin?: number | undefined;
  calibrationConfig?: CalibrationConfigInput | undefined;
}

export interface RecordLegObservationResult {
  observation: LegObservationRow;
  calibrationState: LegCalibrationStateRow;
  updateResult: CalibrationUpdateResult;
}

/**
 * Computes the SHA-256 hex digest of a normalized (trimmed uppercase) pairing code.
 */
export function hashPairingCode(code: string): string {
  const normalized = code.trim().toUpperCase();
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

function generatePairingCode(length = PAIRING_CODE_LENGTH): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    const byte = bytes[i] ?? 0;
    out += PAIRING_ALPHABET[byte & 31] ?? "A";
  }
  return out;
}

function isDayGroup(value: unknown): value is DayGroup {
  return value === "weekday" || value === "saturday" || value === "sunday_holiday";
}

function normalizeChannelRow(row: NotificationChannelRow): NotificationChannelRow {
  return {
    ...row,
    destination_json: normalizeJsonObject(row.destination_json)
  };
}

function roundPositiveMinutes(value: number, fieldName: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${fieldName} must be a positive finite number, received: ${String(value)}`);
  }
  return Math.max(0.01, Math.round(value * 100) / 100);
}

/**
 * Generates a cryptographically random one-time pairing code and persists ONLY
 * its SHA-256 hash and expiration timestamp in `public.notification_channels`
 * bound to `userId` (or the active owner in `public.authorized_users` when omitted).
 */
export async function createTelegramPairingRequest(
  sql: DbSql,
  ttlMinutes = DEFAULT_PAIRING_TTL_MINUTES,
  now: Date = new Date(),
  userId?: string
): Promise<TelegramPairingRequest> {
  if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0) {
    throw new RangeError(`ttlMinutes must be a positive finite number, received: ${String(ttlMinutes)}`);
  }

  let resolvedUserId = userId?.trim() || null;
  if (resolvedUserId === null) {
    const ownerRows = await sql<{ user_id: string }[]>`
      SELECT user_id
      FROM public.authorized_users
      WHERE role = 'owner'
        AND status = 'active'
      ORDER BY created_at ASC, user_id ASC
      LIMIT 1
    `;
    resolvedUserId = ownerRows[0]?.user_id ?? null;
  }

  if (resolvedUserId === null) {
    throw new Error(
      "Cannot create Telegram pairing request: provide userId or seed an active owner in public.authorized_users."
    );
  }

  const pairingCode = generatePairingCode(PAIRING_CODE_LENGTH);
  const pairingCodeHash = hashPairingCode(pairingCode);
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000);
  const expiresAtIso = expiresAt.toISOString();

  const rows = await sql<{ id: string }[]>`
    INSERT INTO public.notification_channels (
      user_id,
      type,
      destination_json,
      pairing_code_hash,
      pairing_expires_at,
      verified,
      active,
      updated_at
    )
    VALUES (
      ${resolvedUserId}::uuid,
      'telegram',
      '{}'::jsonb,
      ${pairingCodeHash},
      ${expiresAtIso}::timestamptz,
      false,
      true,
      now()
    )
    RETURNING id
  `;

  const row = rows[0];
  if (!row) {
    throw new Error("Failed to create Telegram pairing request in notification_channels.");
  }

  return {
    channelId: row.id,
    pairingCode,
    expiresAt
  };
}

/**
 * Completes a one-time Telegram pairing request by comparing the SHA-256 hash of
 * `rawCode` against unexpired unverified Telegram channels using `crypto.timingSafeEqual`.
 * Enforces strict multi-tenant chat ownership:
 * - Rejects pairing if `chatId` is already verified and active for a DIFFERENT `user_id`.
 * - Deactivates any prior active verified Telegram channel for the SAME `user_id` and `chatId`
 *   before activating the new channel so re-pairing never collides on the unique index.
 * Atomically marks the channel verified, stores chat metadata in `destination_json`,
 * and clears `pairing_code_hash` and `pairing_expires_at` so the code cannot be replayed.
 */
export async function completeTelegramPairing(
  sql: DbSql,
  rawCode: string,
  chatInfo: TelegramPairingChatInfo,
  now: Date = new Date()
): Promise<NotificationChannelRow | null> {
  const normalizedCode = rawCode.trim().toUpperCase();
  const normalizedChatId = chatInfo.chatId.trim();
  if (normalizedCode.length === 0 || normalizedChatId.length === 0) {
    return null;
  }

  const candidateHashHex = hashPairingCode(normalizedCode);
  const candidateBuf = Buffer.from(candidateHashHex, "hex");
  const nowIso = now.toISOString();

  const execute = async (tx: DbSql): Promise<NotificationChannelRow | null> => {
    const candidates = await tx<NotificationChannelRow[]>`
      SELECT nc.*
      FROM public.notification_channels AS nc
      WHERE nc.type = 'telegram'
        AND nc.verified = false
        AND nc.active = true
        AND nc.pairing_code_hash IS NOT NULL
        AND nc.pairing_expires_at IS NOT NULL
        AND nc.pairing_expires_at > ${nowIso}::timestamptz
        AND NOT EXISTS (
          SELECT 1
          FROM public.authorized_users AS u
          WHERE u.user_id = nc.user_id
            AND u.status <> 'active'
        )
      ORDER BY nc.updated_at DESC, nc.id ASC
    `;

    let matched: NotificationChannelRow | null = null;
    for (const row of candidates) {
      const storedHash = row.pairing_code_hash;
      if (storedHash === null || !SHA256_HEX_PATTERN.test(storedHash)) {
        continue;
      }
      const storedBuf = Buffer.from(storedHash, "hex");
      if (storedBuf.length === candidateBuf.length && timingSafeEqual(storedBuf, candidateBuf)) {
        matched = row;
        break;
      }
    }

    if (!matched || matched.pairing_code_hash === null) {
      return null;
    }

    // Prevent cross-tenant Telegram chat hijacking: a verified active chat_id owned
    // by another user cannot be bound to this user.
    const existingForChat = await tx<{ id: string; user_id: string }[]>`
      SELECT id, user_id
      FROM public.notification_channels
      WHERE type = 'telegram'
        AND active = true
        AND verified = true
        AND (
          CASE
            WHEN jsonb_typeof(destination_json) = 'object'
              THEN destination_json ->> 'chat_id'
            WHEN jsonb_typeof(destination_json) = 'string'
              AND left(btrim(destination_json #>> '{}'), 1) = '{'
              THEN ((destination_json #>> '{}')::jsonb) ->> 'chat_id'
            ELSE NULL
          END
        ) = ${normalizedChatId}
    `;

    for (const row of existingForChat) {
      if (row.user_id !== matched.user_id) {
        return null;
      }
    }

    // Deactivate prior verified rows for the SAME user + chat_id so re-pairing succeeds cleanly
    if (existingForChat.length > 0) {
      await tx`
        UPDATE public.notification_channels
        SET active = false, updated_at = now()
        WHERE user_id = ${matched.user_id}::uuid
          AND id <> ${matched.id}::uuid
          AND type = 'telegram'
          AND active = true
          AND verified = true
          AND (
            CASE
              WHEN jsonb_typeof(destination_json) = 'object'
                THEN destination_json ->> 'chat_id'
              WHEN jsonb_typeof(destination_json) = 'string'
                AND left(btrim(destination_json #>> '{}'), 1) = '{'
                THEN ((destination_json #>> '{}')::jsonb) ->> 'chat_id'
              ELSE NULL
            END
          ) = ${normalizedChatId}
      `;
    }

    const destinationJson = toJsonbText({
      chat_id: normalizedChatId,
      username: chatInfo.username ?? null,
      first_name: chatInfo.firstName ?? null,
      paired_at: nowIso
    });

    const updated = await tx<NotificationChannelRow[]>`
      UPDATE public.notification_channels
      SET
        verified = true,
        active = true,
        destination_json = (${destinationJson}::text)::jsonb,
        pairing_code_hash = NULL,
        pairing_expires_at = NULL,
        last_error = NULL,
        updated_at = now()
      WHERE id = ${matched.id}::uuid
        AND type = 'telegram'
        AND verified = false
        AND active = true
        AND pairing_code_hash = ${matched.pairing_code_hash}
        AND pairing_expires_at > ${nowIso}::timestamptz
      RETURNING *
    `;

    const row = updated[0];
    return row ? normalizeChannelRow(row) : null;
  };

  if (typeof (sql as unknown as { begin?: unknown }).begin === "function") {
    return sql.begin(async (txSql) => execute(txSql as unknown as DbSql));
  }
  return execute(sql);
}

/**
 * Generates a cryptographically random 6-character self-service Telegram linking code
 * (10-minute default TTL) and persists ONLY its SHA-256 hash into `public.telegram_pair_tokens`.
 */
export async function createTelegramPairToken(
  sql: DbSql,
  userId: string,
  ttlMinutes = SELF_SERVICE_PAIRING_TTL_MINUTES,
  now: Date = new Date()
): Promise<TelegramPairTokenResult> {
  const normalizedUserId = userId.trim();
  if (normalizedUserId.length === 0) {
    throw new RangeError("userId must be a non-empty UUID string.");
  }
  if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0) {
    throw new RangeError(
      `ttlMinutes must be a positive finite number, received: ${String(ttlMinutes)}`
    );
  }

  const code = generatePairingCode(SELF_SERVICE_PAIRING_CODE_LENGTH);
  const tokenHash = hashPairingCode(code);
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000);
  const expiresAtIso = expiresAt.toISOString();

  await sql`
    INSERT INTO public.telegram_pair_tokens (
      token_hash,
      user_id,
      expires_at
    )
    VALUES (
      ${tokenHash},
      ${normalizedUserId}::uuid,
      ${expiresAtIso}::timestamptz
    )
  `;

  return {
    code,
    tokenHash,
    expiresAt
  };
}

/**
 * Atomically consumes a one-time self-service code from `public.telegram_pair_tokens`
 * (via `/vincular <CODE>`), marks it used, and upserts a verified active Telegram channel
 * for the token's owning `user_id` into `public.notification_channels`.
 *
 * Security invariants:
 * - Constant-time SHA-256 comparison (`crypto.timingSafeEqual`).
 * - Rejects expired, already-used, unknown, or suspended-user tokens.
 * - Rejects cross-user `chat_id` hijacking without leaking account details.
 */
export async function consumeTelegramPairToken(
  sql: DbSql,
  rawCode: string,
  chatInfo: TelegramPairingChatInfo,
  now: Date = new Date()
): Promise<NotificationChannelRow | null> {
  const normalizedCode = rawCode.trim().toUpperCase();
  const normalizedChatId = chatInfo.chatId.trim();
  if (normalizedCode.length === 0 || normalizedChatId.length === 0) {
    return null;
  }

  const candidateHashHex = hashPairingCode(normalizedCode);
  const candidateBuf = Buffer.from(candidateHashHex, "hex");
  const nowIso = now.toISOString();

  const execute = async (tx: DbSql): Promise<NotificationChannelRow | null> => {
    const candidates = await tx<TelegramPairTokenRow[]>`
      SELECT t.*
      FROM public.telegram_pair_tokens AS t
      INNER JOIN public.authorized_users AS u
        ON u.user_id = t.user_id
       AND u.status = 'active'
      WHERE t.used_at IS NULL
        AND t.expires_at > ${nowIso}::timestamptz
      ORDER BY t.created_at DESC
    `;

    let matched: TelegramPairTokenRow | null = null;
    for (const row of candidates) {
      const storedHash = row.token_hash;
      if (!SHA256_HEX_PATTERN.test(storedHash)) {
        continue;
      }
      const storedBuf = Buffer.from(storedHash, "hex");
      if (storedBuf.length === candidateBuf.length && timingSafeEqual(storedBuf, candidateBuf)) {
        matched = row;
        break;
      }
    }

    if (!matched) {
      return null;
    }

    // Prevent cross-user Telegram chat hijacking
    const existingForChat = await tx<{ id: string; user_id: string }[]>`
      SELECT id, user_id
      FROM public.notification_channels
      WHERE type = 'telegram'
        AND active = true
        AND verified = true
        AND (
          CASE
            WHEN jsonb_typeof(destination_json) = 'object'
              THEN destination_json ->> 'chat_id'
            WHEN jsonb_typeof(destination_json) = 'string'
              AND left(btrim(destination_json #>> '{}'), 1) = '{'
              THEN ((destination_json #>> '{}')::jsonb) ->> 'chat_id'
            ELSE NULL
          END
        ) = ${normalizedChatId}
    `;

    for (const row of existingForChat) {
      if (row.user_id !== matched.user_id) {
        return null;
      }
    }

    // Atomically mark the one-time token used so concurrent/replay attempts fail
    const consumed = await tx<{ token_hash: string }[]>`
      UPDATE public.telegram_pair_tokens
      SET used_at = ${nowIso}::timestamptz
      WHERE token_hash = ${matched.token_hash}
        AND used_at IS NULL
        AND expires_at > ${nowIso}::timestamptz
      RETURNING token_hash
    `;
    if (consumed.length === 0) {
      return null;
    }

    const destinationJson = toJsonbText({
      chat_id: normalizedChatId,
      username: chatInfo.username ?? null,
      first_name: chatInfo.firstName ?? null,
      paired_at: nowIso
    });

    const existingUserChannels = await tx<{ id: string }[]>`
      SELECT id
      FROM public.notification_channels
      WHERE user_id = ${matched.user_id}::uuid
        AND type = 'telegram'
      ORDER BY verified DESC, active DESC, updated_at DESC, id ASC
    `;

    const primaryChannelId = existingUserChannels[0]?.id ?? null;

    if (primaryChannelId !== null) {
      if (existingUserChannels.length > 1) {
        await tx`
          UPDATE public.notification_channels
          SET active = false, updated_at = now()
          WHERE user_id = ${matched.user_id}::uuid
            AND type = 'telegram'
            AND id <> ${primaryChannelId}::uuid
            AND active = true
        `;
      }

      const updated = await tx<NotificationChannelRow[]>`
        UPDATE public.notification_channels
        SET
          destination_json = (${destinationJson}::text)::jsonb,
          verified = true,
          active = true,
          pairing_code_hash = NULL,
          pairing_expires_at = NULL,
          last_error = NULL,
          updated_at = now()
        WHERE id = ${primaryChannelId}::uuid
          AND user_id = ${matched.user_id}::uuid
        RETURNING *
      `;
      const row = updated[0];
      return row ? normalizeChannelRow(row) : null;
    }

    const inserted = await tx<NotificationChannelRow[]>`
      INSERT INTO public.notification_channels (
        user_id,
        type,
        destination_json,
        verified,
        active,
        updated_at
      )
      VALUES (
        ${matched.user_id}::uuid,
        'telegram',
        (${destinationJson}::text)::jsonb,
        true,
        true,
        now()
      )
      RETURNING *
    `;

    const row = inserted[0];
    return row ? normalizeChannelRow(row) : null;
  };

  if (typeof (sql as unknown as { begin?: unknown }).begin === "function") {
    return sql.begin(async (txSql) => execute(txSql as unknown as DbSql));
  }
  return execute(sql);
}

/**
 * Finds an active and verified Telegram channel matching the given `chatId`
 * for a non-suspended user.
 * Supports standard JSONB object rows and defensively tolerates legacy
 * double-serialized JSONB string rows during rollout.
 */
export async function findVerifiedTelegramChannelByChatId(
  sql: DbSql,
  chatId: string
): Promise<NotificationChannelRow | null> {
  const normalizedChatId = chatId.trim();
  if (normalizedChatId.length === 0) {
    return null;
  }

  const rows = await sql<NotificationChannelRow[]>`
    SELECT nc.*
    FROM public.notification_channels AS nc
    WHERE nc.type = 'telegram'
      AND nc.active = true
      AND nc.verified = true
      AND NOT EXISTS (
        SELECT 1
        FROM public.authorized_users AS u
        WHERE u.user_id = nc.user_id
          AND u.status <> 'active'
      )
      AND (
        CASE
          WHEN jsonb_typeof(nc.destination_json) = 'object'
            THEN nc.destination_json ->> 'chat_id'
          WHEN jsonb_typeof(nc.destination_json) = 'string'
            AND left(btrim(nc.destination_json #>> '{}'), 1) = '{'
            THEN ((nc.destination_json #>> '{}')::jsonb) ->> 'chat_id'
          ELSE NULL
        END
      ) = ${normalizedChatId}
    ORDER BY nc.updated_at DESC, nc.id ASC
    LIMIT 1
  `;
  const row = rows[0];
  return row ? normalizeChannelRow(row) : null;
}

/**
 * Re-verifies directly against the database that a Telegram channel is still
 * `active = true`, `verified = true`, and belongs to a non-suspended user
 * right before outbound delivery.
 */
export async function getVerifiedTelegramChannelById(
  sql: DbSql,
  channelId: string
): Promise<NotificationChannelRow | null> {
  const rows = await sql<NotificationChannelRow[]>`
    SELECT nc.*
    FROM public.notification_channels AS nc
    WHERE nc.id = ${channelId}::uuid
      AND nc.type = 'telegram'
      AND nc.active = true
      AND nc.verified = true
      AND NOT EXISTS (
        SELECT 1
        FROM public.authorized_users AS u
        WHERE u.user_id = nc.user_id
          AND u.status <> 'active'
      )
    LIMIT 1
  `;
  const row = rows[0];
  return row ? normalizeChannelRow(row) : null;
}

/**
 * Idempotently records a 1-tap user check-in in `public.trip_checkins`.
 * Returns `{ inserted: true, row }` on first insert, or `{ inserted: false, row }`
 * with the original row on duplicate `(plan_id, event_key)`.
 */
export async function recordTripCheckin(
  sql: DbSql,
  input: RecordTripCheckinInput
): Promise<RecordTripCheckinResult> {
  const legId = input.legId ?? null;
  const recordedAtIso = (input.recordedAt ?? new Date()).toISOString();
  const callbackId = input.telegramCallbackId ?? null;
  const explicitUserId = input.userId ?? null;

  const insertedRows = await sql<TripCheckinRow[]>`
    INSERT INTO public.trip_checkins (
      user_id,
      plan_id,
      event_key,
      leg_id,
      recorded_at,
      telegram_callback_id
    )
    VALUES (
      COALESCE(
        ${explicitUserId}::uuid,
        (SELECT p.user_id FROM public.commute_plans_today AS p WHERE p.id = ${input.planId}::uuid)
      ),
      ${input.planId}::uuid,
      ${input.eventKey},
      ${legId}::uuid,
      ${recordedAtIso}::timestamptz,
      ${callbackId}
    )
    ON CONFLICT (plan_id, event_key) DO NOTHING
    RETURNING *
  `;

  const insertedRow = insertedRows[0];
  if (insertedRow) {
    return { inserted: true, row: insertedRow };
  }

  const existingRows = await sql<TripCheckinRow[]>`
    SELECT *
    FROM public.trip_checkins
    WHERE plan_id = ${input.planId}::uuid
      AND event_key = ${input.eventKey}
    LIMIT 1
  `;
  const existingRow = existingRows[0];
  if (!existingRow) {
    throw new Error(
      `Failed to resolve trip_checkins row for plan ${input.planId} and event_key ${input.eventKey}.`
    );
  }
  return { inserted: false, row: existingRow };
}

/**
 * Lists all recorded check-ins for a daily commute plan ordered chronologically.
 * When `userId` is provided, strictly scopes results to that user.
 */
export async function listTripCheckins(
  sql: DbSql,
  planId: string,
  userId?: string
): Promise<TripCheckinRow[]> {
  if (userId !== undefined) {
    return sql<TripCheckinRow[]>`
      SELECT *
      FROM public.trip_checkins
      WHERE plan_id = ${planId}::uuid
        AND user_id = ${userId}::uuid
      ORDER BY recorded_at ASC, id ASC
    `;
  }

  return sql<TripCheckinRow[]>`
    SELECT *
    FROM public.trip_checkins
    WHERE plan_id = ${planId}::uuid
    ORDER BY recorded_at ASC, id ASC
  `;
}

/**
 * Loads the daily plan, commute name, ordered commute legs, tracked route labels,
 * and matching `route_leg_profiles` for a check-in callback.
 * When `userId` is provided, strictly verifies the plan and commute belong to `userId`.
 */
export async function getPlanContextForCheckin(
  sql: DbSql,
  planId: string,
  userId?: string
): Promise<PlanCheckinContext | null> {
  interface PlanJoinRow extends CommutePlanTodayRow {
    commute_name: string;
  }

  const planRows =
    userId !== undefined
      ? await sql<PlanJoinRow[]>`
          SELECT
            p.id,
            p.user_id,
            p.commute_id,
            p.service_date::text AS service_date,
            p.computed_leave_at,
            p.mode,
            p.breakdown_json,
            p.updated_at,
            c.name AS commute_name
          FROM public.commute_plans_today AS p
          INNER JOIN public.commutes AS c
            ON c.id = p.commute_id
          WHERE p.id = ${planId}::uuid
            AND p.user_id = ${userId}::uuid
            AND c.user_id = ${userId}::uuid
          LIMIT 1
        `
      : await sql<PlanJoinRow[]>`
          SELECT
            p.id,
            p.user_id,
            p.commute_id,
            p.service_date::text AS service_date,
            p.computed_leave_at,
            p.mode,
            p.breakdown_json,
            p.updated_at,
            c.name AS commute_name
          FROM public.commute_plans_today AS p
          INNER JOIN public.commutes AS c
            ON c.id = p.commute_id
          WHERE p.id = ${planId}::uuid
          LIMIT 1
        `;

  const planRow = planRows[0];
  if (!planRow) {
    return null;
  }

  const breakdown = normalizeJsonObject(planRow.breakdown_json);
  const serviceDayObj = breakdown.serviceDay;
  const embeddedDayGroup =
    serviceDayObj && typeof serviceDayObj === "object"
      ? (serviceDayObj as Record<string, unknown>).dayGroup
      : undefined;

  let dayGroup: DayGroup;
  if (isDayGroup(embeddedDayGroup)) {
    dayGroup = embeddedDayGroup;
  } else {
    const rawOverrides = await listHolidayOverrides(sql, planRow.user_id);
    const overrides: HolidayOverride[] = rawOverrides.map((row) => ({
      holidayDate: row.holiday_date,
      isHoliday: row.is_holiday,
      reason: row.reason,
      cicloviaOverride: row.ciclovia_override
    }));
    dayGroup = resolveServiceDay(planRow.service_date, overrides).dayGroup;
  }

  const legs = await sql<CommuteLegRow[]>`
    SELECT *
    FROM public.commute_legs
    WHERE commute_id = ${planRow.commute_id}::uuid
      AND user_id = ${planRow.user_id}::uuid
    ORDER BY seq ASC
  `;

  const routeIds = new Set<string>();
  const transitTuplesMap = new Map<
    string,
    { route_id: string; origin_stop_id: string; dest_stop_id: string }
  >();

  for (const leg of legs) {
    if (leg.route_id !== null) {
      routeIds.add(leg.route_id);
    }
    if (
      leg.leg_type === "transit" &&
      leg.route_id !== null &&
      leg.origin_stop_id !== null &&
      leg.dest_stop_id !== null
    ) {
      const key = `${leg.route_id}|${leg.origin_stop_id}|${leg.dest_stop_id}`;
      if (!transitTuplesMap.has(key)) {
        transitTuplesMap.set(key, {
          route_id: leg.route_id,
          origin_stop_id: leg.origin_stop_id,
          dest_stop_id: leg.dest_stop_id
        });
      }
    }
  }

  const routeIdsArray = Array.from(routeIds);
  const transitTuplesArray = Array.from(transitTuplesMap.values());
  const routeIdsJson = toJsonbText(routeIdsArray);
  const transitTuplesJson = toJsonbText(transitTuplesArray);

  const [routeRows, legProfiles] = await Promise.all([
    routeIdsArray.length > 0
      ? sql<PlanCheckinRouteInfo[]>`
          SELECT route_id, short_name, rider_codes, system
          FROM public.tracked_routes
          WHERE route_id IN (
            SELECT value
            FROM jsonb_array_elements_text((${routeIdsJson}::text)::jsonb)
          )
        `
      : Promise.resolve([] as PlanCheckinRouteInfo[]),
    transitTuplesArray.length > 0
      ? sql<RouteLegProfileRow[]>`
          SELECT p.*
          FROM public.route_leg_profiles AS p
          INNER JOIN jsonb_to_recordset((${transitTuplesJson}::text)::jsonb) AS t(
            route_id text,
            origin_stop_id text,
            dest_stop_id text
          )
            ON p.route_id = t.route_id
           AND p.origin_stop_id = t.origin_stop_id
           AND p.dest_stop_id = t.dest_stop_id
          WHERE p.day_group = ${dayGroup}
          ORDER BY p.route_id ASC, p.origin_stop_id ASC, p.dest_stop_id ASC, p.hour_bucket ASC
        `
      : Promise.resolve([] as RouteLegProfileRow[])
  ]);

  const routesById: Record<string, PlanCheckinRouteInfo> = {};
  for (const route of routeRows) {
    routesById[route.route_id] = route;
  }

  const plan: CommutePlanTodayRow = {
    id: planRow.id,
    user_id: planRow.user_id,
    commute_id: planRow.commute_id,
    service_date: planRow.service_date,
    computed_leave_at: planRow.computed_leave_at,
    mode: planRow.mode,
    breakdown_json: breakdown,
    updated_at: planRow.updated_at
  };

  return {
    plan,
    commuteName: planRow.commute_name,
    dayGroup,
    legs,
    routesById,
    legProfiles
  };
}

/**
 * Classifies and inserts a completed transit leg observation into `public.leg_observations`,
 * replays the chronological observation history for `(leg_id, day_group, hour_bucket)` through
 * `recomputeCalibrationFromHistory()` from `@transmitracker/core`, and atomically upserts
 * `public.leg_calibration_state` with exact `n_valid`, `ewma_bias_min`, `robust_sigma_min`,
 * and `rolling_p85_min`.
 * Enforces `user_id` ownership whenever `input.userId` is provided.
 */
export async function recordLegObservationAndRecalibrate(
  sql: DbSql,
  input: RecordLegObservationInput
): Promise<RecordLegObservationResult> {
  if (!Number.isInteger(input.hourBucket) || input.hourBucket < 0 || input.hourBucket > 23) {
    throw new RangeError(`hourBucket must be an integer 0..23, received: ${String(input.hourBucket)}`);
  }

  const rawMinutes = roundPositiveMinutes(input.rawMinutes, "rawMinutes");
  const schedMinutes = roundPositiveMinutes(input.schedMinutes, "schedMinutes");
  const recordedAtIso = (input.recordedAt ?? new Date()).toISOString();
  const planId = input.planId ?? null;

  const execute = async (tx: DbSql): Promise<RecordLegObservationResult> => {
    const legOwnerRows = await tx<{ user_id: string }[]>`
      SELECT user_id
      FROM public.commute_legs
      WHERE id = ${input.legId}::uuid
      LIMIT 1
    `;
    const legOwnerUserId = legOwnerRows[0]?.user_id;
    if (!legOwnerUserId) {
      throw new Error(`Commute leg ${input.legId} not found.`);
    }
    if (input.userId !== undefined && legOwnerUserId !== input.userId) {
      throw new Error(`Unauthorized: commute leg ${input.legId} does not belong to user ${input.userId}.`);
    }

    const historyRows = await tx<LegObservationRow[]>`
      SELECT *
      FROM public.leg_observations
      WHERE leg_id = ${input.legId}::uuid
        AND user_id = ${legOwnerUserId}::uuid
        AND day_group = ${input.dayGroup}
        AND hour_bucket = ${input.hourBucket}
      ORDER BY recorded_at ASC, id ASC
    `;

    const observations: CalibrationObservationInput[] = historyRows.map((row) => ({
      rawMinutes: Number(row.raw_minutes),
      schedMinutes: Number(row.sched_minutes)
    }));
    observations.push({ rawMinutes, schedMinutes });

    const replayed = recomputeCalibrationFromHistory(
      observations,
      input.initialBiasMin,
      input.calibrationConfig
    );
    const updateResult = replayed.results[replayed.results.length - 1];
    if (!updateResult) {
      throw new Error("Calibration replay did not produce an update result.");
    }

    const insertedObsRows = await tx<LegObservationRow[]>`
      INSERT INTO public.leg_observations (
        user_id,
        plan_id,
        leg_id,
        day_group,
        hour_bucket,
        raw_minutes,
        sched_minutes,
        status,
        recorded_at
      )
      VALUES (
        ${legOwnerUserId}::uuid,
        ${planId}::uuid,
        ${input.legId}::uuid,
        ${input.dayGroup},
        ${input.hourBucket},
        ${rawMinutes.toFixed(2)}::numeric(6,2),
        ${schedMinutes.toFixed(2)}::numeric(6,2),
        ${updateResult.status},
        ${recordedAtIso}::timestamptz
      )
      RETURNING *
    `;

    const observation = insertedObsRows[0];
    if (!observation) {
      throw new Error(`Failed to insert leg_observations for leg ${input.legId}.`);
    }

    const ewmaBiasStr = replayed.state.ewmaBiasMin.toFixed(2);
    const robustSigmaStr = replayed.state.robustSigmaMin.toFixed(2);
    const rollingP85Str =
      replayed.state.rollingP85Min !== null
        ? replayed.state.rollingP85Min.toFixed(2)
        : null;

    const upsertedStateRows = await tx<LegCalibrationStateRow[]>`
      INSERT INTO public.leg_calibration_state (
        user_id,
        leg_id,
        day_group,
        hour_bucket,
        n_valid,
        ewma_bias_min,
        robust_sigma_min,
        rolling_p85_min,
        updated_at
      )
      VALUES (
        ${legOwnerUserId}::uuid,
        ${input.legId}::uuid,
        ${input.dayGroup},
        ${input.hourBucket},
        ${replayed.state.nValid},
        ${ewmaBiasStr}::numeric(6,2),
        ${robustSigmaStr}::numeric(6,2),
        ${rollingP85Str}::numeric(6,2),
        now()
      )
      ON CONFLICT (leg_id, day_group, hour_bucket) DO UPDATE SET
        n_valid = EXCLUDED.n_valid,
        ewma_bias_min = EXCLUDED.ewma_bias_min,
        robust_sigma_min = EXCLUDED.robust_sigma_min,
        rolling_p85_min = EXCLUDED.rolling_p85_min,
        updated_at = now()
      RETURNING *
    `;

    const calibrationState = upsertedStateRows[0];
    if (!calibrationState) {
      throw new Error(`Failed to upsert leg_calibration_state for leg ${input.legId}.`);
    }

    return {
      observation,
      calibrationState,
      updateResult
    };
  };

  if (typeof (sql as unknown as { begin?: unknown }).begin === "function") {
    return sql.begin(async (txSql) => execute(txSql as unknown as DbSql));
  }
  return execute(sql);
}
