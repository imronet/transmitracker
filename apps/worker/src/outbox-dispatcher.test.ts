import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { PGlite } from "@electric-sql/pglite";
import { enqueueNotification, type DbSql } from "@transmitracker/db";
import {
  OUTBOX_DISPATCHER_WORKER_NAME,
  computeRetryBackoffSeconds,
  createDefaultAdapterRegistry,
  runOutboxTick,
  type ChannelAdapter
} from "./outbox-dispatcher.js";
import { createWorkerTestDb, DEFAULT_TEST_OWNER_ID } from "./testDbHelper.js";

describe("Channel-Agnostic Outbox Dispatcher (US-007)", () => {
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

  it("computes deterministic exponential retry backoff capped at 900 seconds", () => {
    assert.equal(computeRetryBackoffSeconds(1), 30);
    assert.equal(computeRetryBackoffSeconds(2), 60);
    assert.equal(computeRetryBackoffSeconds(3), 120);
    assert.equal(computeRetryBackoffSeconds(4), 240);
    assert.equal(computeRetryBackoffSeconds(5), 480);
    assert.equal(computeRetryBackoffSeconds(6), 900);
    assert.equal(computeRetryBackoffSeconds(10), 900);
  });

  it("claims via SKIP LOCKED, dispatches with fallback adapter, handles transient retry, permanent failure, exhausted attempts, stale recovery, and inactive/unverified channel guards", async () => {
    // Seed verified active channel, inactive channel, unverified channel
    const verifiedRes = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"7771"}'::jsonb, true, true)
       RETURNING id`,
      [DEFAULT_TEST_OWNER_ID]
    );
    const inactiveRes = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"7772"}'::jsonb, true, false)
       RETURNING id`,
      [DEFAULT_TEST_OWNER_ID]
    );
    const unverifiedRes = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'webpush', '{"endpoint":"https://push.test/sub"}'::jsonb, false, true)
       RETURNING id`,
      [DEFAULT_TEST_OWNER_ID]
    );
    const verifiedId = verifiedRes.rows[0]!.id;
    const inactiveId = inactiveRes.rows[0]!.id;
    const unverifiedId = unverifiedRes.rows[0]!.id;

    const pastDue = new Date(Date.now() - 10_000);

    // 1. Successful delivery via default LoggingFallbackAdapter
    await enqueueNotification(sql, {
      dedupeKey: "dispatch-ok",
      channelId: verifiedId,
      payloadJson: { stage: "t30" },
      scheduledFor: pastDue
    });

    const okTick = await runOutboxTick({
      sql,
      adapters: createDefaultAdapterRegistry()
    });
    assert.equal(okTick.claimedCount, 1);
    assert.equal(okTick.sentCount, 1);
    assert.equal(okTick.retriedCount, 0);
    assert.equal(okTick.deadLetteredCount, 0);

    const sentRow = await db.query<{ status: string; sent_at: Date | null }>(
      "SELECT status, sent_at FROM public.notification_outbox WHERE dedupe_key = 'dispatch-ok'"
    );
    assert.equal(sentRow.rows[0]?.status, "sent");
    assert.ok(sentRow.rows[0]?.sent_at !== null);

    // 2. Transient failure -> exponential backoff reschedule, then exhausted attempts -> dead_letter
    const retryItem = await enqueueNotification(sql, {
      dedupeKey: "dispatch-transient",
      channelId: verifiedId,
      payloadJson: { stage: "t10" },
      scheduledFor: pastDue,
      maxAttempts: 2
    });
    assert.ok(retryItem);

    const transientAdapter: ChannelAdapter = {
      channelType: "telegram",
      send: async () => ({
        ok: false,
        permanent: false,
        error: "upstream_502_bad_gateway"
      })
    };

    const tickNow = new Date("2026-07-14T12:00:00.000Z");
    const retryTick1 = await runOutboxTick(
      {
        sql,
        adapters: { telegram: transientAdapter }
      },
      tickNow
    );
    assert.equal(retryTick1.claimedCount, 1);
    assert.equal(retryTick1.retriedCount, 1);
    assert.equal(retryTick1.deadLetteredCount, 0);

    const afterRetry1 = await db.query<{
      status: string;
      attempts: number;
      scheduled_for: Date;
      locked_at: Date | null;
      last_error: string | null;
    }>(
      `SELECT status, attempts, scheduled_for, locked_at, last_error
       FROM public.notification_outbox
       WHERE dedupe_key = 'dispatch-transient'`
    );
    assert.equal(afterRetry1.rows[0]?.status, "pending");
    assert.equal(afterRetry1.rows[0]?.attempts, 1);
    assert.equal(afterRetry1.rows[0]?.locked_at, null);
    assert.equal(afterRetry1.rows[0]?.last_error, "upstream_502_bad_gateway");
    // attempts = 1 -> 30s backoff from tickNow
    assert.equal(
      new Date(afterRetry1.rows[0]!.scheduled_for).getTime(),
      tickNow.getTime() + 30_000
    );

    // Make due again and fail on attempt 2/2 -> dead_letter
    await db.query(
      `UPDATE public.notification_outbox
       SET scheduled_for = now() - interval '5 seconds'
       WHERE dedupe_key = 'dispatch-transient'`
    );
    const retryTick2 = await runOutboxTick(
      {
        sql,
        adapters: { telegram: transientAdapter }
      },
      tickNow
    );
    assert.equal(retryTick2.claimedCount, 1);
    assert.equal(retryTick2.deadLetteredCount, 1);

    const afterExhausted = await db.query<{ status: string; attempts: number }>(
      "SELECT status, attempts FROM public.notification_outbox WHERE dedupe_key = 'dispatch-transient'"
    );
    assert.equal(afterExhausted.rows[0]?.status, "dead_letter");
    assert.equal(afterExhausted.rows[0]?.attempts, 2);

    // 3. Permanent failure -> immediate dead_letter on attempt 1/5
    await enqueueNotification(sql, {
      dedupeKey: "dispatch-permanent",
      channelId: verifiedId,
      payloadJson: { stage: "t0" },
      scheduledFor: pastDue,
      maxAttempts: 5
    });

    const permanentAdapter: ChannelAdapter = {
      channelType: "telegram",
      send: async () => ({
        ok: false,
        permanent: true,
        error: "telegram_403_bot_blocked"
      })
    };

    const permTick = await runOutboxTick({
      sql,
      adapters: { telegram: permanentAdapter }
    });
    assert.equal(permTick.deadLetteredCount, 1);

    const afterPerm = await db.query<{
      status: string;
      attempts: number;
      last_error: string | null;
    }>(
      `SELECT status, attempts, last_error
       FROM public.notification_outbox
       WHERE dedupe_key = 'dispatch-permanent'`
    );
    assert.equal(afterPerm.rows[0]?.status, "dead_letter");
    assert.equal(afterPerm.rows[0]?.attempts, 1);
    assert.equal(afterPerm.rows[0]?.last_error, "telegram_403_bot_blocked");

    // 4. Inactive and unverified channels are dead-lettered without calling adapter
    let adapterCalledForBadChannel = false;
    const guardAdapter: ChannelAdapter = {
      channelType: "telegram",
      send: async () => {
        adapterCalledForBadChannel = true;
        return { ok: true };
      }
    };
    const guardWebpush: ChannelAdapter = {
      channelType: "webpush",
      send: async () => {
        adapterCalledForBadChannel = true;
        return { ok: true };
      }
    };

    await enqueueNotification(sql, {
      dedupeKey: "dispatch-inactive-ch",
      channelId: inactiveId,
      payloadJson: { stage: "t30" },
      scheduledFor: pastDue
    });
    await enqueueNotification(sql, {
      dedupeKey: "dispatch-unverified-ch",
      channelId: unverifiedId,
      payloadJson: { stage: "t30" },
      scheduledFor: pastDue
    });

    const guardTick = await runOutboxTick({
      sql,
      adapters: { telegram: guardAdapter, webpush: guardWebpush }
    });
    assert.equal(guardTick.claimedCount, 2);
    assert.equal(guardTick.deadLetteredCount, 2);
    assert.equal(adapterCalledForBadChannel, false);

    const guardRows = await db.query<{ dedupe_key: string; status: string; last_error: string }>(
      `SELECT dedupe_key, status, last_error
       FROM public.notification_outbox
       WHERE dedupe_key IN ('dispatch-inactive-ch', 'dispatch-unverified-ch')
       ORDER BY dedupe_key ASC`
    );
    assert.deepEqual(
      guardRows.rows.map((r) => [r.dedupe_key, r.status, r.last_error]),
      [
        ["dispatch-inactive-ch", "dead_letter", "channel_inactive"],
        ["dispatch-unverified-ch", "dead_letter", "channel_unverified"]
      ]
    );

    // 5. Missing adapter does not crash loop and reschedules clearly
    await enqueueNotification(sql, {
      dedupeKey: "dispatch-no-adapter",
      channelId: verifiedId,
      payloadJson: { stage: "t30" },
      scheduledFor: pastDue,
      maxAttempts: 3
    });
    const noAdapterTickNow = new Date();
    const noAdapterTick = await runOutboxTick(
      { sql, adapters: {} },
      noAdapterTickNow
    );
    assert.equal(noAdapterTick.claimedCount, 1);
    assert.equal(noAdapterTick.retriedCount, 1);

    const noAdapterRow = await db.query<{ status: string; last_error: string }>(
      "SELECT status, last_error FROM public.notification_outbox WHERE dedupe_key = 'dispatch-no-adapter'"
    );
    assert.equal(noAdapterRow.rows[0]?.status, "pending");
    assert.equal(noAdapterRow.rows[0]?.last_error, "no_adapter_registered:telegram");

    // 6. Stale processing row recovery via requeueStaleOutbox + subsequent delivery
    await db.query(
      `INSERT INTO public.notification_outbox (
         user_id, dedupe_key, channel_id, payload_json, scheduled_for, status, attempts, max_attempts, locked_at
       )
       VALUES (
         $2::uuid,
         'dispatch-stale-recovery',
         $1::uuid,
         '{"stage":"t0"}'::jsonb,
         now() - interval '5 minutes',
         'processing',
         1,
         3,
         now() - interval '300 seconds'
       )`,
      [verifiedId, DEFAULT_TEST_OWNER_ID]
    );

    const recoveryTick = await runOutboxTick({
      sql,
      adapters: createDefaultAdapterRegistry(),
      staleAfterSeconds: 120
    });
    assert.equal(recoveryTick.staleRequeuedCount, 1);
    assert.equal(recoveryTick.claimedCount, 1);
    assert.equal(recoveryTick.sentCount, 1);

    const recoveredRow = await db.query<{ status: string; attempts: number }>(
      "SELECT status, attempts FROM public.notification_outbox WHERE dedupe_key = 'dispatch-stale-recovery'"
    );
    assert.equal(recoveredRow.rows[0]?.status, "sent");
    assert.equal(recoveredRow.rows[0]?.attempts, 2);

    // 7. Heartbeat recorded for worker_name = 'outbox-dispatcher'
    const hbRes = await db.query<{ worker_name: string; meta_json: Record<string, unknown> }>(
      `SELECT worker_name, meta_json
       FROM public.worker_heartbeats
       WHERE worker_name = $1`,
      [OUTBOX_DISPATCHER_WORKER_NAME]
    );
    assert.equal(hbRes.rows.length, 1);
    assert.equal(hbRes.rows[0]?.meta_json.stale_requeued, 1);
    assert.equal(hbRes.rows[0]?.meta_json.sent, 1);
  });

  it("US-021: dead-letters cross-tenant outbox item when item.user_id does not match channel.user_id", async () => {
    await db.query("DELETE FROM public.notification_outbox");
    const userB = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const chBRes = await db.query<{ id: string }>(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"888021"}'::jsonb, true, true)
       RETURNING id`,
      [userB]
    );
    const chBId = chBRes.rows[0]!.id;

    // Intentionally insert mismatched outbox row: user_id = OWNER, channel_id = User B's channel
    await db.query(
      `INSERT INTO public.notification_outbox (user_id, dedupe_key, channel_id, payload_json, scheduled_for)
       VALUES ($1::uuid, 'cross-tenant-mismatch', $2::uuid, '{"stage":"t30"}'::jsonb, now() - interval '1 minute')`,
      [DEFAULT_TEST_OWNER_ID, chBId]
    );

    let adapterCalled = false;
    const spyAdapter: ChannelAdapter = {
      channelType: "telegram",
      async send() {
        adapterCalled = true;
        return { ok: true };
      }
    };

    const tick = await runOutboxTick({
      sql,
      adapters: { telegram: spyAdapter }
    });
    assert.equal(tick.claimedCount, 1);
    assert.equal(tick.deadLetteredCount, 1);
    assert.equal(tick.sentCount, 0);
    assert.equal(adapterCalled, false);

    const row = await db.query<{ status: string; last_error: string }>(
      `SELECT status, last_error FROM public.notification_outbox WHERE dedupe_key = 'cross-tenant-mismatch'`
    );
    assert.equal(row.rows[0]?.status, "dead_letter");
    assert.equal(row.rows[0]?.last_error, "cross_tenant_channel_mismatch");
  });
});
