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
  consumeTelegramPairToken,
  createTelegramPairToken,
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
  updateCommuteTargetDepartureSec,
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
const MEMBER_EMAIL = "member@example.test";
const MEMBER_UID = "44444444-4444-4444-8444-444444444444";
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
  const migration0009 = await readFile(
    path.join(MIGRATIONS_DIR, "0009_multi_tenant_rls.sql"),
    "utf8"
  );
  const migration0010 = await readFile(
    path.join(MIGRATIONS_DIR, "0010_invite_portal_and_telegram_tokens.sql"),
    "utf8"
  );
  const migration0011 = await readFile(
    path.join(MIGRATIONS_DIR, "0011_commute_schedule_mode.sql"),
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
  await db.exec(migration0009);
  await db.exec(migration0010);
  await db.exec(migration0011);
  await db.exec(await readFile(path.join(MIGRATIONS_DIR, "0012_feedback_reports.sql"), "utf8"));

  await db.query(
    `INSERT INTO app_private.authorized_accounts (email, display_name, active)
     VALUES ($1, 'Primary Owner', true), ($2, 'Inactive Owner', false)`,
    [OWNER_EMAIL, INACTIVE_EMAIL]
  );

  await db.query(
    `INSERT INTO public.authorized_users (user_id, email, role, status, max_commutes)
     VALUES
       ($1::uuid, $2, 'owner', 'active', 20),
       ($3::uuid, $4, 'owner', 'suspended', 5)`,
    [OWNER_UID, OWNER_EMAIL, INACTIVE_UID, INACTIVE_EMAIL]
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
  pattern: RegExp,
  params?: unknown[]
): Promise<void> {
  await tx.exec("SAVEPOINT expect_err;");
  try {
    await assert.rejects(
      params ? tx.query(sqlText, params) : tx.query(sqlText),
      pattern
    );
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
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask)
       VALUES ($1::uuid, 'Morning Office', 28800, 31)
       RETURNING id`,
      [OWNER_UID]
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
        `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask)
         VALUES ($1::uuid, 'Invalid Time', 86400, 31)`,
        [OWNER_UID]
      ),
      /check constraint/i
    );
    await assert.rejects(
      db.query(
        `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask)
         VALUES ($1::uuid, 'Invalid Mask', 28800, 128)`,
        [OWNER_UID]
      ),
      /check constraint/i
    );

    // Verify unique dedupe_key on notification_outbox
    const channelRes = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"12345"}'::jsonb, true, true)
       RETURNING id`,
      [OWNER_UID]
    );
    const channelId = channelRes.rows[0]?.id;
    assert.ok(channelId);

    await db.query(
      `INSERT INTO public.notification_outbox (user_id, dedupe_key, channel_id, payload_json, scheduled_for)
       VALUES ($1::uuid, 'constraint-test-key', $2, '{"text":"hello"}'::jsonb, now())`,
      [OWNER_UID, channelId]
    );

    await assert.rejects(
      db.query(
        `INSERT INTO public.notification_outbox (user_id, dedupe_key, channel_id, payload_json, scheduled_for)
         VALUES ($1::uuid, 'constraint-test-key', $2, '{"text":"dup"}'::jsonb, now())`,
        [OWNER_UID, channelId]
      ),
      /unique constraint|duplicate key/i
    );

    // Reject invalid outbox status enum
    await assert.rejects(
      db.query(
        `INSERT INTO public.notification_outbox (user_id, dedupe_key, channel_id, payload_json, scheduled_for, status)
         VALUES ($1::uuid, 'bad-status-key', $2, '{}'::jsonb, now(), 'queued')`,
        [OWNER_UID, channelId]
      ),
      /check constraint/i
    );
  });

  it("executes full outbox lifecycle: idempotent insert, claim_outbox_batch, future gating, stale requeue, and dead_letter", async () => {
    // Clean outbox from previous test
    await db.query("DELETE FROM public.notification_outbox");

    const channelRes = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"99999"}'::jsonb, true, true)
       RETURNING id`,
      [OWNER_UID]
    );
    const channelId = channelRes.rows[0]?.id;
    assert.ok(channelId);

    // 1. Idempotent inserts (duplicate dedupe_key ignored with ON CONFLICT DO NOTHING)
    await db.query(
      `INSERT INTO public.notification_outbox (user_id, dedupe_key, channel_id, payload_json, scheduled_for, max_attempts)
       VALUES
         ($1::uuid, 'job-due-1', $2, '{"seq":1}'::jsonb, now() - interval '3 minutes', 2),
         ($1::uuid, 'job-due-2', $2, '{"seq":2}'::jsonb, now() - interval '2 minutes', 1),
         ($1::uuid, 'job-due-3', $2, '{"seq":3}'::jsonb, now() - interval '1 minute', 3),
         ($1::uuid, 'job-future', $2, '{"seq":4}'::jsonb, now() + interval '10 minutes', 3)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [OWNER_UID, channelId]
    );

    const dupAttempt = await db.query(
      `INSERT INTO public.notification_outbox (user_id, dedupe_key, channel_id, payload_json, scheduled_for)
       VALUES ($1::uuid, 'job-due-1', $2, '{"seq":999}'::jsonb, now())
       ON CONFLICT (dedupe_key) DO NOTHING
       RETURNING id`,
      [OWNER_UID, channelId]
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
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'webpush', '{"endpoint":"https://push.example.test/sub"}'::jsonb, true, true)
       RETURNING id`,
      [OWNER_UID]
    );
    const channelId = channelRes.rows[0]?.id;
    assert.ok(channelId);

    await db.query(
      `INSERT INTO public.notification_outbox (user_id, dedupe_key, channel_id, payload_json, scheduled_for, max_attempts)
       VALUES
         ($1::uuid, 'helper-sent', $2, '{"title":"Leave now"}'::jsonb, now() - interval '2 minutes', 3),
         ($1::uuid, 'helper-fail', $2, '{"title":"Retry me"}'::jsonb, now() - interval '1 minute', 2)`,
      [OWNER_UID, channelId]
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

  it("verifies 0003 and 0004 migrations and RLS enforcement on all public tables", async () => {
    const tablesRes = await db.query<{ tablename: string; rowsecurity: boolean }>(
      `SELECT tablename, rowsecurity
       FROM pg_tables
       WHERE schemaname = 'public'
       ORDER BY tablename ASC`
    );

    const expectedTables = [
      "access_requests",
      "authorized_users",
      "commute_legs",
      "commute_plans_today",
      "commutes",
      "feedback_reports",
      "gtfs_snapshots",
      "gtfsrt_leg_telemetry",
      "holiday_overrides",
      "leg_calibration_state",
      "leg_observations",
      "notification_channels",
      "notification_outbox",
      "route_leg_profiles",
      "telegram_pair_tokens",
      "tracked_route_patterns",
      "tracked_routes",
      "tracked_stops",
      "trip_checkins",
      "worker_heartbeats"
    ];

    assert.equal(tablesRes.rows.length, expectedTables.length);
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
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask)
       VALUES ($1::uuid, 'Catalog Target Commute', 28800, 31)
       RETURNING id`,
      [OWNER_UID]
    );
    const commuteId = commuteRes.rows[0]?.id;
    assert.ok(commuteId);

    const commute2Res = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask)
       VALUES ($1::uuid, 'Duplicate Target Commute', 32400, 31)
       RETURNING id`,
      [OWNER_UID]
    );
    const commute2Id = commute2Res.rows[0]?.id;
    assert.ok(commute2Id);

    await db.query(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES
         ($3::uuid, $1, 1, 'walk', NULL, NULL, NULL, 5),
         ($3::uuid, $1, 2, 'transit', 'CAT-R1', 'CAT-S1', 'CAT-S3', 25),
         ($3::uuid, $2, 1, 'transit', 'CAT-R1', 'CAT-S1', 'CAT-S3', 25),
         ($3::uuid, $2, 2, 'transit', 'CAT-R2', 'CAT-S1', 'CAT-S3', 15)`,
      [commuteId, commute2Id, OWNER_UID]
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
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"10001"}'::jsonb, true, true)
       RETURNING id`,
      [OWNER_UID]
    );
    const chInactive = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"10002"}'::jsonb, true, false)
       RETURNING id`,
      [OWNER_UID]
    );
    const chUnverified = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'webpush', '{"endpoint":"https://push.test/unverified"}'::jsonb, false, true)
       RETURNING id`,
      [OWNER_UID]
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
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
       VALUES ($1::uuid, 'Office Weekday', 28800, 62, 5, 1.40, true)
       RETURNING id`,
      [OWNER_UID]
    );
    const disabledCommute = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, enabled)
       VALUES ($1::uuid, 'Disabled Commute', 32400, 62, false)
       RETURNING id`,
      [OWNER_UID]
    );
    const enabledId = enabledCommute.rows[0]?.id;
    const disabledId = disabledCommute.rows[0]?.id;
    assert.ok(enabledId);
    assert.ok(disabledId);

    // Insert legs out of seq order to verify seq ASC ordering
    const leg2Res = await db.query<{ id: string }>(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES ($2::uuid, $1, 2, 'transit', 'CAT-R1', 'CAT-S1', 'CAT-S3', 24.5)
       RETURNING id`,
      [enabledId, OWNER_UID]
    );
    const leg1Res = await db.query<{ id: string }>(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES ($2::uuid, $1, 1, 'walk', NULL, NULL, NULL, 6.0)
       RETURNING id`,
      [enabledId, OWNER_UID]
    );
    await db.query(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES ($2::uuid, $1, 1, 'transit', 'CAT-R2', 'CAT-S1', 'CAT-S3', 15.0)`,
      [disabledId, OWNER_UID]
    );
    const transitLegId = leg2Res.rows[0]?.id;
    assert.ok(transitLegId);
    assert.ok(leg1Res.rows[0]?.id);

    await db.query(
      `INSERT INTO public.leg_calibration_state (user_id, leg_id, day_group, hour_bucket, n_valid, ewma_bias_min, robust_sigma_min)
       VALUES
         ($2::uuid, $1, 'weekday', 7, 6, 2.50, 3.10),
         ($2::uuid, $1, 'saturday', 7, 2, 1.00, 2.00)`,
      [transitLegId, OWNER_UID]
    );

    await db.query(
      `INSERT INTO public.holiday_overrides (user_id, holiday_date, is_holiday, reason, ciclovia_override)
       VALUES ($1::uuid, '2026-07-15', true, 'Special Local Holiday', false)`,
      [OWNER_UID]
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
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', to_jsonb('{"chat_id":"777999","username":"legacy"}'::text), true, true)
       RETURNING id`,
      [OWNER_UID]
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

  it("verifies 0006_commute_builder_and_grants.sql least-privilege grants and 0009 multi-tenant grant overlay", async () => {
    // Re-applying 0006 followed by 0009 and 0011 must remain strictly idempotent
    const migration0006 = await readFile(
      path.join(MIGRATIONS_DIR, "0006_commute_builder_and_grants.sql"),
      "utf8"
    );
    const migration0009 = await readFile(
      path.join(MIGRATIONS_DIR, "0009_multi_tenant_rls.sql"),
      "utf8"
    );
    const migration0011 = await readFile(
      path.join(MIGRATIONS_DIR, "0011_commute_schedule_mode.sql"),
      "utf8"
    );
    await db.exec(migration0006);
    await db.exec(migration0009);
    await db.exec(migration0011);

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
          /row-level security|Unauthorized/i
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
         user_id, leg_id, day_group, hour_bucket, n_valid, ewma_bias_min, robust_sigma_min, rolling_p85_min
       )
       VALUES ($1::uuid, $2::uuid, 'weekday', 8, 12, 3.25, 1.85, 33.50)`,
      [OWNER_UID, transitLegId]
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
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask)
       VALUES ($1::uuid, 'Alert Timing Default', 28800, 62)
       RETURNING id, alert_lead_min, alert_fixed_sec`,
      [OWNER_UID]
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
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"777123"}'::jsonb, true, true)
       RETURNING id`,
      [OWNER_UID]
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
    // 1. Re-running 0008 followed by 0009 must be completely idempotent
    const migration0008 = await readFile(
      path.join(MIGRATIONS_DIR, "0008_gtfsrt_leg_telemetry.sql"),
      "utf8"
    );
    const migration0009 = await readFile(
      path.join(MIGRATIONS_DIR, "0009_multi_tenant_rls.sql"),
      "utf8"
    );
    await db.exec(migration0008);
    await db.exec(migration0009);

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

