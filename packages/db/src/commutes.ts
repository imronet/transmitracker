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
  commuteId: string;
  serviceDate: string;
  computedLeaveAt: Date;
  mode: PlanMode;
  breakdownJson: JsonObject;
}

/**
 * Lists all configured Colombia calendar holiday overrides ordered chronologically.
 */
export async function listHolidayOverrides(sql: DbSql): Promise<HolidayOverrideRow[]> {
  return sql<HolidayOverrideRow[]>`
    SELECT
      holiday_date::text AS holiday_date,
      is_holiday,
      reason,
      ciclovia_override
    FROM public.holiday_overrides
    ORDER BY holiday_date ASC
  `;
}

/**
 * Lists commute IDs whose plan on `serviceDate` already has a `'skipped'`
 * check-in in `public.trip_checkins`.
 */
export async function listSkippedCommuteIdsForDate(
  sql: DbSql,
  serviceDate: string
): Promise<string[]> {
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
 * for the resolved `dayGroup` using compact, targeted queries:
 * - enabled commutes with ordered `commute_legs` (`seq ASC`)
 * - route system and short_name metadata from `tracked_routes`
 * - matching `route_leg_profiles` for `dayGroup`
 * - matching `leg_calibration_state` for those legs and `dayGroup`
 * - `holiday_overrides`
 * - active and verified `notification_channels`
 * - commute IDs marked as `'skipped'` in `trip_checkins` for `serviceDate` (when provided)
 */
export async function loadEvaluationContext(
  sql: DbSql,
  dayGroup: DayGroup,
  serviceDate?: string,
  includeDisabled = false
): Promise<EvaluationContext> {
  const [commuteRows, holidayOverrides, rawActiveChannels, skippedCommuteIds] = await Promise.all([
    includeDisabled
      ? sql<CommuteRow[]>`
          SELECT *
          FROM public.commutes
          ORDER BY created_at ASC, id ASC
        `
      : sql<CommuteRow[]>`
          SELECT *
          FROM public.commutes
          WHERE enabled = true
          ORDER BY created_at ASC, id ASC
        `,
    listHolidayOverrides(sql),
    sql<NotificationChannelRow[]>`
      SELECT *
      FROM public.notification_channels
      WHERE active = true
        AND verified = true
      ORDER BY updated_at ASC, id ASC
    `,
    serviceDate !== undefined
      ? listSkippedCommuteIdsForDate(sql, serviceDate)
      : Promise.resolve([] as string[])
  ]);

  const activeChannels = rawActiveChannels.map((channel) => ({
    ...channel,
    destination_json: normalizeJsonObject(channel.destination_json)
  }));

  if (commuteRows.length === 0) {
    return {
      dayGroup,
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
          WHERE p.day_group = ${dayGroup}
          ORDER BY p.route_id ASC, p.origin_stop_id ASC, p.dest_stop_id ASC, p.hour_bucket ASC
        `
      : Promise.resolve([] as RouteLegProfileRow[]),
    legIds.length > 0
      ? sql<LegCalibrationStateRow[]>`
          SELECT *
          FROM public.leg_calibration_state
          WHERE day_group = ${dayGroup}
            AND leg_id IN (
              SELECT value::uuid
              FROM jsonb_array_elements_text((${legIdsJson}::text)::jsonb)
            )
          ORDER BY leg_id ASC, hour_bucket ASC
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
    dayGroup,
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

  const rows = await sql<CommutePlanTodayRow[]>`
    INSERT INTO public.commute_plans_today (
      commute_id,
      service_date,
      computed_leave_at,
      mode,
      breakdown_json,
      updated_at
    )
    VALUES (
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
 * Lists all configured commutes (enabled and paused) ordered by creation time.
 */
export async function listAllCommutes(sql: DbSql): Promise<CommuteRow[]> {
  return sql<CommuteRow[]>`
    SELECT *
    FROM public.commutes
    ORDER BY created_at ASC, id ASC
  `;
}

/**
 * Fetches a single commute by UUID, or `null` if it does not exist.
 */
export async function getCommuteById(
  sql: DbSql,
  commuteId: string
): Promise<CommuteRow | null> {
  const rows = await sql<CommuteRow[]>`
    SELECT *
    FROM public.commutes
    WHERE id = ${commuteId}::uuid
    LIMIT 1
  `;
  return rows[0] ?? null;
}

/**
 * Lists all persisted `public.commute_plans_today` rows for a Bogota `serviceDate`.
 */
export async function listCommutePlansForDate(
  sql: DbSql,
  serviceDate: string
): Promise<CommutePlanTodayRow[]> {
  const rows = await sql<CommutePlanTodayRow[]>`
    SELECT
      id,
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
 */
export async function toggleCommuteEnabled(
  sql: DbSql,
  commuteId: string
): Promise<CommuteRow | null> {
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
 */
export async function updateCommuteTargetArrivalSec(
  sql: DbSql,
  commuteId: string,
  targetArrivalSec: number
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
 * Updates per-commute alert timing (`alert_lead_min` 0..180 and/or `alert_fixed_sec` 0..86399 | null)
 * and `updated_at` for a commute.
 */
export async function updateCommuteAlertTiming(
  sql: DbSql,
  commuteId: string,
  input: UpdateCommuteAlertTimingInput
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
    const rows = await sql<CommuteRow[]>`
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
    const rows = await sql<CommuteRow[]>`
      UPDATE public.commutes
      SET
        alert_lead_min = ${input.alertLeadMin!},
        updated_at = now()
      WHERE id = ${commuteId}::uuid
      RETURNING *
    `;
    return rows[0] ?? null;
  }

  const rows = await sql<CommuteRow[]>`
    UPDATE public.commutes
    SET
      alert_fixed_sec = ${input.alertFixedSec ?? null},
      updated_at = now()
    WHERE id = ${commuteId}::uuid
    RETURNING *
  `;
  return rows[0] ?? null;
}
