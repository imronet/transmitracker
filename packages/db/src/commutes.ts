import { normalizeJsonObject, toJsonbText } from "./jsonb.js";
import type { DbSql } from "./outbox.js";
import type {
  CommuteLegRow,
  CommutePlanTodayRow,
  CommuteRow,
  DayGroup,
  HolidayOverrideRow,
  JsonObject,
  LegCalibrationStateRow,
  NotificationChannelRow,
  PlanMode,
  RouteLegProfileRow,
  TransitSystem
} from "./schema.js";

export interface CommuteWithLegs {
  commute: CommuteRow;
  legs: CommuteLegRow[];
}

export interface TrackedRouteInfo {
  route_id: string;
  short_name: string;
  system: TransitSystem;
}

export interface EvaluationContext {
  dayGroup: DayGroup;
  commutes: CommuteWithLegs[];
  routesById: Record<string, TrackedRouteInfo>;
  legProfiles: RouteLegProfileRow[];
  calibrationStates: LegCalibrationStateRow[];
  holidayOverrides: HolidayOverrideRow[];
  activeChannels: NotificationChannelRow[];
  skippedCommuteIds: string[];
}

export interface UpsertCommutePlanTodayInput {
  userId?: string | undefined;
  commuteId: string;
  serviceDate: string;
  computedLeaveAt: Date;
  mode: PlanMode;
  breakdownJson: JsonObject;
}

/**
 * Lists configured Colombia calendar holiday overrides ordered chronologically.
 * When `userId` is provided, strictly scopes results to that user.
 */
export async function listHolidayOverrides(
  sql: DbSql,
  userId?: string
): Promise<HolidayOverrideRow[]> {
  if (userId !== undefined) {
    return sql<HolidayOverrideRow[]>`
      SELECT
        user_id,
        holiday_date::text AS holiday_date,
        is_holiday,
        reason,
        ciclovia_override
      FROM public.holiday_overrides
      WHERE user_id = ${userId}::uuid
      ORDER BY holiday_date ASC
    `;
  }

  return sql<HolidayOverrideRow[]>`
    SELECT
      user_id,
      holiday_date::text AS holiday_date,
      is_holiday,
      reason,
      ciclovia_override
    FROM public.holiday_overrides
    ORDER BY user_id ASC, holiday_date ASC
  `;
}

/**
 * Lists commute IDs whose plan on `serviceDate` already has a `'skipped'`
 * check-in in `public.trip_checkins`.
 * When `userId` is provided, strictly scopes results to that user.
 */
export async function listSkippedCommuteIdsForDate(
  sql: DbSql,
  serviceDate: string,
  userId?: string
): Promise<string[]> {
  if (userId !== undefined) {
    const rows = await sql<{ commute_id: string }[]>`
      SELECT DISTINCT p.commute_id
      FROM public.commute_plans_today AS p
      INNER JOIN public.trip_checkins AS tc
        ON tc.plan_id = p.id
      WHERE p.service_date = ${serviceDate}::date
        AND p.user_id = ${userId}::uuid
        AND tc.user_id = ${userId}::uuid
        AND tc.event_key = 'skipped'
      ORDER BY p.commute_id ASC
    `;
    return rows.map((row) => row.commute_id);
  }

  const rows = await sql<{ commute_id: string }[]>`
    SELECT DISTINCT p.commute_id
    FROM public.commute_plans_today AS p
    INNER JOIN public.trip_checkins AS tc
      ON tc.plan_id = p.id
    WHERE p.service_date = ${serviceDate}::date
      AND tc.event_key = 'skipped'
    ORDER BY p.commute_id ASC
  `;
  return rows.map((row) => row.commute_id);
}

