import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { PGlite } from "@electric-sql/pglite";
import { resolveServiceDay } from "@transmitracker/core";
import {
  createTelegramPairingRequest,
  getCommuteById,
  listTripCheckins,
  upsertCommutePlanToday,
  type CommutePlanTodayRow,
  type CommuteRow,
  type DbSql
} from "@transmitracker/db";
import { createWorkerTestDb } from "../testDbHelper.js";
import { TelegramBotClient, type TelegramUpdate } from "./api.js";
import {
  MAX_CALLBACK_DATA_BYTES,
  encodeCallbackData,
  encodeInteractiveCallbackData
} from "./callbacks.js";
import {
  TELEGRAM_BOT_COMMANDS,
  UNAUTHORIZED_CHAT_REPLY,
  formatActiveDaysMaskEs,
  formatCommutesListMessage,
  formatHelpMessage,
  formatTodayPlansMessage,
  parseArrivalTimeArgs,
  parseStrictHHMMToSeconds,
  parseTelegramCommand
} from "./commands.js";
import {
  createTelegramPollerLoop,
  runTelegramPollOnce
} from "./poller.js";

const EMOJI_REGEX = /\p{Extended_Pictographic}/u;

interface RecordedTelegramCall {
  method: string;
  body: Record<string, unknown>;
}

function createMockTelegramServer(queuedBatches: TelegramUpdate[][]): {
  fetchFn: typeof fetch;
  calls: RecordedTelegramCall[];
} {
  const calls: RecordedTelegramCall[] = [];
  let batchIdx = 0;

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
            message_id: 2000 + calls.length,
            chat: { id: Number(body.chat_id), type: "private" },
            date: 1700000000
          }
        }),
        { status: 200 }
      );
    }

    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };

  return { fetchFn, calls };
}

function makeSampleCommute(overrides: Partial<CommuteRow> = {}): CommuteRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Morning Office",
    target_arrival_sec: 8 * 3600,
    active_days_mask: 62, // L M X J V
    safety_margin_min: 5,
    z_skew: "1.40",
    enabled: true,
    created_at: new Date("2026-07-01T10:00:00.000Z"),
    updated_at: new Date("2026-07-01T10:00:00.000Z"),
    ...overrides
  };
}

