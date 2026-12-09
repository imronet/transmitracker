import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { PGlite } from "@electric-sql/pglite";
import {
  createTelegramPairingRequest,
  listTripCheckins,
  upsertCommutePlanToday,
  type DbSql
} from "@transmitracker/db";
import { runEvaluatorTick } from "../evaluator.js";
import { createWorkerTestDb, DEFAULT_TEST_OWNER_ID } from "../testDbHelper.js";
import { TelegramBotClient, type TelegramUpdate } from "./api.js";
import { encodeCallbackData } from "./callbacks.js";
import { runPairTelegramCli } from "./pair-cli.js";
import {
  TELEGRAM_POLLER_WORKER_NAME,
  createTelegramPollerLoop,
  loadPersistedLastUpdateId,
  runTelegramPollOnce,
  type TelegramPollerOffsetState
} from "./poller.js";

interface RecordedTelegramCall {
  method: string;
  body: Record<string, unknown>;
}

function createMockTelegramServer(queuedBatches: TelegramUpdate[][]): {
  fetchFn: typeof fetch;
  calls: RecordedTelegramCall[];
  setEditNotModified: (enabled: boolean) => void;
} {
  const calls: RecordedTelegramCall[] = [];
  let batchIdx = 0;
  let editNotModified = false;

  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = url.slice(url.lastIndexOf("/") + 1);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ method, body });

    if (method === "getUpdates") {
      const batch = queuedBatches[batchIdx] ?? [];
      batchIdx += 1;
      return new Response(JSON.stringify({ ok: true, result: batch }), { status: 200 });
    }

    if (method === "sendMessage") {
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            message_id: 900 + calls.length,
            chat: { id: Number(body.chat_id), type: "private" },
            date: 1700000000
          }
        }),
        { status: 200 }
      );
    }

    if (method === "editMessageReplyMarkup") {
      if (editNotModified) {
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: message is not modified"
          }),
          { status: 400 }
        );
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }

    if (method === "answerCallbackQuery") {
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }

    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };

  return {
    fetchFn,
    calls,
    setEditNotModified: (enabled: boolean) => {
      editNotModified = enabled;
    }
  };
}