it("US-029 isolates feedback and limits owner writes to the triage workflow", async () => {
  const db = await createMigratedPglite();
  const member = { sub: MEMBER_UID, email: MEMBER_EMAIL };
  const owner = { sub: OWNER_UID, email: OWNER_EMAIL };
  const insert = `INSERT INTO feedback_reports (kind, title, description)
                  VALUES ('bug', 'Missing map', 'Map never loads')`;
  const read = "SELECT user_id, status FROM feedback_reports";
  const triage = "UPDATE feedback_reports SET status = 'triaged', updated_at = now()";
  try {
    await db.query("INSERT INTO authorized_users (user_id, email) VALUES ($1, $2)", [
      MEMBER_UID, MEMBER_EMAIL
    ]);
    await runAsRole(db, "anon", null, async (tx) => {
      await expectTxError(tx, read, /permission denied/);
      await expectTxError(tx, insert, /permission denied/);
    });
    await runAsRole(db, "authenticated", owner, (tx) => tx.query(insert));
    await runAsRole(db, "authenticated", member, async (tx) => {
      const result = await tx.query(`${insert} RETURNING user_id, status, metadata`);
      assert.deepEqual(result.rows, [{ user_id: MEMBER_UID, status: "open", metadata: {} }]);
      assert.deepEqual((await tx.query(read)).rows, [{ user_id: MEMBER_UID, status: "open" }]);
      await expectTxError(tx,
        `INSERT INTO feedback_reports (user_id, kind, title, description)
         VALUES ($1, 'feature', 'New map', 'Add a new map')`,
        /row-level security/, [OWNER_UID]);
      await expectTxError(tx,
        `INSERT INTO feedback_reports (status, kind, title, description)
         VALUES ('resolved', 'bug', 'New map', 'Add a new map')`, /permission denied/);
      await expectTxError(tx,
        `INSERT INTO feedback_reports (kind, title, description, metadata)
         VALUES ('bug', 'New map', 'Add a new map', jsonb_build_object('path', repeat('a', 513)))`,
        /check constraint/);
      assert.equal((await tx.query(triage)).affectedRows, 0);
    });
    for (const claims of [
      { sub: INACTIVE_UID, email: INACTIVE_EMAIL },
      { sub: INTRUDER_UID, email: INTRUDER_EMAIL }
    ]) {
      await runAsRole(db, "authenticated", claims, async (tx) => {
        assert.equal((await tx.query(read)).rows.length, 0);
        await expectTxError(tx, insert, /row-level security/);
        assert.equal((await tx.query(triage)).affectedRows, 0);
      });
    }
    await runAsRole(db, "authenticated", owner, async (tx) => {
      assert.equal((await tx.query(read)).rows.length, 2);
      await expectTxError(tx, "UPDATE feedback_reports SET title = 'Changed'", /permission denied/);
      await expectTxError(tx, "DELETE FROM feedback_reports", /permission denied/);
      await expectTxError(tx, "UPDATE feedback_reports SET status = 'resolved'", /Invalid feedback/);
      assert.equal((await tx.query(triage)).affectedRows, 2);
      await tx.query(`UPDATE feedback_reports SET status =
        CASE WHEN user_id = auth.uid() THEN 'dismissed' ELSE 'resolved' END`);
      await expectTxError(tx, triage, /Invalid feedback/);
    });
    await runAsRole(db, "authenticated", member, async (tx) => {
      assert.deepEqual((await tx.query(read)).rows, [{ user_id: MEMBER_UID, status: "resolved" }]);
    });
  } finally {
    await db.close();
  }
});

