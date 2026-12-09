import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import {
  buildGtfsRtTelemetryKey,
  claimOutboxBatch,
  completeTelegramPairing,
  createTelegramPairingRequest,
  deletePendingOutboxForCommuteDate,
  deletePendingOutboxRowsByIds,
  enqueueNotification,
  findVerifiedTelegramChannelByChatId,
  getActiveGtfsSnapshot,
  getActiveTransitLegTargets,
  getNotificationChannelsByIds,
  getPlanContextForCheckin,
  getVerifiedTelegramChannelById,
  getWorkerHeartbeat,
  hashPairingCode,
  listGtfsRtLegTelemetryForKeys,
  listHolidayOverrides,
  listPendingOutboxForCommuteDate,
  listSkippedCommuteIdsForDate,
  listTrackedRoutePatternsByRouteIds,
  listTrackedStopNamesByIds,
  listTripCheckins,
  loadEvaluationContext,
  markOutboxDeadLetter,
  markOutboxFailed,
  markOutboxSent,
  normalizeJsonObject,
  recordLegObservationAndRecalibrate,
  recordTripCheckin,
  requeueStaleOutbox,
  rescheduleOutboxRetry,
  reschedulePendingOutboxRow,
  updateCommuteAlertTiming,
  upsertCommutePlanToday,
  upsertGtfsCatalogSync,
  upsertGtfsRtLegTelemetry,
  upsertWorkerHeartbeat,
  type DbSql
} from "./index.js";
import { recomputeCalibrationFromHistory } from "@transmitracker/core";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(CURRENT_DIR, "../../../supabase/migrations");

const OWNER_EMAIL = "owner@example.test";
const OWNER_UID = "11111111-1111-4111-8111-111111111111";
const INTRUDER_EMAIL = "intruder@example.test";
const INTRUDER_UID = "22222222-2222-4222-8222-222222222222";
const INACTIVE_EMAIL = "inactive-owner@example.test";
const INACTIVE_UID = "33333333-3333-4333-8333-333333333333";

/**
 * Minimal Supabase auth/role shim applied strictly inside the PGlite test harness
 * (never in production migrations).
 */
const SUPABASE_TEST_HARNESS_SQL = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN BYPASSRLS;

  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public
    GRANT USAGE, SELECT ON SEQUENCES TO anon, authenticated, service_role;

  CREATE SCHEMA auth;
  GRANT USAGE ON SCHEMA auth TO PUBLIC;

  CREATE OR REPLACE FUNCTION auth.jwt()
  RETURNS jsonb
  LANGUAGE sql
  STABLE
  AS $$
    SELECT COALESCE(
      NULLIF(current_setting('request.jwt.claims', true), '')::jsonb,
      '{}'::jsonb
    );
  $$;

  CREATE OR REPLACE FUNCTION auth.uid()
  RETURNS uuid
  LANGUAGE sql
  STABLE
  AS $$
    SELECT NULLIF(auth.jwt() ->> 'sub', '')::uuid;
  $$;
`;

async function createMigratedPglite(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(SUPABASE_TEST_HARNESS_SQL);

  const migration0001 = await readFile(
    path.join(MIGRATIONS_DIR, "0001_initial_schema.sql"),
    "utf8"
  );
  const migration0002 = await readFile(
    path.join(MIGRATIONS_DIR, "0002_rls_and_outbox_functions.sql"),
    "utf8"
  );
  const migration0003 = await readFile(
    path.join(MIGRATIONS_DIR, "0003_route_patterns.sql"),
    "utf8"
  );
  const migration0004 = await readFile(
    path.join(MIGRATIONS_DIR, "0004_trip_checkins.sql"),
    "utf8"
  );
  const migration0005 = await readFile(
    path.join(MIGRATIONS_DIR, "0005_whoami_rpc.sql"),
    "utf8"
  );
  const migration0006 = await readFile(
    path.join(MIGRATIONS_DIR, "0006_commute_builder_and_grants.sql"),
    "utf8"
  );
  const migration0007 = await readFile(
    path.join(MIGRATIONS_DIR, "0007_commute_alert_timing.sql"),
    "utf8"
  );
  const migration0008 = await readFile(
    path.join(MIGRATIONS_DIR, "0008_gtfsrt_leg_telemetry.sql"),
    "utf8"
  );

  await db.exec(migration0001);
  await db.exec(migration0002);
  await db.exec(migration0003);
  await db.exec(migration0004);
  await db.exec(migration0005);
  await db.exec(migration0006);
  await db.exec(migration0007);
  await db.exec(migration0008);

  await db.query(
    `INSERT INTO app_private.authorized_accounts (email, display_name, active)
     VALUES ($1, 'Primary Owner', true), ($2, 'Inactive Owner', false)`,
    [OWNER_EMAIL, INACTIVE_EMAIL]
  );

  return db;
}

async function runAsRole<T>(
  db: PGlite,
  role: "anon" | "authenticated" | "service_role",
  claims: Record<string, string> | null,
  fn: (tx: Transaction) => Promise<T>
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE ${role};`);
    if (claims !== null) {
      await tx.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify(claims)
      ]);
    } else {
      await tx.query("SELECT set_config('request.jwt.claims', '', true)");
    }
    return fn(tx);
  });
}

async function expectTxError(
  tx: Transaction,
  sqlText: string,
  pattern: RegExp
): Promise<void> {
  await tx.exec("SAVEPOINT expect_err;");
  try {
    await assert.rejects(tx.query(sqlText), pattern);
  } finally {
    await tx.exec("ROLLBACK TO SAVEPOINT expect_err; RELEASE SAVEPOINT expect_err;");
  }
}