/**
 * Loads all relational state required for a deterministic schedule evaluation tick
 * for the resolved `dayGroup` (or multiple `dayGroups` when users have differing
 * per-user holiday overrides) using compact, targeted queries:
 * - enabled commutes (excluding suspended users) with ordered `commute_legs` (`seq ASC`)
 * - route system and short_name metadata from shared `tracked_routes`
 * - matching `route_leg_profiles` for the requested day group(s)
 * - matching `leg_calibration_state` for those legs and day group(s)
 * - `holiday_overrides` (scoped to `userId` when provided)
 * - active and verified `notification_channels` (excluding suspended users, scoped to `userId` when provided)
 * - commute IDs marked as `'skipped'` in `trip_checkins` for `serviceDate` (when provided)
 */
export async function loadEvaluationContext(
  sql: DbSql,
  dayGroupOrGroups: DayGroup | readonly DayGroup[],
  serviceDate?: string,
  includeDisabled = false,
  userId?: string
): Promise<EvaluationContext> {
  const dayGroups: DayGroup[] = Array.isArray(dayGroupOrGroups)
    ? Array.from(new Set(dayGroupOrGroups))
    : [dayGroupOrGroups as DayGroup];
  const primaryDayGroup: DayGroup = dayGroups[0] ?? "weekday";
  const dayGroupsJson = toJsonbText(dayGroups);

  const commutesPromise =
    userId !== undefined
      ? includeDisabled
        ? sql<CommuteRow[]>`
            SELECT c.*
            FROM public.commutes AS c
            WHERE c.user_id = ${userId}::uuid
              AND NOT EXISTS (
                SELECT 1
                FROM public.authorized_users AS u
                WHERE u.user_id = c.user_id
                  AND u.status <> 'active'
              )
            ORDER BY c.created_at ASC, c.id ASC
          `
        : sql<CommuteRow[]>`
            SELECT c.*
            FROM public.commutes AS c
            WHERE c.user_id = ${userId}::uuid
              AND c.enabled = true
              AND NOT EXISTS (
                SELECT 1
                FROM public.authorized_users AS u
                WHERE u.user_id = c.user_id
                  AND u.status <> 'active'
              )
            ORDER BY c.created_at ASC, c.id ASC
          `
      : includeDisabled
        ? sql<CommuteRow[]>`
            SELECT c.*
            FROM public.commutes AS c
            WHERE NOT EXISTS (
              SELECT 1
              FROM public.authorized_users AS u
              WHERE u.user_id = c.user_id
                AND u.status <> 'active'
            )
            ORDER BY c.user_id ASC, c.created_at ASC, c.id ASC
          `
        : sql<CommuteRow[]>`
            SELECT c.*
            FROM public.commutes AS c
            WHERE c.enabled = true
              AND NOT EXISTS (
                SELECT 1
                FROM public.authorized_users AS u
                WHERE u.user_id = c.user_id
                  AND u.status <> 'active'
              )
            ORDER BY c.user_id ASC, c.created_at ASC, c.id ASC
          `;

  const channelsPromise =
    userId !== undefined
      ? sql<NotificationChannelRow[]>`
          SELECT nc.*
          FROM public.notification_channels AS nc
          WHERE nc.user_id = ${userId}::uuid
            AND nc.active = true
            AND nc.verified = true
            AND NOT EXISTS (
              SELECT 1
              FROM public.authorized_users AS u
              WHERE u.user_id = nc.user_id
                AND u.status <> 'active'
            )
          ORDER BY nc.updated_at ASC, nc.id ASC
        `
      : sql<NotificationChannelRow[]>`
          SELECT nc.*
          FROM public.notification_channels AS nc
          WHERE nc.active = true
            AND nc.verified = true
            AND NOT EXISTS (
              SELECT 1
              FROM public.authorized_users AS u
              WHERE u.user_id = nc.user_id
                AND u.status <> 'active'
            )
          ORDER BY nc.user_id ASC, nc.updated_at ASC, nc.id ASC
        `;

  const [commuteRows, holidayOverrides, rawActiveChannels, skippedCommuteIds] = await Promise.all([
    commutesPromise,
    listHolidayOverrides(sql, userId),
    channelsPromise,
    serviceDate !== undefined
      ? listSkippedCommuteIdsForDate(sql, serviceDate, userId)
      : Promise.resolve([] as string[])
  ]);

  const activeChannels = rawActiveChannels.map((channel) => ({
    ...channel,
    destination_json: normalizeJsonObject(channel.destination_json)
  }));

  if (commuteRows.length === 0) {
    return {
      dayGroup: primaryDayGroup,
      commutes: [],
      routesById: {},
      legProfiles: [],
      calibrationStates: [],
      holidayOverrides,
      activeChannels,
      skippedCommuteIds
    };
  }

  const commuteIdsJson = toJsonbText(commuteRows.map((c) => c.id));
  const allLegs = await sql<CommuteLegRow[]>`
    SELECT *
    FROM public.commute_legs
    WHERE commute_id IN (
      SELECT value::uuid
      FROM jsonb_array_elements_text((${commuteIdsJson}::text)::jsonb)
    )
    ORDER BY commute_id ASC, seq ASC
  `;

  const legsByCommuteId = new Map<string, CommuteLegRow[]>();
  const referencedRouteIds = new Set<string>();
  const legIds: string[] = [];
  const transitTuplesMap = new Map<
    string,
    { route_id: string; origin_stop_id: string; dest_stop_id: string }
  >();

  for (const leg of allLegs) {
    legIds.push(leg.id);
    const list = legsByCommuteId.get(leg.commute_id) ?? [];
    list.push(leg);
    legsByCommuteId.set(leg.commute_id, list);

    if (leg.route_id !== null) {
      referencedRouteIds.add(leg.route_id);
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

  const routeIdsArray = Array.from(referencedRouteIds);
  const transitTuplesArray = Array.from(transitTuplesMap.values());
  const routeIdsJson = toJsonbText(routeIdsArray);
  const transitTuplesJson = toJsonbText(transitTuplesArray);
  const legIdsJson = toJsonbText(legIds);

  const [routeRows, legProfiles, calibrationStates] = await Promise.all([
    routeIdsArray.length > 0
      ? sql<TrackedRouteInfo[]>`
          SELECT route_id, short_name, system
          FROM public.tracked_routes
          WHERE route_id IN (
            SELECT value
            FROM jsonb_array_elements_text((${routeIdsJson}::text)::jsonb)
          )
        `
      : Promise.resolve([] as TrackedRouteInfo[]),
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
          WHERE p.day_group IN (
            SELECT value
            FROM jsonb_array_elements_text((${dayGroupsJson}::text)::jsonb)
          )
          ORDER BY p.route_id ASC, p.origin_stop_id ASC, p.dest_stop_id ASC, p.day_group ASC, p.hour_bucket ASC
        `
      : Promise.resolve([] as RouteLegProfileRow[]),
    legIds.length > 0
      ? sql<LegCalibrationStateRow[]>`
          SELECT *
          FROM public.leg_calibration_state
          WHERE day_group IN (
            SELECT value
            FROM jsonb_array_elements_text((${dayGroupsJson}::text)::jsonb)
          )
            AND leg_id IN (
              SELECT value::uuid
              FROM jsonb_array_elements_text((${legIdsJson}::text)::jsonb)
            )
          ORDER BY leg_id ASC, day_group ASC, hour_bucket ASC
        `
      : Promise.resolve([] as LegCalibrationStateRow[])
  ]);

  const routesById: Record<string, TrackedRouteInfo> = {};
  for (const route of routeRows) {
    routesById[route.route_id] = route;
  }

  const commutes: CommuteWithLegs[] = commuteRows.map((commute) => ({
    commute,
    legs: legsByCommuteId.get(commute.id) ?? []
  }));

  return {
    dayGroup: primaryDayGroup,
    commutes,
    routesById,
    legProfiles,
    calibrationStates,
    holidayOverrides,
    activeChannels,
    skippedCommuteIds
  };
}

/**
 * Inserts or updates the computed daily schedule plan in `public.commute_plans_today`
 * keyed by `(commute_id, service_date)`.
 */
export async function upsertCommutePlanToday(
  sql: DbSql,
  plan: UpsertCommutePlanTodayInput
): Promise<CommutePlanTodayRow> {
  const computedLeaveIso = plan.computedLeaveAt.toISOString();
  const breakdownJson = toJsonbText(plan.breakdownJson);
  const explicitUserId = plan.userId ?? null;

  const rows = await sql<CommutePlanTodayRow[]>`
    INSERT INTO public.commute_plans_today (
      user_id,
      commute_id,
      service_date,
      computed_leave_at,
      mode,
      breakdown_json,
      updated_at
    )
    VALUES (
      COALESCE(
        ${explicitUserId}::uuid,
        (SELECT c.user_id FROM public.commutes AS c WHERE c.id = ${plan.commuteId}::uuid)
      ),
      ${plan.commuteId}::uuid,
      ${plan.serviceDate}::date,
      ${computedLeaveIso}::timestamptz,
      ${plan.mode},
      (${breakdownJson}::text)::jsonb,
      now()
    )
    ON CONFLICT (commute_id, service_date) DO UPDATE SET
      computed_leave_at = EXCLUDED.computed_leave_at,
      mode = EXCLUDED.mode,
      breakdown_json = EXCLUDED.breakdown_json,
      updated_at = now()
    RETURNING
      id,
      user_id,
      commute_id,
      service_date::text AS service_date,
      computed_leave_at,
      mode,
      breakdown_json,
      updated_at
  `;

  const row = rows[0];
  if (!row) {
    throw new Error(
      `Failed to upsert commute_plans_today for commute ${plan.commuteId} on ${plan.serviceDate}.`
    );
  }
  return {
    ...row,
    breakdown_json: normalizeJsonObject(row.breakdown_json)
  };
}

/**
 * Lists configured commutes (enabled and paused) ordered by creation time.
 * When `userId` is provided, strictly scopes results to that user.
 */
export async function listAllCommutes(
  sql: DbSql,
  userId?: string
): Promise<CommuteRow[]> {
  if (userId !== undefined) {
    return sql<CommuteRow[]>`
      SELECT *
      FROM public.commutes
      WHERE user_id = ${userId}::uuid
      ORDER BY created_at ASC, id ASC
    `;
  }

  return sql<CommuteRow[]>`
    SELECT *
    FROM public.commutes
    ORDER BY created_at ASC, id ASC
  `;
}

/**
 * Fetches a single commute by UUID (optionally scoped to `userId`), or `null` if not found.
 */
export async function getCommuteById(
  sql: DbSql,
  commuteId: string,
  userId?: string
): Promise<CommuteRow | null> {
  if (userId !== undefined) {
    const rows = await sql<CommuteRow[]>`
      SELECT *
      FROM public.commutes
      WHERE id = ${commuteId}::uuid
        AND user_id = ${userId}::uuid
      LIMIT 1
    `;
    return rows[0] ?? null;
  }

  const rows = await sql<CommuteRow[]>`
    SELECT *
    FROM public.commutes
    WHERE id = ${commuteId}::uuid
    LIMIT 1
  `;
  return rows[0] ?? null;
}

/**
 * Lists persisted `public.commute_plans_today` rows for a Bogota `serviceDate`.
 * When `userId` is provided, strictly scopes results to that user.
 */
export async function listCommutePlansForDate(
  sql: DbSql,
  serviceDate: string,
  userId?: string
): Promise<CommutePlanTodayRow[]> {
  const rows =
    userId !== undefined
      ? await sql<CommutePlanTodayRow[]>`
          SELECT
            id,
            user_id,
            commute_id,
            service_date::text AS service_date,
            computed_leave_at,
            mode,
            breakdown_json,
            updated_at
          FROM public.commute_plans_today
          WHERE service_date = ${serviceDate}::date
            AND user_id = ${userId}::uuid
          ORDER BY updated_at DESC, id ASC
        `
      : await sql<CommutePlanTodayRow[]>`
          SELECT
            id,
            user_id,
            commute_id,
            service_date::text AS service_date,
            computed_leave_at,
            mode,
            breakdown_json,
            updated_at
          FROM public.commute_plans_today
          WHERE service_date = ${serviceDate}::date
          ORDER BY updated_at DESC, id ASC
        `;
  return rows.map((row) => ({
    ...row,
    breakdown_json: normalizeJsonObject(row.breakdown_json)
  }));
}

/**
 * Atomically toggles `enabled` (`true` <-> `false`) for a commute and updates `updated_at`.
 * When `userId` is provided, strictly enforces ownership.
 */
export async function toggleCommuteEnabled(
  sql: DbSql,
  commuteId: string,
  userId?: string
): Promise<CommuteRow | null> {
  if (userId !== undefined) {
    const rows = await sql<CommuteRow[]>`
      UPDATE public.commutes
      SET
        enabled = NOT enabled,
        updated_at = now()
      WHERE id = ${commuteId}::uuid
        AND user_id = ${userId}::uuid
      RETURNING *
    `;
    return rows[0] ?? null;
  }

  const rows = await sql<CommuteRow[]>`
    UPDATE public.commutes
    SET
      enabled = NOT enabled,
      updated_at = now()
    WHERE id = ${commuteId}::uuid
    RETURNING *
  `;
  return rows[0] ?? null;
}

export const DEFAULT_ALERT_LEAD_MIN = 30;
export const MIN_ALERT_LEAD_MIN = 0;
export const MAX_ALERT_LEAD_MIN = 180;

export interface UpdateCommuteAlertTimingInput {
  alertLeadMin?: number | undefined;
  alertFixedSec?: number | null | undefined;
}

/**
 * Updates `target_arrival_sec` (0..86399) and `updated_at` for a commute.
 * When `userId` is provided, strictly enforces ownership.
 */
export async function updateCommuteTargetArrivalSec(
  sql: DbSql,
  commuteId: string,
  targetArrivalSec: number,
  userId?: string
): Promise<CommuteRow | null> {
  if (
    !Number.isInteger(targetArrivalSec) ||
    targetArrivalSec < 0 ||
    targetArrivalSec > 86399
  ) {
    throw new RangeError(
      `targetArrivalSec must be an integer 0..86399, received: ${String(targetArrivalSec)}`
    );
  }

  if (userId !== undefined) {
    const rows = await sql<CommuteRow[]>`
      UPDATE public.commutes
      SET
        target_arrival_sec = ${targetArrivalSec},
        updated_at = now()
      WHERE id = ${commuteId}::uuid
        AND user_id = ${userId}::uuid
      RETURNING *
    `;
    return rows[0] ?? null;
  }

  const rows = await sql<CommuteRow[]>`
    UPDATE public.commutes
    SET
      target_arrival_sec = ${targetArrivalSec},
      updated_at = now()
    WHERE id = ${commuteId}::uuid
    RETURNING *
  `;
  return rows[0] ?? null;
}

/**
 * Updates `target_departure_sec` (0..86399) and `updated_at` for a commute.
 * When `userId` is provided, strictly enforces ownership.
 */
export async function updateCommuteTargetDepartureSec(
  sql: DbSql,
  commuteId: string,
  targetDepartureSec: number,
  userId?: string
): Promise<CommuteRow | null> {
  if (
    !Number.isInteger(targetDepartureSec) ||
    targetDepartureSec < 0 ||
    targetDepartureSec > 86399
  ) {
    throw new RangeError(
      `targetDepartureSec must be an integer 0..86399, received: ${String(targetDepartureSec)}`
    );
  }

  if (userId !== undefined) {
    const rows = await sql<CommuteRow[]>`
      UPDATE public.commutes
      SET
        target_departure_sec = ${targetDepartureSec},
        updated_at = now()
      WHERE id = ${commuteId}::uuid
        AND user_id = ${userId}::uuid
      RETURNING *
    `;
    return rows[0] ?? null;
  }

  const rows = await sql<CommuteRow[]>`
    UPDATE public.commutes
    SET
      target_departure_sec = ${targetDepartureSec},
      updated_at = now()
    WHERE id = ${commuteId}::uuid
    RETURNING *
  `;
  return rows[0] ?? null;
}

/**
 * Updates per-commute alert timing (`alert_lead_min` 0..180 and/or `alert_fixed_sec` 0..86399 | null)
 * and `updated_at` for a commute.
 * When `userId` is provided, strictly enforces ownership.
 */
export async function updateCommuteAlertTiming(
  sql: DbSql,
  commuteId: string,
  input: UpdateCommuteAlertTimingInput,
  userId?: string
): Promise<CommuteRow | null> {
  const hasLead = input.alertLeadMin !== undefined;
  const hasFixed = input.alertFixedSec !== undefined;

  if (!hasLead && !hasFixed) {
    throw new RangeError("At least one of alertLeadMin or alertFixedSec must be provided.");
  }

  if (hasLead) {
    const lead = input.alertLeadMin!;
    if (
      !Number.isInteger(lead) ||
      lead < MIN_ALERT_LEAD_MIN ||
      lead > MAX_ALERT_LEAD_MIN
    ) {
      throw new RangeError(
        `alertLeadMin must be an integer ${String(MIN_ALERT_LEAD_MIN)}..${String(MAX_ALERT_LEAD_MIN)}, received: ${String(lead)}`
      );
    }
  }

  if (hasFixed && input.alertFixedSec !== null) {
    const fixed = input.alertFixedSec!;
    if (!Number.isInteger(fixed) || fixed < 0 || fixed > 86399) {
      throw new RangeError(
        `alertFixedSec must be null or an integer 0..86399, received: ${String(fixed)}`
      );
    }
  }

  if (hasLead && hasFixed) {
    const rows =
      userId !== undefined
        ? await sql<CommuteRow[]>`
            UPDATE public.commutes
            SET
              alert_lead_min = ${input.alertLeadMin!},
              alert_fixed_sec = ${input.alertFixedSec ?? null},
              updated_at = now()
            WHERE id = ${commuteId}::uuid
              AND user_id = ${userId}::uuid
            RETURNING *
          `
        : await sql<CommuteRow[]>`
            UPDATE public.commutes
            SET
              alert_lead_min = ${input.alertLeadMin!},
              alert_fixed_sec = ${input.alertFixedSec ?? null},
              updated_at = now()
            WHERE id = ${commuteId}::uuid
            RETURNING *
          `;
    return rows[0] ?? null;
  }

  if (hasLead) {
    const rows =
      userId !== undefined
        ? await sql<CommuteRow[]>`
            UPDATE public.commutes
            SET
              alert_lead_min = ${input.alertLeadMin!},
              updated_at = now()
            WHERE id = ${commuteId}::uuid
              AND user_id = ${userId}::uuid
            RETURNING *
          `
        : await sql<CommuteRow[]>`
            UPDATE public.commutes
            SET
              alert_lead_min = ${input.alertLeadMin!},
              updated_at = now()
            WHERE id = ${commuteId}::uuid
            RETURNING *
          `;
    return rows[0] ?? null;
  }

  const rows =
    userId !== undefined
      ? await sql<CommuteRow[]>`
          UPDATE public.commutes
          SET
            alert_fixed_sec = ${input.alertFixedSec ?? null},
            updated_at = now()
          WHERE id = ${commuteId}::uuid
            AND user_id = ${userId}::uuid
          RETURNING *
        `
      : await sql<CommuteRow[]>`
          UPDATE public.commutes
          SET
            alert_fixed_sec = ${input.alertFixedSec ?? null},
            updated_at = now()
          WHERE id = ${commuteId}::uuid
          RETURNING *
        `;
  return rows[0] ?? null;
}