describe("US-021 Multi-Tenant RLS, Legacy Backfill & Shared Global GTFS Catalog on PGlite", () => {
  it("preserves 100% of existing single-owner data and calibration state when upgrading from 0008 to 0009", async () => {
    const upgradeDb = new PGlite();
    try {
      await upgradeDb.exec(SUPABASE_TEST_HARNESS_SQL);
      await upgradeDb.exec(`
        CREATE TABLE auth.users (
          id uuid PRIMARY KEY,
          email text,
          created_at timestamptz NOT NULL DEFAULT now()
        );
      `);

      for (const fileName of [
        "0001_initial_schema.sql",
        "0002_rls_and_outbox_functions.sql",
        "0003_route_patterns.sql",
        "0004_trip_checkins.sql",
        "0005_whoami_rpc.sql",
        "0006_commute_builder_and_grants.sql",
        "0007_commute_alert_timing.sql",
        "0008_gtfsrt_leg_telemetry.sql"
      ]) {
        const sqlText = await readFile(path.join(MIGRATIONS_DIR, fileName), "utf8");
        await upgradeDb.exec(sqlText);
      }

      // Seed legacy single-owner auth.users + app_private.authorized_accounts
      await upgradeDb.query(
        `INSERT INTO auth.users (id, email) VALUES ($1::uuid, $2)`,
        [OWNER_UID, OWNER_EMAIL]
      );
      await upgradeDb.query(
        `INSERT INTO app_private.authorized_accounts (email, display_name, active)
         VALUES ($1, 'Legacy Owner', true)`,
        [OWNER_EMAIL]
      );

      // Seed shared catalog + legacy single-owner rows across all 9 per-user tables
      await upgradeDb.query(
        `INSERT INTO public.tracked_routes (route_id, short_name, system) VALUES ('UPG-R1', 'B11', 'troncal')`
      );
      await upgradeDb.query(
        `INSERT INTO public.tracked_stops (stop_id, code, name, lat, lon)
         VALUES ('UPG-S1', '1', 'Origin', 4.6, -74.0), ('UPG-S2', '2', 'Dest', 4.7, -74.0)`
      );
      const cRes = await upgradeDb.query<{ id: string }>(
        `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask)
         VALUES ('Legacy Office', 28800, 62) RETURNING id`
      );
      const commuteId = cRes.rows[0]!.id;
      const lRes = await upgradeDb.query<{ id: string }>(
        `INSERT INTO public.commute_legs (commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
         VALUES ($1::uuid, 1, 'transit', 'UPG-R1', 'UPG-S1', 'UPG-S2', 22) RETURNING id`,
        [commuteId]
      );
      const legId = lRes.rows[0]!.id;
      const pRes = await upgradeDb.query<{ id: string }>(
        `INSERT INTO public.commute_plans_today (commute_id, service_date, computed_leave_at, mode, breakdown_json)
         VALUES ($1::uuid, '2026-12-08', now(), 'calibrated_schedule', '{}'::jsonb) RETURNING id`,
        [commuteId]
      );
      const planId = pRes.rows[0]!.id;
      await upgradeDb.query(
        `INSERT INTO public.trip_checkins (plan_id, event_key, leg_id)
         VALUES ($1::uuid, 'departed', $2::uuid)`,
        [planId, legId]
      );
      await upgradeDb.query(
        `INSERT INTO public.leg_observations (plan_id, leg_id, day_group, hour_bucket, raw_minutes, sched_minutes, status)
         VALUES ($1::uuid, $2::uuid, 'weekday', 7, 25.00, 22.00, 'accepted')`,
        [planId, legId]
      );
      await upgradeDb.query(
        `INSERT INTO public.leg_calibration_state (leg_id, day_group, hour_bucket, n_valid, ewma_bias_min, robust_sigma_min, rolling_p85_min)
         VALUES ($1::uuid, 'weekday', 7, 9, 2.75, 1.90, 26.50)`,
        [legId]
      );
      await upgradeDb.query(
        `INSERT INTO public.holiday_overrides (holiday_date, is_holiday, reason, ciclovia_override)
         VALUES ('2026-12-24', true, 'Owner Custom Holiday', false)`
      );
      const chRes = await upgradeDb.query<{ id: string }>(
        `INSERT INTO public.notification_channels (type, destination_json, verified, active)
         VALUES ('telegram', '{"chat_id":"555001"}'::jsonb, true, true) RETURNING id`
      );
      const channelId = chRes.rows[0]!.id;
      await upgradeDb.query(
        `INSERT INTO public.notification_outbox (dedupe_key, channel_id, payload_json, scheduled_for)
         VALUES ('legacy-outbox-1', $1::uuid, '{"stage":"t30"}'::jsonb, now())`,
        [channelId]
      );

      // Apply 0009 migration on populated database
      const migration0009 = await readFile(
        path.join(MIGRATIONS_DIR, "0009_multi_tenant_rls.sql"),
        "utf8"
      );
      await upgradeDb.exec(migration0009);
      // Re-running 0009 must also be strictly idempotent
      await upgradeDb.exec(migration0009);

      // Verify authorized_users seeded cleanly with owner role
      const authUsers = await upgradeDb.query<{
        user_id: string;
        email: string;
        role: string;
        status: string;
        max_commutes: number;
      }>("SELECT user_id, email, role, status, max_commutes FROM public.authorized_users");
      assert.equal(authUsers.rows.length, 1);
      assert.equal(authUsers.rows[0]!.user_id, OWNER_UID);
      assert.equal(authUsers.rows[0]!.email, OWNER_EMAIL);
      assert.equal(authUsers.rows[0]!.role, "owner");
      assert.equal(authUsers.rows[0]!.status, "active");

      // Verify all 9 per-user tables preserved 100% of rows backfilled to OWNER_UID
      for (const tbl of [
        "commutes",
        "commute_legs",
        "commute_plans_today",
        "trip_checkins",
        "leg_observations",
        "leg_calibration_state",
        "holiday_overrides",
        "notification_channels",
        "notification_outbox"
      ]) {
        const rows = await upgradeDb.query<{ user_id: string }>(
          `SELECT user_id FROM public.${tbl}`
        );
        assert.equal(rows.rows.length, 1, `Expected 1 preserved row in public.${tbl}`);
        assert.equal(rows.rows[0]!.user_id, OWNER_UID, `Expected user_id = OWNER_UID in public.${tbl}`);
      }

      // Confirm calibration numbers were not altered
      const cal = await upgradeDb.query<{ n_valid: number; ewma_bias_min: string }>(
        `SELECT n_valid, ewma_bias_min FROM public.leg_calibration_state WHERE leg_id = $1::uuid`,
        [legId]
      );
      assert.equal(cal.rows[0]!.n_valid, 9);
      assert.equal(Number(cal.rows[0]!.ewma_bias_min), 2.75);
    } finally {
      await upgradeDb.close();
    }
  });

  it("enforces strict 3-user multi-tenant RLS isolation across Owner (A), Member (B), Unauthorized (C), Suspended (D), and Anon", async () => {
    const mtDb = await createMigratedPglite();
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
      ): Promise<T> => mtDb.transaction(async (tx) => cb(createAdapter(tx)));
      return fn as unknown as DbSql;
    };
    const mtSql = createAdapter(mtDb);

    try {
      // Seed shared global GTFS catalog + live telemetry + ops heartbeat
      const snapRes = await mtDb.query<{ id: string }>(
        `INSERT INTO public.gtfs_snapshots (version_date, source_url, sha256, is_active)
         VALUES ('2026-12-08', 'https://gtfs.example.test/GTFS.zip', 'abc123', true) RETURNING id`
      );
      const snapId = snapRes.rows[0]!.id;
      await mtDb.query(
        `INSERT INTO public.tracked_routes (route_id, short_name, rider_codes, system)
         VALUES ('MT-R1', 'B11', ARRAY['B11'], 'troncal')`
      );
      await mtDb.query(
        `INSERT INTO public.tracked_stops (stop_id, code, name, lat, lon)
         VALUES ('MT-S1', '101', 'Portal Norte', 4.75, -74.04), ('MT-S2', '102', 'Calle 72', 4.65, -74.06)`
      );
      await mtDb.query(
        `INSERT INTO public.tracked_route_patterns (route_id, direction_id, headsign, stop_ids)
         VALUES ('MT-R1', 0, 'Sur', ARRAY['MT-S1', 'MT-S2'])`
      );
      await mtDb.query(
        `INSERT INTO public.route_leg_profiles (route_id, origin_stop_id, dest_stop_id, day_group, hour_bucket, sched_headway_min, sched_runtime_min, snapshot_id)
         VALUES ('MT-R1', 'MT-S1', 'MT-S2', 'weekday', 7, 6.00, 20.00, $1::uuid)`,
        [snapId]
      );
      await mtDb.query(
        `INSERT INTO public.gtfsrt_leg_telemetry (route_id, direction_id, origin_stop_id, status, active_vehicle_count)
         VALUES ('MT-R1', 0, 'MT-S1', 'live', 4)`
      );
      await mtDb.query(
        `INSERT INTO public.worker_heartbeats (worker_name, gtfs_version)
         VALUES ('evaluator', '2026-12-08')`
      );

      // 1. User A (owner) invites User B (member, max_commutes = 2) via RLS INSERT on authorized_users
      await runAsRole(
        mtDb,
        "authenticated",
        { sub: OWNER_UID, email: OWNER_EMAIL },
        async (tx) => {
          const insertedMember = await tx.query<{ user_id: string; role: string }>(
            `INSERT INTO public.authorized_users (user_id, email, role, status, max_commutes)
             VALUES ($1::uuid, $2, 'member', 'active', 2)
             RETURNING user_id, role`,
            [MEMBER_UID, MEMBER_EMAIL]
          );
          assert.equal(insertedMember.rows[0]?.user_id, MEMBER_UID);
          assert.equal(insertedMember.rows[0]?.role, "member");

          // Owner can read worker_heartbeats
          const hb = await tx.query("SELECT worker_name FROM public.worker_heartbeats");
          assert.equal(hb.rows.length, 1);

          // Owner creates their own commute via save_commute_with_legs, holiday override, and Telegram channel
          const ownerCommuteRes = await tx.query<{ id: string }>(
            `SELECT public.save_commute_with_legs(
               NULL,
               '{"name":"Owner Office","target_arrival_sec":28800,"active_days_mask":62}'::jsonb,
               '[{"leg_type":"transit","route_id":"MT-R1","origin_stop_id":"MT-S1","dest_stop_id":"MT-S2","default_minutes":20}]'::jsonb
             ) AS id`
          );
          assert.ok(ownerCommuteRes.rows[0]?.id);

          await tx.query(
            `INSERT INTO public.holiday_overrides (holiday_date, is_holiday, reason, ciclovia_override)
             VALUES ('2026-12-10', true, 'Owner Personal Off Day', false)`
          );
          await tx.query(
            `INSERT INTO public.notification_channels (type, destination_json, verified, active)
             VALUES ('telegram', '{"chat_id":"111000"}'::jsonb, true, true)`
          );
        }
      );

      // Seed worker-written rows for User A (plan, checkin, observation, calibration, outbox)
      const ownerCommuteRow = await mtDb.query<{ id: string }>(
        `SELECT id FROM public.commutes WHERE user_id = $1::uuid`,
        [OWNER_UID]
      );
      const ownerCommuteId = ownerCommuteRow.rows[0]!.id;
      const ownerLegRow = await mtDb.query<{ id: string }>(
        `SELECT id FROM public.commute_legs WHERE commute_id = $1::uuid`,
        [ownerCommuteId]
      );
      const ownerLegId = ownerLegRow.rows[0]!.id;
      const ownerChannelRow = await mtDb.query<{ id: string }>(
        `SELECT id FROM public.notification_channels WHERE user_id = $1::uuid`,
        [OWNER_UID]
      );
      const ownerChannelId = ownerChannelRow.rows[0]!.id;

      const ownerPlan = await upsertCommutePlanToday(mtSql, {
        userId: OWNER_UID,
        commuteId: ownerCommuteId,
        serviceDate: "2026-12-08",
        computedLeaveAt: new Date("2026-12-08T12:15:00.000Z"),
        mode: "theoretical_schedule",
        breakdownJson: { serviceDay: { dayGroup: "weekday" } }
      });
      await recordTripCheckin(mtSql, {
        userId: OWNER_UID,
        planId: ownerPlan.id,
        eventKey: "departed"
      });
      await recordLegObservationAndRecalibrate(mtSql, {
        userId: OWNER_UID,
        planId: ownerPlan.id,
        legId: ownerLegId,
        dayGroup: "weekday",
        hourBucket: 7,
        rawMinutes: 22,
        schedMinutes: 20
      });
      await enqueueNotification(mtSql, {
        userId: OWNER_UID,
        dedupeKey: `${ownerCommuteId}:2026-12-08:t30:${ownerChannelId}`,
        channelId: ownerChannelId,
        payloadJson: { stage: "t30" },
        scheduledFor: new Date("2026-12-08T11:45:00.000Z")
      });

      // 2. User B (active member): full CRUD on own data, reads shared GTFS, STRICTLY ISOLATED from User A & worker_heartbeats
      let memberCommuteId = "";
      let memberLegId = "";

      await runAsRole(
        mtDb,
        "authenticated",
        { sub: MEMBER_UID, email: MEMBER_EMAIL },
        async (tx) => {
          // is_current_user_authorized() is true for active member
          const whoami = await tx.query<{ ok: boolean }>(
            "SELECT public.is_current_user_authorized() AS ok"
          );
          assert.equal(whoami.rows[0]?.ok, true);

          // Member sees ONLY their own row in authorized_users and cannot insert/update directory
          const dirRows = await tx.query<{ user_id: string }>(
            "SELECT user_id FROM public.authorized_users"
          );
          assert.deepEqual(
            dirRows.rows.map((r) => r.user_id),
            [MEMBER_UID]
          );
          await expectTxError(
            tx,
            `INSERT INTO public.authorized_users (user_id, email, role)
             VALUES ('55555555-5555-4555-8555-555555555555'::uuid, 'rogue@example.test', 'owner')`,
            /row-level security/i
          );
          const roleEscalation = await tx.query(
            `UPDATE public.authorized_users SET role = 'owner' WHERE user_id = $1::uuid RETURNING user_id`,
            [MEMBER_UID]
          );
          assert.equal(roleEscalation.rows.length, 0);

          // Member CAN read all 6 shared global GTFS & live telemetry tables
          for (const sharedTbl of [
            "gtfs_snapshots",
            "tracked_routes",
            "tracked_stops",
            "tracked_route_patterns",
            "route_leg_profiles",
            "gtfsrt_leg_telemetry"
          ]) {
            const sharedRead = await tx.query(`SELECT * FROM public.${sharedTbl}`);
            assert.equal(sharedRead.rows.length, sharedTbl === "tracked_stops" ? 2 : 1);
          }

          // Member CANNOT read ops worker_heartbeats (0 rows via owner-only RLS)
          const hbRead = await tx.query("SELECT * FROM public.worker_heartbeats");
          assert.equal(hbRead.rows.length, 0);

          // Member sees ZERO of User A's rows across ALL 9 per-user tables
          for (const userTbl of [
            "commutes",
            "commute_legs",
            "commute_plans_today",
            "trip_checkins",
            "leg_observations",
            "leg_calibration_state",
            "holiday_overrides",
            "notification_channels",
            "notification_outbox"
          ]) {
            const read = await tx.query(`SELECT * FROM public.${userTbl}`);
            assert.equal(read.rows.length, 0, `Member must see 0 rows of Owner data in public.${userTbl}`);
          }

          // Member CANNOT update or delete User A's commute (direct SQL or RPC)
          const crossUpdate = await tx.query(
            `UPDATE public.commutes SET name = 'Hacked' WHERE id = $1::uuid RETURNING id`,
            [ownerCommuteId]
          );
          assert.equal(crossUpdate.rows.length, 0);

          const crossDelete = await tx.query(
            `DELETE FROM public.commutes WHERE id = $1::uuid RETURNING id`,
            [ownerCommuteId]
          );
          assert.equal(crossDelete.rows.length, 0);

          await expectTxError(
            tx,
            `SELECT public.save_commute_with_legs(
               '${ownerCommuteId}'::uuid,
               '{"name":"Hijack","target_arrival_sec":32400,"active_days_mask":62}'::jsonb,
               '[{"leg_type":"walk","default_minutes":5}]'::jsonb
             )`,
            /not found or not accessible/i
          );

          // Member CANNOT spoof user_id = OWNER_UID or attach a leg to User A's commute
          await expectTxError(
            tx,
            `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask)
             VALUES ('${OWNER_UID}'::uuid, 'Spoof', 28800, 62)`,
            /row-level security/i
          );
          await expectTxError(
            tx,
            `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, default_minutes)
             VALUES ('${MEMBER_UID}'::uuid, '${ownerCommuteId}'::uuid, 9, 'walk', 5)`,
            /row-level security/i
          );

          // Member CAN CRUD own holiday override on the SAME date as Owner (per-user composite PK!)
          await tx.query(
            `INSERT INTO public.holiday_overrides (holiday_date, is_holiday, reason, ciclovia_override)
             VALUES ('2026-12-10', false, 'Member Works Today', null)`
          );
          const memberOverrides = await tx.query<{ holiday_date: string; is_holiday: boolean }>(
            `SELECT holiday_date::text AS holiday_date, is_holiday FROM public.holiday_overrides`
          );
          assert.equal(memberOverrides.rows.length, 1);
          assert.equal(memberOverrides.rows[0]?.is_holiday, false);

          // Member CAN create up to max_commutes (2) via save_commute_with_legs, and 3rd is rejected by quota!
          const c1 = await tx.query<{ id: string }>(
            `SELECT public.save_commute_with_legs(
               NULL,
               '{"name":"Member Morning","target_arrival_sec":30600,"active_days_mask":62}'::jsonb,
               '[{"leg_type":"transit","route_id":"MT-R1","origin_stop_id":"MT-S1","dest_stop_id":"MT-S2","default_minutes":20}]'::jsonb
             ) AS id`
          );
          memberCommuteId = c1.rows[0]!.id;

          const c1Legs = await tx.query<{ id: string }>(
            `SELECT id FROM public.commute_legs WHERE commute_id = $1::uuid`,
            [memberCommuteId]
          );
          memberLegId = c1Legs.rows[0]!.id;

          const c2 = await tx.query<{ id: string }>(
            `SELECT public.save_commute_with_legs(
               NULL,
               '{"name":"Member Evening","target_arrival_sec":64800,"active_days_mask":62}'::jsonb,
               '[{"leg_type":"walk","default_minutes":10}]'::jsonb
             ) AS id`
          );
          assert.ok(c2.rows[0]?.id);

          // 3rd commute exceeds member's max_commutes = 2 quota
          await expectTxError(
            tx,
            `SELECT public.save_commute_with_legs(
               NULL,
               '{"name":"Member Over Quota","target_arrival_sec":70000,"active_days_mask":62}'::jsonb,
               '[{"leg_type":"walk","default_minutes":5}]'::jsonb
             )`,
            /quota exceeded/i
          );

          // Updating existing commute still succeeds at quota and preserves leg ID in place
          await tx.query(
            `SELECT public.save_commute_with_legs(
               $1::uuid,
               '{"name":"Member Morning Edited","target_arrival_sec":31200,"active_days_mask":62}'::jsonb,
               $2::jsonb
             )`,
            [
              memberCommuteId,
              JSON.stringify([
                {
                  id: memberLegId,
                  leg_type: "transit",
                  route_id: "MT-R1",
                  origin_stop_id: "MT-S1",
                  dest_stop_id: "MT-S2",
                  default_minutes: 21
                }
              ])
            ]
          );
          const editedLeg = await tx.query<{ id: string }>(
            `SELECT id FROM public.commute_legs WHERE commute_id = $1::uuid`,
            [memberCommuteId]
          );
          assert.equal(editedLeg.rows[0]?.id, memberLegId);
        }
      );

      // 3. Verify User A (owner) CANNOT see User B's commutes or holiday overrides under RLS
      await runAsRole(
        mtDb,
        "authenticated",
        { sub: OWNER_UID, email: OWNER_EMAIL },
        async (tx) => {
          const ownerVisibleCommutes = await tx.query<{ id: string; user_id: string }>(
            "SELECT id, user_id FROM public.commutes"
          );
          assert.deepEqual(
            ownerVisibleCommutes.rows.map((r) => r.id),
            [ownerCommuteId]
          );

          const ownerVisibleOverrides = await tx.query<{ reason: string }>(
            "SELECT reason FROM public.holiday_overrides"
          );
          assert.deepEqual(
            ownerVisibleOverrides.rows.map((r) => r.reason),
            ["Owner Personal Off Day"]
          );
        }
      );

      // 4. Verify Telegram pairing strictly blocks cross-tenant chat_id hijacking
      const memberPairReq = await createTelegramPairingRequest(
        mtSql,
        15,
        new Date("2026-12-08T12:00:00.000Z"),
        MEMBER_UID
      );
      const hijackAttempt = await completeTelegramPairing(
        mtSql,
        memberPairReq.pairingCode,
        { chatId: "111000", username: "hijacker" },
        new Date("2026-12-08T12:01:00.000Z")
      );
      assert.equal(hijackAttempt, null);

      // Pairing with User B's own distinct chat_id succeeds
      const memberPaired = await completeTelegramPairing(
        mtSql,
        memberPairReq.pairingCode,
        { chatId: "222000", username: "member_chat" },
        new Date("2026-12-08T12:02:00.000Z")
      );
      assert.ok(memberPaired);
      assert.equal(memberPaired.user_id, MEMBER_UID);

      // 5. User C (unauthorized authenticated) is denied everywhere (0 rows on shared + user tables, rejected on writes)
      await runAsRole(
        mtDb,
        "authenticated",
        { sub: INTRUDER_UID, email: INTRUDER_EMAIL },
        async (tx) => {
          const whoami = await tx.query<{ ok: boolean }>(
            "SELECT public.is_current_user_authorized() AS ok"
          );
          assert.equal(whoami.rows[0]?.ok, false);

          for (const tbl of [
            "authorized_users",
            "gtfs_snapshots",
            "tracked_routes",
            "tracked_stops",
            "tracked_route_patterns",
            "route_leg_profiles",
            "gtfsrt_leg_telemetry",
            "worker_heartbeats",
            "commutes",
            "commute_legs",
            "commute_plans_today",
            "trip_checkins",
            "leg_observations",
            "leg_calibration_state",
            "holiday_overrides",
            "notification_channels",
            "notification_outbox"
          ]) {
            const read = await tx.query(`SELECT * FROM public.${tbl}`);
            assert.equal(read.rows.length, 0, `Unauthorized user must see 0 rows in public.${tbl}`);
          }

          await expectTxError(
            tx,
            `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask)
             VALUES ('Intruder Commute', 28800, 62)`,
            /row-level security/i
          );
        }
      );

      // 6. Legacy owner auto-binding via ensure_authorized_user_binding()
      const legacyBootUid = "66666666-6666-4666-8666-666666666666";
      const legacyBootEmail = "legacy-boot@example.test";
      await mtDb.query(
        `INSERT INTO app_private.authorized_accounts (email, display_name, active)
         VALUES ($1, 'Bootstrap Owner', true)`,
        [legacyBootEmail]
      );
      await runAsRole(
        mtDb,
        "authenticated",
        { sub: legacyBootUid, email: legacyBootEmail },
        async (tx) => {
          const bound = await tx.query<{ user_id: string; role: string; status: string }>(
            "SELECT user_id, role, status FROM public.ensure_authorized_user_binding()"
          );
          assert.equal(bound.rows.length, 1);
          assert.equal(bound.rows[0]!.user_id, legacyBootUid);
          assert.equal(bound.rows[0]!.role, "owner");
          assert.equal(bound.rows[0]!.status, "active");
        }
      );
    } finally {
      await mtDb.close();
    }
  });
});