describe("Telegram Interactive Commands, Parsing & Formatting (US-015)", () => {
  it("parses slash commands, aliases, @BotUsername suffixes, and strict HH:MM times", () => {
    assert.deepEqual(parseTelegramCommand("/ayuda"), { kind: "help" });
    assert.deepEqual(parseTelegramCommand("/help@TransMiBot"), { kind: "help" });
    assert.deepEqual(parseTelegramCommand("/menu"), { kind: "help" });
    assert.deepEqual(parseTelegramCommand("/hoy"), { kind: "today" });
    assert.deepEqual(parseTelegramCommand("/TODAY@TransMiBot"), { kind: "today" });
    assert.deepEqual(parseTelegramCommand("/plan"), { kind: "today" });
    assert.deepEqual(parseTelegramCommand("/rutas"), { kind: "commutes" });
    assert.deepEqual(parseTelegramCommand("/commutes"), { kind: "commutes" });
    assert.deepEqual(parseTelegramCommand("/hora Morning 09:30"), {
      kind: "arrival_time",
      args: "Morning 09:30"
    });
    assert.deepEqual(parseTelegramCommand("/time@TransMiBot 08:15"), {
      kind: "arrival_time",
      args: "08:15"
    });
    assert.deepEqual(parseTelegramCommand("/start ABCDEF23"), {
      kind: "start",
      code: "ABCDEF23"
    });
    assert.deepEqual(parseTelegramCommand("/start"), { kind: "start", code: "" });
    assert.deepEqual(parseTelegramCommand("/pair ABCDEF23"), {
      kind: "pair",
      code: "ABCDEF23"
    });
    assert.deepEqual(parseTelegramCommand("/desconocido"), {
      kind: "unknown",
      command: "desconocido"
    });
    assert.equal(parseTelegramCommand("hola mundo"), null);

    assert.equal(parseStrictHHMMToSeconds("00:00"), 0);
    assert.equal(parseStrictHHMMToSeconds("09:30"), 9 * 3600 + 30 * 60);
    assert.equal(parseStrictHHMMToSeconds("23:59"), 23 * 3600 + 59 * 60);
    assert.equal(parseStrictHHMMToSeconds("24:00"), null);
    assert.equal(parseStrictHHMMToSeconds("09:60"), null);
    assert.equal(parseStrictHHMMToSeconds("9:30"), null);
    assert.equal(parseStrictHHMMToSeconds("invalid"), null);
  });

  it("parses /hora with 2-arg query, 1-arg single-commute shortcut, invalid time, and ambiguous match", () => {
    const single = [makeSampleCommute({ name: "Mañana Oficina" })];
    const multi = [
      makeSampleCommute({
        id: "11111111-1111-4111-8111-111111111111",
        name: "Morning Office"
      }),
      makeSampleCommute({
        id: "22222222-2222-4222-8222-222222222222",
        name: "Evening Office"
      })
    ];

    // 1-arg single-commute shortcut
    const singleShortcut = parseArrivalTimeArgs("09:30", single);
    assert.equal(singleShortcut.ok, true);
    if (singleShortcut.ok) {
      assert.equal(singleShortcut.commute.id, single[0]!.id);
      assert.equal(singleShortcut.timeClock, "09:30");
      assert.equal(singleShortcut.targetArrivalSec, 9 * 3600 + 30 * 60);
    }

    // 1-arg rejected when user has multiple commutes
    const multiShortcut = parseArrivalTimeArgs("09:30", multi);
    assert.equal(multiShortcut.ok, false);
    if (!multiShortcut.ok) {
      assert.equal(multiShortcut.reason, "missing_query");
    }

    // 2-arg case-insensitive and accent-insensitive substring match
    const accentMatch = parseArrivalTimeArgs("manana 07:45", single);
    assert.equal(accentMatch.ok, true);
    if (accentMatch.ok) {
      assert.equal(accentMatch.targetArrivalSec, 7 * 3600 + 45 * 60);
    }

    const twoArgMatch = parseArrivalTimeArgs("morning 09:30", multi);
    assert.equal(twoArgMatch.ok, true);
    if (twoArgMatch.ok) {
      assert.equal(twoArgMatch.commute.name, "Morning Office");
      assert.equal(twoArgMatch.targetArrivalSec, 9 * 3600 + 30 * 60);
    }

    // Multi-word query match
    const multiWordMatch = parseArrivalTimeArgs("evening office 18:45", multi);
    assert.equal(multiWordMatch.ok, true);
    if (multiWordMatch.ok) {
      assert.equal(multiWordMatch.commute.name, "Evening Office");
    }

    // Ambiguous substring match
    const ambiguous = parseArrivalTimeArgs("office 09:30", multi);
    assert.equal(ambiguous.ok, false);
    if (!ambiguous.ok) {
      assert.equal(ambiguous.reason, "ambiguous_match");
      assert.equal(ambiguous.matches?.length, 2);
    }

    // Invalid time
    const badTime = parseArrivalTimeArgs("morning 25:10", multi);
    assert.equal(badTime.ok, false);
    if (!badTime.ok) {
      assert.equal(badTime.reason, "invalid_time");
    }

    // Not found
    const missing = parseArrivalTimeArgs("universidad 08:00", multi);
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.reason, "not_found");
    }
  });

  it("formats /ayuda, /hoy (scheduled weekday and non-scheduled holiday/Sunday), and /rutas in clean Colombian Spanish with zero emojis", () => {
    const helpMsg = formatHelpMessage();
    assert.match(helpMsg.text, /\/hoy/);
    assert.match(helpMsg.text, /\/rutas/);
    assert.match(helpMsg.text, /\/hora/);
    assert.match(helpMsg.text, /\/ayuda/);
    assert.equal(EMOJI_REGEX.test(helpMsg.text), false);
    assert.deepEqual(
      helpMsg.replyMarkup?.inline_keyboard.map((row) => row.map((b) => b.callback_data)),
      [["menu:hoy", "menu:rutas"]]
    );

    // Scheduled weekday /hoy
    const commuteA = makeSampleCommute({
      id: "11111111-1111-4111-8111-111111111111",
      name: "Oficina Mañana",
      target_arrival_sec: 8 * 3600,
      active_days_mask: 62,
      enabled: true
    });
    const commuteB = makeSampleCommute({
      id: "22222222-2222-4222-8222-222222222222",
      name: "Regreso Casa",
      target_arrival_sec: 18 * 3600 + 30 * 60,
      active_days_mask: 62,
      enabled: false
    });

    const planA: CommutePlanTodayRow = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      commute_id: commuteA.id,
      service_date: "2026-07-14",
      computed_leave_at: new Date("2026-07-14T12:15:00.000Z"),
      mode: "calibrated_schedule",
      breakdown_json: {
        recommendedLeaveClock: "07:15:00",
        recommendedLeaveSec: 7 * 3600 + 15 * 60,
        previousDayOffset: 0,
        totalBudgetedMin: 45,
        legs: [
          { legType: "walk", travelMeanMin: 5, waitMeanMin: 0, operates: true },
          {
            legType: "transit",
            routeShortName: "B11",
            travelMeanMin: 24,
            waitMeanMin: 4,
            operates: true
          }
        ],
        inactiveReasons: []
      },
      updated_at: new Date("2026-07-14T11:00:00.000Z")
    };

    const weekdayService = resolveServiceDay("2026-07-14", []);
    const hoyWeekday = formatTodayPlansMessage({
      serviceDate: "2026-07-14",
      serviceDay: weekdayService,
      allCommutes: [commuteA, commuteB],
      activeTodayCommutes: [commuteA],
      plansByCommuteId: new Map([[commuteA.id, planA]]),
      skippedCommuteIds: new Set()
    });
    assert.match(hoyWeekday.text, /Plan de hoy/);
    assert.match(hoyWeekday.text, /Día hábil/);
    assert.match(hoyWeekday.text, /Oficina Mañana.*\[Calibrado\]/);
    assert.match(hoyWeekday.text, /Hora de salida recomendada: <code>07:15<\/code>/);
    assert.match(hoyWeekday.text, /Llegada objetivo: <code>08:00<\/code>/);
    assert.match(hoyWeekday.text, /45 min/);
    assert.match(hoyWeekday.text, /Caminata 5m -> B11 \(4m esp \+ 24m viaje\)/);
    assert.equal(EMOJI_REGEX.test(hoyWeekday.text), false);

    // Non-scheduled Sunday / holiday with Ciclovia
    // 2026-07-20 is Dia de la Independencia in Colombia (Monday holiday -> sunday_holiday + Ciclovia)
    const holidayService = resolveServiceDay("2026-07-20", []);
    const hoyHoliday = formatTodayPlansMessage({
      serviceDate: "2026-07-20",
      serviceDay: holidayService,
      allCommutes: [commuteA],
      activeTodayCommutes: [],
      plansByCommuteId: new Map(),
      skippedCommuteIds: new Set()
    });
    assert.match(hoyHoliday.text, /Festivo/);
    assert.match(hoyHoliday.text, /Ciclovía activa/);
    assert.match(hoyHoliday.text, /No tienes viajes programados para hoy/);
    assert.equal(EMOJI_REGEX.test(hoyHoliday.text), false);

    // /rutas formatting & button compact lengths
    assert.equal(formatActiveDaysMaskEs(62), "L M X J V");
    assert.equal(formatActiveDaysMaskEs(127), "L M X J V S D");

    const rutasMsg = formatCommutesListMessage([commuteA, commuteB]);
    assert.match(rutasMsg.text, /Oficina Mañana.*\[ACTIVO\]/);
    assert.match(rutasMsg.text, /Regreso Casa.*\[PAUSADO\]/);
    assert.match(rutasMsg.text, /08:00/);
    assert.match(rutasMsg.text, /18:30/);
    assert.match(rutasMsg.text, /L M X J V/);
    assert.equal(EMOJI_REGEX.test(rutasMsg.text), false);

    const rows = rutasMsg.replyMarkup?.inline_keyboard ?? [];
    assert.equal(rows.length, 3); // 2 commutes + bottom menu:hoy row
    assert.match(rows[0]![0]!.text, /Pausar/);
    assert.equal(rows[0]![1]!.text, "-15m");
    assert.equal(rows[0]![2]!.text, "+15m");
    assert.equal(rows[0]![3]!.text, "Ver plan");
    assert.match(rows[1]![0]!.text, /Activar/);
    for (const row of rows) {
      for (const btn of row) {
        assert.ok(
          Buffer.byteLength(btn.callback_data, "utf8") <= MAX_CALLBACK_DATA_BYTES,
          `Button callback exceeded 64 bytes: ${btn.callback_data}`
        );
      }
    }
  });
});

