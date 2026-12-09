import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { PGlite } from "@electric-sql/pglite";
import type {
  DbSql,
  NotificationChannelRow,
  NotificationOutboxRow
} from "@transmitracker/db";
import type { NotificationAlertPayload } from "../evaluator.js";
import { createWorkerTestDb, DEFAULT_TEST_OWNER_ID } from "../testDbHelper.js";
import { TelegramChannelAdapter, formatDepartureAlertMessage } from "./adapter.js";
import { TelegramApiError, TelegramBotClient } from "./api.js";

const SAMPLE_PLAN_ID = "12345678-1234-4123-8123-123456789abc";
const EMOJI_REGEX = /\p{Extended_Pictographic}/u;

function createSamplePayload(
  overrides: Partial<NotificationAlertPayload> = {}
): NotificationAlertPayload {
  return {
    planId: SAMPLE_PLAN_ID,
    commuteId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    commuteName: "Morning Office B11",
    serviceDate: "2026-07-14",
    stage: "t30",
    mode: "theoretical_schedule",
    targetArrivalSec: 28800,
    recommendedLeaveSec: 26100,
    recommendedLeaveClock: "07:15:00",
    totalBudgetedMin: 45,
    transitLegs: [
      {
        legId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        seq: 2,
        label: "B11",
        routeId: "R-B11",
        routeShortName: "B11"
      }
    ],
    breakdown: {
      totalMeanMin: 35.5,
      rssSigmaMin: 3.2,
      reliabilityBufferMin: 4.5,
      safetyMarginMin: 5,
      legs: [
        {
          seq: 1,
          legType: "walk",
          operates: true,
          routeId: null,
          routeShortName: null,
          originStopId: null,
          destStopId: null,
          travelMeanMin: 5,
          waitMeanMin: 0,
          totalLegMeanMin: 5,
          waitRegime: "none"
        },
        {
          seq: 2,
          legType: "transit",
          operates: true,
          routeId: "R-B11",
          routeShortName: "B11",
          originStopId: "S-ORIG",
          destStopId: "S-DEST",
          travelMeanMin: 24.5,
          waitMeanMin: 4,
          totalLegMeanMin: 28.5,
          waitRegime: "osuna_newell"
        },
        {
          seq: 3,
          legType: "transfer",
          operates: true,
          routeId: null,
          routeShortName: null,
          originStopId: null,
          destStopId: null,
          travelMeanMin: 2,
          waitMeanMin: 0,
          totalLegMeanMin: 2,
          waitRegime: "none"
        }
      ]
    },
    inactiveReasons: [],
    ...overrides
  };
}

function makeOutboxRow(
  channelId: string,
  payload: Record<string, unknown>
): NotificationOutboxRow {
  return {
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    user_id: DEFAULT_TEST_OWNER_ID,
    dedupe_key: "commute:2026-07-14:t30:ch1",
    channel_id: channelId,
    payload_json: payload,
    scheduled_for: new Date("2026-07-14T11:45:00.000Z"),
    status: "processing",
    attempts: 1,
    max_attempts: 5,
    locked_at: new Date("2026-07-14T11:45:01.000Z"),
    sent_at: null,
    last_error: null,
    created_at: new Date("2026-07-14T11:45:00.000Z")
  };
}