describe("US-002 SQL migrations on PGlite", () => {
  let db: PGlite;

  before(async () => {
    db = await createMigratedPglite();
  });

  after(async () => {
    await db.close();
  });

  it("enforces single-owner RLS matrix across anon, unauthorized authenticated, inactive owner, and authorized owner", async () => {
    // Seed a commute and a worker heartbeat as superuser
    const seeded = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask)
       VALUES ('Morning Office', 28800, 31)
       RETURNING id`
    );
    const commuteId = seeded.rows[0]?.id;
    assert.ok(commuteId);

    await db.query(
      `INSERT INTO public.worker_heartbeats (worker_name, gtfs_version)
       VALUES ('primary-worker', '2026-12-06')`
    );

    // 1. anon: no table privileges after 0006 least-privilege grants, blocked from app_private and functions
    await runAsRole(db, "anon", null, async (tx) => {
      await expectTxError(
        tx,
        "SELECT * FROM public.commutes",
        /permission denied/i
      );

      await expectTxError(
        tx,
        "SELECT * FROM public.worker_heartbeats",
        /permission denied/i
      );

      await expectTxError(
        tx,
        `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask)
         VALUES ('Anon Write', 30000, 31)`,
        /permission denied/i
      );

      await expectTxError(
        tx,
        "SELECT * FROM app_private.authorized_accounts",
        /permission denied/i
      );

      await expectTxError(
        tx,
        "SELECT * FROM public.claim_outbox_batch(5)",
        /permission denied/i
      );
    });

    // 2. authenticated user NOT listed in app_private.authorized_accounts: 0 rows and rejected write
    await runAsRole(
      db,
      "authenticated",
      { sub: INTRUDER_UID, email: INTRUDER_EMAIL },
      async (tx) => {
        const readCommutes = await tx.query("SELECT * FROM public.commutes");
        assert.equal(readCommutes.rows.length, 0);

        await expectTxError(
          tx,
          `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask)
           VALUES ('Intruder Write', 30000, 31)`,
          /row-level security/i
        );

        await expectTxError(
          tx,
          "SELECT * FROM app_private.authorized_accounts",
          /permission denied/i
        );

        await expectTxError(
          tx,
          "SELECT * FROM public.claim_outbox_batch(5)",
          /permission denied/i
        );
      }
    );

    // 3. authenticated user listed in app_private.authorized_accounts with active = false: blocked
    await runAsRole(
      db,
      "authenticated",
      { sub: INACTIVE_UID, email: INACTIVE_EMAIL },
      async (tx) => {
        const readCommutes = await tx.query("SELECT * FROM public.commutes");
        assert.equal(readCommutes.rows.length, 0);

        await expectTxError(
          tx,
          `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask)
           VALUES ('Inactive Write', 30000, 31)`,
          /row-level security/i
        );
      }
    );

    // 4. authorized active owner (case-insensitive email): full CRUD on public tables,
    // still denied direct read on app_private.authorized_accounts and worker queue functions
    await runAsRole(
      db,
      "authenticated",
      { sub: OWNER_UID, email: OWNER_EMAIL.toUpperCase() },
      async (tx) => {
        const readCommutes = await tx.query<{ name: string }>("SELECT name FROM public.commutes");
        assert.equal(readCommutes.rows.length, 1);
        assert.equal(readCommutes.rows[0]?.name, "Morning Office");

        const inserted = await tx.query<{ id: string }>(
          `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask)
           VALUES ('Evening Return', 64800, 31)
           RETURNING id`
        );
        const insertedId = inserted.rows[0]?.id;
        assert.ok(insertedId);

        const updated = await tx.query<{ name: string }>(
          `UPDATE public.commutes SET name = 'Evening Home' WHERE id = $1 RETURNING name`,
          [insertedId]
        );
        assert.equal(updated.rows[0]?.name, "Evening Home");

        const deleted = await tx.query<{ id: string }>(
          `DELETE FROM public.commutes WHERE id = $1 RETURNING id`,
          [insertedId]
        );
        assert.equal(deleted.rows.length, 1);

        await expectTxError(
          tx,
          "SELECT * FROM app_private.authorized_accounts",
          /permission denied/i
        );

        await expectTxError(
          tx,
          "SELECT * FROM public.requeue_stale_outbox(120)",
          /permission denied/i
        );
      }
    );
  });

  it("validates GTFS > 86400s service times, unique dedupe_key, and domain check constraints", async () => {
    await db.query(
      `INSERT INTO public.tracked_routes (route_id, short_name, rider_codes, system)
       VALUES ('R-B12', 'B12', ARRAY['B12', 'G12'], 'troncal')`
    );
    await db.query(
      `INSERT INTO public.tracked_stops (stop_id, code, name, lat, lon)
       VALUES
         ('S-ORIG', '1001', 'Portal Norte', 4.7545, -74.0460),
         ('S-DEST', '2001', 'Calle 72', 4.6584, -74.0628)`
    );

    // Accept GTFS times > 86400 seconds (e.g., 24:30:00 = 88200, 25:15:00 = 90900)
    const insertedProfile = await db.query<{ first_dep_sec: number; last_dep_sec: number }>(
      `INSERT INTO public.route_leg_profiles (
         route_id, origin_stop_id, dest_stop_id, day_group, hour_bucket,
         sched_headway_min, sched_runtime_min, first_dep_sec, last_dep_sec
       )
       VALUES ('R-B12', 'S-ORIG', 'S-DEST', 'weekday', 23, 8.50, 27.25, 88200, 90900)
       RETURNING first_dep_sec, last_dep_sec`
    );
    assert.equal(insertedProfile.rows[0]?.first_dep_sec, 88200);
    assert.equal(insertedProfile.rows[0]?.last_dep_sec, 90900);

    // Reject negative GTFS seconds
    await assert.rejects(
      db.query(
        `INSERT INTO public.route_leg_profiles (
           route_id, origin_stop_id, dest_stop_id, day_group, hour_bucket, first_dep_sec
         )
         VALUES ('R-B12', 'S-ORIG', 'S-DEST', 'weekday', 22, -1)`
      ),
      /check constraint/i
    );

    // Reject invalid system enum
    await assert.rejects(
      db.query(
        `INSERT INTO public.tracked_routes (route_id, short_name, system)
         VALUES ('R-BAD', 'X1', 'metro_invalid')`
      ),
      /check constraint/i
    );

    // Reject invalid day_group enum
    await assert.rejects(
      db.query(
        `INSERT INTO public.route_leg_profiles (
           route_id, origin_stop_id, dest_stop_id, day_group, hour_bucket
         )
         VALUES ('R-B12', 'S-ORIG', 'S-DEST', 'holiday_only', 8)`
      ),
      /check constraint/i
    );

    // Reject target_arrival_sec >= 86400 or active_days_mask > 127
    await assert.rejects(
      db.query(
        `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask)
         VALUES ('Invalid Time', 86400, 31)`
      ),
      /check constraint/i
    );
    await assert.rejects(
      db.query(
        `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask)
         VALUES ('Invalid Mask', 28800, 128)`
      ),
      /check constraint/i
    );

    // Verify unique dedupe_key on notification_outbox
    const channelRes = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (type, destination_json, verified, active)
       VALUES ('telegram', '{"chat_id":"12345"}'::jsonb, true, true)
       RETURNING id`
    );
    const channelId = channelRes.rows[0]?.id;
    assert.ok(channelId);

    await db.query(
      `INSERT INTO public.notification_outbox (dedupe_key, channel_id, payload_json, scheduled_for)
       VALUES ('constraint-test-key', $1, '{"text":"hello"}'::jsonb, now())`,
      [channelId]
    );

    await assert.rejects(
      db.query(
        `INSERT INTO public.notification_outbox (dedupe_key, channel_id, payload_json, scheduled_for)
         VALUES ('constraint-test-key', $1, '{"text":"dup"}'::jsonb, now())`,
        [channelId]
      ),
      /unique constraint|duplicate key/i
    );

    // Reject invalid outbox status enum
    await assert.rejects(
      db.query(
        `INSERT INTO public.notification_outbox (dedupe_key, channel_id, payload_json, scheduled_for, status)
         VALUES ('bad-status-key', $1, '{}'::jsonb, now(), 'queued')`,
        [channelId]
      ),
      /check constraint/i
    );
  });

  it("executes full outbox lifecycle: idempotent insert, claim_outbox_batch, future gating, stale requeue, and dead_letter", async () => {
    // Clean outbox from previous test
    await db.query("DELETE FROM public.notification_outbox");

    const channelRes = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (type, destination_json, verified, active)
       VALUES ('telegram', '{"chat_id":"99999"}'::jsonb, true, true)
       RETURNING id`
    );
    const channelId = channelRes.rows[0]?.id;
    assert.ok(channelId);

    // 1. Idempotent inserts (duplicate dedupe_key ignored with ON CONFLICT DO NOTHING)
    await db.query(
      `INSERT INTO public.notification_outbox (dedupe_key, channel_id, payload_json, scheduled_for, max_attempts)
       VALUES
         ('job-due-1', $1, '{"seq":1}'::jsonb, now() - interval '3 minutes', 2),
         ('job-due-2', $1, '{"seq":2}'::jsonb, now() - interval '2 minutes', 1),
         ('job-due-3', $1, '{"seq":3}'::jsonb, now() - interval '1 minute', 3),
         ('job-future', $1, '{"seq":4}'::jsonb, now() + interval '10 minutes', 3)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [channelId]
    );

    const dupAttempt = await db.query(
      `INSERT INTO public.notification_outbox (dedupe_key, channel_id, payload_json, scheduled_for)
       VALUES ('job-due-1', $1, '{"seq":999}'::jsonb, now())
       ON CONFLICT (dedupe_key) DO NOTHING
       RETURNING id`,
      [channelId]
    );
    assert.equal(dupAttempt.rows.length, 0);

    // 2. Claim batch of 2 as service_role: must return job-due-1 and job-due-2 in scheduled_for order
    const firstBatch = await runAsRole(db, "service_role", null, async (tx) => {
      return tx.query<{
        id: string;
        dedupe_key: string;
        status: string;
        attempts: number;
        locked_at: Date | null;
      }>("SELECT id, dedupe_key, status, attempts, locked_at FROM public.claim_outbox_batch(2)");
    });

    assert.equal(firstBatch.rows.length, 2);
    assert.deepEqual(
      firstBatch.rows.map((r) => r.dedupe_key),
      ["job-due-1", "job-due-2"]
    );
    for (const row of firstBatch.rows) {
      assert.equal(row.status, "processing");
      assert.equal(row.attempts, 1);
      assert.ok(row.locked_at !== null);
    }

    // 3. Second claim batch of 5: must claim only job-due-3 and leave job-future pending
    const secondBatch = await runAsRole(db, "service_role", null, async (tx) => {
      return tx.query<{ dedupe_key: string }>(
        "SELECT dedupe_key FROM public.claim_outbox_batch(5)"
      );
    });
    assert.deepEqual(
      secondBatch.rows.map((r) => r.dedupe_key),
      ["job-due-3"]
    );

    const futureRow = await db.query<{ status: string; attempts: number }>(
      "SELECT status, attempts FROM public.notification_outbox WHERE dedupe_key = 'job-future'"
    );
    assert.equal(futureRow.rows[0]?.status, "pending");
    assert.equal(futureRow.rows[0]?.attempts, 0);

    // 4. Simulate stale locks on job-due-1 (attempts=1 < max_attempts=2)
    //    and job-due-2 (attempts=1 >= max_attempts=1), while job-due-3 stays fresh
    await db.query(
      `UPDATE public.notification_outbox
       SET locked_at = now() - interval '300 seconds'
       WHERE dedupe_key IN ('job-due-1', 'job-due-2')`
    );

    const requeued = await runAsRole(db, "service_role", null, async (tx) => {
      return tx.query<{ affected: number }>(
        "SELECT public.requeue_stale_outbox(120) AS affected"
      );
    });
    assert.equal(requeued.rows[0]?.affected, 2);

    const statesAfterRequeue = await db.query<{
      dedupe_key: string;
      status: string;
      attempts: number;
      locked_at: Date | null;
    }>(
      `SELECT dedupe_key, status, attempts, locked_at
       FROM public.notification_outbox
       ORDER BY dedupe_key ASC`
    );

    const byKey = new Map(statesAfterRequeue.rows.map((r) => [r.dedupe_key, r]));
    // job-due-1 had 1/2 attempts -> requeued to pending
    assert.equal(byKey.get("job-due-1")?.status, "pending");
    assert.equal(byKey.get("job-due-1")?.locked_at, null);
    // job-due-2 had 1/1 attempts -> dead_letter
    assert.equal(byKey.get("job-due-2")?.status, "dead_letter");
    assert.equal(byKey.get("job-due-2")?.locked_at, null);
    // job-due-3 was fresh -> still processing
    assert.equal(byKey.get("job-due-3")?.status, "processing");
    // job-future -> still pending
    assert.equal(byKey.get("job-future")?.status, "pending");

    // 5. Claiming again picks up requeued job-due-1 (attempts now becomes 2/2)
    const thirdBatch = await runAsRole(db, "service_role", null, async (tx) => {
      return tx.query<{ dedupe_key: string; attempts: number }>(
        "SELECT dedupe_key, attempts FROM public.claim_outbox_batch(5)"
      );
    });
    assert.equal(thirdBatch.rows.length, 1);
    assert.equal(thirdBatch.rows[0]?.dedupe_key, "job-due-1");
    assert.equal(thirdBatch.rows[0]?.attempts, 2);

    // If job-due-1 stalls again at attempts=2 >= max_attempts=2, it moves to dead_letter
    await db.query(
      `UPDATE public.notification_outbox
       SET locked_at = now() - interval '300 seconds'
       WHERE dedupe_key = 'job-due-1'`
    );
    const secondRequeue = await runAsRole(db, "service_role", null, async (tx) => {
      return tx.query<{ affected: number }>(
        "SELECT public.requeue_stale_outbox(120) AS affected"
      );
    });
    assert.equal(secondRequeue.rows[0]?.affected, 1);

    const finalJob1 = await db.query<{ status: string }>(
      "SELECT status FROM public.notification_outbox WHERE dedupe_key = 'job-due-1'"
    );
    assert.equal(finalJob1.rows[0]?.status, "dead_letter");
  });

  it("verifies typed postgres.js helper functions (outbox + heartbeats) directly against PGlite", async () => {
    await db.query("DELETE FROM public.notification_outbox");

    // Minimal tagged-template adapter forwarding SQL + positional params to real PGlite
    const pgliteSql = (async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<unknown[]> => {
      let text = strings[0] ?? "";
      for (let i = 0; i < values.length; i += 1) {
        text += `$${i + 1}${strings[i + 1] ?? ""}`;
      }
      const res = await db.query(text, values);
      return res.rows;
    }) as unknown as DbSql;

    // 1. upsertWorkerHeartbeat (insert + update)
    const hb1 = await upsertWorkerHeartbeat(pgliteSql, {
      workerName: "ubuntu-n3530",
      gtfsVersion: "2026-12-06",
      metaJson: { rss_mb: 64 }
    });
    assert.equal(hb1.worker_name, "ubuntu-n3530");
    assert.equal(hb1.gtfs_rt_live, false);
    assert.equal(hb1.gtfs_version, "2026-12-06");

    const hb2 = await upsertWorkerHeartbeat(pgliteSql, {
      workerName: "ubuntu-n3530",
      gtfsVersion: "2026-12-07",
      metaJson: { rss_mb: 68 }
    });
    assert.equal(hb2.gtfs_version, "2026-12-07");

    // 2. claimOutboxBatch, markOutboxSent, markOutboxFailed, requeueStaleOutbox
    const channelRes = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (type, destination_json, verified, active)
       VALUES ('webpush', '{"endpoint":"https://push.example.test/sub"}'::jsonb, true, true)
       RETURNING id`
    );
    const channelId = channelRes.rows[0]?.id;
    assert.ok(channelId);

    await db.query(
      `INSERT INTO public.notification_outbox (dedupe_key, channel_id, payload_json, scheduled_for, max_attempts)
       VALUES
         ('helper-sent', $1, '{"title":"Leave now"}'::jsonb, now() - interval '2 minutes', 3),
         ('helper-fail', $1, '{"title":"Retry me"}'::jsonb, now() - interval '1 minute', 2)`,
      [channelId]
    );

    const claimed = await claimOutboxBatch(pgliteSql, 5);
    assert.equal(claimed.length, 2);

    const first = claimed.find((r) => r.dedupe_key === "helper-sent");
    const second = claimed.find((r) => r.dedupe_key === "helper-fail");
    assert.ok(first);
    assert.ok(second);

    const sentRow = await markOutboxSent(pgliteSql, first.id);
    assert.ok(sentRow);
    assert.equal(sentRow.status, "sent");
    assert.ok(sentRow.sent_at !== null);
    assert.equal(sentRow.locked_at, null);

    // First failure (attempts=1 < max_attempts=2) -> requeued to pending with backoff
    const failedOnce = await markOutboxFailed(pgliteSql, second.id, "telegram_timeout", 0);
    assert.ok(failedOnce);
    assert.equal(failedOnce.status, "pending");
    assert.equal(failedOnce.last_error, "telegram_timeout");
    assert.equal(failedOnce.locked_at, null);

    // Claim again (attempts becomes 2/2), then fail again -> dead_letter
    const reclaimed = await claimOutboxBatch(pgliteSql, 5);
    assert.equal(reclaimed.length, 1);
    assert.equal(reclaimed[0]?.attempts, 2);

    const deadLettered = await markOutboxFailed(pgliteSql, second.id, "telegram_500", 60);
    assert.ok(deadLettered);
    assert.equal(deadLettered.status, "dead_letter");
    assert.equal(deadLettered.last_error, "telegram_500");

    const staleCount = await requeueStaleOutbox(pgliteSql, 120);
    assert.equal(staleCount, 0);
  });

  it("verifies 0003 and 0004 migrations and RLS enforcement on all 15 public tables", async () => {
    const tablesRes = await db.query<{ tablename: string; rowsecurity: boolean }>(
      `SELECT tablename, rowsecurity
       FROM pg_tables
       WHERE schemaname = 'public'
       ORDER BY tablename ASC`
    );

    const expectedTables = [
      "commute_legs",
      "commute_plans_today",
      "commutes",
      "gtfs_snapshots",
      "gtfsrt_leg_telemetry",
      "holiday_overrides",
      "leg_calibration_state",
      "leg_observations",
      "notification_channels",
      "notification_outbox",
      "route_leg_profiles",
      "tracked_route_patterns",
      "tracked_routes",
      "tracked_stops",
      "trip_checkins",
      "worker_heartbeats"
    ];

    assert.equal(tablesRes.rows.length, 16);
    assert.deepEqual(
      tablesRes.rows.map((r) => r.tablename),
      expectedTables
    );
    for (const row of tablesRes.rows) {
      assert.equal(row.rowsecurity, true, `Expected RLS enabled on public.${row.tablename}`);
    }

    // Seed a parent route and route pattern as superuser
    await db.query(
      `INSERT INTO public.tracked_routes (route_id, short_name, rider_codes, system)
       VALUES ('R-PAT-1', 'B11', ARRAY['B11'], 'troncal')
       ON CONFLICT (route_id) DO NOTHING`
    );
    await db.query(
      `INSERT INTO public.tracked_route_patterns (route_id, direction_id, headsign, stop_ids)
       VALUES ('R-PAT-1', 0, 'Portal Norte', ARRAY['S1', 'S2', 'S3'])
       ON CONFLICT (route_id, direction_id) DO UPDATE SET stop_ids = EXCLUDED.stop_ids`
    );

    // Reject invalid direction_id outside (0, 1)
    await assert.rejects(
      db.query(
        `INSERT INTO public.tracked_route_patterns (route_id, direction_id, headsign, stop_ids)
         VALUES ('R-PAT-1', 2, 'Invalid Dir', ARRAY['S1'])`
      ),
      /check constraint/i
    );

    // Verify grants + RLS matrix on tracked_route_patterns: anon, intruder, inactive owner, active owner
    await runAsRole(db, "anon", null, async (tx) => {
      await expectTxError(
        tx,
        "SELECT * FROM public.tracked_route_patterns",
        /permission denied/i
      );
      await expectTxError(
        tx,
        `INSERT INTO public.tracked_route_patterns (route_id, direction_id, stop_ids)
         VALUES ('R-PAT-1', 1, ARRAY['S3', 'S2'])`,
        /permission denied/i
      );
    });

    await runAsRole(
      db,
      "authenticated",
      { sub: INTRUDER_UID, email: INTRUDER_EMAIL },
      async (tx) => {
        const read = await tx.query("SELECT * FROM public.tracked_route_patterns");
        assert.equal(read.rows.length, 0);
        await expectTxError(
          tx,
          `INSERT INTO public.tracked_route_patterns (route_id, direction_id, stop_ids)
           VALUES ('R-PAT-1', 1, ARRAY['S3', 'S2'])`,
          /permission denied/i
        );
      }
    );

    await runAsRole(
      db,
      "authenticated",
      { sub: INACTIVE_UID, email: INACTIVE_EMAIL },
      async (tx) => {
        const read = await tx.query("SELECT * FROM public.tracked_route_patterns");
        assert.equal(read.rows.length, 0);
      }
    );

    await runAsRole(
      db,
      "authenticated",
      { sub: OWNER_UID, email: OWNER_EMAIL },
      async (tx) => {
        const read = await tx.query<{ route_id: string; direction_id: number; stop_ids: string[] }>(
          "SELECT route_id, direction_id, stop_ids FROM public.tracked_route_patterns WHERE route_id = 'R-PAT-1'"
        );
        assert.equal(read.rows.length, 1);
        assert.deepEqual(read.rows[0]?.stop_ids, ["S1", "S2", "S3"]);

        // Read-only catalog table cannot be mutated by authenticated role
        await expectTxError(
          tx,
          `INSERT INTO public.tracked_route_patterns (route_id, direction_id, headsign, stop_ids)
           VALUES ('R-PAT-1', 1, 'Portal Sur', ARRAY['S3', 'S2', 'S1'])`,
          /permission denied/i
        );
      }
    );
  });

  it("verifies typed catalog sync helpers (getActiveGtfsSnapshot, getActiveTransitLegTargets, upsertGtfsCatalogSync) on PGlite", async () => {
    const createAdapter = (runner: { query: PGlite["query"] }): DbSql => {
      const fn = async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ): Promise<unknown[]> => {
        let text = strings[0] ?? "";
        for (let i = 0; i < values.length; i += 1) {
          text += `$${i + 1}${strings[i + 1] ?? ""}`;
        }
        const res = await runner.query(text, values);
        return res.rows;
      };
      (fn as unknown as { begin?: unknown }).begin = async <T>(
        cb: (txSql: DbSql) => Promise<T>
      ): Promise<T> => db.transaction(async (tx) => cb(createAdapter(tx)));
      return fn as unknown as DbSql;
    };

    const pgliteSql = createAdapter(db);

    const beforeSnapshot = await getActiveGtfsSnapshot(pgliteSql);
    assert.equal(beforeSnapshot, null);

    // Sync #1 with small batchSize=2 to exercise chunked multi-batch upserts
    const sync1 = await upsertGtfsCatalogSync(pgliteSql, {
      batchSize: 2,
      snapshot: {
        versionDate: "2026-12-06",
        sourceUrl: "https://gtfs.transmilenio.gov.co/GTFS.zip",
        sha256: "aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff66667777888899990000"
      },
      routes: [
        {
          routeId: "CAT-R1",
          shortName: "HK635",
          longName: "Usme - Fontibon",
          riderCodes: ["HK635", "H635", "K635"],
          system: "zonal_urbano",
          directionLabel: "Usme - Fontibon"
        },
        {
          routeId: "CAT-R2",
          shortName: "C25",
          longName: "Portal Suba - Portal 20 de Julio",
          riderCodes: ["C25"],
          system: "troncal",
          directionLabel: "Portal Suba"
        },
        {
          routeId: "CAT-R3",
          shortName: "C25",
          longName: "Zonal Suba",
          riderCodes: ["C25"],
          system: "zonal_urbano",
          directionLabel: "Suba"
        }
      ],
      stops: [
        { stopId: "CAT-S1", code: "100A01", name: "Stop One", lat: 4.65, lon: -74.06, parentStation: null },
        { stopId: "CAT-S2", code: "100A02", name: "Stop Two", lat: 4.66, lon: -74.07, parentStation: null },
        { stopId: "CAT-S3", code: "100A03", name: "Stop Three", lat: 4.67, lon: -74.08, parentStation: "CAT-P1" }
      ],
      routePatterns: [
        { routeId: "CAT-R1", directionId: 0, headsign: "Fontibon", stopIds: ["CAT-S1", "CAT-S2", "CAT-S3"] },
        { routeId: "CAT-R1", directionId: 1, headsign: "Usme", stopIds: ["CAT-S3", "CAT-S2", "CAT-S1"] },
        { routeId: "CAT-R2", directionId: 0, headsign: "Portal Suba", stopIds: ["CAT-S1", "CAT-S3"] }
      ],
      legProfiles: [
        {
          routeId: "CAT-R1",
          originStopId: "CAT-S1",
          destStopId: "CAT-S3",
          dayGroup: "weekday",
          hourBucket: 7,
          schedHeadwayMin: 10,
          schedRuntimeMin: 24.5,
          firstDepSec: 18000,
          lastDepSec: 82800,
          operates: true
        },
        {
          routeId: "CAT-R1",
          originStopId: "CAT-S1",
          destStopId: "CAT-S3",
          dayGroup: "sunday_holiday",
          hourBucket: 7,
          schedHeadwayMin: null,
          schedRuntimeMin: null,
          firstDepSec: null,
          lastDepSec: null,
          operates: false
        }
      ]
    });

    assert.equal(sync1.snapshot.is_active, true);
    assert.equal(sync1.snapshot.version_date, "2026-12-06");
    assert.equal(sync1.routesUpserted, 3);
    assert.equal(sync1.stopsUpserted, 3);
    assert.equal(sync1.routePatternsUpserted, 3);
    assert.equal(sync1.legProfilesUpserted, 2);

    const active1 = await getActiveGtfsSnapshot(pgliteSql);
    assert.ok(active1);
    assert.equal(active1.id, sync1.snapshot.id);
    assert.equal(active1.sha256, sync1.snapshot.sha256);

    // Seed commute_legs (transit + walk) and verify getActiveTransitLegTargets deduplicates cleanly
    const commuteRes = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask)
       VALUES ('Catalog Target Commute', 28800, 31)
       RETURNING id`
    );
    const commuteId = commuteRes.rows[0]?.id;
    assert.ok(commuteId);

    const commute2Res = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask)
       VALUES ('Duplicate Target Commute', 32400, 31)
       RETURNING id`
    );
    const commute2Id = commute2Res.rows[0]?.id;
    assert.ok(commute2Id);

    await db.query(
      `INSERT INTO public.commute_legs (commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES
         ($1, 1, 'walk', NULL, NULL, NULL, 5),
         ($1, 2, 'transit', 'CAT-R1', 'CAT-S1', 'CAT-S3', 25),
         ($2, 1, 'transit', 'CAT-R1', 'CAT-S1', 'CAT-S3', 25),
         ($2, 2, 'transit', 'CAT-R2', 'CAT-S1', 'CAT-S3', 15)`,
      [commuteId, commute2Id]
    );

    const targets = await getActiveTransitLegTargets(pgliteSql);
    assert.deepEqual(targets, [
      { routeId: "CAT-R1", originStopId: "CAT-S1", destStopId: "CAT-S3" },
      { routeId: "CAT-R2", originStopId: "CAT-S1", destStopId: "CAT-S3" }
    ]);

    // Sync #2 flips active snapshot atomically and updates existing rows
    const sync2 = await upsertGtfsCatalogSync(pgliteSql, {
      snapshot: {
        versionDate: "2026-12-07",
        sourceUrl: "https://storage.googleapis.com/gtfs-estaticos/GTFS_20261207.zip",
        sha256: "1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff"
      },
      routes: [
        {
          routeId: "CAT-R1",
          shortName: "HK635",
          longName: "Usme - Fontibon Updated",
          riderCodes: ["HK635", "H635", "K635"],
          system: "zonal_urbano",
          directionLabel: "Updated"
        }
      ],
      stops: [],
      routePatterns: [
        { routeId: "CAT-R1", directionId: 0, headsign: "Fontibon Express", stopIds: ["CAT-S1", "CAT-S3"] }
      ],
      legProfiles: []
    });

    const activeSnapshots = await db.query<{ id: string; is_active: boolean }>(
      "SELECT id, is_active FROM public.gtfs_snapshots ORDER BY loaded_at ASC"
    );
    assert.equal(activeSnapshots.rows.length, 2);
    assert.equal(activeSnapshots.rows.filter((s) => s.is_active).length, 1);

    const active2 = await getActiveGtfsSnapshot(pgliteSql);
    assert.ok(active2);
    assert.equal(active2.id, sync2.snapshot.id);
    assert.equal(active2.version_date, "2026-12-07");

    const updatedPattern = await db.query<{ headsign: string; stop_ids: string[] }>(
      "SELECT headsign, stop_ids FROM public.tracked_route_patterns WHERE route_id = 'CAT-R1' AND direction_id = 0"
    );
    assert.equal(updatedPattern.rows[0]?.headsign, "Fontibon Express");
    assert.deepEqual(updatedPattern.rows[0]?.stop_ids, ["CAT-S1", "CAT-S3"]);
  });

  it("verifies US-007 typed helpers (enqueueNotification, rescheduleOutboxRetry, markOutboxDeadLetter, loadEvaluationContext, upsertCommutePlanToday) on PGlite", async () => {
    const pgliteSql = (async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<unknown[]> => {
      let text = strings[0] ?? "";
      for (let i = 0; i < values.length; i += 1) {
        text += `$${i + 1}${strings[i + 1] ?? ""}`;
      }
      const res = await db.query(text, values);
      return res.rows;
    }) as unknown as DbSql;

    // Clean state for deterministic assertions
    await db.query("DELETE FROM public.notification_outbox");
    await db.query("DELETE FROM public.notification_channels");
    await db.query("DELETE FROM public.commute_plans_today");
    await db.query("DELETE FROM public.leg_calibration_state");
    await db.query("DELETE FROM public.commute_legs");
    await db.query("DELETE FROM public.commutes");
    await db.query("DELETE FROM public.holiday_overrides");

    // Seed channels: one active+verified, one inactive, one unverified
    const chVerified = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (type, destination_json, verified, active)
       VALUES ('telegram', '{"chat_id":"10001"}'::jsonb, true, true)
       RETURNING id`
    );
    const chInactive = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (type, destination_json, verified, active)
       VALUES ('telegram', '{"chat_id":"10002"}'::jsonb, true, false)
       RETURNING id`
    );
    const chUnverified = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (type, destination_json, verified, active)
       VALUES ('webpush', '{"endpoint":"https://push.test/unverified"}'::jsonb, false, true)
       RETURNING id`
    );
    const verifiedChannelId = chVerified.rows[0]?.id;
    const inactiveChannelId = chInactive.rows[0]?.id;
    const unverifiedChannelId = chUnverified.rows[0]?.id;
    assert.ok(verifiedChannelId);
    assert.ok(inactiveChannelId);
    assert.ok(unverifiedChannelId);

    // 1. enqueueNotification idempotency
    const dueNow = new Date(Date.now() - 5_000);
    const inserted = await enqueueNotification(pgliteSql, {
      dedupeKey: "us007-test:2026-07-14:t30:ch1",
      channelId: verifiedChannelId,
      payloadJson: { stage: "t30", commuteName: "Morning" },
      scheduledFor: dueNow,
      maxAttempts: 3
    });
    assert.ok(inserted);
    assert.equal(inserted.dedupe_key, "us007-test:2026-07-14:t30:ch1");
    assert.equal(inserted.status, "pending");
    assert.equal(inserted.max_attempts, 3);

    const duplicate = await enqueueNotification(pgliteSql, {
      dedupeKey: "us007-test:2026-07-14:t30:ch1",
      channelId: verifiedChannelId,
      payloadJson: { stage: "t30", duplicate: true },
      scheduledFor: dueNow
    });
    assert.equal(duplicate, null);

    // 2. getNotificationChannelsByIds
    const loadedChannels = await getNotificationChannelsByIds(pgliteSql, [
      verifiedChannelId,
      inactiveChannelId,
      verifiedChannelId
    ]);
    assert.equal(loadedChannels.length, 2);

    // 3. claim -> rescheduleOutboxRetry -> reclaim -> markOutboxDeadLetter
    const claimed1 = await claimOutboxBatch(pgliteSql, 5);
    assert.equal(claimed1.length, 1);
    const item = claimed1[0];
    assert.ok(item);
    assert.equal(item.status, "processing");
    assert.equal(item.attempts, 1);

    const retryAt = new Date(Date.now() + 60_000);
    const rescheduled = await rescheduleOutboxRetry(
      pgliteSql,
      item.id,
      retryAt,
      "transient_503"
    );
    assert.ok(rescheduled);
    assert.equal(rescheduled.status, "pending");
    assert.equal(rescheduled.locked_at, null);
    assert.equal(rescheduled.last_error, "transient_503");
    assert.equal(new Date(rescheduled.scheduled_for).getTime(), retryAt.getTime());

    // Should not be claimed while scheduled_for is in the future
    const claimedFuture = await claimOutboxBatch(pgliteSql, 5);
    assert.equal(claimedFuture.length, 0);

    // Force due and reclaim
    await db.query(
      `UPDATE public.notification_outbox
       SET scheduled_for = now() - interval '1 second'
       WHERE id = $1::uuid`,
      [item.id]
    );
    const claimed2 = await claimOutboxBatch(pgliteSql, 5);
    assert.equal(claimed2.length, 1);
    assert.equal(claimed2[0]?.attempts, 2);

    const dead = await markOutboxDeadLetter(pgliteSql, item.id, "permanent_403");
    assert.ok(dead);
    assert.equal(dead.status, "dead_letter");
    assert.equal(dead.locked_at, null);
    assert.equal(dead.last_error, "permanent_403");

    // 4. loadEvaluationContext
    const enabledCommute = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
       VALUES ('Office Weekday', 28800, 62, 5, 1.40, true)
       RETURNING id`
    );
    const disabledCommute = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask, enabled)
       VALUES ('Disabled Commute', 32400, 62, false)
       RETURNING id`
    );
    const enabledId = enabledCommute.rows[0]?.id;
    const disabledId = disabledCommute.rows[0]?.id;
    assert.ok(enabledId);
    assert.ok(disabledId);

    // Insert legs out of seq order to verify seq ASC ordering
    const leg2Res = await db.query<{ id: string }>(
      `INSERT INTO public.commute_legs (commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES ($1, 2, 'transit', 'CAT-R1', 'CAT-S1', 'CAT-S3', 24.5)
       RETURNING id`,
      [enabledId]
    );
    const leg1Res = await db.query<{ id: string }>(
      `INSERT INTO public.commute_legs (commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES ($1, 1, 'walk', NULL, NULL, NULL, 6.0)
       RETURNING id`,
      [enabledId]
    );
    await db.query(
      `INSERT INTO public.commute_legs (commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES ($1, 1, 'transit', 'CAT-R2', 'CAT-S1', 'CAT-S3', 15.0)`,
      [disabledId]
    );
    const transitLegId = leg2Res.rows[0]?.id;
    assert.ok(transitLegId);
    assert.ok(leg1Res.rows[0]?.id);

    await db.query(
      `INSERT INTO public.leg_calibration_state (leg_id, day_group, hour_bucket, n_valid, ewma_bias_min, robust_sigma_min)
       VALUES
         ($1, 'weekday', 7, 6, 2.50, 3.10),
         ($1, 'saturday', 7, 2, 1.00, 2.00)`,
      [transitLegId]
    );

    await db.query(
      `INSERT INTO public.holiday_overrides (holiday_date, is_holiday, reason, ciclovia_override)
       VALUES ('2026-07-15', true, 'Special Local Holiday', false)`
    );

    const overridesOnly = await listHolidayOverrides(pgliteSql);
    assert.equal(overridesOnly.length, 1);
    assert.equal(overridesOnly[0]?.holiday_date, "2026-07-15");

    const ctx = await loadEvaluationContext(pgliteSql, "weekday");
    assert.equal(ctx.dayGroup, "weekday");
    assert.equal(ctx.commutes.length, 1);
    assert.equal(ctx.commutes[0]?.commute.id, enabledId);
    assert.deepEqual(
      ctx.commutes[0]?.legs.map((l) => l.seq),
      [1, 2]
    );
    assert.equal(ctx.routesById["CAT-R1"]?.system, "zonal_urbano");
    assert.equal(ctx.routesById["CAT-R1"]?.short_name, "HK635");
    assert.equal(ctx.routesById["CAT-R2"], undefined);
    // Only weekday profiles for CAT-R1 (CAT-S1 -> CAT-S3)
    assert.equal(ctx.legProfiles.length, 1);
    assert.equal(ctx.legProfiles[0]?.day_group, "weekday");
    assert.equal(ctx.legProfiles[0]?.hour_bucket, 7);
    // Only weekday calibration state
    assert.equal(ctx.calibrationStates.length, 1);
    assert.equal(ctx.calibrationStates[0]?.day_group, "weekday");
    assert.equal(ctx.calibrationStates[0]?.n_valid, 6);
    assert.equal(ctx.holidayOverrides.length, 1);
    assert.equal(ctx.holidayOverrides[0]?.holiday_date, "2026-07-15");
    // Only active AND verified channels
    assert.equal(ctx.activeChannels.length, 1);
    assert.equal(ctx.activeChannels[0]?.id, verifiedChannelId);

    // 5. upsertCommutePlanToday (insert then update on conflict)
    const leave1 = new Date("2026-07-14T12:15:00.000Z");
    const plan1 = await upsertCommutePlanToday(pgliteSql, {
      commuteId: enabledId,
      serviceDate: "2026-07-14",
      computedLeaveAt: leave1,
      mode: "theoretical_schedule",
      breakdownJson: { totalBudgetedMin: 45 }
    });
    assert.equal(plan1.commute_id, enabledId);
    assert.equal(plan1.service_date, "2026-07-14");
    assert.equal(plan1.mode, "theoretical_schedule");
    assert.equal(new Date(plan1.computed_leave_at).getTime(), leave1.getTime());

    const leave2 = new Date("2026-07-14T12:10:00.000Z");
    const plan2 = await upsertCommutePlanToday(pgliteSql, {
      commuteId: enabledId,
      serviceDate: "2026-07-14",
      computedLeaveAt: leave2,
      mode: "calibrated_schedule",
      breakdownJson: { totalBudgetedMin: 50 }
    });
    assert.equal(plan2.id, plan1.id);
    assert.equal(plan2.mode, "calibrated_schedule");
    assert.equal(new Date(plan2.computed_leave_at).getTime(), leave2.getTime());
    assert.deepEqual(plan2.breakdown_json, { totalBudgetedMin: 50 });
  });

  it("verifies US-008 migration 0004 RLS matrix, Telegram pairing lifecycle, idempotent check-ins, and calibration upsert on PGlite", async () => {
    const createAdapter = (runner: { query: PGlite["query"] }): DbSql => {
      const fn = async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ): Promise<unknown[]> => {
        let text = strings[0] ?? "";
        for (let i = 0; i < values.length; i += 1) {
          text += `$${i + 1}${strings[i + 1] ?? ""}`;
        }
        const res = await runner.query(text, values);
        return res.rows;
      };
      (fn as unknown as { begin?: unknown }).begin = async <T>(
        cb: (txSql: DbSql) => Promise<T>
      ): Promise<T> => db.transaction(async (tx) => cb(createAdapter(tx)));
      return fn as unknown as DbSql;
    };
    const pgliteSql = createAdapter(db);

    await db.query("DELETE FROM public.trip_checkins");
    await db.query("DELETE FROM public.leg_observations");
    await db.query("DELETE FROM public.leg_calibration_state");
    await db.query("DELETE FROM public.notification_outbox");
    await db.query("DELETE FROM public.notification_channels");

    // Verify indexes on public.trip_checkins
    const idxRes = await db.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename = 'trip_checkins'
       ORDER BY indexname ASC`
    );
    const indexNames = idxRes.rows.map((r) => r.indexname);
    assert.ok(indexNames.includes("idx_trip_checkins_plan_recorded"));
    assert.ok(indexNames.includes("idx_trip_checkins_leg"));

    // 1. Pairing lifecycle: valid code, replay rejection, expired code, invalid code
    const t0 = new Date("2026-07-14T12:00:00.000Z");
    const req1 = await createTelegramPairingRequest(pgliteSql, 15, t0);
    assert.equal(req1.pairingCode.length, 8);
    assert.equal(req1.expiresAt.toISOString(), "2026-07-14T12:15:00.000Z");

    // Verify only hash is stored, never plaintext pairing code
    const storedBefore = await db.query<{
      pairing_code_hash: string | null;
      verified: boolean;
      active: boolean;
    }>(
      `SELECT pairing_code_hash, verified, active
       FROM public.notification_channels
       WHERE id = $1::uuid`,
      [req1.channelId]
    );
    assert.equal(storedBefore.rows[0]?.pairing_code_hash, hashPairingCode(req1.pairingCode));
    assert.equal(storedBefore.rows[0]?.verified, false);
    assert.equal(storedBefore.rows[0]?.active, true);

    // Invalid code fails
    const badPair = await completeTelegramPairing(
      pgliteSql,
      "WRONGCOD",
      { chatId: "777001", username: "owner", firstName: "Ronet" },
      new Date("2026-07-14T12:05:00.000Z")
    );
    assert.equal(badPair, null);

    // Valid code (case-insensitive + trimmed) succeeds and clears pairing fields
    const paired = await completeTelegramPairing(
      pgliteSql,
      `  ${req1.pairingCode.toLowerCase()}  `,
      { chatId: "777001", username: "owner_handle", firstName: "Owner" },
      new Date("2026-07-14T12:05:00.000Z")
    );
    assert.ok(paired);
    assert.equal(paired.id, req1.channelId);
    assert.equal(paired.verified, true);
    assert.equal(paired.active, true);
    assert.equal(paired.pairing_code_hash, null);
    assert.equal(paired.pairing_expires_at, null);
    assert.equal(paired.destination_json.chat_id, "777001");
    assert.equal(paired.destination_json.username, "owner_handle");
    assert.equal(paired.destination_json.first_name, "Owner");

    // Replay with the same code is strictly rejected
    const replay = await completeTelegramPairing(
      pgliteSql,
      req1.pairingCode,
      { chatId: "999999", username: "attacker" },
      new Date("2026-07-14T12:06:00.000Z")
    );
    assert.equal(replay, null);

    // Expired pairing code is rejected
    const reqExpired = await createTelegramPairingRequest(pgliteSql, 10, t0);
    const expiredAttempt = await completeTelegramPairing(
      pgliteSql,
      reqExpired.pairingCode,
      { chatId: "777002" },
      new Date("2026-07-14T12:10:01.000Z")
    );
    assert.equal(expiredAttempt, null);

    // 2. Chat ID and channel ID verification + revocation enforcement
    const byChat = await findVerifiedTelegramChannelByChatId(pgliteSql, "777001");
    assert.ok(byChat);
    assert.equal(byChat.id, req1.channelId);
    assert.equal(await findVerifiedTelegramChannelByChatId(pgliteSql, "888888"), null);

    const byIdActive = await getVerifiedTelegramChannelById(pgliteSql, req1.channelId);
    assert.ok(byIdActive);

    // Revoke channel (active = false) -> both lookups must return null
    await db.query(
      `UPDATE public.notification_channels SET active = false WHERE id = $1::uuid`,
      [req1.channelId]
    );
    assert.equal(await getVerifiedTelegramChannelById(pgliteSql, req1.channelId), null);
    assert.equal(await findVerifiedTelegramChannelByChatId(pgliteSql, "777001"), null);

    // Re-enable for remaining tests
    await db.query(
      `UPDATE public.notification_channels SET active = true WHERE id = $1::uuid`,
      [req1.channelId]
    );

    // 3. Seed plan + check-ins + verify RLS matrix on trip_checkins
    const existingCommutes = await db.query<{ id: string }>(
      "SELECT id FROM public.commutes WHERE enabled = true ORDER BY created_at ASC LIMIT 1"
    );
    const commuteId = existingCommutes.rows[0]?.id;
    assert.ok(commuteId);

    const transitLegRes = await db.query<{ id: string }>(
      `SELECT id FROM public.commute_legs
       WHERE commute_id = $1::uuid AND leg_type = 'transit'
       ORDER BY seq ASC LIMIT 1`,
      [commuteId]
    );
    const transitLegId = transitLegRes.rows[0]?.id;
    assert.ok(transitLegId);

    const plan = await upsertCommutePlanToday(pgliteSql, {
      commuteId,
      serviceDate: "2026-07-16",
      computedLeaveAt: new Date("2026-07-16T12:15:00.000Z"),
      mode: "theoretical_schedule",
      breakdownJson: { serviceDay: { dayGroup: "weekday" } }
    });

    const firstDep = await recordTripCheckin(pgliteSql, {
      planId: plan.id,
      eventKey: "departed",
      recordedAt: new Date("2026-07-16T12:16:00.000Z"),
      telegramCallbackId: "cb-1"
    });
    assert.equal(firstDep.inserted, true);
    assert.equal(firstDep.row.event_key, "departed");

    // Duplicate event_key on same plan is idempotent
    const dupDep = await recordTripCheckin(pgliteSql, {
      planId: plan.id,
      eventKey: "departed",
      recordedAt: new Date("2026-07-16T12:17:00.000Z"),
      telegramCallbackId: "cb-2"
    });
    assert.equal(dupDep.inserted, false);
    assert.equal(dupDep.row.id, firstDep.row.id);
    assert.equal(dupDep.row.telegram_callback_id, "cb-1");

    // Grants + RLS matrix on public.trip_checkins: anon, intruder, inactive owner, active owner
    await runAsRole(db, "anon", null, async (tx) => {
      await expectTxError(
        tx,
        "SELECT * FROM public.trip_checkins",
        /permission denied/i
      );
      await expectTxError(
        tx,
        `INSERT INTO public.trip_checkins (plan_id, event_key) VALUES ('${plan.id}', 'anon_ev')`,
        /permission denied/i
      );
    });

    await runAsRole(
      db,
      "authenticated",
      { sub: INTRUDER_UID, email: INTRUDER_EMAIL },
      async (tx) => {
        const read = await tx.query("SELECT * FROM public.trip_checkins");
        assert.equal(read.rows.length, 0);
        await expectTxError(
          tx,
          `INSERT INTO public.trip_checkins (plan_id, event_key) VALUES ('${plan.id}', 'intruder_ev')`,
          /permission denied/i
        );
      }
    );

    await runAsRole(
      db,
      "authenticated",
      { sub: INACTIVE_UID, email: INACTIVE_EMAIL },
      async (tx) => {
        const read = await tx.query("SELECT * FROM public.trip_checkins");
        assert.equal(read.rows.length, 0);
      }
    );

    await runAsRole(
      db,
      "authenticated",
      { sub: OWNER_UID, email: OWNER_EMAIL },
      async (tx) => {
        const read = await tx.query("SELECT * FROM public.trip_checkins");
        assert.equal(read.rows.length, 1);
      }
    );

    // 4. listTripCheckins ordering + skipped commute lookup
    await recordTripCheckin(pgliteSql, {
      planId: plan.id,
      eventKey: "skipped",
      recordedAt: new Date("2026-07-16T12:18:00.000Z"),
      telegramCallbackId: "cb-skip"
    });
    const allCheckins = await listTripCheckins(pgliteSql, plan.id);
    assert.deepEqual(
      allCheckins.map((c) => c.event_key),
      ["departed", "skipped"]
    );

    const skippedIds = await listSkippedCommuteIdsForDate(pgliteSql, "2026-07-16");
    assert.deepEqual(skippedIds, [commuteId]);

    const evalCtxWithDate = await loadEvaluationContext(pgliteSql, "weekday", "2026-07-16");
    assert.deepEqual(evalCtxWithDate.skippedCommuteIds, [commuteId]);

    // 5. getPlanContextForCheckin
    const planCtx = await getPlanContextForCheckin(pgliteSql, plan.id);
    assert.ok(planCtx);
    assert.equal(planCtx.commuteName, "Office Weekday");
    assert.equal(planCtx.dayGroup, "weekday");
    assert.deepEqual(
      planCtx.legs.map((l) => l.seq),
      [1, 2]
    );
    assert.equal(planCtx.routesById["CAT-R1"]?.short_name, "HK635");
    assert.deepEqual(planCtx.routesById["CAT-R1"]?.rider_codes, ["HK635", "H635", "K635"]);
    assert.equal(planCtx.legProfiles.length, 1);

    // 6. getWorkerHeartbeat
    const hbMissing = await getWorkerHeartbeat(pgliteSql, "telegram-poller");
    assert.equal(hbMissing, null);
    await upsertWorkerHeartbeat(pgliteSql, {
      workerName: "telegram-poller",
      metaJson: { last_update_id: 42 }
    });
    const hbLoaded = await getWorkerHeartbeat(pgliteSql, "telegram-poller");
    assert.ok(hbLoaded);
    assert.equal(hbLoaded.meta_json.last_update_id, 42);

    // 7. End-to-end recordLegObservationAndRecalibrate matching core replay exactly
    const sampleRawMinutes = [22, 24, 23, 25, 24, 90, 42]; // 90 = rejected_outlier (>2.5*20), 42 = clamped (>med+2.5*sigma)
    const schedMin = 20;
    let lastRecal: Awaited<ReturnType<typeof recordLegObservationAndRecalibrate>> | null = null;
    for (let i = 0; i < sampleRawMinutes.length; i += 1) {
      lastRecal = await recordLegObservationAndRecalibrate(pgliteSql, {
        planId: plan.id,
        legId: transitLegId,
        dayGroup: "weekday",
        hourBucket: 7,
        rawMinutes: sampleRawMinutes[i]!,
        schedMinutes: schedMin,
        recordedAt: new Date(Date.UTC(2026, 6, 16, 12, i, 0))
      });
    }

    const expected = recomputeCalibrationFromHistory(
      sampleRawMinutes.map((rawMinutes) => ({ rawMinutes, schedMinutes: schedMin }))
    );

    assert.ok(lastRecal);
    assert.equal(lastRecal.observation.status, "clamped");
    assert.equal(lastRecal.calibrationState.n_valid, expected.state.nValid);
    assert.equal(
      Number(lastRecal.calibrationState.ewma_bias_min),
      Number(expected.state.ewmaBiasMin.toFixed(2))
    );
    assert.equal(
      Number(lastRecal.calibrationState.robust_sigma_min),
      Number(expected.state.robustSigmaMin.toFixed(2))
    );
    assert.equal(
      Number(lastRecal.calibrationState.rolling_p85_min),
      Number(expected.state.rollingP85Min!.toFixed(2))
    );

    const obsStatuses = await db.query<{ status: string }>(
      `SELECT status
       FROM public.leg_observations
       WHERE leg_id = $1::uuid AND day_group = 'weekday' AND hour_bucket = 7
       ORDER BY recorded_at ASC`,
      [transitLegId]
    );
    assert.deepEqual(
      obsStatuses.rows.map((r) => r.status),
      expected.results.map((r) => r.status)
    );
  });

  it("BUG-001 regression: guarantees all JSONB writes infer OID 25 (text), store jsonb_typeof = 'object' under postgres.js serialization, and defensively normalize legacy stringified rows", async () => {
    const PG_OID_TEXT = 25;
    const PG_OID_JSON = 114;
    const PG_OID_JSONB = 3802;
    const DIRECT_JSON_PARAM_CAST_RE = /\$(\d+)\s*::\s*jsonb?\b/gi;

    const observedQueries: Array<{ text: string; paramOids: number[] }> = [];

    // 1. Prove the root cause on real Postgres parser:
    //    bare `$1::jsonb` infers OID 3802 (jsonb), causing postgres.js to JSON.stringify
    //    an already-stringified payload into a JSONB string scalar (`jsonb_typeof = 'string'`).
    //    Explicit `($1::text)::jsonb` infers OID 25 (text), preventing double serialization.
    const buggyDesc = await db.describeQuery("SELECT $1::jsonb AS val");
    assert.equal(buggyDesc.queryParams[0]?.dataTypeID, PG_OID_JSONB);
    const buggySerialized = JSON.stringify(JSON.stringify({ chat_id: "555" }));
    const buggyRes = await db.query<{ typeof_val: string }>(
      "SELECT jsonb_typeof($1::jsonb) AS typeof_val",
      [buggySerialized]
    );
    assert.equal(buggyRes.rows[0]?.typeof_val, "string");

    const fixedDesc = await db.describeQuery("SELECT ($1::text)::jsonb AS val");
    assert.equal(fixedDesc.queryParams[0]?.dataTypeID, PG_OID_TEXT);
    const fixedRes = await db.query<{ typeof_val: string; chat_id: string }>(
      "SELECT jsonb_typeof(($1::text)::jsonb) AS typeof_val, (($1::text)::jsonb) ->> 'chat_id' AS chat_id",
      [JSON.stringify({ chat_id: "555" })]
    );
    assert.equal(fixedRes.rows[0]?.typeof_val, "object");
    assert.equal(fixedRes.rows[0]?.chat_id, "555");

    // 2. Build a postgres.js-faithful adapter that queries Postgres's ParameterDescription
    //    and applies postgres.js's exact JSON/JSONB serializer (`JSON.stringify`) whenever
    //    a parameter has OID 114 (json) or 3802 (jsonb).
    const createPostgresJsSimAdapter = (
      runner: { query: PGlite["query"] },
      isInTransaction: boolean
    ): DbSql => {
      const fn = async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ): Promise<unknown[]> => {
        let text = strings[0] ?? "";
        for (let i = 0; i < values.length; i += 1) {
          text += `$${i + 1}${strings[i + 1] ?? ""}`;
        }

        let boundValues: unknown[];
        if (!isInTransaction && values.length > 0) {
          const desc = await db.describeQuery(text);
          const paramOids = desc.queryParams.map((p) => p.dataTypeID);
          observedQueries.push({ text, paramOids });
          boundValues = values.map((val, idx) => {
            const oid = paramOids[idx];
            if (val !== null && (oid === PG_OID_JSON || oid === PG_OID_JSONB)) {
              return JSON.stringify(val);
            }
            return val;
          });
        } else {
          const directJsonIndices = new Set<number>();
          for (const match of text.matchAll(DIRECT_JSON_PARAM_CAST_RE)) {
            directJsonIndices.add(Number(match[1]) - 1);
          }
          boundValues = values.map((val, idx) =>
            val !== null && directJsonIndices.has(idx) ? JSON.stringify(val) : val
          );
        }

        const res = await runner.query(text, boundValues);
        return res.rows;
      };
      (fn as unknown as { begin?: unknown }).begin = async <T>(
        cb: (txSql: DbSql) => Promise<T>
      ): Promise<T> => db.transaction(async (tx) => cb(createPostgresJsSimAdapter(tx, true)));
      return fn as unknown as DbSql;
    };

    const simSql = createPostgresJsSimAdapter(db, false);

    // 3. Exercise every JSONB write path under postgres.js simulation and assert jsonb_typeof = 'object'
    // 3a. notification_channels.destination_json via Telegram pairing
    const pairReq = await createTelegramPairingRequest(simSql, 15, new Date("2026-07-20T12:00:00.000Z"));
    const pairedChannel = await completeTelegramPairing(
      simSql,
      pairReq.pairingCode,
      { chatId: "888001", username: "bug001_user", firstName: "Owner" },
      new Date("2026-07-20T12:01:00.000Z")
    );
    assert.ok(pairedChannel);
    assert.equal(pairedChannel.destination_json.chat_id, "888001");

    const destType = await db.query<{ t: string; chat_id: string | null }>(
      `SELECT jsonb_typeof(destination_json) AS t, destination_json ->> 'chat_id' AS chat_id
       FROM public.notification_channels
       WHERE id = $1::uuid`,
      [pairedChannel.id]
    );
    assert.equal(destType.rows[0]?.t, "object");
    assert.equal(destType.rows[0]?.chat_id, "888001");

    const foundByChat = await findVerifiedTelegramChannelByChatId(simSql, "888001");
    assert.equal(foundByChat?.id, pairedChannel.id);

    // 3b. worker_heartbeats.meta_json
    const hb = await upsertWorkerHeartbeat(simSql, {
      workerName: "bug001-poller",
      gtfsVersion: "2026-07-20",
      metaJson: { last_update_id: 9001, ok: true }
    });
    assert.equal(hb.meta_json.last_update_id, 9001);

    const metaType = await db.query<{ t: string; last_update_id: string | null }>(
      `SELECT jsonb_typeof(meta_json) AS t, meta_json ->> 'last_update_id' AS last_update_id
       FROM public.worker_heartbeats
       WHERE worker_name = 'bug001-poller'`
    );
    assert.equal(metaType.rows[0]?.t, "object");
    assert.equal(metaType.rows[0]?.last_update_id, "9001");

    // 3c. notification_outbox.payload_json
    const outboxRow = await enqueueNotification(simSql, {
      dedupeKey: "bug001-outbox-test",
      channelId: pairedChannel.id,
      payloadJson: { stage: "t10", commuteName: "Bug001 Commute" },
      scheduledFor: new Date("2026-07-20T12:05:00.000Z")
    });
    assert.ok(outboxRow);
    assert.equal(outboxRow.payload_json.stage, "t10");

    const payloadType = await db.query<{ t: string; stage: string | null }>(
      `SELECT jsonb_typeof(payload_json) AS t, payload_json ->> 'stage' AS stage
       FROM public.notification_outbox
       WHERE id = $1::uuid`,
      [outboxRow.id]
    );
    assert.equal(payloadType.rows[0]?.t, "object");
    assert.equal(payloadType.rows[0]?.stage, "t10");

    // 3d. commute_plans_today.breakdown_json + jsonb_array_elements_text + jsonb_to_recordset
    const existingCommute = await db.query<{ id: string }>(
      "SELECT id FROM public.commutes WHERE enabled = true ORDER BY created_at ASC LIMIT 1"
    );
    const commuteId = existingCommute.rows[0]!.id;
    const planRow = await upsertCommutePlanToday(simSql, {
      commuteId,
      serviceDate: "2026-07-20",
      computedLeaveAt: new Date("2026-07-20T12:15:00.000Z"),
      mode: "theoretical_schedule",
      breakdownJson: { serviceDay: { dayGroup: "weekday" }, totalBudgetedMin: 42 }
    });
    assert.equal(planRow.breakdown_json.totalBudgetedMin, 42);

    const breakdownType = await db.query<{ t: string; total: string | null }>(
      `SELECT jsonb_typeof(breakdown_json) AS t, breakdown_json ->> 'totalBudgetedMin' AS total
       FROM public.commute_plans_today
       WHERE id = $1::uuid`,
      [planRow.id]
    );
    assert.equal(breakdownType.rows[0]?.t, "object");
    assert.equal(breakdownType.rows[0]?.total, "42");

    // Verify jsonb_array_elements_text and jsonb_to_recordset queries succeed under postgres.js simulation
    const loadedChannels = await getNotificationChannelsByIds(simSql, [pairedChannel.id]);
    assert.equal(loadedChannels.length, 1);
    assert.equal(loadedChannels[0]?.destination_json.chat_id, "888001");

    const evalCtx = await loadEvaluationContext(simSql, "weekday", "2026-07-20");
    assert.ok(evalCtx.commutes.length >= 1);

    const checkinCtx = await getPlanContextForCheckin(simSql, planRow.id);
    assert.ok(checkinCtx);
    assert.equal(checkinCtx.dayGroup, "weekday");

    await upsertGtfsCatalogSync(simSql, {
      snapshot: {
        versionDate: "2026-07-20",
        sourceUrl: "https://gtfs.transmilenio.gov.co/GTFS.zip",
        sha256: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
      },
      routes: [
        {
          routeId: "BUG001-R1",
          shortName: "B99",
          longName: "Bug001 Route",
          riderCodes: ["B99"],
          system: "troncal",
          directionLabel: "North"
        }
      ],
      stops: [
        { stopId: "BUG001-S1", code: "9901", name: "Bug Stop 1", lat: 4.6, lon: -74.0, parentStation: null }
      ],
      routePatterns: [
        { routeId: "BUG001-R1", directionId: 0, headsign: "North", stopIds: ["BUG001-S1"] }
      ],
      legProfiles: []
    });

    // Verify zero non-transactional queries in packages/db ever asked Postgres for OID 114 or 3802
    for (const q of observedQueries) {
      assert.equal(
        q.paramOids.includes(PG_OID_JSON) || q.paramOids.includes(PG_OID_JSONB),
        false,
        `Query must not infer JSON/JSONB parameter OID (causes double serialization in postgres.js): ${q.text}`
      );
    }

    // 4. Defensive read normalization for legacy double-serialized rows during rollout
    assert.deepEqual(normalizeJsonObject({ chat_id: "1" }), { chat_id: "1" });
    assert.deepEqual(normalizeJsonObject('{"chat_id":"2"}'), { chat_id: "2" });
    assert.deepEqual(normalizeJsonObject('"{\\"chat_id\\":\\"3\\"}"'), { chat_id: "3" });
    assert.deepEqual(normalizeJsonObject("not-json"), {});
    assert.deepEqual(normalizeJsonObject([1, 2, 3]), {});

    // Insert a legacy stringified JSONB row directly into notification_channels and worker_heartbeats
    const legacyChannel = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (type, destination_json, verified, active)
       VALUES ('telegram', to_jsonb('{"chat_id":"777999","username":"legacy"}'::text), true, true)
       RETURNING id`
    );
    const legacyChannelId = legacyChannel.rows[0]!.id;
    const legacyType = await db.query<{ t: string }>(
      "SELECT jsonb_typeof(destination_json) AS t FROM public.notification_channels WHERE id = $1::uuid",
      [legacyChannelId]
    );
    assert.equal(legacyType.rows[0]?.t, "string");

    const foundLegacyChat = await findVerifiedTelegramChannelByChatId(simSql, "777999");
    assert.ok(foundLegacyChat);
    assert.equal(foundLegacyChat.id, legacyChannelId);
    assert.equal(foundLegacyChat.destination_json.chat_id, "777999");

    const foundLegacyById = await getVerifiedTelegramChannelById(simSql, legacyChannelId);
    assert.ok(foundLegacyById);
    assert.equal(foundLegacyById.destination_json.chat_id, "777999");

    await db.query(
      `INSERT INTO public.worker_heartbeats (worker_name, meta_json)
       VALUES ('legacy-poller', to_jsonb('{"last_update_id":555}'::text))`
    );
    const legacyHb = await getWorkerHeartbeat(simSql, "legacy-poller");
    assert.ok(legacyHb);
    assert.equal(legacyHb.meta_json.last_update_id, 555);
  });

  it("verifies 0005_whoami_rpc.sql authorization matrix across anon, unauthorized, inactive, and active owner", async () => {
    // 1. anon: EXECUTE revoked -> permission denied
    await runAsRole(db, "anon", null, async (tx) => {
      await expectTxError(
        tx,
        "SELECT public.is_current_user_authorized()",
        /permission denied/i
      );
    });

    // 2. authenticated user NOT in app_private.authorized_accounts -> false
    await runAsRole(
      db,
      "authenticated",
      { sub: INTRUDER_UID, email: INTRUDER_EMAIL },
      async (tx) => {
        const res = await tx.query<{ authorized: boolean }>(
          "SELECT public.is_current_user_authorized() AS authorized"
        );
        assert.equal(res.rows[0]?.authorized, false);
      }
    );

    // 3. authenticated user in app_private.authorized_accounts with active = false -> false
    await runAsRole(
      db,
      "authenticated",
      { sub: INACTIVE_UID, email: INACTIVE_EMAIL },
      async (tx) => {
        const res = await tx.query<{ authorized: boolean }>(
          "SELECT public.is_current_user_authorized() AS authorized"
        );
        assert.equal(res.rows[0]?.authorized, false);
      }
    );

    // 4. authenticated active owner (case-insensitive email) -> true
    await runAsRole(
      db,
      "authenticated",
      { sub: OWNER_UID, email: OWNER_EMAIL.toUpperCase() },
      async (tx) => {
        const res = await tx.query<{ authorized: boolean }>(
          "SELECT public.is_current_user_authorized() AS authorized"
        );
        assert.equal(res.rows[0]?.authorized, true);
      }
    );
  });

  it("verifies 0006_commute_builder_and_grants.sql least-privilege grants and idempotency", async () => {
    // Re-applying 0006 must be strictly idempotent
    const migration0006 = await readFile(
      path.join(MIGRATIONS_DIR, "0006_commute_builder_and_grants.sql"),
      "utf8"
    );
    await db.exec(migration0006);

    const readOnlyTables = [
      "gtfs_snapshots",
      "tracked_routes",
      "tracked_stops",
      "tracked_route_patterns",
      "route_leg_profiles",
      "commute_plans_today",
      "leg_observations",
      "leg_calibration_state",
      "notification_outbox",
      "worker_heartbeats",
      "trip_checkins"
    ];
    const readWriteTables = [
      "commutes",
      "commute_legs",
      "holiday_overrides",
      "notification_channels"
    ];

    // 1. anon has zero table privileges across all 15 public tables and cannot execute RPC
    await runAsRole(db, "anon", null, async (tx) => {
      for (const tbl of [...readOnlyTables, ...readWriteTables]) {
        await expectTxError(tx, `SELECT 1 FROM public.${tbl} LIMIT 1`, /permission denied/i);
      }
      await expectTxError(
        tx,
        "SELECT public.save_commute_with_legs(NULL, '{}'::jsonb, '[]'::jsonb)",
        /permission denied/i
      );
    });

    // 2. Authorized owner can SELECT all 11 read-only tables, cannot mutate them, and cannot read app_private
    await runAsRole(
      db,
      "authenticated",
      { sub: OWNER_UID, email: OWNER_EMAIL },
      async (tx) => {
        for (const tbl of readOnlyTables) {
          await tx.query(`SELECT count(*)::integer AS cnt FROM public.${tbl}`);
        }
        await expectTxError(
          tx,
          "DELETE FROM public.worker_heartbeats",
          /permission denied/i
        );
        await expectTxError(
          tx,
          "DELETE FROM public.tracked_routes",
          /permission denied/i
        );
        await expectTxError(
          tx,
          "SELECT * FROM app_private.authorized_accounts",
          /permission denied/i
        );
      }
    );

    // 3. Unauthorized authenticated sees 0 rows on SELECT and is rejected by RLS on writes/RPC
    await runAsRole(
      db,
      "authenticated",
      { sub: INTRUDER_UID, email: INTRUDER_EMAIL },
      async (tx) => {
        const readRoutes = await tx.query("SELECT * FROM public.tracked_routes");
        assert.equal(readRoutes.rows.length, 0);

        const readCommutes = await tx.query("SELECT * FROM public.commutes");
        assert.equal(readCommutes.rows.length, 0);

        await expectTxError(
          tx,
          `SELECT public.save_commute_with_legs(
             NULL,
             '{"name":"Intruder","target_arrival_sec":32400,"active_days_mask":62}'::jsonb,
             '[{"leg_type":"walk","default_minutes":5}]'::jsonb
           )`,
          /row-level security/i
        );
      }
    );
  });

  it("verifies save_commute_with_legs atomic create, reorder with calibration preservation, leg removal, and append", async () => {
    // Seed GTFS route and stops for transit leg testing
    await db.query(
      `INSERT INTO public.tracked_routes (route_id, short_name, long_name, rider_codes, system)
       VALUES ('RPC-R-B11', 'B11', 'Portal Norte - Portal Sur', ARRAY['B11'], 'troncal')
       ON CONFLICT (route_id) DO NOTHING`
    );
    await db.query(
      `INSERT INTO public.tracked_stops (stop_id, code, name, lat, lon)
       VALUES
         ('RPC-S1', '101', 'Portal Norte', 4.7545, -74.0460),
         ('RPC-S2', '102', 'Alcala', 4.7210, -74.0510),
         ('RPC-S3', '103', 'Calle 72', 4.6584, -74.0628)
       ON CONFLICT (stop_id) DO NOTHING`
    );

    // 1. Create a 3-leg commute as authorized owner via save_commute_with_legs
    const commuteId = await runAsRole(
      db,
      "authenticated",
      { sub: OWNER_UID, email: OWNER_EMAIL },
      async (tx) => {
        const res = await tx.query<{ id: string }>(
          `SELECT public.save_commute_with_legs(
             NULL,
             $1::jsonb,
             $2::jsonb
           ) AS id`,
          [
            JSON.stringify({
              name: "Office Morning",
              target_arrival_sec: 32400,
              active_days_mask: 62,
              safety_margin_min: 6,
              z_skew: 1.5,
              enabled: true
            }),
            JSON.stringify([
              {
                leg_type: "walk",
                default_minutes: 6
              },
              {
                leg_type: "transit",
                route_id: "RPC-R-B11",
                origin_stop_id: "RPC-S1",
                dest_stop_id: "RPC-S3",
                default_minutes: 28.5,
                cv_h_prior: 0.35,
                initial_bias_min: 2.5,
                ciclovia_surcharge_min: 4.0
              },
              {
                leg_type: "walk",
                default_minutes: 7
              }
            ])
          ]
        );
        return res.rows[0]!.id;
      }
    );

    assert.ok(commuteId);

    const initialLegs = await db.query<{
      id: string;
      seq: number;
      leg_type: string;
      route_id: string | null;
      cv_h_prior: string | null;
      initial_bias_min: string | null;
      ciclovia_surcharge_min: string | null;
    }>(
      `SELECT id, seq, leg_type, route_id, cv_h_prior, initial_bias_min, ciclovia_surcharge_min
       FROM public.commute_legs
       WHERE commute_id = $1::uuid
       ORDER BY seq ASC`,
      [commuteId]
    );
    assert.equal(initialLegs.rows.length, 3);
    const walk1Id = initialLegs.rows[0]!.id;
    const transitLegId = initialLegs.rows[1]!.id;
    const walk2Id = initialLegs.rows[2]!.id;

    assert.equal(Number(initialLegs.rows[1]!.cv_h_prior), 0.35);
    assert.equal(Number(initialLegs.rows[1]!.initial_bias_min), 2.5);
    assert.equal(Number(initialLegs.rows[1]!.ciclovia_surcharge_min), 4);

    // 2. Attach EWMA calibration state to the transit leg (must survive reorder & edit!)
    await db.query(
      `INSERT INTO public.leg_calibration_state (
         leg_id, day_group, hour_bucket, n_valid, ewma_bias_min, robust_sigma_min, rolling_p85_min
       )
       VALUES ($1::uuid, 'weekday', 8, 12, 3.25, 1.85, 33.50)`,
      [transitLegId]
    );

    // 3. Edit commute: swap seq 1 <-> seq 2 (transit first, walk1 second), remove walk2, append new transfer leg
    const updatedId = await runAsRole(
      db,
      "authenticated",
      { sub: OWNER_UID, email: OWNER_EMAIL },
      async (tx) => {
        const res = await tx.query<{ id: string }>(
          `SELECT public.save_commute_with_legs(
             $1::uuid,
             $2::jsonb,
             $3::jsonb
           ) AS id`,
          [
            commuteId,
            JSON.stringify({
              name: "Office Morning Updated",
              target_arrival_sec: 30600,
              active_days_mask: 126,
              safety_margin_min: 8,
              z_skew: 1.65,
              enabled: false
            }),
            JSON.stringify([
              {
                id: transitLegId,
                leg_type: "transit",
                route_id: "RPC-R-B11",
                origin_stop_id: "RPC-S1",
                dest_stop_id: "RPC-S2",
                default_minutes: 18,
                cv_h_prior: 0.4,
                initial_bias_min: -1.5,
                ciclovia_surcharge_min: 0
              },
              {
                id: walk1Id,
                leg_type: "walk",
                default_minutes: 5.5
              },
              {
                leg_type: "transfer",
                default_minutes: 4
              }
            ])
          ]
        );
        return res.rows[0]!.id;
      }
    );

    assert.equal(updatedId, commuteId);

    const updatedCommute = await db.query<{
      name: string;
      target_arrival_sec: number;
      active_days_mask: number;
      safety_margin_min: number;
      z_skew: string;
      enabled: boolean;
    }>(
      `SELECT name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled
       FROM public.commutes
       WHERE id = $1::uuid`,
      [commuteId]
    );
    assert.equal(updatedCommute.rows[0]?.name, "Office Morning Updated");
    assert.equal(updatedCommute.rows[0]?.target_arrival_sec, 30600);
    assert.equal(updatedCommute.rows[0]?.active_days_mask, 126);
    assert.equal(updatedCommute.rows[0]?.safety_margin_min, 8);
    assert.equal(Number(updatedCommute.rows[0]?.z_skew), 1.65);
    assert.equal(updatedCommute.rows[0]?.enabled, false);

    const updatedLegs = await db.query<{
      id: string;
      seq: number;
      leg_type: string;
      dest_stop_id: string | null;
      default_minutes: string;
      cv_h_prior: string | null;
      initial_bias_min: string | null;
    }>(
      `SELECT id, seq, leg_type, dest_stop_id, default_minutes, cv_h_prior, initial_bias_min
       FROM public.commute_legs
       WHERE commute_id = $1::uuid
       ORDER BY seq ASC`,
      [commuteId]
    );
    assert.equal(updatedLegs.rows.length, 3);
    // Surviving transit leg moved to seq 1 with exact same UUID
    assert.equal(updatedLegs.rows[0]?.id, transitLegId);
    assert.equal(updatedLegs.rows[0]?.seq, 1);
    assert.equal(updatedLegs.rows[0]?.dest_stop_id, "RPC-S2");
    assert.equal(Number(updatedLegs.rows[0]?.initial_bias_min), -1.5);
    // Surviving walk1 leg moved to seq 2 with exact same UUID
    assert.equal(updatedLegs.rows[1]?.id, walk1Id);
    assert.equal(updatedLegs.rows[1]?.seq, 2);
    assert.equal(Number(updatedLegs.rows[1]?.default_minutes), 5.5);
    // Newly appended transfer leg at seq 3 has a new UUID (walk2Id was deleted)
    assert.equal(updatedLegs.rows[2]?.seq, 3);
    assert.equal(updatedLegs.rows[2]?.leg_type, "transfer");
    assert.notEqual(updatedLegs.rows[2]?.id, walk2Id);

    // Calibration state attached to transitLegId MUST still exist intact
    const preservedCal = await db.query<{ n_valid: number; ewma_bias_min: string }>(
      `SELECT n_valid, ewma_bias_min
       FROM public.leg_calibration_state
       WHERE leg_id = $1::uuid AND day_group = 'weekday' AND hour_bucket = 8`,
      [transitLegId]
    );
    assert.equal(preservedCal.rows.length, 1);
    assert.equal(preservedCal.rows[0]?.n_valid, 12);
    assert.equal(Number(preservedCal.rows[0]?.ewma_bias_min), 3.25);

    // 4. Reject empty legs array, missing commute ID, and duplicate leg IDs
    await runAsRole(
      db,
      "authenticated",
      { sub: OWNER_UID, email: OWNER_EMAIL },
      async (tx) => {
        await expectTxError(
          tx,
          `SELECT public.save_commute_with_legs(
             NULL,
             '{"name":"Empty","target_arrival_sec":32400,"active_days_mask":62}'::jsonb,
             '[]'::jsonb
           )`,
          /non-empty JSON array/i
        );

        await expectTxError(
          tx,
          `SELECT public.save_commute_with_legs(
             '00000000-0000-4000-8000-000000000000'::uuid,
             '{"name":"Missing","target_arrival_sec":32400,"active_days_mask":62}'::jsonb,
             '[{"leg_type":"walk","default_minutes":5}]'::jsonb
           )`,
          /not found/i
        );

        await expectTxError(
          tx,
          `SELECT public.save_commute_with_legs(
             '${commuteId}'::uuid,
             '{"name":"DupLegs","target_arrival_sec":32400,"active_days_mask":62}'::jsonb,
             '[{"id":"${walk1Id}","leg_type":"walk","default_minutes":5},{"id":"${walk1Id}","leg_type":"walk","default_minutes":6}]'::jsonb
           )`,
          /Duplicate leg IDs/i
        );
      }
    );
  });

  it("verifies 0007_commute_alert_timing.sql idempotency, check constraints, alert timing helpers, and safe pending outbox rescheduling", async () => {
    // 1. Re-running 0007_commute_alert_timing.sql must be completely idempotent
    const migration0007 = await readFile(
      path.join(MIGRATIONS_DIR, "0007_commute_alert_timing.sql"),
      "utf8"
    );
    await db.exec(migration0007);

    // 2. Default values on new commute rows
    const inserted = await db.query<{
      id: string;
      alert_lead_min: number;
      alert_fixed_sec: number | null;
    }>(
      `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask)
       VALUES ('Alert Timing Default', 28800, 62)
       RETURNING id, alert_lead_min, alert_fixed_sec`
    );
    const commuteId = inserted.rows[0]!.id;
    assert.equal(inserted.rows[0]!.alert_lead_min, 30);
    assert.equal(inserted.rows[0]!.alert_fixed_sec, null);

    // 3. Check constraints on alert_lead_min (0..180) and alert_fixed_sec (0..86399 | NULL)
    await assert.rejects(
      db.query(
        `UPDATE public.commutes SET alert_lead_min = -1 WHERE id = $1::uuid`,
        [commuteId]
      ),
      /check constraint/i
    );
    await assert.rejects(
      db.query(
        `UPDATE public.commutes SET alert_lead_min = 181 WHERE id = $1::uuid`,
        [commuteId]
      ),
      /check constraint/i
    );
    await assert.rejects(
      db.query(
        `UPDATE public.commutes SET alert_fixed_sec = -1 WHERE id = $1::uuid`,
        [commuteId]
      ),
      /check constraint/i
    );
    await assert.rejects(
      db.query(
        `UPDATE public.commutes SET alert_fixed_sec = 86400 WHERE id = $1::uuid`,
        [commuteId]
      ),
      /check constraint/i
    );

    // Boundary values 0, 180, and 86399 must succeed
    await db.query(
      `UPDATE public.commutes SET alert_lead_min = 0, alert_fixed_sec = 0 WHERE id = $1::uuid`,
      [commuteId]
    );
    await db.query(
      `UPDATE public.commutes SET alert_lead_min = 180, alert_fixed_sec = 86399 WHERE id = $1::uuid`,
      [commuteId]
    );

    // 4. Verify typed updateCommuteAlertTiming and pending outbox rescheduling helpers
    const pgliteSql = (async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<unknown[]> => {
      let text = strings[0] ?? "";
      for (let i = 0; i < values.length; i += 1) {
        text += `$${i + 1}${strings[i + 1] ?? ""}`;
      }
      const res = await db.query(text, values);
      return res.rows;
    }) as unknown as DbSql;

    const updatedLead = await updateCommuteAlertTiming(pgliteSql, commuteId, {
      alertLeadMin: 20,
      alertFixedSec: null
    });
    assert.equal(updatedLead?.alert_lead_min, 20);
    assert.equal(updatedLead?.alert_fixed_sec, null);

    // Setting fixed clock preserves alert_lead_min
    const updatedFixed = await updateCommuteAlertTiming(pgliteSql, commuteId, {
      alertFixedSec: 7 * 3600 + 15 * 60
    });
    assert.equal(updatedFixed?.alert_lead_min, 20);
    assert.equal(updatedFixed?.alert_fixed_sec, 26100);

    // Resetting auto clears alert_fixed_sec while preserving alert_lead_min
    const updatedAuto = await updateCommuteAlertTiming(pgliteSql, commuteId, {
      alertFixedSec: null
    });
    assert.equal(updatedAuto?.alert_lead_min, 20);
    assert.equal(updatedAuto?.alert_fixed_sec, null);

    await assert.rejects(
      () => updateCommuteAlertTiming(pgliteSql, commuteId, { alertLeadMin: 181 }),
      RangeError
    );
    await assert.rejects(
      () => updateCommuteAlertTiming(pgliteSql, commuteId, { alertFixedSec: 86400 }),
      RangeError
    );

    // Pending outbox rescheduling never alters sent rows and prevents duplicates
    await db.query("DELETE FROM public.notification_outbox");
    const chRes = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (type, destination_json, verified, active)
       VALUES ('telegram', '{"chat_id":"777123"}'::jsonb, true, true)
       RETURNING id`
    );
    const channelId = chRes.rows[0]!.id;
    const serviceDate = "2026-07-14";

    const pending1 = await enqueueNotification(pgliteSql, {
      dedupeKey: `${commuteId}:${serviceDate}:t30:${channelId}`,
      channelId,
      payloadJson: { stage: "t30" },
      scheduledFor: new Date("2026-07-14T11:45:00.000Z")
    });
    const sentRow = await enqueueNotification(pgliteSql, {
      dedupeKey: `${commuteId}:${serviceDate}:t10:${channelId}`,
      channelId,
      payloadJson: { stage: "t10" },
      scheduledFor: new Date("2026-07-14T12:05:00.000Z")
    });
    assert.ok(pending1);
    assert.ok(sentRow);

    await db.query(
      `UPDATE public.notification_outbox SET status = 'sent', sent_at = now() WHERE id = $1::uuid`,
      [sentRow.id]
    );

    // Only pending row is listed
    const pendingList = await listPendingOutboxForCommuteDate(pgliteSql, commuteId, serviceDate);
    assert.equal(pendingList.length, 1);
    assert.equal(pendingList[0]!.id, pending1.id);

    // Reschedule pending row in place to new dedupe_key & scheduled_for
    const newTime = new Date("2026-07-14T12:15:00.000Z");
    const rescheduled = await reschedulePendingOutboxRow(pgliteSql, {
      id: pending1.id,
      dedupeKey: `${commuteId}:${serviceDate}:scheduled:${channelId}`,
      payloadJson: { stage: "scheduled", alertFixedSec: 26100 },
      scheduledFor: newTime
    });
    assert.ok(rescheduled);
    assert.equal(rescheduled.id, pending1.id);
    assert.equal(rescheduled.dedupe_key, `${commuteId}:${serviceDate}:scheduled:${channelId}`);
    assert.equal(new Date(rescheduled.scheduled_for).getTime(), newTime.getTime());

    // Attempting to reschedule onto an already-existing dedupe_key (sentRow's key) safely returns null
    const collision = await reschedulePendingOutboxRow(pgliteSql, {
      id: pending1.id,
      dedupeKey: sentRow.dedupe_key,
      payloadJson: { stage: "t10" },
      scheduledFor: newTime
    });
    assert.equal(collision, null);

    // Attempting to reschedule or delete the sent row is a no-op
    const sentUpdate = await reschedulePendingOutboxRow(pgliteSql, {
      id: sentRow.id,
      dedupeKey: `${commuteId}:${serviceDate}:t0:${channelId}`,
      payloadJson: { stage: "t0" },
      scheduledFor: newTime
    });
    assert.equal(sentUpdate, null);

    const deletedSentAttempt = await deletePendingOutboxRowsByIds(pgliteSql, [sentRow.id]);
    assert.equal(deletedSentAttempt, 0);

    // Deleting pending rows for commute+date removes pending1 but preserves sentRow
    const deletedPending = await deletePendingOutboxForCommuteDate(
      pgliteSql,
      commuteId,
      serviceDate
    );
    assert.equal(deletedPending, 1);

    const remaining = await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM public.notification_outbox`
    );
    assert.equal(remaining.rows.length, 1);
    assert.equal(remaining.rows[0]!.id, sentRow.id);
    assert.equal(remaining.rows[0]!.status, "sent");
  });

  it("verifies 0008_gtfsrt_leg_telemetry.sql idempotency, check constraints, RLS/grants double-gate, and typed DB helpers (US-017)", async () => {
    // 1. Re-running 0008_gtfsrt_leg_telemetry.sql must be completely idempotent
    const migration0008 = await readFile(
      path.join(MIGRATIONS_DIR, "0008_gtfsrt_leg_telemetry.sql"),
      "utf8"
    );
    await db.exec(migration0008);

    // 2. Domain check constraints
    await assert.rejects(
      db.query(
        `INSERT INTO public.gtfsrt_leg_telemetry (route_id, direction_id, origin_stop_id, status)
         VALUES ('R-B11', 2, 'S-ORIG', 'live')`
      ),
      /check constraint/i
    );
    await assert.rejects(
      db.query(
        `INSERT INTO public.gtfsrt_leg_telemetry (route_id, direction_id, origin_stop_id, status)
         VALUES ('R-B11', 0, 'S-ORIG', 'unknown_status')`
      ),
      /check constraint/i
    );
    await assert.rejects(
      db.query(
        `INSERT INTO public.gtfsrt_leg_telemetry (route_id, direction_id, origin_stop_id, status, live_delay_adjustment_sec)
         VALUES ('R-B11', 0, 'S-ORIG', 'live', -60)`
      ),
      /check constraint/i
    );
    await assert.rejects(
      db.query(
        `INSERT INTO public.gtfsrt_leg_telemetry (route_id, direction_id, origin_stop_id, status, active_alerts)
         VALUES ('R-B11', 0, 'S-ORIG', 'live', '{"not":"an-array"}'::jsonb)`
      ),
      /check constraint/i
    );

    // 3. Verify typed upsert + read helpers (insert, in-place update, 5-alert cap)
    const pgliteSql = (async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<unknown[]> => {
      let text = strings[0] ?? "";
      for (let i = 0; i < values.length; i += 1) {
        text += `$${i + 1}${strings[i + 1] ?? ""}`;
      }
      const res = await db.query(text, values);
      return res.rows;
    }) as unknown as DbSql;

    const polledAt1 = new Date("2026-12-08T12:30:00.000Z");
    const feedTs1 = new Date("2026-12-08T12:29:15.000Z");
    const inserted = await upsertGtfsRtLegTelemetry(pgliteSql, [
      {
        routeId: "R-RT-B11",
        directionId: 0,
        originStopId: "S-RT-1",
        status: "live",
        feedTimestamp: feedTs1,
        polledAt: polledAt1,
        activeVehicleCount: 6,
        upstreamVehicleCount: 2,
        nearestUpstreamStopId: "S-RT-0",
        nearestUpstreamStopName: "Portal Sur",
        nearestUpstreamStopsAway: 1,
        medianDelaySec: 240,
        upstreamMedianDelaySec: 300,
        liveDelayAdjustmentSec: 300,
        activeAlerts: [
          { id: "a1", header: "Desvio 1", description: "Desc 1", effect: "DETOUR", matchedBy: "route" },
          { id: "a2", header: "Desvio 2", description: null, effect: "DETOUR", matchedBy: "stop" },
          { id: "a3", header: "Desvio 3", description: null, effect: "DETOUR", matchedBy: "route_and_stop" },
          { id: "a4", header: "Desvio 4", description: null, effect: "DETOUR", matchedBy: "route" },
          { id: "a5", header: "Desvio 5", description: null, effect: "DETOUR", matchedBy: "route" },
          { id: "a6", header: "Desvio 6 overflow", description: null, effect: "DETOUR", matchedBy: "route" }
        ]
      }
    ]);

    assert.equal(inserted.length, 1);
    assert.equal(inserted[0]!.route_id, "R-RT-B11");
    assert.equal(inserted[0]!.direction_id, 0);
    assert.equal(inserted[0]!.status, "live");
    assert.equal(inserted[0]!.upstream_vehicle_count, 2);
    assert.equal(inserted[0]!.nearest_upstream_stop_name, "Portal Sur");
    assert.equal(inserted[0]!.live_delay_adjustment_sec, 300);
    assert.equal(inserted[0]!.active_alerts.length, 5);
    assert.equal(
      buildGtfsRtTelemetryKey({
        routeId: "R-RT-B11",
        directionId: 0,
        originStopId: "S-RT-1"
      }),
      "R-RT-B11|0|S-RT-1"
    );

    // Upsert in place updates the same primary key row
    const polledAt2 = new Date("2026-12-08T12:31:00.000Z");
    const updated = await upsertGtfsRtLegTelemetry(pgliteSql, [
      {
        routeId: "R-RT-B11",
        directionId: 0,
        originStopId: "S-RT-1",
        status: "no_vehicles",
        feedTimestamp: polledAt2,
        polledAt: polledAt2,
        activeVehicleCount: 0,
        upstreamVehicleCount: 0,
        nearestUpstreamStopId: null,
        nearestUpstreamStopName: null,
        nearestUpstreamStopsAway: null,
        medianDelaySec: null,
        upstreamMedianDelaySec: null,
        liveDelayAdjustmentSec: 0,
        activeAlerts: []
      }
    ]);
    assert.equal(updated.length, 1);
    assert.equal(updated[0]!.status, "no_vehicles");
    assert.equal(updated[0]!.live_delay_adjustment_sec, 0);
    assert.deepEqual(updated[0]!.active_alerts, []);

    const fetched = await listGtfsRtLegTelemetryForKeys(pgliteSql, [
      { routeId: "R-RT-B11", directionId: 0, originStopId: "S-RT-1" },
      { routeId: "R-MISSING", directionId: 1, originStopId: "S-NONE" }
    ]);
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0]!.status, "no_vehicles");

    // Pattern and stop-name lookup helpers
    const patterns = await listTrackedRoutePatternsByRouteIds(pgliteSql, ["R-PAT-1"]);
    assert.equal(patterns.length, 1);
    assert.deepEqual(patterns[0]!.stop_ids, ["S1", "S2", "S3"]);

    const stopNames = await listTrackedStopNamesByIds(pgliteSql, ["S-ORIG", "S-DEST"]);
    assert.equal(stopNames["S-ORIG"], "Portal Norte");
    assert.equal(stopNames["S-DEST"], "Calle 72");

    // 4. PostgreSQL double-gate RLS & Grants matrix
    // anon: denied SELECT and write
    await runAsRole(db, "anon", null, async (tx) => {
      await expectTxError(
        tx,
        "SELECT * FROM public.gtfsrt_leg_telemetry",
        /permission denied/i
      );
      await expectTxError(
        tx,
        `INSERT INTO public.gtfsrt_leg_telemetry (route_id, direction_id, origin_stop_id, status)
         VALUES ('R-ANON', 0, 'S1', 'live')`,
        /permission denied/i
      );
    });

    // unauthorized authenticated user: 0 rows on SELECT, permission denied on write
    await runAsRole(
      db,
      "authenticated",
      { sub: INTRUDER_UID, email: INTRUDER_EMAIL },
      async (tx) => {
        const res = await tx.query("SELECT * FROM public.gtfsrt_leg_telemetry");
        assert.equal(res.rows.length, 0);
        await expectTxError(
          tx,
          `INSERT INTO public.gtfsrt_leg_telemetry (route_id, direction_id, origin_stop_id, status)
           VALUES ('R-INTRUDER', 0, 'S1', 'live')`,
          /permission denied/i
        );
      }
    );

    // inactive owner: 0 rows on SELECT
    await runAsRole(
      db,
      "authenticated",
      { sub: INACTIVE_UID, email: INACTIVE_EMAIL },
      async (tx) => {
        const res = await tx.query("SELECT * FROM public.gtfsrt_leg_telemetry");
        assert.equal(res.rows.length, 0);
      }
    );

    // authorized active owner: SELECT succeeds, write denied (worker-owned telemetry table)
    await runAsRole(
      db,
      "authenticated",
      { sub: OWNER_UID, email: OWNER_EMAIL },
      async (tx) => {
        const res = await tx.query<{ route_id: string; status: string }>(
          "SELECT route_id, status FROM public.gtfsrt_leg_telemetry WHERE route_id = 'R-RT-B11'"
        );
        assert.equal(res.rows.length, 1);
        assert.equal(res.rows[0]!.status, "no_vehicles");

        await expectTxError(
          tx,
          `UPDATE public.gtfsrt_leg_telemetry SET status = 'live' WHERE route_id = 'R-RT-B11'`,
          /permission denied/i
        );
      }
    );

    // service_role: full read/write for worker
    await runAsRole(db, "service_role", null, async (tx) => {
      const res = await tx.query<{ status: string }>(
        `UPDATE public.gtfsrt_leg_telemetry
         SET status = 'live', live_delay_adjustment_sec = 180
         WHERE route_id = 'R-RT-B11' AND direction_id = 0 AND origin_stop_id = 'S-RT-1'
         RETURNING status`
      );
      assert.equal(res.rows.length, 1);
      assert.equal(res.rows[0]!.status, "live");
    });
  });
});
