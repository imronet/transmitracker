import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { PGlite } from "@electric-sql/pglite";
import { ForwardEtaResultSchema, ScheduleResultSchema } from "@transmitracker/core";
import { upsertGtfsRtLegTelemetry, type DbSql } from "@transmitracker/db";
import {
  EVALUATOR_WORKER_NAME,
  LIVE_RESCHEDULE_DEBOUNCE_SEC,
  bogotaServiceDateSecToUtcDate,
  computeScheduledAlertAt,
  isCommuteActiveOnDay,
  runEvaluatorTick,
  type NotificationAlertPayload,
  type PlanLiveTelemetrySummary
} from "./evaluator.js";
import { createWorkerTestDb, DEFAULT_TEST_OWNER_ID } from "./testDbHelper.js";

describe("Schedule Evaluator (US-007)", () => {
  let db: PGlite;
  let sql: DbSql;

  before(async () => {
    const setup = await createWorkerTestDb();
    db = setup.db;
    sql = setup.sql;
  });

  after(async () => {
    await db.close();
  });

  it("evaluates active_days_mask bitmask and maps Bogota service times including previousDayOffset = -1", () => {
    // Mon-Fri = 0b0111110 = 62 (0=Sun .. 6=Sat)
    const weekdaysMask = 62;
    assert.equal(isCommuteActiveOnDay(weekdaysMask, 0), false); // Sunday
    assert.equal(isCommuteActiveOnDay(weekdaysMask, 1), true); // Monday
    assert.equal(isCommuteActiveOnDay(weekdaysMask, 5), true); // Friday
    assert.equal(isCommuteActiveOnDay(weekdaysMask, 6), false); // Saturday

    // 2026-07-14 07:15:00 Bogota (UTC-5) => 2026-07-14T12:15:00.000Z
    const morningUtc = bogotaServiceDateSecToUtcDate("2026-07-14", 7 * 3600 + 15 * 60, 0);
    assert.equal(morningUtc.toISOString(), "2026-07-14T12:15:00.000Z");

    // 2026-07-14 with previousDayOffset = -1 and 23:30:00 (84600s) => 2026-07-13 23:30 Bogota = 2026-07-14T04:30:00.000Z
    const prevDayUtc = bogotaServiceDateSecToUtcDate("2026-07-14", 23 * 3600 + 30 * 60, -1);
    assert.equal(prevDayUtc.toISOString(), "2026-07-14T04:30:00.000Z");
  });

  it("enqueues staggered t30, t10, and t0 alerts idempotently, respects active_days_mask, and stops after +5 min cutoff", async () => {
    // Seed route, stops, weekday profiles, channels, and commutes
    await db.query(
      `INSERT INTO public.tracked_routes (route_id, short_name, rider_codes, system)
       VALUES ('R-B11', 'B11', ARRAY['B11'], 'troncal')`
    );
    await db.query(
      `INSERT INTO public.tracked_stops (stop_id, code, name, lat, lon)
       VALUES
         ('S-PORTAL', '1001', 'Portal Sur', 4.5975, -74.1695),
         ('S-OFFICE', '2001', 'Calle 72', 4.6584, -74.0628)`
    );

    // Weekday profiles for hours 6, 7, 8: operates = true, headway = 6 min, runtime = 20 min
    for (const hour of [6, 7, 8]) {
      await db.query(
        `INSERT INTO public.route_leg_profiles (
           route_id, origin_stop_id, dest_stop_id, day_group, hour_bucket,
           sched_headway_min, sched_runtime_min, first_dep_sec, last_dep_sec, operates
         )
         VALUES ('R-B11', 'S-PORTAL', 'S-OFFICE', 'weekday', $1, 6.00, 20.00, 14400, 82800, true)`,
        [hour]
      );
    }

    // Sunday/holiday profile for B11: does NOT operate (used in next test)
    for (const hour of [6, 7, 8]) {
      await db.query(
        `INSERT INTO public.route_leg_profiles (
           route_id, origin_stop_id, dest_stop_id, day_group, hour_bucket,
           sched_headway_min, sched_runtime_min, first_dep_sec, last_dep_sec, operates
         )
         VALUES ('R-B11', 'S-PORTAL', 'S-OFFICE', 'sunday_holiday', $1, NULL, NULL, NULL, NULL, false)`,
        [hour]
      );
    }

    // Channels: 1 active+verified, 1 inactive, 1 unverified
    const verifiedCh = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"555001"}'::jsonb, true, true)
       RETURNING id`,
      [DEFAULT_TEST_OWNER_ID]
    );
    await db.query(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES
         ($1::uuid, 'telegram', '{"chat_id":"555002"}'::jsonb, true, false),
         ($1::uuid, 'webpush', '{"endpoint":"https://push.test/unverified"}'::jsonb, false, true)`,
      [DEFAULT_TEST_OWNER_ID]
    );
    const channelId = verifiedCh.rows[0]?.id;
    assert.ok(channelId);

    // Weekday commute (Mon-Fri = 62), target arrival 08:00 (28800s)
    const weekdayCommute = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
       VALUES ($1::uuid, 'Morning Office B11', 28800, 62, 5, 1.40, true)
       RETURNING id`,
      [DEFAULT_TEST_OWNER_ID]
    );
    const commuteId = weekdayCommute.rows[0]?.id;
    assert.ok(commuteId);

    // Saturday-only commute (Saturday bit 6 = 64) should be skipped on Tuesday 2026-07-14
    const saturdayCommute = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
       VALUES ($1::uuid, 'Saturday Gym', 32400, 64, 5, 1.40, true)
       RETURNING id`,
      [DEFAULT_TEST_OWNER_ID]
    );
    const saturdayCommuteId = saturdayCommute.rows[0]?.id;
    assert.ok(saturdayCommuteId);

    await db.query(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES
         ($3::uuid, $1, 1, 'walk', NULL, NULL, NULL, 5.0),
         ($3::uuid, $1, 2, 'transit', 'R-B11', 'S-PORTAL', 'S-OFFICE', 20.0),
         ($3::uuid, $2, 1, 'walk', NULL, NULL, NULL, 10.0)`,
      [commuteId, saturdayCommuteId, DEFAULT_TEST_OWNER_ID]
    );

    // Tuesday 2026-07-14 (regular weekday). First run early at 05:00 Bogota (10:00Z) to compute plan.
    const earlyTick = await runEvaluatorTick(
      { sql },
      new Date("2026-07-14T10:00:00.000Z")
    );
    assert.equal(earlyTick.serviceDate, "2026-07-14");
    assert.equal(earlyTick.dayGroup, "weekday");
    assert.equal(earlyTick.dayOfWeek, 2);
    assert.equal(earlyTick.enabledCommutesCount, 2);
    assert.equal(earlyTick.activeCommutesCount, 1); // Saturday commute filtered out
    assert.equal(earlyTick.plansUpsertedCount, 1);
    assert.equal(earlyTick.notificationsEnqueuedCount, 0);

    // Read computed_leave_at from commute_plans_today
    const planRes = await db.query<{
      computed_leave_at: Date;
      mode: string;
    }>(
      `SELECT computed_leave_at, mode
       FROM public.commute_plans_today
       WHERE commute_id = $1::uuid AND service_date = '2026-07-14'::date`,
      [commuteId]
    );
    assert.equal(planRes.rows.length, 1);
    assert.equal(planRes.rows[0]?.mode, "theoretical_schedule");
    const leaveAt = new Date(planRes.rows[0]!.computed_leave_at);

    // Tick at leaveAt - 25 min -> triggers t30 only
    const t30Tick = await runEvaluatorTick(
      { sql },
      new Date(leaveAt.getTime() - 25 * 60 * 1000)
    );
    assert.equal(t30Tick.notificationsEnqueuedCount, 1);
    assert.equal(t30Tick.notificationsDeduplicatedCount, 0);

    // Repeated tick at leaveAt - 24 min -> zero duplicates (t30 deduplicated)
    const t30Repeat = await runEvaluatorTick(
      { sql },
      new Date(leaveAt.getTime() - 24 * 60 * 1000)
    );
    assert.equal(t30Repeat.notificationsEnqueuedCount, 0);
    assert.equal(t30Repeat.notificationsDeduplicatedCount, 1);

    // Tick at leaveAt - 5 min -> t30 deduplicated, t10 newly enqueued
    const t10Tick = await runEvaluatorTick(
      { sql },
      new Date(leaveAt.getTime() - 5 * 60 * 1000)
    );
    assert.equal(t10Tick.notificationsEnqueuedCount, 1);
    assert.equal(t10Tick.notificationsDeduplicatedCount, 1);

    // Tick at leaveAt + 2 min (within +5 min grace window) -> t0 newly enqueued
    const t0Tick = await runEvaluatorTick(
      { sql },
      new Date(leaveAt.getTime() + 2 * 60 * 1000)
    );
    assert.equal(t0Tick.notificationsEnqueuedCount, 1);
    assert.equal(t0Tick.notificationsDeduplicatedCount, 2);

    // Verify exact dedupe keys and structured payload_json
    const outboxRows = await db.query<{
      dedupe_key: string;
      channel_id: string;
      payload_json: NotificationAlertPayload;
    }>(
      `SELECT dedupe_key, channel_id, payload_json
       FROM public.notification_outbox
       ORDER BY created_at ASC, dedupe_key ASC`
    );
    assert.equal(outboxRows.rows.length, 3);
    assert.deepEqual(
      outboxRows.rows.map((r) => r.dedupe_key).sort(),
      [
        `${commuteId}:2026-07-14:t0:${channelId}`,
        `${commuteId}:2026-07-14:t10:${channelId}`,
        `${commuteId}:2026-07-14:t30:${channelId}`
      ]
    );
    const samplePayload = outboxRows.rows[0]!.payload_json;
    assert.equal(samplePayload.commuteId, commuteId);
    assert.equal(samplePayload.commuteName, "Morning Office B11");
    assert.equal(samplePayload.serviceDate, "2026-07-14");
    assert.equal(samplePayload.mode, "theoretical_schedule");
    assert.equal(samplePayload.targetArrivalSec, 28800);
    assert.equal(typeof samplePayload.recommendedLeaveSec, "number");
    assert.equal(typeof samplePayload.recommendedLeaveClock, "string");
    assert.ok(samplePayload.totalBudgetedMin > 25);
    assert.equal(samplePayload.breakdown.legs.length, 2);
    assert.deepEqual(samplePayload.inactiveReasons, []);

    // Late catch-up cutoff: clear outbox and run at leaveAt + 6 min (> 5 min grace) -> zero notifications
    await db.query("DELETE FROM public.notification_outbox");
    const lateTick = await runEvaluatorTick(
      { sql },
      new Date(leaveAt.getTime() + 6 * 60 * 1000)
    );
    assert.equal(lateTick.notificationsEvaluatedCount, 0);
    assert.equal(lateTick.notificationsEnqueuedCount, 0);

    // Verify heartbeat row updated for worker_name = 'evaluator'
    const hbRes = await db.query<{
      worker_name: string;
      meta_json: Record<string, unknown>;
    }>(
      `SELECT worker_name, meta_json
       FROM public.worker_heartbeats
       WHERE worker_name = $1`,
      [EVALUATOR_WORKER_NAME]
    );
    assert.equal(hbRes.rows.length, 1);
    assert.equal(hbRes.rows[0]?.meta_json.service_date, "2026-07-14");
    assert.equal(hbRes.rows[0]?.meta_json.plans_upserted, 1);
  });

  it("enqueues a single inactive_service warning for B11 on Monday holiday 2026-07-13 inside [targetArrival - 90m, targetArrival)", async () => {
    await db.query("DELETE FROM public.notification_outbox");

    // 2026-07-13 is Monday, National Day of Religious Freedom (Law 2578 of 2026) -> dayGroup = 'sunday_holiday'.
    // Morning Office B11 has active_days_mask = 62 (includes Monday) and target_arrival_sec = 08:00 (28800).
    // B11 profile for sunday_holiday has operates = false -> mode = 'inactive_service'.

    // 06:00 Bogota (11:00Z) is 120 min before 08:00 -> outside [06:30, 08:00), should NOT enqueue
    const tooEarly = await runEvaluatorTick(
      { sql },
      new Date("2026-07-13T11:00:00.000Z")
    );
    assert.equal(tooEarly.serviceDate, "2026-07-13");
    assert.equal(tooEarly.dayGroup, "sunday_holiday");
    assert.equal(tooEarly.plansUpsertedCount, 1);
    assert.equal(tooEarly.notificationsEnqueuedCount, 0);

    const planRes = await db.query<{ mode: string }>(
      `SELECT mode FROM public.commute_plans_today WHERE service_date = '2026-07-13'::date`
    );
    assert.equal(planRes.rows[0]?.mode, "inactive_service");

    // 06:45 Bogota (11:45Z) is inside [06:30, 08:00) -> enqueues 1 inactive_service alert
    const insideWindow = await runEvaluatorTick(
      { sql },
      new Date("2026-07-13T11:45:00.000Z")
    );
    assert.equal(insideWindow.notificationsEnqueuedCount, 1);

    // 07:15 Bogota (12:15Z) -> deduplicated, zero new alerts
    const repeatWindow = await runEvaluatorTick(
      { sql },
      new Date("2026-07-13T12:15:00.000Z")
    );
    assert.equal(repeatWindow.notificationsEnqueuedCount, 0);
    assert.equal(repeatWindow.notificationsDeduplicatedCount, 1);

    const outboxRes = await db.query<{
      dedupe_key: string;
      payload_json: NotificationAlertPayload;
    }>("SELECT dedupe_key, payload_json FROM public.notification_outbox");
    assert.equal(outboxRes.rows.length, 1);
    assert.match(outboxRes.rows[0]!.dedupe_key, /:2026-07-13:inactive_service:/);
    assert.equal(outboxRes.rows[0]!.payload_json.stage, "inactive_service");
    assert.equal(outboxRes.rows[0]!.payload_json.mode, "inactive_service");
    assert.equal(outboxRes.rows[0]!.payload_json.recommendedLeaveSec, null);
    assert.equal(outboxRes.rows[0]!.payload_json.inactiveReasons.length, 1);
    assert.equal(outboxRes.rows[0]!.payload_json.inactiveReasons[0]?.code, "route_not_operating");

    // 08:00 Bogota (13:00Z) -> at/after targetArrivalSec, does NOT enqueue
    await db.query("DELETE FROM public.notification_outbox");
    const afterTarget = await runEvaluatorTick(
      { sql },
      new Date("2026-07-13T13:00:00.000Z")
    );
    assert.equal(afterTarget.notificationsEnqueuedCount, 0);
  });

  it("computes dynamic lead time vs fixed clock and reschedules unsent pending outbox alerts without duplicates or altering sent rows (US-016)", async () => {
    await db.query("DELETE FROM public.notification_outbox");

    // 1. Pure computation checks: dynamic vs fixed (and previous-day wrap)
    const sampleLeaveUtc = bogotaServiceDateSecToUtcDate("2026-07-14", 7 * 3600 + 15 * 60, 0);
    const dynamic20 = computeScheduledAlertAt({
      serviceDate: "2026-07-14",
      computedLeaveAt: sampleLeaveUtc,
      alertLeadMin: 20,
      alertFixedSec: null
    });
    assert.equal(dynamic20.mode, "dynamic");
    assert.equal(dynamic20.scheduledAlertClock, "06:55");
    assert.equal(dynamic20.scheduledAlertDayOffset, 0);
    assert.equal(
      dynamic20.scheduledAlertAt.getTime(),
      sampleLeaveUtc.getTime() - 20 * 60_000
    );

    const fixed0710 = computeScheduledAlertAt({
      serviceDate: "2026-07-14",
      computedLeaveAt: sampleLeaveUtc,
      alertLeadMin: 20,
      alertFixedSec: 7 * 3600 + 10 * 60
    });
    assert.equal(fixed0710.mode, "fixed");
    assert.equal(fixed0710.scheduledAlertClock, "07:10");
    assert.equal(
      fixed0710.scheduledAlertAt.toISOString(),
      "2026-07-14T12:10:00.000Z"
    );

    // Overnight wrap: leave at 00:10 Bogota with 30m lead -> 23:40 previous day
    const earlyLeaveUtc = bogotaServiceDateSecToUtcDate("2026-07-14", 10 * 60, 0);
    const wrapped = computeScheduledAlertAt({
      serviceDate: "2026-07-14",
      computedLeaveAt: earlyLeaveUtc,
      alertLeadMin: 30,
      alertFixedSec: null
    });
    assert.equal(wrapped.scheduledAlertClock, "23:40");
    assert.equal(wrapped.scheduledAlertDayOffset, -1);

    // 2. Integration on PGlite with Morning Office B11 on Tuesday 2026-07-14
    const commuteRes = await db.query<{ id: string }>(
      `SELECT id FROM public.commutes WHERE name = 'Morning Office B11' LIMIT 1`
    );
    const commuteId = commuteRes.rows[0]!.id;

    // Reset to default 30m dynamic lead and obtain computed leaveAt
    await db.query(
      `UPDATE public.commutes
       SET alert_lead_min = 30, alert_fixed_sec = NULL, target_arrival_sec = 28800, enabled = true
       WHERE id = $1::uuid`,
      [commuteId]
    );
    await runEvaluatorTick({ sql }, new Date("2026-07-14T10:00:00.000Z"));
    const planRes = await db.query<{ computed_leave_at: Date }>(
      `SELECT computed_leave_at
       FROM public.commute_plans_today
       WHERE commute_id = $1::uuid AND service_date = '2026-07-14'::date`,
      [commuteId]
    );
    const leaveAt = new Date(planRes.rows[0]!.computed_leave_at);

    // Switch to dynamic 20m lead: at leaveAt - 25m -> 0 alerts enqueued
    await db.query(
      `UPDATE public.commutes SET alert_lead_min = 20, alert_fixed_sec = NULL WHERE id = $1::uuid`,
      [commuteId]
    );
    const beforeLead20 = await runEvaluatorTick(
      { sql },
      new Date(leaveAt.getTime() - 25 * 60_000)
    );
    assert.equal(beforeLead20.notificationsEnqueuedCount, 0);

    // At leaveAt - 19m -> 1 primary 'scheduled' alert enqueued with scheduled_for = leaveAt - 20m
    const atLead20 = await runEvaluatorTick(
      { sql },
      new Date(leaveAt.getTime() - 19 * 60_000)
    );
    assert.equal(atLead20.notificationsEnqueuedCount, 1);

    const rowsAfterLead20 = await db.query<{
      id: string;
      dedupe_key: string;
      scheduled_for: Date;
      status: string;
      payload_json: NotificationAlertPayload;
    }>(`SELECT id, dedupe_key, scheduled_for, status, payload_json FROM public.notification_outbox`);
    assert.equal(rowsAfterLead20.rows.length, 1);
    const initialOutboxId = rowsAfterLead20.rows[0]!.id;
    assert.match(rowsAfterLead20.rows[0]!.dedupe_key, /:2026-07-14:scheduled:/);
    assert.equal(
      new Date(rowsAfterLead20.rows[0]!.scheduled_for).getTime(),
      leaveAt.getTime() - 20 * 60_000
    );
    assert.equal(rowsAfterLead20.rows[0]!.payload_json.alertLeadMin, 20);
    assert.equal(rowsAfterLead20.rows[0]!.payload_json.alertFixedSec, null);

    // Before outbox sends it, user switches to fixed clock 07:10 COT (future relative to leaveAt - 19m)
    const fixed0710Sec = 7 * 3600 + 10 * 60;
    const expectedFixedUtc = bogotaServiceDateSecToUtcDate("2026-07-14", fixed0710Sec, 0);
    await db.query(
      `UPDATE public.commutes SET alert_fixed_sec = $2 WHERE id = $1::uuid`,
      [commuteId, fixed0710Sec]
    );
    const rescheduleTick = await runEvaluatorTick(
      { sql },
      new Date(leaveAt.getTime() - 19 * 60_000)
    );
    assert.equal(rescheduleTick.notificationsEnqueuedCount, 0);
    assert.equal(rescheduleTick.notificationsRescheduledCount, 1);

    // Same single row updated in place -> 0 duplicates, updated scheduled_for and payload
    const rowsAfterFixed = await db.query<{
      id: string;
      dedupe_key: string;
      scheduled_for: Date;
      payload_json: NotificationAlertPayload;
    }>(`SELECT id, dedupe_key, scheduled_for, payload_json FROM public.notification_outbox`);
    assert.equal(rowsAfterFixed.rows.length, 1);
    assert.equal(rowsAfterFixed.rows[0]!.id, initialOutboxId);
    assert.equal(
      new Date(rowsAfterFixed.rows[0]!.scheduled_for).getTime(),
      expectedFixedUtc.getTime()
    );
    assert.equal(rowsAfterFixed.rows[0]!.payload_json.alertFixedSec, fixed0710Sec);

    // If user sets a past fixed clock (05:00 COT while now is ~07:00), obsolete pending row is removed
    await db.query(
      `UPDATE public.commutes SET alert_fixed_sec = $2 WHERE id = $1::uuid`,
      [commuteId, 5 * 3600]
    );
    const pastFixedTick = await runEvaluatorTick(
      { sql },
      new Date(leaveAt.getTime() - 18 * 60_000)
    );
    assert.equal(pastFixedTick.notificationsEnqueuedCount, 0);
    const rowsAfterPast = await db.query("SELECT id FROM public.notification_outbox");
    assert.equal(rowsAfterPast.rows.length, 0);

    // Already-sent notifications are NEVER altered or duplicated when alert timing changes
    await db.query(
      `UPDATE public.commutes SET alert_fixed_sec = $2 WHERE id = $1::uuid`,
      [commuteId, fixed0710Sec]
    );
    const fixedDueTick = await runEvaluatorTick(
      { sql },
      new Date(expectedFixedUtc.getTime() + 60_000)
    );
    assert.equal(fixedDueTick.notificationsEnqueuedCount, 1);

    await db.query(
      `UPDATE public.notification_outbox SET status = 'sent', sent_at = now()`
    );

    // User changes fixed clock to 07:12 COT after 07:10 was already sent -> sent row stays untouched
    await db.query(
      `UPDATE public.commutes SET alert_fixed_sec = $2 WHERE id = $1::uuid`,
      [commuteId, 7 * 3600 + 12 * 60]
    );
    const afterSentChangeTick = await runEvaluatorTick(
      { sql },
      new Date(bogotaServiceDateSecToUtcDate("2026-07-14", 7 * 3600 + 12 * 60, 0).getTime() + 30_000)
    );
    assert.equal(afterSentChangeTick.notificationsEnqueuedCount, 0);
    const sentRows = await db.query<{
      status: string;
      scheduled_for: Date;
    }>(`SELECT status, scheduled_for FROM public.notification_outbox`);
    assert.equal(sentRows.rows.length, 1);
    assert.equal(sentRows.rows[0]!.status, "sent");
    assert.equal(
      new Date(sentRows.rows[0]!.scheduled_for).getTime(),
      expectedFixedUtc.getTime()
    );
  });

  it("applies fresh GTFS-RT live delay adjustments inside pre-departure window, falls back on stale telemetry, and debounces pending alert rescheduling (US-017)", async () => {
    await db.query("DELETE FROM public.notification_outbox");
    await db.query("DELETE FROM public.gtfsrt_leg_telemetry");

    const commuteRes = await db.query<{ id: string }>(
      `SELECT id FROM public.commutes WHERE name = 'Morning Office B11' LIMIT 1`
    );
    const commuteId = commuteRes.rows[0]!.id;

    // Reset commute to dynamic 30m lead and seed canonical route pattern for direction 0
    await db.query(
      `UPDATE public.commutes
       SET alert_lead_min = 30, alert_fixed_sec = NULL, target_arrival_sec = 28800, enabled = true
       WHERE id = $1::uuid`,
      [commuteId]
    );
    await db.query(
      `INSERT INTO public.tracked_route_patterns (route_id, direction_id, headsign, stop_ids)
       VALUES ('R-B11', 0, 'Portal Norte', ARRAY['S-PORTAL', 'S-OFFICE'])
       ON CONFLICT (route_id, direction_id) DO UPDATE SET stop_ids = EXCLUDED.stop_ids`
    );

    // Baseline deterministic leave time outside window (05:00 COT = 10:00Z)
    await runEvaluatorTick({ sql }, new Date("2026-07-14T10:00:00.000Z"));
    const baselineRes = await db.query<{
      computed_leave_at: Date;
      mode: string;
      breakdown_json: Record<string, unknown>;
    }>(
      `SELECT computed_leave_at, mode, breakdown_json
       FROM public.commute_plans_today
       WHERE commute_id = $1::uuid AND service_date = '2026-07-14'::date`,
      [commuteId]
    );
    const baselineLeaveAt = new Date(baselineRes.rows[0]!.computed_leave_at);
    assert.equal(baselineRes.rows[0]!.mode, "theoretical_schedule");
    assert.equal(baselineRes.rows[0]!.breakdown_json.liveTelemetry, undefined);

    // 1. Fresh telemetry OUTSIDE pre-departure window (-60m) must be ignored
    const outsideNow = new Date(baselineLeaveAt.getTime() - 60 * 60_000);
    await upsertGtfsRtLegTelemetry(sql, [
      {
        routeId: "R-B11",
        directionId: 0,
        originStopId: "S-PORTAL",
        status: "live",
        feedTimestamp: new Date(outsideNow.getTime() - 20_000),
        polledAt: new Date(outsideNow.getTime() - 10_000),
        activeVehicleCount: 4,
        upstreamVehicleCount: 2,
        nearestUpstreamStopId: "S-PORTAL",
        nearestUpstreamStopName: "Portal Sur",
        nearestUpstreamStopsAway: 0,
        medianDelaySec: 300,
        upstreamMedianDelaySec: 300,
        liveDelayAdjustmentSec: 300,
        activeAlerts: [
          {
            id: "al-1",
            header: "Desvio NQS",
            description: null,
            effect: "DETOUR",
            matchedBy: "route"
          }
        ]
      }
    ]);
    await runEvaluatorTick({ sql }, outsideNow);
    const outsidePlan = await db.query<{ computed_leave_at: Date; mode: string }>(
      `SELECT computed_leave_at, mode FROM public.commute_plans_today
       WHERE commute_id = $1::uuid AND service_date = '2026-07-14'::date`,
      [commuteId]
    );
    assert.equal(outsidePlan.rows[0]!.mode, "theoretical_schedule");
    assert.equal(
      new Date(outsidePlan.rows[0]!.computed_leave_at).getTime(),
      baselineLeaveAt.getTime()
    );

    // 2. Inside pre-departure window (-25m) without live delay -> enqueues baseline t30 pending alert
    await db.query("DELETE FROM public.gtfsrt_leg_telemetry");
    const insideNow = new Date(baselineLeaveAt.getTime() - 25 * 60_000);
    const initialTick = await runEvaluatorTick({ sql }, insideNow);
    assert.equal(initialTick.notificationsEnqueuedCount, 1);

    const outboxInitial = await db.query<{ id: string; scheduled_for: Date }>(
      `SELECT id, scheduled_for FROM public.notification_outbox`
    );
    assert.equal(outboxInitial.rows.length, 1);
    const t30OutboxId = outboxInitial.rows[0]!.id;
    const initialScheduledMs = new Date(outboxInitial.rows[0]!.scheduled_for).getTime();

    // 3. Small live delay (+2m = 120s < 180s debounce): plan shifts to live_adjusted,
    //    ScheduleResultSchema still parses cleanly, AND pending outbox is debounced (not rescheduled)
    assert.equal(LIVE_RESCHEDULE_DEBOUNCE_SEC, 180);
    await upsertGtfsRtLegTelemetry(sql, [
      {
        routeId: "R-B11",
        directionId: 0,
        originStopId: "S-PORTAL",
        status: "live",
        feedTimestamp: new Date(insideNow.getTime() - 30_000),
        polledAt: new Date(insideNow.getTime() - 10_000),
        activeVehicleCount: 3,
        upstreamVehicleCount: 1,
        nearestUpstreamStopId: "S-PORTAL",
        nearestUpstreamStopName: "Portal Sur",
        nearestUpstreamStopsAway: 0,
        medianDelaySec: 120,
        upstreamMedianDelaySec: 120,
        liveDelayAdjustmentSec: 120,
        activeAlerts: [
          {
            id: "al-1",
            header: "Desvio NQS",
            description: null,
            effect: "DETOUR",
            matchedBy: "route"
          }
        ]
      }
    ]);

    const smallShiftTick = await runEvaluatorTick({ sql }, insideNow);
    assert.equal(smallShiftTick.notificationsEnqueuedCount, 0);
    assert.equal(smallShiftTick.notificationsRescheduledCount, 0);

    const livePlanSmall = await db.query<{
      computed_leave_at: Date;
      mode: string;
      breakdown_json: Record<string, unknown>;
    }>(
      `SELECT computed_leave_at, mode, breakdown_json
       FROM public.commute_plans_today
       WHERE commute_id = $1::uuid AND service_date = '2026-07-14'::date`,
      [commuteId]
    );
    assert.equal(livePlanSmall.rows[0]!.mode, "live_adjusted");
    assert.equal(
      new Date(livePlanSmall.rows[0]!.computed_leave_at).getTime(),
      baselineLeaveAt.getTime() - 120_000
    );
    // Existing ScheduleResultSchema consumers (e.g. apps/web) must continue parsing cleanly
    const parsedBack = ScheduleResultSchema.safeParse(livePlanSmall.rows[0]!.breakdown_json);
    assert.equal(parsedBack.success, true);
    const liveMeta = livePlanSmall.rows[0]!.breakdown_json.liveTelemetry as PlanLiveTelemetrySummary;
    assert.equal(liveMeta.status, "live");
    assert.equal(liveMeta.totalLiveDelayAdjustmentSec, 120);
    assert.equal(liveMeta.approachingVehicleCount, 1);
    assert.equal(liveMeta.activeAlertsCount, 1);
    assert.deepEqual(liveMeta.activeAlertHeaders, ["Desvio NQS"]);

    // Pending outbox remained untouched (debounced)
    const outboxAfterSmall = await db.query<{ id: string; scheduled_for: Date }>(
      `SELECT id, scheduled_for FROM public.notification_outbox`
    );
    assert.equal(outboxAfterSmall.rows.length, 1);
    assert.equal(outboxAfterSmall.rows[0]!.id, t30OutboxId);
    assert.equal(new Date(outboxAfterSmall.rows[0]!.scheduled_for).getTime(), initialScheduledMs);

    // 4. Larger live delay (+5m = 300s >= 180s debounce): reschedules pending alert in place (0 duplicates)
    await upsertGtfsRtLegTelemetry(sql, [
      {
        routeId: "R-B11",
        directionId: 0,
        originStopId: "S-PORTAL",
        status: "live",
        feedTimestamp: new Date(insideNow.getTime() - 20_000),
        polledAt: new Date(insideNow.getTime() - 5_000),
        activeVehicleCount: 3,
        upstreamVehicleCount: 2,
        nearestUpstreamStopId: "S-PORTAL",
        nearestUpstreamStopName: "Portal Sur",
        nearestUpstreamStopsAway: 0,
        medianDelaySec: 300,
        upstreamMedianDelaySec: 300,
        liveDelayAdjustmentSec: 300,
        activeAlerts: []
      }
    ]);

    const largeShiftTick = await runEvaluatorTick({ sql }, insideNow);
    assert.equal(largeShiftTick.notificationsEnqueuedCount, 0);
    assert.equal(largeShiftTick.notificationsRescheduledCount, 1);

    const outboxAfterLarge = await db.query<{
      id: string;
      scheduled_for: Date;
      payload_json: NotificationAlertPayload;
    }>(`SELECT id, scheduled_for, payload_json FROM public.notification_outbox`);
    assert.equal(outboxAfterLarge.rows.length, 1);
    assert.equal(outboxAfterLarge.rows[0]!.id, t30OutboxId);
    assert.equal(
      new Date(outboxAfterLarge.rows[0]!.scheduled_for).getTime(),
      initialScheduledMs - 300_000
    );
    assert.equal(outboxAfterLarge.rows[0]!.payload_json.mode, "live_adjusted");
    assert.equal(
      outboxAfterLarge.rows[0]!.payload_json.liveTelemetry?.totalLiveDelayAdjustmentSec,
      300
    );

    // 5. Stale telemetry (> 300s old) falls back cleanly to deterministic baseline
    await upsertGtfsRtLegTelemetry(sql, [
      {
        routeId: "R-B11",
        directionId: 0,
        originStopId: "S-PORTAL",
        status: "live",
        feedTimestamp: new Date(insideNow.getTime() - 400_000),
        polledAt: new Date(insideNow.getTime() - 10_000),
        activeVehicleCount: 3,
        upstreamVehicleCount: 2,
        nearestUpstreamStopId: "S-PORTAL",
        nearestUpstreamStopName: "Portal Sur",
        nearestUpstreamStopsAway: 0,
        medianDelaySec: 600,
        upstreamMedianDelaySec: 600,
        liveDelayAdjustmentSec: 600,
        activeAlerts: []
      }
    ]);

    await runEvaluatorTick({ sql }, insideNow);
    const staleFallbackPlan = await db.query<{
      computed_leave_at: Date;
      mode: string;
      breakdown_json: Record<string, unknown>;
    }>(
      `SELECT computed_leave_at, mode, breakdown_json
       FROM public.commute_plans_today
       WHERE commute_id = $1::uuid AND service_date = '2026-07-14'::date`,
      [commuteId]
    );
    assert.equal(staleFallbackPlan.rows[0]!.mode, "theoretical_schedule");
    assert.equal(
      new Date(staleFallbackPlan.rows[0]!.computed_leave_at).getTime(),
      baselineLeaveAt.getTime()
    );
    assert.equal(staleFallbackPlan.rows[0]!.breakdown_json.liveTelemetry, undefined);
  });

  it("US-021: isolates multi-user evaluation, holiday_overrides, leg_calibration_state, and Telegram channels while sharing global GTFS profiles", async () => {
    const userA = DEFAULT_TEST_OWNER_ID;
    const userB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const userCSuspended = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

    await db.query("DELETE FROM public.notification_outbox");
    await db.query("DELETE FROM public.trip_checkins");
    await db.query("DELETE FROM public.commute_plans_today");
    await db.query("DELETE FROM public.leg_calibration_state");
    await db.query("DELETE FROM public.commute_legs");
    await db.query("DELETE FROM public.commutes");
    await db.query("DELETE FROM public.holiday_overrides");
    await db.query("DELETE FROM public.notification_channels");

    await db.query(
      `INSERT INTO public.authorized_users (user_id, email, role, status, max_commutes)
       VALUES
         ($1::uuid, 'member-b@example.test', 'member', 'active', 5),
         ($2::uuid, 'suspended-c@example.test', 'member', 'suspended', 5)
       ON CONFLICT (user_id) DO UPDATE SET status = EXCLUDED.status`,
      [userB, userCSuspended]
    );

    // Distinct verified Telegram channels per user
    const chARes = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"910001"}'::jsonb, true, true) RETURNING id`,
      [userA]
    );
    const chBRes = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"910002"}'::jsonb, true, true) RETURNING id`,
      [userB]
    );
    await db.query(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"910003"}'::jsonb, true, true)`,
      [userCSuspended]
    );
    const chAId = chARes.rows[0]!.id;
    const chBId = chBRes.rows[0]!.id;

    // All 3 users ride the SAME shared global route R-B11 (S-PORTAL -> S-OFFICE)
    const commARes = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
       VALUES ($1::uuid, 'User A Office', 28800, 62, 5, 1.40, true) RETURNING id`,
      [userA]
    );
    const commBRes = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
       VALUES ($1::uuid, 'User B Office', 28800, 62, 5, 1.40, true) RETURNING id`,
      [userB]
    );
    const commCRes = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
       VALUES ($1::uuid, 'Suspended C Office', 28800, 62, 5, 1.40, true) RETURNING id`,
      [userCSuspended]
    );
    const commAId = commARes.rows[0]!.id;
    const commBId = commBRes.rows[0]!.id;
    const commCId = commCRes.rows[0]!.id;

    await db.query(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES
         ($1::uuid, $2::uuid, 1, 'walk', NULL, NULL, NULL, 5.0),
         ($1::uuid, $2::uuid, 2, 'transit', 'R-B11', 'S-PORTAL', 'S-OFFICE', 20.0)`,
      [userA, commAId]
    );
    const legBRes = await db.query<{ id: string }>(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES ($1::uuid, $2::uuid, 1, 'transit', 'R-B11', 'S-PORTAL', 'S-OFFICE', 20.0) RETURNING id`,
      [userB, commBId]
    );
    const legBId = legBRes.rows[0]!.id;
    await db.query(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES ($1::uuid, $2::uuid, 1, 'transit', 'R-B11', 'S-PORTAL', 'S-OFFICE', 20.0)`,
      [userCSuspended, commCId]
    );

    // User A marks Tuesday 2026-07-14 as a personal holiday (sunday_holiday where R-B11 is inactive).
    // User B has NO override (regular weekday) + EWMA calibration state on their own leg.
    await db.query(
      `INSERT INTO public.holiday_overrides (user_id, holiday_date, is_holiday, reason, ciclovia_override)
       VALUES ($1::uuid, '2026-07-14', true, 'User A Local Holiday', false)`,
      [userA]
    );
    await db.query(
      `INSERT INTO public.leg_calibration_state (user_id, leg_id, day_group, hour_bucket, n_valid, ewma_bias_min, robust_sigma_min)
       VALUES ($1::uuid, $2::uuid, 'weekday', 7, 8, 5.00, 2.00)`,
      [userB, legBId]
    );

    // Evaluate at 07:05 Bogota (12:05Z) on Tuesday 2026-07-14 (inside both alert windows)
    const tick = await runEvaluatorTick({ sql }, new Date("2026-07-14T12:05:00.000Z"));
    assert.equal(tick.enabledCommutesCount, 2); // User C suspended excluded
    assert.equal(tick.plansUpsertedCount, 2);

    const plans = await db.query<{
      user_id: string;
      commute_id: string;
      mode: string;
    }>(
      `SELECT user_id, commute_id, mode
       FROM public.commute_plans_today
       WHERE service_date = '2026-07-14'::date`
    );
    assert.equal(plans.rows.length, 2);
    const planA = plans.rows.find((p) => p.commute_id === commAId);
    const planB = plans.rows.find((p) => p.commute_id === commBId);
    assert.ok(planA);
    assert.ok(planB);
    assert.equal(planA.user_id, userA);
    assert.equal(planA.mode, "inactive_service"); // User A holiday override applied strictly to A
    assert.equal(planB.user_id, userB);
    assert.equal(planB.mode, "calibrated_schedule"); // User B weekday + own calibration applied strictly to B

    // Verify strict channel & user_id isolation in notification_outbox
    const outbox = await db.query<{
      user_id: string;
      channel_id: string;
      payload_json: { commuteId: string; stage: string };
    }>(
      `SELECT user_id, channel_id, payload_json
       FROM public.notification_outbox`
    );
    assert.ok(outbox.rows.length >= 2);
    for (const row of outbox.rows) {
      if (row.payload_json.commuteId === commAId) {
        assert.equal(row.user_id, userA);
        assert.equal(row.channel_id, chAId);
      } else if (row.payload_json.commuteId === commBId) {
        assert.equal(row.user_id, userB);
        assert.equal(row.channel_id, chBId);
      } else {
        assert.fail(`Unexpected commute in outbox: ${row.payload_json.commuteId}`);
      }
    }
  });

  it("US-026: evaluates forward-anchored commutes via computeForwardEta, schedules alerts relative to target_departure_sec, and applies bounded GTFS-RT delay", async () => {
    await db.query("DELETE FROM public.notification_outbox");
    await db.query("DELETE FROM public.commute_plans_today");
    await db.query("DELETE FROM public.gtfsrt_leg_telemetry");
    await db.query("DELETE FROM public.commutes");
    await db.query("DELETE FROM public.holiday_overrides");
    await db.query("DELETE FROM public.notification_channels");

    await db.query(
      `INSERT INTO public.tracked_route_patterns (route_id, direction_id, headsign, stop_ids)
       VALUES ('R-B11', 0, 'Calle 72', ARRAY['S-PORTAL', 'S-OFFICE'])
       ON CONFLICT (route_id, direction_id) DO UPDATE SET stop_ids = EXCLUDED.stop_ids`
    );

    const chRes = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"660026"}'::jsonb, true, true)
       RETURNING id`,
      [DEFAULT_TEST_OWNER_ID]
    );
    const channelId = chRes.rows[0]!.id;

    // Native forward commute: Leave at 07:30 COT (27000s), synthetic target_arrival_sec deliberately far away (20:00 = 72000s)
    // to prove evaluator & alerts anchor strictly on target_departure_sec!
    const fwRes = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (
         user_id, name, schedule_mode, target_arrival_sec, target_departure_sec,
         active_days_mask, safety_margin_min, z_skew, enabled
       )
       VALUES ($1::uuid, 'Salida Fija B11', 'forward', 72000, 27000, 62, 5, 1.40, true)
       RETURNING id`,
      [DEFAULT_TEST_OWNER_ID]
    );
    const fwCommuteId = fwRes.rows[0]!.id;

    await db.query(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES
         ($1::uuid, $2::uuid, 1, 'walk', NULL, NULL, NULL, 5.0),
         ($1::uuid, $2::uuid, 2, 'transit', 'R-B11', 'S-PORTAL', 'S-OFFICE', 20.0)`,
      [DEFAULT_TEST_OWNER_ID, fwCommuteId]
    );

    // 1. Early tick at 06:00 COT (11:00Z) -> outside [-45m, +15m] window for 07:30 departure
    //    Persists baseline theoretical_schedule ForwardEtaResult and enqueues 0 alerts.
    const earlyNow = new Date("2026-07-14T11:00:00.000Z");
    const earlyTick = await runEvaluatorTick({ sql }, earlyNow);
    assert.equal(earlyTick.plansUpsertedCount, 1);
    assert.equal(earlyTick.notificationsEnqueuedCount, 0);

    const baselinePlanRes = await db.query<{
      computed_leave_at: Date;
      mode: string;
      breakdown_json: Record<string, unknown>;
    }>(
      `SELECT computed_leave_at, mode, breakdown_json
       FROM public.commute_plans_today
       WHERE commute_id = $1::uuid AND service_date = '2026-07-14'::date`,
      [fwCommuteId]
    );
    assert.equal(baselinePlanRes.rows.length, 1);
    const baselinePlan = baselinePlanRes.rows[0]!;
    // 07:30 COT = 12:30Z
    assert.equal(new Date(baselinePlan.computed_leave_at).toISOString(), "2026-07-14T12:30:00.000Z");
    assert.equal(baselinePlan.mode, "theoretical_schedule");
    assert.equal(baselinePlan.breakdown_json.scheduleMode, "forward");
    const parsedBaseline = ForwardEtaResultSchema.parse(baselinePlan.breakdown_json);
    assert.equal(parsedBaseline.departureSec, 27000);
    assert.equal(parsedBaseline.departureClock, "07:30");
    assert.ok(parsedBaseline.expectedArrivalSec !== null);
    assert.ok(parsedBaseline.safeArrivalSec !== null);
    const baselineExpectedSec = parsedBaseline.expectedArrivalSec!;

    // 2. Inside pre-departure window at 07:05 COT (12:05Z = T-25m before 07:30 departure)
    //    with fresh GTFS-RT telemetry reporting +6 min (+360s) delay.
    const insideNow = new Date("2026-07-14T12:05:00.000Z");
    await upsertGtfsRtLegTelemetry(sql, [
      {
        routeId: "R-B11",
        directionId: 0,
        originStopId: "S-PORTAL",
        status: "live",
        feedTimestamp: new Date(insideNow.getTime() - 20_000),
        polledAt: new Date(insideNow.getTime() - 10_000),
        activeVehicleCount: 3,
        upstreamVehicleCount: 2,
        nearestUpstreamStopId: "S-PORTAL",
        nearestUpstreamStopName: "Portal Sur",
        nearestUpstreamStopsAway: 1,
        medianDelaySec: 360,
        upstreamMedianDelaySec: 360,
        liveDelayAdjustmentSec: 360,
        activeAlerts: []
      }
    ]);

    const liveTick = await runEvaluatorTick({ sql }, insideNow);
    assert.equal(liveTick.plansUpsertedCount, 1);
    // t30 alert (07:00 COT) is due at 07:05 COT -> enqueued!
    assert.equal(liveTick.notificationsEnqueuedCount, 1);

    const livePlanRes = await db.query<{
      computed_leave_at: Date;
      mode: string;
      breakdown_json: Record<string, unknown>;
    }>(
      `SELECT computed_leave_at, mode, breakdown_json
       FROM public.commute_plans_today
       WHERE commute_id = $1::uuid AND service_date = '2026-07-14'::date`,
      [fwCommuteId]
    );
    const livePlan = livePlanRes.rows[0]!;
    // Departure stays anchored at 07:30 COT (12:30Z), while mode becomes live_adjusted and arrival shifts +360s
    assert.equal(new Date(livePlan.computed_leave_at).toISOString(), "2026-07-14T12:30:00.000Z");
    assert.equal(livePlan.mode, "live_adjusted");
    const parsedLive = ForwardEtaResultSchema.parse(livePlan.breakdown_json);
    assert.equal(parsedLive.departureSec, 27000);
    assert.equal(parsedLive.expectedArrivalSec, baselineExpectedSec + 360);
    assert.ok(parsedLive.totalExpectedMin > parsedBaseline.totalExpectedMin);
    const liveTelemetry = livePlan.breakdown_json.liveTelemetry as PlanLiveTelemetrySummary | undefined;
    assert.ok(liveTelemetry);
    assert.equal(liveTelemetry.totalLiveDelayAdjustmentSec, 360);

    // Verify outbox alert payload is anchored at target_departure_sec with scheduleMode = 'forward'
    const outboxRes = await db.query<{
      dedupe_key: string;
      scheduled_for: Date;
      payload_json: NotificationAlertPayload;
    }>(
      `SELECT dedupe_key, scheduled_for, payload_json
       FROM public.notification_outbox`
    );
    assert.equal(outboxRes.rows.length, 1);
    const outbox = outboxRes.rows[0]!;
    assert.equal(outbox.dedupe_key, `${fwCommuteId}:2026-07-14:t30:${channelId}`);
    assert.equal(new Date(outbox.scheduled_for).toISOString(), "2026-07-14T12:00:00.000Z");
    assert.equal(outbox.payload_json.scheduleMode, "forward");
    assert.equal(outbox.payload_json.targetDepartureSec, 27000);
    assert.equal(outbox.payload_json.expectedArrivalSec, baselineExpectedSec + 360);

    // 3. Late-night forward commute at 01:00 COT (3600s) -> service cutoff => inactive_service
    const lateRes = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (
         user_id, name, schedule_mode, target_arrival_sec, target_departure_sec,
         active_days_mask, safety_margin_min, z_skew, enabled
       )
       VALUES ($1::uuid, 'Regreso Madrugada', 'forward', 3600, 3600, 127, 5, 1.40, true)
       RETURNING id`,
      [DEFAULT_TEST_OWNER_ID]
    );
    const lateId = lateRes.rows[0]!.id;
    await db.query(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES ($1::uuid, $2::uuid, 1, 'transit', 'R-B11', 'S-PORTAL', 'S-OFFICE', 20.0)`,
      [DEFAULT_TEST_OWNER_ID, lateId]
    );

    await runEvaluatorTick({ sql }, new Date("2026-07-14T11:00:00.000Z"));
    const latePlanRes = await db.query<{ mode: string; breakdown_json: Record<string, unknown> }>(
      `SELECT mode, breakdown_json
       FROM public.commute_plans_today
       WHERE commute_id = $1::uuid AND service_date = '2026-07-14'::date`,
      [lateId]
    );
    assert.equal(latePlanRes.rows[0]?.mode, "inactive_service");
    const parsedLate = ForwardEtaResultSchema.parse(latePlanRes.rows[0]?.breakdown_json);
    assert.equal(parsedLate.mode, "inactive_service");
    assert.ok(parsedLate.inactiveReasons.length >= 1);
  });
});