describe("Telegram ChannelAdapter & Message Formatting (US-008)", () => {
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

  it("formats t30, t10, t0, and inactive_service alerts cleanly with zero emojis", () => {
    const t30 = formatDepartureAlertMessage(
      createSamplePayload({ stage: "t30", mode: "theoretical_schedule" })
    );
    assert.match(t30, /^\[T-30\] Morning Office B11 \[Theoretical\]/);
    assert.match(t30, /Leave at: 07:15 \| Target arrival: 08:00/);
    assert.match(t30, /Total budget: 45 min/);
    assert.match(t30, /1\. Walk: 5 min/);
    assert.match(t30, /2\. B11: wait 4 min \+ ride 24\.5 min/);
    assert.match(t30, /3\. Transfer: 2 min/);
    assert.match(t30, /RSS sigma: 3\.2 min \| Buffer: 4\.5 min \| Safety margin: 5 min/);
    assert.equal(EMOJI_REGEX.test(t30), false);

    const t10 = formatDepartureAlertMessage(
      createSamplePayload({ stage: "t10", mode: "calibrated_schedule" })
    );
    assert.match(t10, /^\[T-10\] Morning Office B11 \[Calibrated\]/);
    assert.equal(EMOJI_REGEX.test(t10), false);

    const t0 = formatDepartureAlertMessage(
      createSamplePayload({ stage: "t0", mode: "calibrated_schedule" })
    );
    assert.match(t0, /^\[LEAVE NOW\] Morning Office B11 \[Calibrated\]/);
    assert.equal(EMOJI_REGEX.test(t0), false);

    const scheduledLead = formatDepartureAlertMessage(
      createSamplePayload({
        stage: "scheduled",
        mode: "calibrated_schedule",
        alertLeadMin: 20,
        alertFixedSec: null
      })
    );
    assert.match(scheduledLead, /^\[T-20\] Morning Office B11 \[Calibrated\]/);
    assert.equal(EMOJI_REGEX.test(scheduledLead), false);

    const scheduledFixed = formatDepartureAlertMessage(
      createSamplePayload({
        stage: "scheduled",
        mode: "calibrated_schedule",
        alertLeadMin: 20,
        alertFixedSec: 7 * 3600 + 15 * 60
      })
    );
    assert.match(scheduledFixed, /^\[07:15 COT\] Morning Office B11 \[Calibrated\]/);
    assert.equal(EMOJI_REGEX.test(scheduledFixed), false);

    const inactive = formatDepartureAlertMessage(
      createSamplePayload({
        stage: "inactive_service",
        mode: "inactive_service",
        recommendedLeaveSec: null,
        recommendedLeaveClock: null,
        inactiveReasons: [
          {
            legId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            seq: 2,
            routeId: "R-B11",
            routeShortName: "B11",
            originStopId: "S-ORIG",
            destStopId: "S-DEST",
            dayGroup: "sunday_holiday",
            hourBucket: 7,
            code: "route_not_operating",
            message: "Route B11 does not operate on sunday_holiday."
          }
        ]
      })
    );
    assert.match(inactive, /^\[SERVICE INACTIVE\] Morning Office B11 \[Inactive\]/);
    assert.match(inactive, /Target arrival: 08:00/);
    assert.match(inactive, /B11: Route B11 does not operate/);
    assert.equal(EMOJI_REGEX.test(inactive), false);
  });

  it("verifies active/verified DB channel before sending, attaches initial keyboard, and blocks revoked channels", async () => {
    const chRes = await db.query<NotificationChannelRow>(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"424242"}'::jsonb, true, true)
       RETURNING *`,
      [DEFAULT_TEST_OWNER_ID]
    );
    const channel = chRes.rows[0]!;

    const sentCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sentCalls.push({ url, body });
      return new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 101, chat: { id: 424242, type: "private" }, date: 1700000000 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const api = new TelegramBotClient({
      token: "TEST_TOKEN_SECRET_999",
      fetchFn: mockFetch
    });
    const adapter = new TelegramChannelAdapter({ sql, api });

    const payload = createSamplePayload();
    const okResult = await adapter.send(
      makeOutboxRow(channel.id, payload as unknown as Record<string, unknown>),
      channel
    );
    assert.deepEqual(okResult, { ok: true });
    assert.equal(sentCalls.length, 1);
    assert.equal(sentCalls[0]!.body.chat_id, "424242");
    const replyMarkup = sentCalls[0]!.body.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    assert.deepEqual(
      replyMarkup.inline_keyboard.map((r) => r.map((b) => b.text)),
      [["Left Home", "Skip Today"]]
    );

    // Revoke channel in DB while stale in-memory `channel` still says active=true, verified=true
    await db.query(
      `UPDATE public.notification_channels SET active = false WHERE id = $1::uuid`,
      [channel.id]
    );

    const revokedResult = await adapter.send(
      makeOutboxRow(channel.id, payload as unknown as Record<string, unknown>),
      channel
    );
    assert.deepEqual(revokedResult, {
      ok: false,
      permanent: true,
      error: "telegram_channel_revoked_or_unverified"
    });
    // Must NOT have called Telegram API after revocation
    assert.equal(sentCalls.length, 1);
  });

  it("classifies HTTP 400/403 as permanent, HTTP 429/500/network as transient, HTTP 409 as conflict, and never leaks token", async () => {
    const secretToken = "123456:SUPER_SECRET_BOT_TOKEN_XYZ";
    const chRes = await db.query<NotificationChannelRow>(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"555111"}'::jsonb, true, true)
       RETURNING *`,
      [DEFAULT_TEST_OWNER_ID]
    );
    const channel = chRes.rows[0]!;
    const outboxItem = makeOutboxRow(
      channel.id,
      createSamplePayload() as unknown as Record<string, unknown>
    );

    // 1. HTTP 403 -> permanent = true
    const api403 = new TelegramBotClient({
      token: secretToken,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error_code: 403,
            description: "Forbidden: bot was blocked by the user"
          }),
          { status: 403 }
        )
    });
    const res403 = await new TelegramChannelAdapter({ sql, api: api403 }).send(
      outboxItem,
      channel
    );
    assert.equal(res403.ok, false);
    if (!res403.ok) {
      assert.equal(res403.permanent, true);
      assert.equal(res403.error.includes(secretToken), false);
    }

    // 2. HTTP 429 with retry_after -> permanent = false
    const api429 = new TelegramBotClient({
      token: secretToken,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error_code: 429,
            description: "Too Many Requests: retry after 12",
            parameters: { retry_after: 12 }
          }),
          { status: 429 }
        )
    });
    const res429 = await new TelegramChannelAdapter({ sql, api: api429 }).send(
      outboxItem,
      channel
    );
    assert.equal(res429.ok, false);
    if (!res429.ok) {
      assert.equal(res429.permanent, false);
      assert.match(res429.error, /retry_after=12s/);
      assert.equal(res429.error.includes(secretToken), false);
    }

    // 3. HTTP 500 -> permanent = false
    const api500 = new TelegramBotClient({
      token: secretToken,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error_code: 500,
            description: "Internal Server Error"
          }),
          { status: 500 }
        )
    });
    const res500 = await new TelegramChannelAdapter({ sql, api: api500 }).send(
      outboxItem,
      channel
    );
    assert.equal(res500.ok, false);
    if (!res500.ok) {
      assert.equal(res500.permanent, false);
    }

    // 4. Network error containing token in message -> transient and redacted
    const apiNet = new TelegramBotClient({
      token: secretToken,
      fetchFn: async () => {
        throw new Error(`connect ETIMEDOUT https://api.telegram.org/bot${secretToken}/sendMessage`);
      }
    });
    const resNet = await new TelegramChannelAdapter({ sql, api: apiNet }).send(
      outboxItem,
      channel
    );
    assert.equal(resNet.ok, false);
    if (!resNet.ok) {
      assert.equal(resNet.permanent, false);
      assert.equal(resNet.error.includes(secretToken), false);
      assert.match(resNet.error, /\[REDACTED\]/);
    }

    // 5. HTTP 409 on getUpdates -> explicit isConflict error
    const api409 = new TelegramBotClient({
      token: secretToken,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error_code: 409,
            description: "Conflict: can't use getUpdates method while webhook is active"
          }),
          { status: 409 }
        )
    });
    await assert.rejects(
      () => api409.getUpdates({ timeout: 5 }),
      (err: unknown) => {
        assert.ok(err instanceof TelegramApiError);
        assert.equal(err.statusCode, 409);
        assert.equal(err.isConflict, true);
        assert.equal(err.permanent, false);
        assert.equal(err.message.includes(secretToken), false);
        return true;
      }
    );
  });
});
