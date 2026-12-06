import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import {
  claimOutboxBatch,
  markOutboxFailed,
  markOutboxSent,
  requeueStaleOutbox,
  upsertWorkerHeartbeat,
  type DbSql
} from "./index.js";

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

  await db.exec(migration0001);
  await db.exec(migration0002);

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

    // 1. anon: 0 rows on SELECT, rejected on INSERT, blocked from app_private and operational functions
    await runAsRole(db, "anon", null, async (tx) => {
      const readCommutes = await tx.query("SELECT * FROM public.commutes");
      assert.equal(readCommutes.rows.length, 0);

      const readHeartbeats = await tx.query("SELECT * FROM public.worker_heartbeats");
      assert.equal(readHeartbeats.rows.length, 0);

      await expectTxError(
        tx,
        `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask)
         VALUES ('Anon Write', 30000, 31)`,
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
});