describe("US-022 Invite-Only Access Requests, Owner Review RPC, Quotas & Telegram Pair Tokens RLS on PGlite", () => {
  it("enforces waitlist RLS, owner-only review_access_request RPC, quota enforcement, owner self-lockout protection, and telegram_pair_tokens lifecycle", async () => {
    const portalDb = await createMigratedPglite();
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
      ): Promise<T> => portalDb.transaction(async (tx) => cb(createAdapter(tx)));
      return fn as unknown as DbSql;
    };
    const portalSql = createAdapter(portalDb);

    const APPLICANT_A_UID = "77777777-7777-4777-8777-777777777771";
    const APPLICANT_A_EMAIL = "beta.ana@example.test";
    const APPLICANT_B_UID = "77777777-7777-4777-8777-777777777772";
    const APPLICANT_B_EMAIL = "beta.carlos@example.test";

    try {
      // 1. Re-running 0010 migration must remain strictly idempotent
      const migration0010 = await readFile(
        path.join(MIGRATIONS_DIR, "0010_invite_portal_and_telegram_tokens.sql"),
        "utf8"
      );
      await portalDb.exec(migration0010);

      // 2. anon is completely denied on access_requests, telegram_pair_tokens, and admin RPCs
      await runAsRole(portalDb, "anon", null, async (tx) => {
        await expectTxError(tx, "SELECT * FROM public.access_requests", /permission denied/i);
        await expectTxError(tx, "SELECT * FROM public.telegram_pair_tokens", /permission denied/i);
        await expectTxError(
          tx,
          "SELECT * FROM public.review_access_request('00000000-0000-4000-8000-000000000000'::uuid, 'approved', 5)",
          /permission denied/i
        );
        await expectTxError(
          tx,
          "SELECT * FROM public.admin_list_authorized_users()",
          /permission denied/i
        );
      });

      // 3. Authenticated unauthorized user A can submit ONE pending request for themselves
      let reqAId = "";
      await runAsRole(
        portalDb,
        "authenticated",
        { sub: APPLICANT_A_UID, email: APPLICANT_A_EMAIL },
        async (tx) => {
          // Cannot spoof status='approved' or mismatched email
          await expectTxError(
            tx,
            `INSERT INTO public.access_requests (user_id, email, display_name, status)
             VALUES ($1::uuid, $2, 'Ana', 'approved')`,
            /row-level security/i,
            [APPLICANT_A_UID, APPLICANT_A_EMAIL]
          );
          await expectTxError(
            tx,
            `INSERT INTO public.access_requests (user_id, email, display_name)
             VALUES ($1::uuid, 'spoof@example.test', 'Ana')`,
            /row-level security/i,
            [APPLICANT_A_UID]
          );

          // Valid pending submission succeeds
          const ins = await tx.query<{ id: string; status: string }>(
            `INSERT INTO public.access_requests (user_id, email, display_name, note)
             VALUES ($1::uuid, $2, 'Ana Torres', 'Uso TransMilenio por NQS todos los dias')
             RETURNING id, status`,
            [APPLICANT_A_UID, APPLICANT_A_EMAIL]
          );
          assert.equal(ins.rows.length, 1);
          assert.equal(ins.rows[0]!.status, "pending");
          reqAId = ins.rows[0]!.id;

          // Duplicate submission blocked by UNIQUE(user_id)
          await expectTxError(
            tx,
            `INSERT INTO public.access_requests (user_id, email, display_name)
             VALUES ($1::uuid, $2, 'Ana Duplicate')`,
            /unique constraint|duplicate key/i,
            [APPLICANT_A_UID, APPLICANT_A_EMAIL]
          );

          // Applicant can read own row, cannot UPDATE own status, and cannot call owner RPCs
          const ownRead = await tx.query<{ id: string }>("SELECT id FROM public.access_requests");
          assert.deepEqual(
            ownRead.rows.map((r) => r.id),
            [reqAId]
          );

          const selfUpdate = await tx.query(
            `UPDATE public.access_requests SET status = 'approved' WHERE id = $1::uuid RETURNING id`,
            [reqAId]
          );
          assert.equal(selfUpdate.rows.length, 0);

          await expectTxError(
            tx,
            `SELECT * FROM public.review_access_request($1::uuid, 'approved', 5)`,
            /Forbidden/i,
            [reqAId]
          );
          await expectTxError(
            tx,
            `SELECT * FROM public.admin_list_authorized_users()`,
            /Forbidden/i
          );

          // Unauthorized user cannot create telegram_pair_tokens
          const dummyHash = hashPairingCode("ABC234");
          await expectTxError(
            tx,
            `INSERT INTO public.telegram_pair_tokens (token_hash, user_id, expires_at)
             VALUES ($1, $2::uuid, now() + interval '10 minutes')`,
            /row-level security/i,
            [dummyHash, APPLICANT_A_UID]
          );
        }
      );

      // 4. Applicant B submits a second request and CANNOT see Applicant A's request
      let reqBId = "";
      await runAsRole(
        portalDb,
        "authenticated",
        { sub: APPLICANT_B_UID, email: APPLICANT_B_EMAIL },
        async (tx) => {
          const beforeRead = await tx.query("SELECT id FROM public.access_requests");
          assert.equal(beforeRead.rows.length, 0);

          const ins = await tx.query<{ id: string }>(
            `INSERT INTO public.access_requests (user_id, email, display_name, note)
             VALUES ($1::uuid, $2, 'Carlos Ruiz', 'Ruta alimentadora Suba')
             RETURNING id`,
            [APPLICANT_B_UID, APPLICANT_B_EMAIL]
          );
          reqBId = ins.rows[0]!.id;

          const afterRead = await tx.query<{ id: string }>("SELECT id FROM public.access_requests");
          assert.deepEqual(
            afterRead.rows.map((r) => r.id),
            [reqBId]
          );
        }
      );

      // 5. Owner reviews requests atomically: approves A (quota=2), rejects B
      await runAsRole(
        portalDb,
        "authenticated",
        { sub: OWNER_UID, email: OWNER_EMAIL },
        async (tx) => {
          const allReqs = await tx.query<{ id: string }>(
            "SELECT id FROM public.access_requests ORDER BY created_at ASC"
          );
          assert.equal(allReqs.rows.length, 2);

          const approved = await tx.query<{ status: string; reviewed_by: string | null }>(
            `SELECT status, reviewed_by FROM public.review_access_request($1::uuid, 'approved', 2)`,
            [reqAId]
          );
          assert.equal(approved.rows[0]?.status, "approved");
          assert.equal(approved.rows[0]?.reviewed_by, OWNER_UID);

          const rejected = await tx.query<{ status: string; reviewed_by: string | null }>(
            `SELECT status, reviewed_by FROM public.review_access_request($1::uuid, 'rejected', 5)`,
            [reqBId]
          );
          assert.equal(rejected.rows[0]?.status, "rejected");
          assert.equal(rejected.rows[0]?.reviewed_by, OWNER_UID);

          // Owner cannot suspend or demote themselves
          await expectTxError(
            tx,
            `UPDATE public.authorized_users SET status = 'suspended' WHERE user_id = $1::uuid`,
            /cannot suspend or demote/i,
            [OWNER_UID]
          );
          await expectTxError(
            tx,
            `UPDATE public.authorized_users SET role = 'member' WHERE user_id = $1::uuid`,
            /cannot suspend or demote/i,
            [OWNER_UID]
          );
        }
      );

      // Verify Applicant A is active member with max_commutes=2 and Applicant B is NOT in authorized_users
      const authA = await portalDb.query<{ role: string; status: string; max_commutes: number }>(
        `SELECT role, status, max_commutes FROM public.authorized_users WHERE user_id = $1::uuid`,
        [APPLICANT_A_UID]
      );
      assert.equal(authA.rows.length, 1);
      assert.equal(authA.rows[0]!.role, "member");
      assert.equal(authA.rows[0]!.status, "active");
      assert.equal(authA.rows[0]!.max_commutes, 2);

      const authB = await portalDb.query(
        `SELECT user_id FROM public.authorized_users WHERE user_id = $1::uuid`,
        [APPLICANT_B_UID]
      );
      assert.equal(authB.rows.length, 0);

      // 6. Newly approved Member A: enforces quota (2 commutes max), cannot access owner RPCs,
      //    and can INSERT/SELECT/DELETE own unexpired telegram_pair_tokens
      const memberTokenHash = hashPairingCode("M234AB");
      await runAsRole(
        portalDb,
        "authenticated",
        { sub: APPLICANT_A_UID, email: APPLICANT_A_EMAIL },
        async (tx) => {
          // Cannot call owner RPCs even after approval
          await expectTxError(
            tx,
            `SELECT * FROM public.review_access_request($1::uuid, 'approved', 5)`,
            /Forbidden/i,
            [reqBId]
          );
          await expectTxError(
            tx,
            `SELECT * FROM public.admin_list_authorized_users()`,
            /Forbidden/i
          );

          // Create 2 commutes (allowed by quota = 2)
          await tx.query(
            `SELECT public.save_commute_with_legs(
               NULL,
               '{"name":"Commute 1","target_arrival_sec":28800,"active_days_mask":62}'::jsonb,
               '[{"leg_type":"walk","default_minutes":10}]'::jsonb
             )`
          );
          await tx.query(
            `SELECT public.save_commute_with_legs(
               NULL,
               '{"name":"Commute 2","target_arrival_sec":64800,"active_days_mask":62}'::jsonb,
               '[{"leg_type":"walk","default_minutes":12}]'::jsonb
             )`
          );

          // 3rd commute exceeds member quota = 2
          await expectTxError(
            tx,
            `SELECT public.save_commute_with_legs(
               NULL,
               '{"name":"Commute 3","target_arrival_sec":70000,"active_days_mask":62}'::jsonb,
               '[{"leg_type":"walk","default_minutes":5}]'::jsonb
             )`,
            /quota exceeded/i
          );

          // Member can INSERT/SELECT/DELETE own unexpired telegram_pair_tokens
          await tx.query(
            `INSERT INTO public.telegram_pair_tokens (token_hash, user_id, expires_at)
             VALUES ($1, $2::uuid, now() + interval '10 minutes')`,
            [memberTokenHash, APPLICANT_A_UID]
          );
          const sel = await tx.query<{ token_hash: string }>(
            "SELECT token_hash FROM public.telegram_pair_tokens"
          );
          assert.deepEqual(
            sel.rows.map((r) => r.token_hash),
            [memberTokenHash]
          );

          // Member cannot UPDATE tokens (minimal GRANT: SELECT, INSERT, DELETE only)
          await expectTxError(
            tx,
            `UPDATE public.telegram_pair_tokens SET used_at = now() WHERE token_hash = $1`,
            /permission denied/i,
            [memberTokenHash]
          );

          // Member cannot insert already-expired token or spoof another user_id
          await expectTxError(
            tx,
            `INSERT INTO public.telegram_pair_tokens (token_hash, user_id, expires_at)
             VALUES ($1, $2::uuid, now() - interval '1 minute')`,
            /row-level security/i,
            [hashPairingCode("EXPRD2"), APPLICANT_A_UID]
          );
          await expectTxError(
            tx,
            `INSERT INTO public.telegram_pair_tokens (token_hash, user_id, expires_at)
             VALUES ($1, $2::uuid, now() + interval '10 minutes')`,
            /row-level security/i,
            [hashPairingCode("SPOOF2"), OWNER_UID]
          );

          // Member can DELETE own unexpired token
          const del = await tx.query<{ token_hash: string }>(
            `DELETE FROM public.telegram_pair_tokens WHERE token_hash = $1 RETURNING token_hash`,
            [memberTokenHash]
          );
          assert.equal(del.rows.length, 1);
        }
      );

      // 7. Owner calls admin_list_authorized_users() and sees exact commute counts without private commute leaks
      await runAsRole(
        portalDb,
        "authenticated",
        { sub: OWNER_UID, email: OWNER_EMAIL },
        async (tx) => {
          const users = await tx.query<{
            user_id: string;
            role: string;
            status: string;
            max_commutes: number;
            commute_count: number;
          }>("SELECT user_id, role, status, max_commutes, commute_count FROM public.admin_list_authorized_users()");

          const memberSummary = users.rows.find((r) => r.user_id === APPLICANT_A_UID);
          assert.ok(memberSummary);
          assert.equal(memberSummary.role, "member");
          assert.equal(memberSummary.status, "active");
          assert.equal(memberSummary.max_commutes, 2);
          assert.equal(memberSummary.commute_count, 2);
        }
      );

      // 8. Worker self-service token consumption via createTelegramPairToken & consumeTelegramPairToken
      const baseNow = new Date("2026-12-09T12:00:00.000Z");
      const ownerToken = await createTelegramPairToken(portalSql, OWNER_UID, 10, baseNow);
      assert.equal(ownerToken.code.length, 6);

      const memberToken = await createTelegramPairToken(portalSql, APPLICANT_A_UID, 10, baseNow);
      assert.equal(memberToken.code.length, 6);

      // Owner links chat 900111 cleanly
      const linkedOwner = await consumeTelegramPairToken(
        portalSql,
        ownerToken.code.toLowerCase(),
        { chatId: "900111", username: "owner_tg", firstName: "Owner" },
        new Date("2026-12-09T12:02:00.000Z")
      );
      assert.ok(linkedOwner);
      assert.equal(linkedOwner.user_id, OWNER_UID);
      assert.equal(linkedOwner.verified, true);
      assert.equal(linkedOwner.active, true);
      assert.equal(linkedOwner.destination_json.chat_id, "900111");

      // Reusing owner's token fails
      const reused = await consumeTelegramPairToken(
        portalSql,
        ownerToken.code,
        { chatId: "900111" },
        new Date("2026-12-09T12:03:00.000Z")
      );
      assert.equal(reused, null);

      // Cross-user safety: Member trying to claim Owner's already-linked chat_id 900111 fails
      const crossUserHijack = await consumeTelegramPairToken(
        portalSql,
        memberToken.code,
        { chatId: "900111", username: "hijacker" },
        new Date("2026-12-09T12:04:00.000Z")
      );
      assert.equal(crossUserHijack, null);

      // Member linking their own distinct chat 900222 succeeds (token was not burned by failed hijack)
      const linkedMember = await consumeTelegramPairToken(
        portalSql,
        memberToken.code,
        { chatId: "900222", username: "ana_tg", firstName: "Ana" },
        new Date("2026-12-09T12:05:00.000Z")
      );
      assert.ok(linkedMember);
      assert.equal(linkedMember.user_id, APPLICANT_A_UID);
      assert.equal(linkedMember.destination_json.chat_id, "900222");

      // Expired token fails
      const expiredToken = await createTelegramPairToken(portalSql, APPLICANT_A_UID, 10, baseNow);
      const expiredAttempt = await consumeTelegramPairToken(
        portalSql,
        expiredToken.code,
        { chatId: "900333" },
        new Date("2026-12-09T12:11:00.000Z")
      );
      assert.equal(expiredAttempt, null);
    } finally {
      await portalDb.close();
    }
  });

  it("verifies 0011_commute_schedule_mode.sql idempotency, constraints, save_commute_with_legs modes, and leg calibration preservation (US-026)", async () => {
    const modeDb = await createMigratedPglite();
    try {
      const modeSql = (async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ): Promise<unknown[]> => {
        let text = strings[0] ?? "";
        for (let i = 0; i < values.length; i += 1) {
          text += `$${i + 1}${strings[i + 1] ?? ""}`;
        }
        const res = await modeDb.query(text, values);
        return res.rows;
      }) as unknown as DbSql;

      // Re-running 0011 migration is 100% idempotent
      const migration0011 = await readFile(
        path.join(MIGRATIONS_DIR, "0011_commute_schedule_mode.sql"),
        "utf8"
      );
      await modeDb.exec(migration0011);

      // Seed route, stops, and an additional active member to verify RLS isolation
      await modeDb.query(
        `INSERT INTO public.tracked_routes (route_id, short_name, rider_codes, system)
         VALUES ('R-M26', 'B26', ARRAY['B26'], 'troncal')`
      );
      await modeDb.query(
        `INSERT INTO public.tracked_stops (stop_id, code, name, lat, lon)
         VALUES
           ('S-M26-A', '5001', 'Portal Americas', 4.629, -74.175),
           ('S-M26-B', '5002', 'Calle 26', 4.618, -74.072)`
      );
      await modeDb.query(
        `INSERT INTO public.authorized_users (user_id, email, role, status, max_commutes)
         VALUES ($1::uuid, $2, 'member', 'active', 2)`,
        [MEMBER_UID, MEMBER_EMAIL]
      );

      // 1. Check table constraints: invalid schedule_mode, out-of-range target_departure_sec, forward without departure
      await assert.rejects(
        modeDb.query(
          `INSERT INTO public.commutes (user_id, name, schedule_mode, target_arrival_sec, active_days_mask)
           VALUES ($1::uuid, 'Bad Mode', 'sideways', 28800, 62)`,
          [OWNER_UID]
        ),
        /check constraint/i
      );
      await assert.rejects(
        modeDb.query(
          `INSERT INTO public.commutes (user_id, name, schedule_mode, target_arrival_sec, target_departure_sec, active_days_mask)
           VALUES ($1::uuid, 'Forward Missing Dep', 'forward', 28800, NULL, 62)`,
          [OWNER_UID]
        ),
        /check constraint/i
      );
      await assert.rejects(
        modeDb.query(
          `INSERT INTO public.commutes (user_id, name, schedule_mode, target_arrival_sec, target_departure_sec, active_days_mask)
           VALUES ($1::uuid, 'Bad Dep Sec', 'forward', 28800, 86400, 62)`,
          [OWNER_UID]
        ),
        /check constraint/i
      );
      await assert.rejects(
        modeDb.query(
          `INSERT INTO public.commutes (user_id, name, schedule_mode, target_arrival_sec, target_departure_sec, active_days_mask)
           VALUES ($1::uuid, 'Negative Dep Sec', 'forward', 28800, -1, 62)`,
          [OWNER_UID]
        ),
        /check constraint/i
      );

      // 2. Owner creates a legacy 3-arg backward commute -> defaults cleanly to schedule_mode='backward', target_departure_sec=NULL
      let backwardId = "";
      let forwardId = "";
      let originalTransitLegId = "";

      await runAsRole(
        modeDb,
        "authenticated",
        { sub: OWNER_UID, email: OWNER_EMAIL },
        async (tx) => {
          const bwRes = await tx.query<{ id: string }>(
            `SELECT public.save_commute_with_legs(
               NULL,
               '{"name":"Legacy Backward","target_arrival_sec":32400,"active_days_mask":62,"safety_margin_min":5,"z_skew":1.4}'::jsonb,
               '[
                 {"leg_type":"walk","default_minutes":5},
                 {"leg_type":"transit","default_minutes":22,"route_id":"R-M26","origin_stop_id":"S-M26-A","dest_stop_id":"S-M26-B"}
               ]'::jsonb
             ) AS id`
          );
          backwardId = bwRes.rows[0]?.id ?? "";
          assert.ok(backwardId);

          const bwRow = await tx.query<{
            schedule_mode: string;
            target_arrival_sec: number;
            target_departure_sec: number | null;
          }>(
            `SELECT schedule_mode, target_arrival_sec, target_departure_sec
             FROM public.commutes
             WHERE id = $1::uuid`,
            [backwardId]
          );
          assert.equal(bwRow.rows[0]?.schedule_mode, "backward");
          assert.equal(bwRow.rows[0]?.target_arrival_sec, 32400);
          assert.equal(bwRow.rows[0]?.target_departure_sec, null);

          const legRes = await tx.query<{ id: string; leg_type: string }>(
            `SELECT id, leg_type
             FROM public.commute_legs
             WHERE commute_id = $1::uuid
             ORDER BY seq ASC`,
            [backwardId]
          );
          originalTransitLegId = legRes.rows.find((r) => r.leg_type === "transit")?.id ?? "";
          assert.ok(originalTransitLegId);

          // 3. Owner creates a native forward commute via 5-arg RPC without supplying synthetic target_arrival_sec
          const fwRes = await tx.query<{ id: string }>(
            `SELECT public.save_commute_with_legs(
               NULL,
               '{"name":"Night Shift Home","active_days_mask":127,"safety_margin_min":5,"z_skew":1.4}'::jsonb,
               '[
                 {"leg_type":"walk","default_minutes":4},
                 {"leg_type":"transit","default_minutes":25,"route_id":"R-M26","origin_stop_id":"S-M26-A","dest_stop_id":"S-M26-B"}
               ]'::jsonb,
               'forward',
               3600
             ) AS id`
          );
          forwardId = fwRes.rows[0]?.id ?? "";
          assert.ok(forwardId);

          const fwRow = await tx.query<{
            schedule_mode: string;
            target_arrival_sec: number;
            target_departure_sec: number | null;
          }>(
            `SELECT schedule_mode, target_arrival_sec, target_departure_sec
             FROM public.commutes
             WHERE id = $1::uuid`,
            [forwardId]
          );
          assert.equal(fwRow.rows[0]?.schedule_mode, "forward");
          assert.equal(fwRow.rows[0]?.target_departure_sec, 3600);
          assert.equal(fwRow.rows[0]?.target_arrival_sec, 3600);

          // Forward mode without target_departure_sec must fail
          await expectTxError(
            tx,
            `SELECT public.save_commute_with_legs(
               NULL,
               '{"name":"Invalid Forward","active_days_mask":62}'::jsonb,
               '[{"leg_type":"walk","default_minutes":5}]'::jsonb,
               'forward',
               NULL
             )`,
            /target_departure_sec must be an integer/i
          );
        }
      );

      // Seed EWMA/MAD calibration state on originalTransitLegId
      await modeDb.query(
        `INSERT INTO public.leg_calibration_state (
           user_id, leg_id, day_group, hour_bucket, n_valid, ewma_bias_min, robust_sigma_min, rolling_p85_min
         )
         VALUES ($1::uuid, $2::uuid, 'weekday', 8, 7, 3.25, 2.10, 26.50)`,
        [OWNER_UID, originalTransitLegId]
      );

      // 4. Switch backward commute -> forward mode via save_commute_with_legs and verify leg UUID + calibration stay intact
      await runAsRole(
        modeDb,
        "authenticated",
        { sub: OWNER_UID, email: OWNER_EMAIL },
        async (tx) => {
          const existingLegs = await tx.query<{ id: string; leg_type: string }>(
            `SELECT id, leg_type FROM public.commute_legs WHERE commute_id = $1::uuid ORDER BY seq ASC`,
            [backwardId]
          );
          const walkLegId = existingLegs.rows.find((r) => r.leg_type === "walk")?.id;
          assert.ok(walkLegId);

          await tx.query(
            `SELECT public.save_commute_with_legs(
               $1::uuid,
               '{"name":"Switched To Forward","active_days_mask":62,"safety_margin_min":5,"z_skew":1.4}'::jsonb,
               jsonb_build_array(
                 jsonb_build_object('id', $2::text, 'leg_type', 'walk', 'default_minutes', 6),
                 jsonb_build_object('id', $3::text, 'leg_type', 'transit', 'default_minutes', 22, 'route_id', 'R-M26', 'origin_stop_id', 'S-M26-A', 'dest_stop_id', 'S-M26-B')
               ),
               'forward',
               63000
             )`,
            [backwardId, walkLegId, originalTransitLegId]
          );

          const switched = await tx.query<{
            schedule_mode: string;
            target_arrival_sec: number;
            target_departure_sec: number | null;
          }>(
            `SELECT schedule_mode, target_arrival_sec, target_departure_sec
             FROM public.commutes
             WHERE id = $1::uuid`,
            [backwardId]
          );
          assert.equal(switched.rows[0]?.schedule_mode, "forward");
          assert.equal(switched.rows[0]?.target_departure_sec, 63000);
          // Preserves previous target_arrival_sec cleanly
          assert.equal(switched.rows[0]?.target_arrival_sec, 32400);

          const calAfterSwitch = await tx.query<{ leg_id: string; n_valid: number; ewma_bias_min: string }>(
            `SELECT leg_id, n_valid, ewma_bias_min
             FROM public.leg_calibration_state
             WHERE leg_id = $1::uuid`,
            [originalTransitLegId]
          );
          assert.equal(calAfterSwitch.rows.length, 1);
          assert.equal(calAfterSwitch.rows[0]?.n_valid, 7);
          assert.equal(calAfterSwitch.rows[0]?.ewma_bias_min, "3.25");

          // Switch back to backward mode -> target_departure_sec clears to NULL, calibration still intact
          await tx.query(
            `SELECT public.save_commute_with_legs(
               $1::uuid,
               '{"name":"Back To Backward","target_arrival_sec":30600,"active_days_mask":62,"safety_margin_min":5,"z_skew":1.4}'::jsonb,
               jsonb_build_array(
                 jsonb_build_object('id', $2::text, 'leg_type', 'walk', 'default_minutes', 6),
                 jsonb_build_object('id', $3::text, 'leg_type', 'transit', 'default_minutes', 22, 'route_id', 'R-M26', 'origin_stop_id', 'S-M26-A', 'dest_stop_id', 'S-M26-B')
               ),
               'backward',
               NULL
             )`,
            [backwardId, walkLegId, originalTransitLegId]
          );

          const switchedBack = await tx.query<{
            schedule_mode: string;
            target_arrival_sec: number;
            target_departure_sec: number | null;
          }>(
            `SELECT schedule_mode, target_arrival_sec, target_departure_sec
             FROM public.commutes
             WHERE id = $1::uuid`,
            [backwardId]
          );
          assert.equal(switchedBack.rows[0]?.schedule_mode, "backward");
          assert.equal(switchedBack.rows[0]?.target_arrival_sec, 30600);
          assert.equal(switchedBack.rows[0]?.target_departure_sec, null);

          const calAfterReturn = await tx.query<{ n_valid: number }>(
            `SELECT n_valid FROM public.leg_calibration_state WHERE leg_id = $1::uuid`,
            [originalTransitLegId]
          );
          assert.equal(calAfterReturn.rows[0]?.n_valid, 7);
        }
      );

      // 5. Cross-tenant RLS safety + quota enforcement on forward commutes for member
      await runAsRole(
        modeDb,
        "authenticated",
        { sub: MEMBER_UID, email: MEMBER_EMAIL },
        async (tx) => {
          await expectTxError(
            tx,
            `SELECT public.save_commute_with_legs(
               $1::uuid,
               '{"name":"Hijack Forward","active_days_mask":62}'::jsonb,
               '[{"leg_type":"walk","default_minutes":5}]'::jsonb,
               'forward',
               7200
             )`,
            /not found or not accessible/i,
            [forwardId]
          );

          await tx.query(
            `SELECT public.save_commute_with_legs(
               NULL,
               '{"name":"Member Fw 1","active_days_mask":62}'::jsonb,
               '[{"leg_type":"walk","default_minutes":5}]'::jsonb,
               'forward',
               21600
             )`
          );
          await tx.query(
            `SELECT public.save_commute_with_legs(
               NULL,
               '{"name":"Member Bw 2","target_arrival_sec":32400,"active_days_mask":62}'::jsonb,
               '[{"leg_type":"walk","default_minutes":5}]'::jsonb,
               'backward',
               NULL
             )`
          );
          await expectTxError(
            tx,
            `SELECT public.save_commute_with_legs(
               NULL,
               '{"name":"Member Over Quota","active_days_mask":62}'::jsonb,
               '[{"leg_type":"walk","default_minutes":5}]'::jsonb,
               'forward',
               25200
             )`,
            /quota exceeded/i
          );
        }
      );

      // 6. Verify updateCommuteTargetDepartureSec helper with userId scoping
      const wrongUserUpdate = await updateCommuteTargetDepartureSec(
        modeSql,
        forwardId,
        5400,
        MEMBER_UID
      );
      assert.equal(wrongUserUpdate, null);

      const ownerUpdate = await updateCommuteTargetDepartureSec(
        modeSql,
        forwardId,
        5400,
        OWNER_UID
      );
      assert.ok(ownerUpdate);
      assert.equal(ownerUpdate.target_departure_sec, 5400);
      assert.equal(ownerUpdate.schedule_mode, "forward");
    } finally {
      await modeDb.close();
    }
  });
});