describe("Telegram Poller End-to-End Interactive Commands, Security & Callbacks (US-015)", () => {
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

  it("registers command menu via setMyCommands on startup and continues polling if setMyCommands fails", async () => {
    const seenMethods: string[] = [];
    let sentCommandsPayload: unknown = null;
    let resolvePoll: (() => void) | null = null;
    const pollReached = new Promise<void>((resolve) => {
      resolvePoll = resolve;
    });

    const okFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.slice(url.lastIndexOf("/") + 1);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seenMethods.push(method);

      if (method === "setMyCommands") {
        sentCommandsPayload = body.commands;
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
      if (method === "getUpdates") {
        resolvePoll?.();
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
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    };

    const pollerOk = createTelegramPollerLoop({
      sql,
      api: new TelegramBotClient({ token: "TOKEN_MENU_OK", fetchFn: okFetch }),
      workerName: "us015-menu-ok",
      pollTimeoutSec: 5
    });
    pollerOk.start();
    await pollReached;
    await pollerOk.stop();

    assert.equal(seenMethods[0], "setMyCommands");
    assert.equal(seenMethods[1], "getUpdates");
    assert.deepEqual(sentCommandsPayload, TELEGRAM_BOT_COMMANDS);

    // Non-fatal network error on setMyCommands must NOT prevent getUpdates from running
    let getUpdatesCalledAfterError = false;
    let resolvePollErr: (() => void) | null = null;
    const pollErrReached = new Promise<void>((resolve) => {
      resolvePollErr = resolve;
    });

    const failingMenuFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.slice(url.lastIndexOf("/") + 1);
      if (method === "setMyCommands") {
        throw new Error("Simulated network error during setMyCommands");
      }
      if (method === "getUpdates") {
        getUpdatesCalledAfterError = true;
        resolvePollErr?.();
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
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    };

    const pollerErr = createTelegramPollerLoop({
      sql,
      api: new TelegramBotClient({ token: "TOKEN_MENU_ERR", fetchFn: failingMenuFetch }),
      workerName: "us015-menu-err",
      pollTimeoutSec: 5
    });
    pollerErr.start();
    await pollErrReached;
    await pollerErr.stop();

    assert.equal(getUpdatesCalledAfterError, true);
  });

  it("enforces verified chat gate, handles /start <CODE> pairing, interactive commands, inline toggles/+/-15m nudges with evaluator refresh, and preserves Boarded/Alighted callbacks", async () => {
    // Seed GTFS route, stops, weekday leg profiles, and two commutes
    await db.query(
      `INSERT INTO public.tracked_routes (route_id, short_name, rider_codes, system)
       VALUES ('R-H15', 'H15', ARRAY['H15'], 'troncal')`
    );
    await db.query(
      `INSERT INTO public.tracked_stops (stop_id, code, name, lat, lon)
       VALUES
         ('S-A', '3001', 'Portal Tunal', 4.568, -74.140),
         ('S-B', '3002', 'Calle 100', 4.686, -74.057)`
    );
    for (const hour of [6, 7, 8, 9, 10]) {
      await db.query(
        `INSERT INTO public.route_leg_profiles (
           route_id, origin_stop_id, dest_stop_id, day_group, hour_bucket,
           sched_headway_min, sched_runtime_min, first_dep_sec, last_dep_sec, operates
         )
         VALUES ('R-H15', 'S-A', 'S-B', 'weekday', $1, 5.00, 25.00, 14400, 82800, true)`,
        [hour]
      );
    }

    const morningRes = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
       VALUES ('Morning Office', 28800, 62, 5, 1.40, true)
       RETURNING id`
    );
    const morningId = morningRes.rows[0]!.id;

    await db.query(
      `INSERT INTO public.commute_legs (commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES
         ($1, 1, 'walk', NULL, NULL, NULL, 5.0),
         ($1, 2, 'transit', 'R-H15', 'S-A', 'S-B', 25.0)`,
      [morningId]
    );

    const eveningRes = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
       VALUES ('Evening Office', 64800, 62, 5, 1.40, false)
       RETURNING id`
    );
    const eveningId = eveningRes.rows[0]!.id;

    // 1. Pair owner via `/start <CODE>` and verify unverified chats are rejected on all commands & callbacks
    const fixedWeekday = new Date("2026-07-14T11:00:00.000Z"); // Tue 06:00 Bogota
    const pairReq = await createTelegramPairingRequest(sql, 15, fixedWeekday);

    const unauthUpdates: TelegramUpdate[] = [
      {
        update_id: 1001,
        message: {
          message_id: 1,
          chat: { id: 444444, type: "private" },
          date: 1700000001,
          text: "/hoy"
        }
      },
      {
        update_id: 1002,
        message: {
          message_id: 2,
          chat: { id: 444444, type: "private" },
          date: 1700000002,
          text: "/rutas"
        }
      },
      {
        update_id: 1003,
        message: {
          message_id: 3,
          chat: { id: 444444, type: "private" },
          date: 1700000003,
          text: "/hora Morning 09:30"
        }
      },
      {
        update_id: 1004,
        message: {
          message_id: 4,
          chat: { id: 444444, type: "private" },
          date: 1700000004,
          text: "/ayuda"
        }
      },
      {
        update_id: 1005,
        callback_query: {
          id: "cb-unauth-tgl",
          from: { id: 444444 },
          message: {
            message_id: 10,
            chat: { id: 444444, type: "private" },
            date: 1700000005
          },
          data: encodeInteractiveCallbackData({
            type: "commute_toggle",
            commuteId: morningId
          })
        }
      },
      {
        update_id: 1006,
        callback_query: {
          id: "cb-unauth-adj",
          from: { id: 444444 },
          message: {
            message_id: 10,
            chat: { id: 444444, type: "private" },
            date: 1700000006
          },
          data: encodeInteractiveCallbackData({
            type: "commute_adjust_arrival",
            commuteId: morningId,
            deltaMin: 15
          })
        }
      },
      {
        update_id: 1007,
        message: {
          message_id: 5,
          chat: { id: 555777, type: "private", username: "owner_bogota", first_name: "Ana" },
          from: { id: 555777, username: "owner_bogota", first_name: "Ana" },
          date: 1700000007,
          text: `/start ${pairReq.pairingCode}`
        }
      }
    ];

    const server1 = createMockTelegramServer([unauthUpdates]);
    const api1 = new TelegramBotClient({ token: "TOKEN_US015_1", fetchFn: server1.fetchFn });
    const res1 = await runTelegramPollOnce({
      sql,
      api: api1,
      workerName: "us015-e2e-poller",
      pollTimeoutSec: 1,
      now: () => fixedWeekday
    });

    assert.equal(res1.unauthorizedIgnoredCount, 6);
    assert.equal(res1.pairingCompletedCount, 1);

    // Every unverified message got generic denial with ZERO commute data
    const unauthSends = server1.calls.filter(
      (c) => c.method === "sendMessage" && String(c.body.chat_id) === "444444"
    );
    assert.equal(unauthSends.length, 4);
    for (const send of unauthSends) {
      const text = String(send.body.text);
      assert.equal(text, UNAUTHORIZED_CHAT_REPLY);
      assert.equal(text.includes("Morning Office"), false);
      assert.equal(text.includes("Evening Office"), false);
      assert.equal(EMOJI_REGEX.test(text), false);
    }

    // DB state was NOT mutated by unverified commands or callbacks
    const untouchedMorning = await getCommuteById(sql, morningId);
    assert.equal(untouchedMorning?.enabled, true);
    assert.equal(untouchedMorning?.target_arrival_sec, 28800);

    // `/start <CODE>` pairing succeeded for owner 555777
    const pairReply = server1.calls.find(
      (c) => c.method === "sendMessage" && String(c.body.chat_id) === "555777"
    );
    assert.match(String(pairReply?.body.text), /Pairing complete/);

    // 2. Verified owner executes /ayuda, /hoy, /rutas, ambiguous /hora, valid /hora,
    //    inline toggle, inline +15m nudge, inline cm:plan, and existing Boarded/Alighted callbacks
    let evaluatorRefreshCalls = 0;
    const ownerChat = { id: 555777, type: "private" };

    const ownerBatch: TelegramUpdate[] = [
      {
        update_id: 1008,
        message: { message_id: 20, chat: ownerChat, date: 1700000010, text: "/ayuda" }
      },
      {
        update_id: 1009,
        message: { message_id: 21, chat: ownerChat, date: 1700000011, text: "/hoy" }
      },
      {
        update_id: 1010,
        message: { message_id: 22, chat: ownerChat, date: 1700000012, text: "/rutas" }
      },
      {
        update_id: 1011,
        message: {
          message_id: 23,
          chat: ownerChat,
          date: 1700000013,
          text: "/hora Office 09:30"
        }
      },
      {
        update_id: 1012,
        message: {
          message_id: 24,
          chat: ownerChat,
          date: 1700000014,
          text: "/hora Morning 09:30"
        }
      },
      {
        update_id: 1013,
        callback_query: {
          id: "cb-adj-plus15",
          from: { id: 555777 },
          message: { message_id: 2003, chat: ownerChat, date: 1700000015 },
          data: encodeInteractiveCallbackData({
            type: "commute_adjust_arrival",
            commuteId: morningId,
            deltaMin: 15
          })
        }
      },
      {
        update_id: 1014,
        callback_query: {
          id: "cb-tgl-morning",
          from: { id: 555777 },
          message: { message_id: 2003, chat: ownerChat, date: 1700000016 },
          data: encodeInteractiveCallbackData({
            type: "commute_toggle",
            commuteId: morningId
          })
        }
      },
      {
        update_id: 1015,
        callback_query: {
          id: "cb-plan-morning",
          from: { id: 555777 },
          message: { message_id: 2003, chat: ownerChat, date: 1700000017 },
          data: encodeInteractiveCallbackData({
            type: "commute_plan",
            commuteId: morningId
          })
        }
      },
      {
        update_id: 1016,
        callback_query: {
          id: "cb-adj-minus15",
          from: { id: 555777 },
          message: { message_id: 2003, chat: ownerChat, date: 1700000018 },
          data: encodeInteractiveCallbackData({
            type: "commute_adjust_arrival",
            commuteId: morningId,
            deltaMin: -15
          })
        }
      },
      {
        update_id: 1017,
        callback_query: {
          id: "cb-menu-hoy",
          from: { id: 555777 },
          message: { message_id: 2003, chat: ownerChat, date: 1700000019 },
          data: encodeInteractiveCallbackData({ type: "menu_hoy" })
        }
      },
      {
        update_id: 1018,
        callback_query: {
          id: "cb-menu-rutas",
          from: { id: 555777 },
          message: { message_id: 2003, chat: ownerChat, date: 1700000020 },
          data: encodeInteractiveCallbackData({ type: "menu_rutas" })
        }
      }
    ];

    const server2 = createMockTelegramServer([ownerBatch]);
    const api2 = new TelegramBotClient({ token: "TOKEN_US015_2", fetchFn: server2.fetchFn });

    // Wrap real runEvaluatorTick to verify refresh count AND actually recompute commute_plans_today
    const { runEvaluatorTick } = await import("../evaluator.js");
    const res2 = await runTelegramPollOnce({
      sql,
      api: api2,
      workerName: "us015-e2e-poller",
      pollTimeoutSec: 1,
      now: () => fixedWeekday,
      refreshEvaluator: async (now) => {
        evaluatorRefreshCalls += 1;
        return runEvaluatorTick({ sql }, now);
      }
    });

    assert.equal(res2.commandsHandledCount, 5);
    assert.equal(res2.callbacksHandledCount, 6);
    // Refresh called on: /hoy (1), /hora Morning 09:30 (2), cm:adj +15 (3), cm:tgl (4), cm:adj -15 (5)
    assert.equal(evaluatorRefreshCalls, 5);

    // Check DB mutations: Morning Office changed 08:00 -> 09:30 -> +15m = 09:45 -> -15m = 09:30 (34200s), toggled paused
    const updatedMorning = await getCommuteById(sql, morningId);
    assert.equal(updatedMorning?.target_arrival_sec, 9 * 3600 + 30 * 60);
    assert.equal(updatedMorning?.enabled, false);

    // Verify sendMessage replies (ayuda, hoy, rutas, ambiguous hora, valid hora, cm:plan, menu:hoy, menu:rutas)
    const sentTexts = server2.calls
      .filter((c) => c.method === "sendMessage")
      .map((c) => String(c.body.text));
    assert.equal(sentTexts.length, 8);
    assert.match(sentTexts[0]!, /Comandos disponibles/);
    assert.match(sentTexts[1]!, /Plan de hoy/);
    assert.match(sentTexts[1]!, /Morning Office/);
    assert.match(sentTexts[1]!, /Hora de salida recomendada/);
    assert.match(sentTexts[2]!, /Tus viajes/);
    assert.match(sentTexts[2]!, /Morning Office.*\[ACTIVO\]/);
    assert.match(sentTexts[2]!, /Evening Office.*\[PAUSADO\]/);
    assert.match(sentTexts[3]!, /Coincidencia ambigua/);
    assert.match(sentTexts[3]!, /Morning Office/);
    assert.match(sentTexts[3]!, /Evening Office/);
    assert.match(sentTexts[4]!, /08:00.*09:30/);
    assert.match(sentTexts[4]!, /Hora de salida recomendada/);
    assert.match(sentTexts[5]!, /Morning Office.*\[PAUSADO\]/);
    assert.match(sentTexts[6]!, /Todos tus viajes están pausados/);
    assert.match(sentTexts[7]!, /Tus viajes/);

    for (const text of sentTexts) {
      assert.equal(EMOJI_REGEX.test(text), false, `Unexpected emoji in reply: ${text}`);
    }

    // Verify answerCallbackQuery and editMessageText calls for inline mutations
    const answers = server2.calls.filter((c) => c.method === "answerCallbackQuery");
    assert.equal(answers.length, 6);
    assert.match(String(answers[0]!.body.text), /09:45/);
    assert.match(String(answers[1]!.body.text), /PAUSADO/);
    assert.match(String(answers[2]!.body.text), /Plan de Morning Office/);
    assert.match(String(answers[3]!.body.text), /09:30/);
    assert.match(String(answers[4]!.body.text), /Plan de hoy/);
    assert.match(String(answers[5]!.body.text), /Lista de viajes/);

    const edits = server2.calls.filter((c) => c.method === "editMessageText");
    assert.equal(edits.length, 3);
    assert.match(String(edits[0]!.body.text), /09:45/);
    assert.match(String(edits[1]!.body.text), /Morning Office.*\[PAUSADO\]/);
    assert.match(String(edits[2]!.body.text), /09:30/);

    // 3. Verify existing Boarded / Alighted check-in callbacks remain 100% intact
    const planForCheckin = await upsertCommutePlanToday(sql, {
      commuteId: morningId,
      serviceDate: "2026-07-14",
      computedLeaveAt: new Date("2026-07-14T13:30:00.000Z"),
      mode: "theoretical_schedule",
      breakdownJson: { serviceDay: { dayGroup: "weekday" } }
    });

    const checkinTimes = [
      new Date("2026-07-14T13:30:00.000Z"),
      new Date("2026-07-14T13:57:00.000Z")
    ];
    let checkinIdx = 0;

    const checkinBatch: TelegramUpdate[] = [
      {
        update_id: 1019,
        callback_query: {
          id: "cb-boarded-h15",
          from: { id: 555777 },
          message: { message_id: 3001, chat: ownerChat, date: 1700000025 },
          data: encodeCallbackData({
            type: "boarded",
            planId: planForCheckin.id,
            seq: 2
          })
        }
      },
      {
        update_id: 1020,
        callback_query: {
          id: "cb-alighted-h15",
          from: { id: 555777 },
          message: { message_id: 3001, chat: ownerChat, date: 1700000026 },
          data: encodeCallbackData({
            type: "alighted",
            planId: planForCheckin.id,
            seq: 2
          })
        }
      }
    ];

    const server3 = createMockTelegramServer([checkinBatch]);
    const api3 = new TelegramBotClient({ token: "TOKEN_US015_3", fetchFn: server3.fetchFn });
    const res3 = await runTelegramPollOnce({
      sql,
      api: api3,
      workerName: "us015-e2e-poller",
      pollTimeoutSec: 1,
      now: () => checkinTimes[Math.min(checkinIdx++, checkinTimes.length - 1)]!
    });

    assert.equal(res3.callbacksHandledCount, 2);
    assert.equal(res3.calibrationsRecordedCount, 1);
    const checkins = await listTripCheckins(sql, planForCheckin.id);
    assert.deepEqual(
      checkins.map((row) => row.event_key),
      ["boarded:2", "alighted:2"]
    );
    const checkinAnswers = server3.calls.filter((c) => c.method === "answerCallbackQuery");
    assert.match(String(checkinAnswers[0]!.body.text), /Boarded H15 recorded/);
    assert.match(String(checkinAnswers[1]!.body.text), /Off H15 \(27\.0m\): accepted/);
  });
});