describe("Telegram Long Poller, Pairing, 1-Tap Calibration & Skip Flow (US-008)", () => {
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

  it("handles /pair success, expired/invalid rejection, unauthorized chat rejection, full 1-tap calibration, double-tap idempotency, Skip Today stopping evaluator, and offset persistence", async () => {
    // Seed route, stops, weekday profiles, and commute
    await db.query(
      `INSERT INTO public.tracked_routes (route_id, short_name, rider_codes, system)
       VALUES ('R-B11', 'B11', ARRAY['B11'], 'troncal')`
    );
    await db.query(
      `INSERT INTO public.tracked_stops (stop_id, code, name, lat, lon)
       VALUES
         ('S-ORIG', '1001', 'Portal Sur', 4.5975, -74.1695),
         ('S-DEST', '2001', 'Calle 72', 4.6584, -74.0628)`
    );
    for (const hour of [6, 7, 8]) {
      await db.query(
        `INSERT INTO public.route_leg_profiles (
           route_id, origin_stop_id, dest_stop_id, day_group, hour_bucket,
           sched_headway_min, sched_runtime_min, first_dep_sec, last_dep_sec, operates
         )
         VALUES ('R-B11', 'S-ORIG', 'S-DEST', 'weekday', $1, 6.00, 20.00, 14400, 82800, true)`,
        [hour]
      );
    }

    const commuteRes = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
       VALUES ($1::uuid, 'Morning Office B11', 28800, 62, 5, 1.40, true)
       RETURNING id`,
      [DEFAULT_TEST_OWNER_ID]
    );
    const commuteId = commuteRes.rows[0]!.id;

    await db.query(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES ($2::uuid, $1, 1, 'walk', NULL, NULL, NULL, 5.0)`,
      [commuteId, DEFAULT_TEST_OWNER_ID]
    );
    const transitLegRes = await db.query<{ id: string }>(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES ($2::uuid, $1, 2, 'transit', 'R-B11', 'S-ORIG', 'S-DEST', 20.0)
       RETURNING id`,
      [commuteId, DEFAULT_TEST_OWNER_ID]
    );
    const transitLegId = transitLegRes.rows[0]!.id;

    // Create 1 valid pairing request (via pair-cli) and 1 expired pairing request
    const cliOutput: string[] = [];
    const cliReq = await runPairTelegramCli({
      sql,
      argv: ["--ttl", "15"],
      write: (line) => cliOutput.push(line)
    });
    assert.ok(cliOutput.some((line) => line.includes(`/pair ${cliReq.pairingCode}`)));

    const expiredReq = await createTelegramPairingRequest(
      sql,
      5,
      new Date("2026-07-14T10:00:00.000Z")
    );

    const plan = await upsertCommutePlanToday(sql, {
      commuteId,
      serviceDate: "2026-07-14",
      computedLeaveAt: new Date("2026-07-14T12:15:00.000Z"),
      mode: "theoretical_schedule",
      breakdownJson: { serviceDay: { dayGroup: "weekday" } }
    });

    // Batch 1: invalid /pair, expired /pair, valid /pair, and unauthorized callback_query
    const batch1: TelegramUpdate[] = [
      {
        update_id: 100,
        message: {
          message_id: 1,
          chat: { id: 999001, type: "private", username: "stranger" },
          from: { id: 999001, username: "stranger" },
          date: 1700000000,
          text: "/pair BADCODE1"
        }
      },
      {
        update_id: 101,
        message: {
          message_id: 2,
          chat: { id: 999001, type: "private" },
          date: 1700000001,
          text: `/pair ${expiredReq.pairingCode}`
        }
      },
      {
        update_id: 102,
        message: {
          message_id: 3,
          chat: { id: 777001, type: "private", username: "owner_bogota", first_name: "Owner" },
          from: { id: 777001, username: "owner_bogota", first_name: "Owner" },
          date: 1700000002,
          text: `/pair ${cliReq.pairingCode}`
        }
      },
      {
        update_id: 103,
        callback_query: {
          id: "cb-unauth",
          from: { id: 999001 },
          message: {
            message_id: 50,
            chat: { id: 999001, type: "private" },
            date: 1700000003
          },
          data: encodeCallbackData({ type: "departed", planId: plan.id })
        }
      }
    ];

    const server1 = createMockTelegramServer([batch1]);
    const api1 = new TelegramBotClient({ token: "TOKEN_TEST", fetchFn: server1.fetchFn });

    const poll1 = await runTelegramPollOnce({
      sql,
      api: api1,
      pollTimeoutSec: 1,
      now: () => new Date()
    });

    assert.equal(poll1.offsetUsed, null);
    assert.equal(poll1.lastUpdateId, 103);
    assert.equal(poll1.updatesProcessed, 4);
    assert.equal(poll1.pairingCompletedCount, 1);
    assert.equal(poll1.unauthorizedIgnoredCount, 1);

    // Verify sendMessage replies: 2 rejections + 1 pairing confirmation
    const sendMsgs = server1.calls.filter((c) => c.method === "sendMessage");
    assert.equal(sendMsgs.length, 3);
    assert.match(String(sendMsgs[0]!.body.text), /Invalid or expired pairing code/);
    assert.match(String(sendMsgs[1]!.body.text), /Invalid or expired pairing code/);
    assert.match(String(sendMsgs[2]!.body.text), /Pairing complete/);

    // Unauthorized callback_query inserted zero check-ins and did not answer/edit
    assert.equal((await listTripCheckins(sql, plan.id)).length, 0);
    assert.equal(
      server1.calls.filter((c) => c.method === "answerCallbackQuery").length,
      0
    );

    // Verify offset persisted in worker_heartbeats under 'telegram-poller'
    assert.equal(await loadPersistedLastUpdateId(sql, TELEGRAM_POLLER_WORKER_NAME), 103);

    // Batch 2 (simulating poller restart!): full 1-tap flow + double-tap on Off B11
    // Timestamps for deterministic 24.0 min ride at 07:15 Bogota (hourBucket = 7):
    // Left Home: 2026-07-14T12:10:00Z (07:10 Bogota)
    // Boarded B11: 2026-07-14T12:15:00Z (07:15 Bogota)
    // Off B11: 2026-07-14T12:39:00Z (07:39 Bogota -> 24.0 min vs 20.0 min scheduled)
    // Off B11 double-tap: 2026-07-14T12:39:05Z
    // Arrived: 2026-07-14T12:42:00Z
    const stepTimes = [
      new Date("2026-07-14T12:10:00.000Z"),
      new Date("2026-07-14T12:15:00.000Z"),
      new Date("2026-07-14T12:39:00.000Z"),
      new Date("2026-07-14T12:39:05.000Z"),
      new Date("2026-07-14T12:42:00.000Z")
    ];
    let timeIdx = 0;

    const ownerMessage = {
      message_id: 500,
      chat: { id: 777001, type: "private" },
      date: 1700000010
    };

    const batch2: TelegramUpdate[] = [
      {
        update_id: 104,
        callback_query: {
          id: "cb-dep",
          from: { id: 777001 },
          message: ownerMessage,
          data: encodeCallbackData({ type: "departed", planId: plan.id })
        }
      },
      {
        update_id: 105,
        callback_query: {
          id: "cb-b2",
          from: { id: 777001 },
          message: ownerMessage,
          data: encodeCallbackData({ type: "boarded", planId: plan.id, seq: 2 })
        }
      },
      {
        update_id: 106,
        callback_query: {
          id: "cb-a2",
          from: { id: 777001 },
          message: ownerMessage,
          data: encodeCallbackData({ type: "alighted", planId: plan.id, seq: 2 })
        }
      },
      {
        update_id: 107,
        callback_query: {
          id: "cb-a2-dup",
          from: { id: 777001 },
          message: ownerMessage,
          data: encodeCallbackData({ type: "alighted", planId: plan.id, seq: 2 })
        }
      },
      {
        update_id: 108,
        callback_query: {
          id: "cb-arr",
          from: { id: 777001 },
          message: ownerMessage,
          data: encodeCallbackData({ type: "arrived", planId: plan.id })
        }
      }
    ];

    const server2 = createMockTelegramServer([batch2]);
    const api2 = new TelegramBotClient({ token: "TOKEN_TEST", fetchFn: server2.fetchFn });

    const poll2 = await runTelegramPollOnce({
      sql,
      api: api2,
      pollTimeoutSec: 1,
      now: () => stepTimes[Math.min(timeIdx++, stepTimes.length - 1)]!
    });

    // Must resume strictly from persisted last_update_id + 1 = 104
    assert.equal(poll2.offsetUsed, 104);
    assert.equal(poll2.lastUpdateId, 108);
    assert.equal(poll2.callbacksHandledCount, 5);
    assert.equal(poll2.calibrationsRecordedCount, 1);

    const getUpdatesCall = server2.calls.find((c) => c.method === "getUpdates");
    assert.equal(getUpdatesCall?.body.offset, 104);
    assert.deepEqual(getUpdatesCall?.body.allowed_updates, ["message", "callback_query"]);

    // Verify all 5 callbacks were answered promptly (including double-tap)
    const answers = server2.calls.filter((c) => c.method === "answerCallbackQuery");
    assert.equal(answers.length, 5);
    assert.match(String(answers[0]!.body.text), /Left home recorded/);
    assert.match(String(answers[1]!.body.text), /Boarded B11 recorded/);
    assert.match(String(answers[2]!.body.text), /Off B11 \(24\.0m\): accepted, bias \+/);
    assert.equal(answers[3]!.body.text, "Already recorded.");
    assert.match(String(answers[4]!.body.text), /Arrival recorded/);

    // Verify progressive inline keyboard updates
    const edits = server2.calls.filter((c) => c.method === "editMessageReplyMarkup");
    assert.equal(edits.length, 5);
    const extractLabels = (call: RecordedTelegramCall): string[][] => {
      const rm = call.body.reply_markup as {
        inline_keyboard: Array<Array<{ text: string }>>;
      };
      return rm.inline_keyboard.map((r) => r.map((b) => b.text));
    };
    assert.deepEqual(extractLabels(edits[0]!), [["Boarded B11", "Skip Today"]]);
    assert.deepEqual(extractLabels(edits[1]!), [["Off B11"]]);
    assert.deepEqual(extractLabels(edits[2]!), [["Arrived"]]);
    assert.deepEqual(extractLabels(edits[3]!), [["Arrived"]]);
    assert.deepEqual(extractLabels(edits[4]!), []);

    // Verify exactly ONE leg_observation was inserted (double-tap did NOT duplicate!)
    const obsRows = await db.query<{
      raw_minutes: string;
      sched_minutes: string;
      status: string;
      hour_bucket: number;
    }>(
      `SELECT raw_minutes, sched_minutes, status, hour_bucket
       FROM public.leg_observations
       WHERE leg_id = $1::uuid`,
      [transitLegId]
    );
    assert.equal(obsRows.rows.length, 1);
    assert.equal(Number(obsRows.rows[0]!.raw_minutes), 24);
    assert.equal(Number(obsRows.rows[0]!.sched_minutes), 20);
    assert.equal(obsRows.rows[0]!.status, "accepted");
    assert.equal(obsRows.rows[0]!.hour_bucket, 7);

    // Verify leg_calibration_state EWMA update
    // nValid=1, coldStartWeight=4, alpha=0.2 -> alphaEff = 0.2*(1/5) + 1/5 = 0.24
    // bias = 0.24 * (24 - 20) = 0.96
    const calRows = await db.query<{
      n_valid: number;
      ewma_bias_min: string;
      robust_sigma_min: string;
      rolling_p85_min: string;
    }>(
      `SELECT n_valid, ewma_bias_min, robust_sigma_min, rolling_p85_min
       FROM public.leg_calibration_state
       WHERE leg_id = $1::uuid AND day_group = 'weekday' AND hour_bucket = 7`,
      [transitLegId]
    );
    assert.equal(calRows.rows.length, 1);
    assert.equal(calRows.rows[0]!.n_valid, 1);
    assert.equal(Number(calRows.rows[0]!.ewma_bias_min), 0.96);
    assert.equal(Number(calRows.rows[0]!.robust_sigma_min), 1.5);
    assert.equal(Number(calRows.rows[0]!.rolling_p85_min), 24);

    // Now verify Skip Today stops subsequent evaluator alerts on a fresh serviceDate (2026-07-15)
    await db.query("DELETE FROM public.notification_outbox");
    const evalEarly = await runEvaluatorTick(
      { sql },
      new Date("2026-07-15T10:00:00.000Z")
    );
    assert.equal(evalEarly.plansUpsertedCount, 1);

    const wedPlanRes = await db.query<{ id: string; computed_leave_at: Date }>(
      `SELECT id, computed_leave_at
       FROM public.commute_plans_today
       WHERE commute_id = $1::uuid AND service_date = '2026-07-15'::date`,
      [commuteId]
    );
    const wedPlanId = wedPlanRes.rows[0]!.id;
    const wedLeaveAt = new Date(wedPlanRes.rows[0]!.computed_leave_at);

    // Trigger t30 alert first -> 1 notification enqueued (with planId + transitLegs)
    const t30Tick = await runEvaluatorTick(
      { sql },
      new Date(wedLeaveAt.getTime() - 25 * 60 * 1000)
    );
    assert.equal(t30Tick.notificationsEnqueuedCount, 1);

    const enqueuedRow = await db.query<{ payload_json: Record<string, unknown> }>(
      "SELECT payload_json FROM public.notification_outbox LIMIT 1"
    );
    assert.equal(enqueuedRow.rows[0]?.payload_json.planId, wedPlanId);
    assert.ok(Array.isArray(enqueuedRow.rows[0]?.payload_json.transitLegs));

    // User taps Skip Today on Wednesday's plan
    const skipServer = createMockTelegramServer([
      [
        {
          update_id: 109,
          callback_query: {
            id: "cb-skip-wed",
            from: { id: 777001 },
            message: ownerMessage,
            data: encodeCallbackData({ type: "skipped", planId: wedPlanId })
          }
        }
      ]
    ]);
    const skipApi = new TelegramBotClient({ token: "TOKEN_TEST", fetchFn: skipServer.fetchFn });
    const pollSkip = await runTelegramPollOnce({ sql, api: skipApi, pollTimeoutSec: 1 });
    assert.equal(pollSkip.offsetUsed, 109);
    assert.equal(pollSkip.lastUpdateId, 109);

    // Evaluator runs at t10 and t0 windows -> MUST enqueue 0 additional alerts today!
    const t10AfterSkip = await runEvaluatorTick(
      { sql },
      new Date(wedLeaveAt.getTime() - 5 * 60 * 1000)
    );
    assert.equal(t10AfterSkip.notificationsEnqueuedCount, 0);

    const t0AfterSkip = await runEvaluatorTick(
      { sql },
      new Date(wedLeaveAt.getTime() + 1 * 60 * 1000)
    );
    assert.equal(t0AfterSkip.notificationsEnqueuedCount, 0);

    const totalOutboxForWed = await db.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM public.notification_outbox"
    );
    assert.equal(Number(totalOutboxForWed.rows[0]!.count), 1);
  });

  it("aborts an in-flight long poll cleanly when createTelegramPollerLoop.stop() is called", async () => {
    let fetchAborted = false;
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          fetchAborted = true;
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
          return;
        }
        signal?.addEventListener(
          "abort",
          () => {
            fetchAborted = true;
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          },
          { once: true }
        );
      });

    const api = new TelegramBotClient({ token: "TOKEN_ABORT", fetchFn: hangingFetch });
    const poller = createTelegramPollerLoop({
      sql,
      api,
      pollTimeoutSec: 30
    });

    poller.start();
    assert.equal(poller.isRunning(), true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await poller.stop();
    assert.equal(fetchAborted, true);
    assert.equal(poller.isRunning(), false);
  });

  it("BUG-001 regression: advances authoritative in-memory offset and never replays updates even when heartbeat persistence fails", async () => {
    // Seed persisted last_update_id = 500 in worker_heartbeats
    await db.query(
      `INSERT INTO public.worker_heartbeats (worker_name, meta_json)
       VALUES ('bug001-poller-test', '{"last_update_id":500}'::jsonb)
       ON CONFLICT (worker_name) DO UPDATE SET meta_json = EXCLUDED.meta_json`
    );

    // Wrap real PGlite SQL adapter so every write to worker_heartbeats fails with a transient DB error
    let heartbeatWriteAttempts = 0;
    const flakyHeartbeatSql = (async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<unknown[]> => {
      const joined = strings.join("?");
      if (/INSERT\s+INTO\s+public\.worker_heartbeats/i.test(joined)) {
        heartbeatWriteAttempts += 1;
        throw new Error("simulated transient DB failure on worker_heartbeats");
      }
      return (sql as unknown as (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown[]>)(
        strings,
        ...values
      );
    }) as unknown as DbSql;

    const getUpdatesOffsets: Array<number | undefined> = [];
    let sendMessageCount = 0;
    let pollCallCount = 0;

    // Mock Telegram server that behaves like real Telegram:
    // returns updates with update_id >= requested offset
    const allUpdates: TelegramUpdate[] = [
      {
        update_id: 501,
        message: {
          message_id: 11,
          chat: { id: 888002, type: "private" },
          date: 1700000100,
          text: "/pair INVALID1"
        }
      },
      {
        update_id: 502,
        message: {
          message_id: 12,
          chat: { id: 888002, type: "private" },
          date: 1700000101,
          text: "/pair INVALID2"
        }
      }
    ];

    let resolveThirdPoll: (() => void) | null = null;
    const thirdPollReached = new Promise<void>((resolve) => {
      resolveThirdPoll = resolve;
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.slice(url.lastIndexOf("/") + 1);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;

      if (method === "getUpdates") {
        pollCallCount += 1;
        const offset = typeof body.offset === "number" ? body.offset : undefined;
        getUpdatesOffsets.push(offset);

        if (pollCallCount >= 3) {
          resolveThirdPoll?.();
          // Hang until aborted by poller.stop()
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                const err = new Error("Aborted");
                err.name = "AbortError";
                reject(err);
              },
              { once: true }
            );
          });
        }

        const filtered =
          offset !== undefined
            ? allUpdates.filter((u) => u.update_id >= offset)
            : allUpdates;
        return new Response(JSON.stringify({ ok: true, result: filtered }), { status: 200 });
      }

      if (method === "sendMessage") {
        sendMessageCount += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              message_id: 1000 + sendMessageCount,
              chat: { id: Number(body.chat_id), type: "private" },
              date: 1700000102
            }
          }),
          { status: 200 }
        );
      }

      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    };

    const api = new TelegramBotClient({ token: "TOKEN_FLAKY_HB", fetchFn: mockFetch });
    const sharedState: TelegramPollerOffsetState = { hydrated: false, nextOffset: null };

    const poller = createTelegramPollerLoop({
      sql: flakyHeartbeatSql,
      api,
      workerName: "bug001-poller-test",
      pollTimeoutSec: 1,
      errorBackoffMs: 15,
      fastFailureDelayMs: 15,
      offsetState: sharedState
    });

    poller.start();
    await thirdPollReached;
    await poller.stop();

    // Poll 1: hydrated from DB (500 + 1 = 501), processed 501 & 502, heartbeat failed
    // Poll 2: MUST send offset = 503 (502 + 1) despite heartbeat persistence failure!
    // Poll 3: STILL sends offset = 503
    assert.deepEqual(getUpdatesOffsets.slice(0, 3), [501, 503, 503]);
    assert.equal(sharedState.hydrated, true);
    assert.equal(sharedState.nextOffset, 503);
    assert.ok(heartbeatWriteAttempts >= 2);
    // Each invalid /pair update (501, 502) was replied to ONCE and NEVER replayed!
    assert.equal(sendMessageCount, 2);

    // DB persisted value is still 500 because writes failed, confirming in-memory offset prevented replay
    assert.equal(await loadPersistedLastUpdateId(sql, "bug001-poller-test"), 500);
  });

  it("BUG-001 regression: applies safety backoff delay on getUpdates failure instead of tight-looping", async () => {
    let attempts = 0;
    const timestamps: number[] = [];

    let resolveSecondAttempt: (() => void) | null = null;
    const secondAttemptReached = new Promise<void>((resolve) => {
      resolveSecondAttempt = resolve;
    });

    const failingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (!url.endsWith("/getUpdates")) {
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }

      attempts += 1;
      timestamps.push(Date.now());
      if (attempts >= 2) {
        resolveSecondAttempt?.();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            },
            { once: true }
          );
        });
      }
      return new Response(
        JSON.stringify({ ok: false, error_code: 502, description: "Bad Gateway" }),
        { status: 502 }
      );
    };

    const api = new TelegramBotClient({ token: "TOKEN_ERR_BACKOFF", fetchFn: failingFetch });
    const poller = createTelegramPollerLoop({
      sql,
      api,
      workerName: "bug001-backoff-test",
      pollTimeoutSec: 1,
      errorBackoffMs: 80,
      fastFailureDelayMs: 80
    });

    poller.start();
    await secondAttemptReached;
    await poller.stop();

    assert.equal(attempts, 2);
    const gapMs = timestamps[1]! - timestamps[0]!;
    assert.ok(gapMs >= 60, `Expected safety backoff delay >= 60ms, got ${String(gapMs)}ms`);
  });
});
