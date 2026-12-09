import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { PGlite } from "@electric-sql/pglite";
import { computeForwardEta, resolveServiceDay } from "@transmitracker/core";
import {
  createTelegramPairToken,
  createTelegramPairingRequest,
  findVerifiedTelegramChannelByChatId,
  getCommuteById,
  listTripCheckins,
  upsertCommutePlanToday,
  type CommutePlanTodayRow,
  type CommuteRow,
  type DbSql
} from "@transmitracker/db";
import { createWorkerTestDb, DEFAULT_TEST_OWNER_ID } from "../testDbHelper.js";
import { TelegramBotClient, type TelegramUpdate } from "./api.js";
import {
  MAX_CALLBACK_DATA_BYTES,
  encodeCallbackData,
  encodeInteractiveCallbackData
} from "./callbacks.js";
import {
  TELEGRAM_BOT_COMMANDS,
  UNAUTHORIZED_CHAT_REPLY,
  VINCULAR_INVALID_REPLY,
  VINCULAR_SUCCESS_REPLY,
  VINCULAR_USAGE_REPLY,
  formatActiveDaysMaskEs,
  formatAlertRuleEs,
  formatCommutesListMessage,
  formatEtaErrorMessage,
  formatEtaSelectorMessage,
  formatForwardEtaMessage,
  formatHelpMessage,
  formatNotifOverviewMessage,
  formatTodayPlansMessage,
  parseArrivalTimeArgs,
  parseEtaArgs,
  parseNotifArgs,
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
    user_id: DEFAULT_TEST_OWNER_ID,
    name: "Morning Office",
    schedule_mode: "backward",
    target_arrival_sec: 8 * 3600,
    target_departure_sec: null,
    active_days_mask: 62, // L M X J V
    safety_margin_min: 5,
    z_skew: "1.40",
    enabled: true,
    alert_lead_min: 30,
    alert_fixed_sec: null,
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
    assert.deepEqual(parseTelegramCommand("/notif"), { kind: "notif", args: "" });
    assert.deepEqual(parseTelegramCommand("/notif@TransMiBot 20"), {
      kind: "notif",
      args: "20"
    });
    assert.deepEqual(parseTelegramCommand("/alerta Morning 07:15"), {
      kind: "notif",
      args: "Morning 07:15"
    });
    assert.deepEqual(parseTelegramCommand("/alertas auto"), {
      kind: "notif",
      args: "auto"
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

  it("parses /notif across no-args, 1-arg shortcuts, 2-arg query forms, auto, and strict error validation (US-016)", () => {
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

    // No-args -> list
    assert.deepEqual(parseNotifArgs("", multi), { ok: true, kind: "list" });
    assert.deepEqual(parseNotifArgs("   ", single), { ok: true, kind: "list" });

    // 1-arg shortcuts (only when 1 commute exists)
    const lead0 = parseNotifArgs("0", single);
    assert.equal(lead0.ok, true);
    if (lead0.ok && lead0.kind === "update") {
      assert.deepEqual(lead0.action, { mode: "lead", alertLeadMin: 0 });
    }

    const lead20 = parseNotifArgs("20", single);
    assert.equal(lead20.ok, true);
    if (lead20.ok && lead20.kind === "update") {
      assert.equal(lead20.commute.id, single[0]!.id);
      assert.deepEqual(lead20.action, { mode: "lead", alertLeadMin: 20 });
    }

    const lead180 = parseNotifArgs("180", single);
    assert.equal(lead180.ok, true);
    if (lead180.ok && lead180.kind === "update") {
      assert.deepEqual(lead180.action, { mode: "lead", alertLeadMin: 180 });
    }

    const fixed1Arg = parseNotifArgs("07:15", single);
    assert.equal(fixed1Arg.ok, true);
    if (fixed1Arg.ok && fixed1Arg.kind === "update") {
      assert.deepEqual(fixed1Arg.action, {
        mode: "fixed",
        alertFixedSec: 7 * 3600 + 15 * 60,
        timeClock: "07:15"
      });
    }

    const auto1Arg = parseNotifArgs("AUTO", single);
    assert.equal(auto1Arg.ok, true);
    if (auto1Arg.ok && auto1Arg.kind === "update") {
      assert.deepEqual(auto1Arg.action, { mode: "auto" });
    }

    // 1-arg rejected when multiple commutes exist
    const missingQueryMin = parseNotifArgs("20", multi);
    assert.equal(missingQueryMin.ok, false);
    if (!missingQueryMin.ok) {
      assert.equal(missingQueryMin.reason, "missing_query");
    }

    const missingQueryAuto = parseNotifArgs("auto", multi);
    assert.equal(missingQueryAuto.ok, false);
    if (!missingQueryAuto.ok) {
      assert.equal(missingQueryAuto.reason, "missing_query");
    }

    // 2-arg query + minutes / HH:MM / auto (accent & case insensitive, multi-word)
    const twoArgMin = parseNotifArgs("morning 25", multi);
    assert.equal(twoArgMin.ok, true);
    if (twoArgMin.ok && twoArgMin.kind === "update") {
      assert.equal(twoArgMin.commute.name, "Morning Office");
      assert.deepEqual(twoArgMin.action, { mode: "lead", alertLeadMin: 25 });
    }

    const twoArgFixed = parseNotifArgs("evening office 17:45", multi);
    assert.equal(twoArgFixed.ok, true);
    if (twoArgFixed.ok && twoArgFixed.kind === "update") {
      assert.equal(twoArgFixed.commute.name, "Evening Office");
      assert.deepEqual(twoArgFixed.action, {
        mode: "fixed",
        alertFixedSec: 17 * 3600 + 45 * 60,
        timeClock: "17:45"
      });
    }

    const twoArgAuto = parseNotifArgs("manana auto", single);
    assert.equal(twoArgAuto.ok, true);
    if (twoArgAuto.ok && twoArgAuto.kind === "update") {
      assert.equal(twoArgAuto.commute.name, "Mañana Oficina");
      assert.deepEqual(twoArgAuto.action, { mode: "auto" });
    }

    // Out-of-range / non-integer minutes
    for (const bad of ["-5", "181", "999", "15.5", "+10"]) {
      const res = parseNotifArgs(bad, single);
      assert.equal(res.ok, false, `Expected invalid_minutes for "${bad}"`);
      if (!res.ok) {
        assert.equal(res.reason, "invalid_minutes", `Unexpected reason for "${bad}"`);
      }
    }

    // Invalid HH:MM clocks
    for (const badClock of ["24:00", "25:10", "7:15", "07:60"]) {
      const res = parseNotifArgs(`morning ${badClock}`, multi);
      assert.equal(res.ok, false, `Expected invalid_time for "${badClock}"`);
      if (!res.ok) {
        assert.equal(res.reason, "invalid_time", `Unexpected reason for "${badClock}"`);
      }
    }

    // Ambiguous match
    const ambiguous = parseNotifArgs("office 15", multi);
    assert.equal(ambiguous.ok, false);
    if (!ambiguous.ok) {
      assert.equal(ambiguous.reason, "ambiguous_match");
      assert.equal(ambiguous.matches?.length, 2);
    }

    // Not found & invalid format
    const notFound = parseNotifArgs("universidad 15", multi);
    assert.equal(notFound.ok, false);
    if (!notFound.ok) {
      assert.equal(notFound.reason, "not_found");
    }

    const badFormat = parseNotifArgs("morning xyz", multi);
    assert.equal(badFormat.ok, false);
    if (!badFormat.ok) {
      assert.equal(badFormat.reason, "invalid_format");
    }
  });

  it("formats /ayuda, /hoy (scheduled weekday and non-scheduled holiday/Sunday), and /rutas in clean Colombian Spanish with zero emojis", () => {
    const helpMsg = formatHelpMessage();
    assert.match(helpMsg.text, /\/hoy/);
    assert.match(helpMsg.text, /\/rutas/);
    assert.match(helpMsg.text, /\/hora/);
    assert.match(helpMsg.text, /\/notif/);
    assert.match(helpMsg.text, /\/ayuda/);
    assert.equal(EMOJI_REGEX.test(helpMsg.text), false);
    assert.deepEqual(
      helpMsg.replyMarkup?.inline_keyboard.map((row) => row.map((b) => b.callback_data)),
      [["menu:hoy", "menu:llegada"], ["menu:rutas"]]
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
      user_id: DEFAULT_TEST_OWNER_ID,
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
    assert.match(hoyWeekday.text, /Alerta: <code>06:45 COT<\/code> \(30 min antes de salir\)/);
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

    const rutasMsg = formatCommutesListMessage([
      commuteA,
      { ...commuteB, alert_fixed_sec: 17 * 3600 + 30 * 60 }
    ]);
    assert.match(rutasMsg.text, /Oficina Mañana.*\[ACTIVO\]/);
    assert.match(rutasMsg.text, /Regreso Casa.*\[PAUSADO\]/);
    assert.match(rutasMsg.text, /08:00/);
    assert.match(rutasMsg.text, /18:30/);
    assert.match(rutasMsg.text, /L M X J V/);
    assert.match(rutasMsg.text, /30 min antes de salir/);
    assert.match(rutasMsg.text, /Hora fija 17:30 COT/);
    assert.equal(EMOJI_REGEX.test(rutasMsg.text), false);

    // /notif overview formatting and compact button lengths
    assert.equal(formatAlertRuleEs(commuteA), "30 min antes de salir");
    assert.equal(
      formatAlertRuleEs({ alert_lead_min: 15, alert_fixed_sec: 7 * 3600 + 15 * 60 }),
      "Hora fija 07:15 COT"
    );
    const notifMsg = formatNotifOverviewMessage({
      serviceDate: "2026-07-14",
      serviceDay: weekdayService,
      commutes: [commuteA, { ...commuteB, alert_fixed_sec: 17 * 3600 + 30 * 60 }],
      plansByCommuteId: new Map([[commuteA.id, planA]]),
      now: new Date("2026-07-14T11:00:00.000Z")
    });
    assert.match(notifMsg.text, /Alertas programadas/);
    assert.match(notifMsg.text, /30 min antes de salir/);
    assert.match(notifMsg.text, /06:45 COT/);
    assert.match(notifMsg.text, /Hora fija 17:30 COT/);
    assert.equal(EMOJI_REGEX.test(notifMsg.text), false);
    for (const row of notifMsg.replyMarkup?.inline_keyboard ?? []) {
      for (const btn of row) {
        assert.ok(Buffer.byteLength(btn.callback_data, "utf8") <= MAX_CALLBACK_DATA_BYTES);
      }
    }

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
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
       VALUES ($1::uuid, 'Morning Office', 28800, 62, 5, 1.40, true)
       RETURNING id`,
      [DEFAULT_TEST_OWNER_ID]
    );
    const morningId = morningRes.rows[0]!.id;

    await db.query(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES
         ($2::uuid, $1, 1, 'walk', NULL, NULL, NULL, 5.0),
         ($2::uuid, $1, 2, 'transit', 'R-H15', 'S-A', 'S-B', 25.0)`,
      [morningId, DEFAULT_TEST_OWNER_ID]
    );

    const eveningRes = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
       VALUES ($1::uuid, 'Evening Office', 64800, 62, 5, 1.40, false)
       RETURNING id`,
      [DEFAULT_TEST_OWNER_ID]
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

  it("enforces verified chat gate and handles /notif commands, inline -5m/+5m/Auto callbacks, past-time edge case, and outbox rescheduling (US-016)", async () => {
    await db.query("DELETE FROM public.notification_outbox");

    // Re-enable Morning Office at 08:00 (28800s) with default 30m lead
    const morningRow = await db.query<{ id: string }>(
      `UPDATE public.commutes
       SET enabled = true, target_arrival_sec = 28800, alert_lead_min = 30, alert_fixed_sec = NULL
       WHERE name = 'Morning Office'
       RETURNING id`
    );
    const morningId = morningRow.rows[0]!.id;

    // Seed a pending outbox alert for Morning Office on 2026-07-14
    const channelRes = await db.query<{ id: string }>(
      `SELECT id FROM public.notification_channels WHERE verified = true AND active = true LIMIT 1`
    );
    const channelId = channelRes.rows[0]!.id;
    await db.query(
      `INSERT INTO public.notification_outbox (user_id, dedupe_key, channel_id, payload_json, scheduled_for)
       VALUES ($3::uuid, $1, $2::uuid, '{"stage":"t30"}'::jsonb, '2026-07-14T11:30:00.000Z'::timestamptz)`,
      [`${morningId}:2026-07-14:t30:${channelId}`, channelId, DEFAULT_TEST_OWNER_ID]
    );

    const fixedNow = new Date("2026-07-14T11:00:00.000Z"); // Tue 06:00 COT
    const ownerChat = { id: 555777, type: "private" };

    // 1. Unverified chat attempting /notif and its inline callbacks must be rejected with zero DB writes
    const unauthNotifUpdates: TelegramUpdate[] = [
      {
        update_id: 2001,
        message: {
          message_id: 50,
          chat: { id: 999888, type: "private" },
          date: 1700000100,
          text: "/notif Morning 15"
        }
      },
      {
        update_id: 2002,
        callback_query: {
          id: "cb-unauth-nadj",
          from: { id: 999888 },
          message: { message_id: 51, chat: { id: 999888, type: "private" }, date: 1700000101 },
          data: encodeInteractiveCallbackData({
            type: "commute_adjust_alert_lead",
            commuteId: morningId,
            deltaMin: -5
          })
        }
      },
      {
        update_id: 2003,
        callback_query: {
          id: "cb-unauth-nauto",
          from: { id: 999888 },
          message: { message_id: 51, chat: { id: 999888, type: "private" }, date: 1700000102 },
          data: encodeInteractiveCallbackData({
            type: "commute_reset_alert_auto",
            commuteId: morningId
          })
        }
      }
    ];

    const unauthServer = createMockTelegramServer([unauthNotifUpdates]);
    const unauthApi = new TelegramBotClient({
      token: "TOKEN_US016_UNAUTH",
      fetchFn: unauthServer.fetchFn
    });
    const unauthRes = await runTelegramPollOnce({
      sql,
      api: unauthApi,
      workerName: "us016-e2e-poller",
      pollTimeoutSec: 1,
      now: () => fixedNow
    });
    assert.equal(unauthRes.unauthorizedIgnoredCount, 3);
    assert.equal(unauthRes.commandsHandledCount, 0);
    assert.equal(unauthRes.callbacksHandledCount, 0);

    const untouched = await getCommuteById(sql, morningId);
    assert.equal(untouched?.alert_lead_min, 30);
    assert.equal(untouched?.alert_fixed_sec, null);

    // 2. Verified owner executes /notif overview, /notif Morning 20, /notif Morning 07:15,
    //    /notif Morning 05:00 (past-time edge case), /notif Morning auto, and inline -5m/+5m/Auto
    const { runEvaluatorTick } = await import("../evaluator.js");
    const ownerNotifBatch: TelegramUpdate[] = [
      {
        update_id: 2004,
        message: { message_id: 60, chat: ownerChat, date: 1700000110, text: "/notif" }
      },
      {
        update_id: 2005,
        message: { message_id: 61, chat: ownerChat, date: 1700000111, text: "/notif Morning 20" }
      },
      {
        update_id: 2006,
        message: { message_id: 62, chat: ownerChat, date: 1700000112, text: "/notif Morning 07:15" }
      },
      {
        update_id: 2007,
        message: { message_id: 63, chat: ownerChat, date: 1700000113, text: "/notif Morning 05:00" }
      },
      {
        update_id: 2008,
        message: { message_id: 64, chat: ownerChat, date: 1700000114, text: "/notif Morning auto" }
      },
      {
        update_id: 2009,
        callback_query: {
          id: "cb-nadj-minus5",
          from: { id: 555777 },
          message: { message_id: 2001, chat: ownerChat, date: 1700000115 },
          data: encodeInteractiveCallbackData({
            type: "commute_adjust_alert_lead",
            commuteId: morningId,
            deltaMin: -5
          })
        }
      },
      {
        update_id: 2010,
        callback_query: {
          id: "cb-nadj-plus5",
          from: { id: 555777 },
          message: { message_id: 2001, chat: ownerChat, date: 1700000116 },
          data: encodeInteractiveCallbackData({
            type: "commute_adjust_alert_lead",
            commuteId: morningId,
            deltaMin: 5
          })
        }
      },
      {
        update_id: 2011,
        callback_query: {
          id: "cb-nauto",
          from: { id: 555777 },
          message: { message_id: 2001, chat: ownerChat, date: 1700000117 },
          data: encodeInteractiveCallbackData({
            type: "commute_reset_alert_auto",
            commuteId: morningId
          })
        }
      }
    ];

    let refreshCount = 0;
    const ownerServer = createMockTelegramServer([ownerNotifBatch]);
    const ownerApi = new TelegramBotClient({
      token: "TOKEN_US016_OWNER",
      fetchFn: ownerServer.fetchFn
    });
    const ownerRes = await runTelegramPollOnce({
      sql,
      api: ownerApi,
      workerName: "us016-e2e-poller",
      pollTimeoutSec: 1,
      now: () => fixedNow,
      refreshEvaluator: async (now) => {
        refreshCount += 1;
        return runEvaluatorTick({ sql }, now);
      }
    });

    assert.equal(ownerRes.commandsHandledCount, 5);
    assert.equal(ownerRes.callbacksHandledCount, 3);
    // Refresh called on all 8 actions (/notif list + 4 /notif updates + 3 inline callbacks)
    assert.equal(refreshCount, 8);

    // Final DB state: alert_lead_min = 20 (20 -> -5 = 15 -> +5 = 20), alert_fixed_sec = null
    const finalMorning = await getCommuteById(sql, morningId);
    assert.equal(finalMorning?.alert_lead_min, 20);
    assert.equal(finalMorning?.alert_fixed_sec, null);

    // Obsolete pending row was cleaned up on past-time 05:00 COT and zero duplicates were created
    const outboxAfter = await db.query("SELECT id FROM public.notification_outbox");
    assert.equal(outboxAfter.rows.length, 0);

    // Verify Spanish replies and zero emojis
    const notifReplies = ownerServer.calls
      .filter((c) => c.method === "sendMessage")
      .map((c) => String(c.body.text));
    assert.equal(notifReplies.length, 5);
    assert.match(notifReplies[0]!, /Alertas programadas/);
    assert.match(notifReplies[0]!, /30 min antes de salir/);
    assert.match(notifReplies[1]!, /Alerta actualizada/);
    assert.match(notifReplies[1]!, /20 min antes de salir/);
    assert.match(notifReplies[1]!, /Próxima alerta hoy:.*COT/);
    assert.match(notifReplies[2]!, /Hora fija 07:15 COT/);
    assert.match(notifReplies[2]!, /Próxima alerta hoy: <code>07:15 COT<\/code>/);
    assert.match(notifReplies[3]!, /Hora fija 05:00 COT/);
    assert.match(notifReplies[3]!, /ya pasó hoy; aplicará desde el próximo día activo/);
    assert.match(notifReplies[4]!, /20 min antes de salir/);

    for (const reply of notifReplies) {
      assert.equal(EMOJI_REGEX.test(reply), false, `Unexpected emoji in /notif reply: ${reply}`);
    }

    const edits = ownerServer.calls.filter((c) => c.method === "editMessageText");
    assert.equal(edits.length, 3);
    assert.match(String(edits[0]!.body.text), /15 min antes de salir/);
    assert.match(String(edits[1]!.body.text), /20 min antes de salir/);
    assert.match(String(edits[2]!.body.text), /20 min antes de salir/);
  });
});

describe("Telegram /llegada Forward ETA Command & Callbacks (US-020)", () => {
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

  it("parses /llegada, /eta, /arrival and resolves single, multi-commute, time, and error cases", () => {
    assert.deepEqual(parseTelegramCommand("/llegada"), { kind: "eta", args: "" });
    assert.deepEqual(parseTelegramCommand("/eta@TransMiBot 17:30"), {
      kind: "eta",
      args: "17:30"
    });
    assert.deepEqual(parseTelegramCommand("/arrival Morning 17:30"), {
      kind: "eta",
      args: "Morning 17:30"
    });

    const morning = makeSampleCommute({
      id: "11111111-1111-4111-8111-111111111111",
      name: "Morning Office",
      enabled: true
    });
    const evening = makeSampleCommute({
      id: "22222222-2222-4222-8222-222222222222",
      name: "Evening Home",
      enabled: true
    });
    const paused = makeSampleCommute({
      id: "33333333-3333-4333-8333-333333333333",
      name: "Morning Gym",
      enabled: false
    });

    const nowSec = 7 * 3600 + 30 * 60;

    // Single commute -> compute immediately
    const singleNow = parseEtaArgs("", [morning], nowSec);
    assert.equal(singleNow.ok, true);
    if (singleNow.ok) {
      assert.equal(singleNow.kind, "compute");
      if (singleNow.kind === "compute") {
        assert.equal(singleNow.commute.id, morning.id);
        assert.equal(singleNow.departureSec, nowSec);
        assert.equal(singleNow.isNow, true);
      }
    }

    // 1 enabled commute among 2 -> compute immediately
    const singleEnabled = parseEtaArgs("17:30", [morning, paused], nowSec);
    assert.equal(singleEnabled.ok, true);
    if (singleEnabled.ok && singleEnabled.kind === "compute") {
      assert.equal(singleEnabled.commute.id, morning.id);
      assert.equal(singleEnabled.departureSec, 17 * 3600 + 30 * 60);
      assert.equal(singleEnabled.isNow, false);
    }

    // Multiple enabled commutes -> inline selector
    const multiNow = parseEtaArgs("", [morning, evening], nowSec);
    assert.equal(multiNow.ok, true);
    if (multiNow.ok) {
      assert.equal(multiNow.kind, "select");
      if (multiNow.kind === "select") {
        assert.equal(multiNow.departureSec, null);
        assert.equal(multiNow.commutes.length, 2);
      }
    }

    const multiTime = parseEtaArgs("17:30", [morning, evening], nowSec);
    assert.equal(multiTime.ok, true);
    if (multiTime.ok && multiTime.kind === "select") {
      assert.equal(multiTime.departureSec, 17 * 3600 + 30 * 60);
    }

    // Substring query with and without HH:MM
    const byQueryTime = parseEtaArgs("evening 18:15", [morning, evening], nowSec);
    assert.equal(byQueryTime.ok, true);
    if (byQueryTime.ok && byQueryTime.kind === "compute") {
      assert.equal(byQueryTime.commute.id, evening.id);
      assert.equal(byQueryTime.departureSec, 18 * 3600 + 15 * 60);
    }

    const byQueryNow = parseEtaArgs("Morning Office", [morning, evening], nowSec);
    assert.equal(byQueryNow.ok, true);
    if (byQueryNow.ok && byQueryNow.kind === "compute") {
      assert.equal(byQueryNow.commute.id, morning.id);
      assert.equal(byQueryNow.departureSec, nowSec);
    }

    // Invalid time
    const badTime = parseEtaArgs("25:99", [morning], nowSec);
    assert.equal(badTime.ok, false);
    if (!badTime.ok) {
      assert.equal(badTime.reason, "invalid_time");
      const errMsg = formatEtaErrorMessage(badTime, [morning]);
      assert.match(errMsg.text, /Hora inválida/);
      assert.equal(EMOJI_REGEX.test(errMsg.text), false);
    }

    // Ambiguous query
    const ambiguous = parseEtaArgs("Morning", [morning, paused], nowSec);
    assert.equal(ambiguous.ok, false);
    if (!ambiguous.ok) {
      assert.equal(ambiguous.reason, "ambiguous_match");
      const errMsg = formatEtaErrorMessage(ambiguous, [morning, paused]);
      assert.match(errMsg.text, /Varios viajes coinciden/);
      assert.match(errMsg.text, /Morning Office/);
      assert.match(errMsg.text, /Morning Gym/);
      assert.equal(EMOJI_REGEX.test(errMsg.text), false);
    }

    // Command menu & help integration
    assert.ok(TELEGRAM_BOT_COMMANDS.some((c) => c.command === "llegada"));
    const help = formatHelpMessage();
    assert.match(help.text, /\/llegada/);
    const helpButtons = help.replyMarkup?.inline_keyboard.flat() ?? [];
    assert.ok(helpButtons.some((b) => b.callback_data === "menu:llegada"));

    // Selector buttons all <= 64 bytes
    const selector = formatEtaSelectorMessage([morning, evening], null);
    for (const btn of selector.replyMarkup?.inline_keyboard.flat() ?? []) {
      assert.ok(Buffer.byteLength(btn.callback_data, "utf8") <= MAX_CALLBACK_DATA_BYTES);
    }
  });

  it("formats calibrated, theoretical, post-midnight rollover, and inactive_service Forward ETA replies", () => {
    const commute = makeSampleCommute({ name: "Oficina Norte", safety_margin_min: 5 });
    const baseLegs = [
      { id: "leg-w", seq: 1, legType: "walk" as const, defaultMinutes: 5 },
      {
        id: "leg-t",
        seq: 2,
        legType: "transit" as const,
        routeId: "R-GG536",
        routeShortName: "GG536",
        system: "zonal_urbano" as const,
        originStopId: "S1",
        destStopId: "S2",
        defaultMinutes: 15
      }
    ];
    const profiles = new Map([
      [
        "R-GG536|S1|S2|weekday|7",
        {
          routeId: "R-GG536",
          originStopId: "S1",
          destStopId: "S2",
          dayGroup: "weekday" as const,
          hourBucket: 7,
          operates: true,
          schedHeadwayMin: 10,
          schedRuntimeMin: 12,
          firstDepSec: 5 * 3600,
          lastDepSec: 22 * 3600
        }
      ],
      [
        "R-GG536|S1|S2|weekday|23",
        {
          routeId: "R-GG536",
          originStopId: "S1",
          destStopId: "S2",
          dayGroup: "weekday" as const,
          hourBucket: 23,
          operates: true,
          schedHeadwayMin: 12,
          schedRuntimeMin: 20,
          firstDepSec: 5 * 3600,
          lastDepSec: 23 * 3600 + 55 * 60
        }
      ],
      [
        "R-GG536|S1|S2|weekday|2",
        {
          routeId: "R-GG536",
          originStopId: "S1",
          destStopId: "S2",
          dayGroup: "weekday" as const,
          hourBucket: 2,
          operates: false,
          schedHeadwayMin: null,
          schedRuntimeMin: null,
          firstDepSec: null,
          lastDepSec: null
        }
      ]
    ]);

    // Theoretical mode
    const theoreticalEta = computeForwardEta(
      {
        departureSec: 7 * 3600 + 30 * 60,
        serviceDate: "2026-07-08",
        legs: baseLegs,
        safetyMarginMin: 5
      },
      profiles
    );
    const theoreticalMsg = formatForwardEtaMessage(commute, theoreticalEta);
    assert.match(theoreticalMsg.text, /\[Teórico\]/);
    assert.match(theoreticalMsg.text, /Llegada estimada:/);
    assert.match(theoreticalMsg.text, /Con margen confiable:/);
    assert.match(theoreticalMsg.text, /Con colchón completo:/);
    assert.match(theoreticalMsg.text, /Caminata/);
    assert.match(theoreticalMsg.text, /GG536/);
    assert.equal(EMOJI_REGEX.test(theoreticalMsg.text), false);

    // Calibrated mode
    const calibrations = new Map([
      [
        "leg-t|weekday|7",
        { nValid: 6, ewmaBiasMin: 2.5, robustSigmaMin: 2.0, rollingP85Min: 15 }
      ]
    ]);
    const calibratedEta = computeForwardEta(
      {
        departureSec: 7 * 3600 + 30 * 60,
        serviceDate: "2026-07-08",
        legs: baseLegs,
        safetyMarginMin: 5
      },
      profiles,
      calibrations
    );
    const calibratedMsg = formatForwardEtaMessage(commute, calibratedEta);
    assert.match(calibratedMsg.text, /\[Calibrado\]/);
    assert.equal(EMOJI_REGEX.test(calibratedMsg.text), false);

    // Post-midnight rollover (+1d)
    const rolloverEta = computeForwardEta(
      {
        departureSec: 23 * 3600 + 45 * 60,
        serviceDate: "2026-07-08",
        legs: baseLegs,
        safetyMarginMin: 5
      },
      profiles
    );
    const rolloverMsg = formatForwardEtaMessage(commute, rolloverEta);
    assert.match(rolloverMsg.text, /\(\+1d\)/);
    assert.equal(EMOJI_REGEX.test(rolloverMsg.text), false);

    // Inactive service warning
    const inactiveEta = computeForwardEta(
      {
        departureSec: 2 * 3600,
        serviceDate: "2026-07-08",
        legs: baseLegs,
        safetyMarginMin: 5
      },
      profiles
    );
    const inactiveMsg = formatForwardEtaMessage(commute, inactiveEta);
    assert.match(inactiveMsg.text, /\[Sin servicio\]/);
    assert.match(inactiveMsg.text, /Sin servicio activo en este horario/);
    assert.match(inactiveMsg.text, /GG536/);
    assert.equal(EMOJI_REGEX.test(inactiveMsg.text), false);
  });

  it("rejects unverified chats and executes read-only /llegada + inline +15m/+30m/Ahora callbacks E2E", async () => {
    const fixedNow = new Date("2026-07-08T12:30:00.000Z"); // 07:30 COT Wednesday
    const verifiedChatId = "888888";
    const intruderChatId = "777777";

    // Seed verified Telegram channel, tracked route, commute, legs, and profile
    await db.exec(`
      INSERT INTO public.notification_channels (user_id, type, active, verified, destination_json)
      VALUES ('${DEFAULT_TEST_OWNER_ID}'::uuid, 'telegram', true, true, '{"chat_id": "${verifiedChatId}"}'::jsonb);

      INSERT INTO public.tracked_routes (route_id, short_name, rider_codes, system)
      VALUES ('R-US020', 'GG536', ARRAY['GG536'], 'zonal_urbano');

      INSERT INTO public.tracked_stops (stop_id, name, lat, lon)
      VALUES ('S-A', 'Parada A', 4.65, -74.06), ('S-B', 'Parada B', 4.68, -74.05);
    `);

    const commuteRes = await db.query<{ id: string }>(`
      INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
      VALUES ('${DEFAULT_TEST_OWNER_ID}'::uuid, 'Morning Office', 28800, 62, 5, 1.40, true)
      RETURNING id
    `);
    const commuteId = commuteRes.rows[0]!.id;

    await db.query(
      `
      INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, default_minutes)
      VALUES ($2::uuid, $1, 1, 'walk', 5)
    `,
      [commuteId, DEFAULT_TEST_OWNER_ID]
    );
    await db.query(
      `
      INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
      VALUES ($2::uuid, $1, 2, 'transit', 'R-US020', 'S-A', 'S-B', 15)
    `,
      [commuteId, DEFAULT_TEST_OWNER_ID]
    );

    await db.exec(`
      INSERT INTO public.route_leg_profiles (
        route_id, origin_stop_id, dest_stop_id, day_group, hour_bucket,
        operates, sched_headway_min, sched_runtime_min, first_dep_sec, last_dep_sec
      ) VALUES
        ('R-US020', 'S-A', 'S-B', 'weekday', 7, true, 10, 12, 18000, 79200),
        ('R-US020', 'S-A', 'S-B', 'weekday', 8, true, 10, 12, 18000, 79200)
    `);

    // 1) Intruder rejected for /llegada and cm:eta callback
    const intruderUpdates: TelegramUpdate[] = [
      {
        update_id: 601,
        message: {
          message_id: 1,
          date: 1700000000,
          chat: { id: Number(intruderChatId), type: "private" },
          text: "/llegada"
        }
      },
      {
        update_id: 602,
        callback_query: {
          id: "cb-intruder-eta",
          from: { id: 777777, is_bot: false, first_name: "Intruder" },
          message: {
            message_id: 2,
            date: 1700000000,
            chat: { id: Number(intruderChatId), type: "private" }
          },
          data: encodeInteractiveCallbackData({
            type: "commute_eta",
            commuteId,
            departureSec: null
          })
        }
      }
    ];

    const intruderServer = createMockTelegramServer([intruderUpdates]);
    const intruderApi = new TelegramBotClient({
      token: "test-token",
      fetchFn: intruderServer.fetchFn
    });
    const intruderRes = await runTelegramPollOnce({
      sql,
      api: intruderApi,
      workerName: "us020-intruder-poller",
      pollTimeoutSec: 1,
      now: () => fixedNow
    });
    assert.equal(intruderRes.unauthorizedIgnoredCount, 2);
    assert.equal(intruderRes.commandsHandledCount, 0);
    assert.equal(intruderRes.callbacksHandledCount, 0);
    const intruderSend = intruderServer.calls.find((c) => c.method === "sendMessage");
    assert.equal(intruderSend?.body.text, UNAUTHORIZED_CHAT_REPLY);

    // 2) Verified owner runs /llegada, then taps +15m, +30m, and Ahora callbacks
    let refreshCount = 0;
    const ownerUpdates: TelegramUpdate[] = [
      {
        update_id: 701,
        message: {
          message_id: 10,
          date: 1700000000,
          chat: { id: Number(verifiedChatId), type: "private" },
          text: "/llegada"
        }
      },
      {
        update_id: 702,
        callback_query: {
          id: "cb-eta-15",
          from: { id: 888888, is_bot: false, first_name: "Owner" },
          message: {
            message_id: 10,
            date: 1700000000,
            chat: { id: Number(verifiedChatId), type: "private" }
          },
          data: encodeInteractiveCallbackData({
            type: "commute_eta",
            commuteId,
            departureSec: 7 * 3600 + 45 * 60
          })
        }
      },
      {
        update_id: 703,
        callback_query: {
          id: "cb-eta-30",
          from: { id: 888888, is_bot: false, first_name: "Owner" },
          message: {
            message_id: 10,
            date: 1700000000,
            chat: { id: Number(verifiedChatId), type: "private" }
          },
          data: encodeInteractiveCallbackData({
            type: "commute_eta",
            commuteId,
            departureSec: 8 * 3600
          })
        }
      },
      {
        update_id: 704,
        callback_query: {
          id: "cb-eta-now",
          from: { id: 888888, is_bot: false, first_name: "Owner" },
          message: {
            message_id: 10,
            date: 1700000000,
            chat: { id: Number(verifiedChatId), type: "private" }
          },
          data: encodeInteractiveCallbackData({
            type: "commute_eta",
            commuteId,
            departureSec: null
          })
        }
      }
    ];

    const ownerServer = createMockTelegramServer([ownerUpdates]);
    const ownerApi = new TelegramBotClient({
      token: "test-token",
      fetchFn: ownerServer.fetchFn
    });
    const ownerRes = await runTelegramPollOnce({
      sql,
      api: ownerApi,
      workerName: "us020-owner-poller",
      pollTimeoutSec: 1,
      now: () => fixedNow,
      refreshEvaluator: async () => {
        refreshCount += 1;
      }
    });

    assert.equal(ownerRes.commandsHandledCount, 1);
    assert.equal(ownerRes.callbacksHandledCount, 3);

    // Strictly read-only: evaluator never triggered, no plans or outbox rows created
    assert.equal(refreshCount, 0);
    const plansCount = await db.query("SELECT id FROM public.commute_plans_today");
    assert.equal(plansCount.rows.length, 0);
    const outboxCount = await db.query("SELECT id FROM public.notification_outbox");
    assert.equal(outboxCount.rows.length, 0);

    const sent = ownerServer.calls.filter((c) => c.method === "sendMessage");
    assert.equal(sent.length, 1);
    assert.match(String(sent[0]!.body.text), /Salida: <code>07:30 COT<\/code>/);
    assert.match(String(sent[0]!.body.text), /GG536/);

    const edits = ownerServer.calls.filter((c) => c.method === "editMessageText");
    assert.equal(edits.length, 3);
    assert.match(String(edits[0]!.body.text), /Salida: <code>07:45 COT<\/code>/);
    assert.match(String(edits[1]!.body.text), /Salida: <code>08:00 COT<\/code>/);
    assert.match(String(edits[2]!.body.text), /Salida: <code>07:30 COT<\/code>/);

    const answers = ownerServer.calls.filter((c) => c.method === "answerCallbackQuery");
    assert.equal(answers.length, 3);
  });
});

describe("US-021 Multi-Tenant Telegram chat_id -> user_id Isolation", () => {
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

  it("strictly scopes /hoy, /rutas, /hora, /notif, /llegada, interactive callbacks, and 1-tap check-ins to chat_id owner and rejects cross-user IDs", async () => {
    const userA = DEFAULT_TEST_OWNER_ID;
    const userB = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const fixedNow = new Date("2026-07-14T11:30:00.000Z"); // Tue 06:30 COT

    await db.query(
      `INSERT INTO public.authorized_users (user_id, email, role, status, max_commutes)
       VALUES ($1::uuid, 'member-telegram@example.test', 'member', 'active', 5)
       ON CONFLICT (user_id) DO NOTHING`,
      [userB]
    );

    await db.exec(`
      INSERT INTO public.tracked_routes (route_id, short_name, rider_codes, system)
      VALUES ('R-MT', 'B11', ARRAY['B11'], 'troncal');
      INSERT INTO public.tracked_stops (stop_id, name, lat, lon)
      VALUES ('S-MT1', 'Portal Norte', 4.75, -74.04), ('S-MT2', 'Calle 72', 4.65, -74.06);
      INSERT INTO public.route_leg_profiles (
        route_id, origin_stop_id, dest_stop_id, day_group, hour_bucket,
        operates, sched_headway_min, sched_runtime_min, first_dep_sec, last_dep_sec
      ) VALUES
        ('R-MT', 'S-MT1', 'S-MT2', 'weekday', 6, true, 6, 20, 14400, 82800),
        ('R-MT', 'S-MT1', 'S-MT2', 'weekday', 7, true, 6, 20, 14400, 82800),
        ('R-MT', 'S-MT1', 'S-MT2', 'weekday', 8, true, 6, 20, 14400, 82800);
    `);

    // Distinct verified Telegram chats for User A and User B
    await db.query(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES
         ($1::uuid, 'telegram', '{"chat_id":"810001"}'::jsonb, true, true),
         ($2::uuid, 'telegram', '{"chat_id":"820002"}'::jsonb, true, true)`,
      [userA, userB]
    );

    const commARes = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
       VALUES ($1::uuid, 'UserA Alpha', 28800, 62, 5, 1.40, true) RETURNING id`,
      [userA]
    );
    const commBRes = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
       VALUES ($1::uuid, 'UserB Secret', 32400, 62, 5, 1.40, true) RETURNING id`,
      [userB]
    );
    const commAId = commARes.rows[0]!.id;
    const commBId = commBRes.rows[0]!.id;

    await db.query(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES
         ($1::uuid, $2::uuid, 1, 'walk', NULL, NULL, NULL, 5.0),
         ($1::uuid, $2::uuid, 2, 'transit', 'R-MT', 'S-MT1', 'S-MT2', 20.0),
         ($3::uuid, $4::uuid, 1, 'walk', NULL, NULL, NULL, 5.0),
         ($3::uuid, $4::uuid, 2, 'transit', 'R-MT', 'S-MT1', 'S-MT2', 20.0)`,
      [userA, commAId, userB, commBId]
    );

    const planBRes = await db.query<{ id: string }>(
      `INSERT INTO public.commute_plans_today (user_id, commute_id, service_date, computed_leave_at, mode, breakdown_json)
       VALUES ($1::uuid, $2::uuid, '2026-07-14', '2026-07-14T13:15:00.000Z'::timestamptz, 'theoretical_schedule', '{"serviceDay":{"dayGroup":"weekday"}}'::jsonb)
       RETURNING id`,
      [userB, commBId]
    );
    const planBId = planBRes.rows[0]!.id;

    const chatA = { id: 810001, type: "private" };
    const chatB = { id: 820002, type: "private" };

    // 1. User A runs commands + cross-tenant /hora, /notif, forged interactive callbacks, and forged 1-tap check-in callbacks targeting User B
    const userAAttackUpdates: TelegramUpdate[] = [
      {
        update_id: 5001,
        message: { message_id: 1, chat: chatA, date: 1700000001, text: "/rutas" }
      },
      {
        update_id: 5002,
        message: { message_id: 2, chat: chatA, date: 1700000002, text: "/hoy" }
      },
      {
        update_id: 5003,
        message: { message_id: 3, chat: chatA, date: 1700000003, text: "/notif" }
      },
      {
        update_id: 5004,
        message: { message_id: 4, chat: chatA, date: 1700000004, text: "/llegada" }
      },
      {
        update_id: 5005,
        message: { message_id: 5, chat: chatA, date: 1700000005, text: "/hora UserB Secret 07:00" }
      },
      {
        update_id: 5006,
        message: { message_id: 6, chat: chatA, date: 1700000006, text: "/notif UserB Secret 10" }
      },
      {
        update_id: 5007,
        callback_query: {
          id: "cb-cross-tgl",
          from: { id: 810001, is_bot: false, first_name: "UserA" },
          message: { message_id: 10, chat: chatA, date: 1700000007 },
          data: encodeInteractiveCallbackData({ type: "commute_toggle", commuteId: commBId })
        }
      },
      {
        update_id: 5008,
        callback_query: {
          id: "cb-cross-adj",
          from: { id: 810001, is_bot: false, first_name: "UserA" },
          message: { message_id: 10, chat: chatA, date: 1700000008 },
          data: encodeInteractiveCallbackData({
            type: "commute_adjust_arrival",
            commuteId: commBId,
            deltaMin: -15
          })
        }
      },
      {
        update_id: 5009,
        callback_query: {
          id: "cb-cross-plan",
          from: { id: 810001, is_bot: false, first_name: "UserA" },
          message: { message_id: 10, chat: chatA, date: 1700000009 },
          data: encodeInteractiveCallbackData({ type: "commute_plan", commuteId: commBId })
        }
      },
      {
        update_id: 5010,
        callback_query: {
          id: "cb-cross-nadj",
          from: { id: 810001, is_bot: false, first_name: "UserA" },
          message: { message_id: 10, chat: chatA, date: 1700000010 },
          data: encodeInteractiveCallbackData({
            type: "commute_adjust_alert_lead",
            commuteId: commBId,
            deltaMin: -5
          })
        }
      },
      {
        update_id: 5011,
        callback_query: {
          id: "cb-cross-eta",
          from: { id: 810001, is_bot: false, first_name: "UserA" },
          message: { message_id: 10, chat: chatA, date: 1700000011 },
          data: encodeInteractiveCallbackData({
            type: "commute_eta",
            commuteId: commBId,
            departureSec: null
          })
        }
      },
      {
        update_id: 5012,
        callback_query: {
          id: "cb-cross-checkin-dep",
          from: { id: 810001, is_bot: false, first_name: "UserA" },
          message: { message_id: 11, chat: chatA, date: 1700000012 },
          data: encodeCallbackData({ type: "departed", planId: planBId })
        }
      },
      {
        update_id: 5013,
        callback_query: {
          id: "cb-cross-checkin-board",
          from: { id: 810001, is_bot: false, first_name: "UserA" },
          message: { message_id: 11, chat: chatA, date: 1700000013 },
          data: encodeCallbackData({ type: "boarded", planId: planBId, seq: 2 })
        }
      },
      {
        update_id: 5014,
        callback_query: {
          id: "cb-cross-checkin-alight",
          from: { id: 810001, is_bot: false, first_name: "UserA" },
          message: { message_id: 11, chat: chatA, date: 1700000014 },
          data: encodeCallbackData({ type: "alighted", planId: planBId, seq: 2 })
        }
      }
    ];

    const serverA = createMockTelegramServer([userAAttackUpdates]);
    const apiA = new TelegramBotClient({ token: "test-token", fetchFn: serverA.fetchFn });

    const resA = await runTelegramPollOnce({
      sql,
      api: apiA,
      workerName: "us021-poller-a",
      pollTimeoutSec: 1,
      now: () => fixedNow
    });
    assert.equal(resA.commandsHandledCount, 6);
    assert.equal(resA.calibrationsRecordedCount, 0);

    // None of User A's replies may ever leak User B's commute name (except echoing User A's own invalid query)
    const readCmdReplies = serverA.calls
      .filter((c) => c.method === "sendMessage")
      .slice(0, 4);
    assert.equal(readCmdReplies.length, 4);
    for (const msg of readCmdReplies) {
      const text = String(msg.body.text);
      assert.match(text, /UserA Alpha/);
      assert.doesNotMatch(text, /UserB Secret/);
    }

    // Cross-tenant 1-tap check-in callbacks MUST be rejected with "Trip plan not found."
    const checkinAnswers = serverA.calls.filter(
      (c) =>
        c.method === "answerCallbackQuery" &&
        String(c.body.callback_query_id).startsWith("cb-cross-checkin-")
    );
    assert.equal(checkinAnswers.length, 3);
    for (const ans of checkinAnswers) {
      assert.equal(ans.body.text, "Trip plan not found.");
    }

    // Cross-tenant interactive commute callbacks MUST be rejected with "Viaje no encontrado."
    const interactiveAnswers = serverA.calls.filter(
      (c) =>
        c.method === "answerCallbackQuery" &&
        !String(c.body.callback_query_id).startsWith("cb-cross-checkin-")
    );
    assert.equal(interactiveAnswers.length, 5);
    for (const ans of interactiveAnswers) {
      assert.equal(ans.body.text, "Viaje no encontrado.");
    }

    // Verify User B's commute, check-ins, and observations are 100% untouched
    const commBAfter = await db.query<{
      enabled: boolean;
      target_arrival_sec: number;
      alert_lead_min: number;
    }>(
      `SELECT enabled, target_arrival_sec, alert_lead_min FROM public.commutes WHERE id = $1::uuid`,
      [commBId]
    );
    assert.equal(commBAfter.rows[0]!.enabled, true);
    assert.equal(commBAfter.rows[0]!.target_arrival_sec, 32400);
    assert.equal(commBAfter.rows[0]!.alert_lead_min, 30);

    const checkinsB = await db.query(
      `SELECT id FROM public.trip_checkins WHERE plan_id = $1::uuid`,
      [planBId]
    );
    assert.equal(checkinsB.rows.length, 0);

    const obsB = await db.query(
      `SELECT id FROM public.leg_observations WHERE user_id = $1::uuid`,
      [userB]
    );
    assert.equal(obsB.rows.length, 0);

    // 2. User B CAN inspect own commutes and record check-ins on own plan
    const userBUpdates: TelegramUpdate[] = [
      {
        update_id: 6001,
        message: { message_id: 20, chat: chatB, date: 1700000020, text: "/rutas" }
      },
      {
        update_id: 6002,
        callback_query: {
          id: "cb-userb-dep",
          from: { id: 820002, is_bot: false, first_name: "UserB" },
          message: { message_id: 21, chat: chatB, date: 1700000021 },
          data: encodeCallbackData({ type: "departed", planId: planBId })
        }
      }
    ];
    const serverB = createMockTelegramServer([userBUpdates]);
    const apiB = new TelegramBotClient({ token: "test-token", fetchFn: serverB.fetchFn });

    const resB = await runTelegramPollOnce({
      sql,
      api: apiB,
      workerName: "us021-poller-b",
      pollTimeoutSec: 1,
      now: () => fixedNow
    });
    assert.equal(resB.commandsHandledCount, 1);
    assert.equal(resB.callbacksHandledCount, 1);

    const rutasB = serverB.calls.find((c) => c.method === "sendMessage");
    assert.ok(rutasB);
    assert.match(String(rutasB.body.text), /UserB Secret/);
    assert.doesNotMatch(String(rutasB.body.text), /UserA Alpha/);

    const checkinsBAfter = await db.query<{ user_id: string; event_key: string }>(
      `SELECT user_id, event_key FROM public.trip_checkins WHERE plan_id = $1::uuid`,
      [planBId]
    );
    assert.equal(checkinsBAfter.rows.length, 1);
    assert.equal(checkinsBAfter.rows[0]!.user_id, userB);
    assert.equal(checkinsBAfter.rows[0]!.event_key, "departed");
  });
});

describe("US-022 Self-Service Telegram /vincular <CODE> Command", () => {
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

  it("parses /vincular cleanly and verifies Spanish replies contain zero emojis", () => {
    assert.deepEqual(parseTelegramCommand("/vincular ABC234"), { kind: "link", code: "ABC234" });
    assert.deepEqual(parseTelegramCommand("/vincular@TransMiBot  xyz987  "), {
      kind: "link",
      code: "xyz987"
    });
    assert.deepEqual(parseTelegramCommand("/vincular"), { kind: "link", code: "" });
    assert.ok(TELEGRAM_BOT_COMMANDS.some((cmd) => cmd.command === "vincular"));

    for (const reply of [
      UNAUTHORIZED_CHAT_REPLY,
      VINCULAR_USAGE_REPLY,
      VINCULAR_SUCCESS_REPLY,
      VINCULAR_INVALID_REPLY
    ]) {
      assert.equal(EMOJI_REGEX.test(reply), false, `Found emoji in reply: ${reply}`);
      assert.equal(reply.includes("\uFFFD"), false, `Found U+FFFD in reply: ${reply}`);
    }
  });

  it("handles valid, missing-arg, invalid, expired, reused, and cross-user /vincular attempts safely", async () => {
    const userA = DEFAULT_TEST_OWNER_ID;
    const userB = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const baseNow = new Date("2026-12-09T12:00:00.000Z");
    const validNow = new Date("2026-12-09T12:03:00.000Z");

    await db.query(
      `INSERT INTO public.authorized_users (user_id, email, role, status, max_commutes)
       VALUES ($1::uuid, 'beta-vincular@example.test', 'member', 'active', 5)
       ON CONFLICT (user_id) DO NOTHING`,
      [userB]
    );

    const tokenA = await createTelegramPairToken(sql, userA, 10, baseNow);
    const tokenB = await createTelegramPairToken(sql, userB, 10, baseNow);
    const expiredToken = await createTelegramPairToken(
      sql,
      userB,
      1,
      new Date("2026-12-09T11:50:00.000Z")
    );

    const chatA = { id: 910001, type: "private", username: "owner_bogota", first_name: "Owner" };
    const chatB = { id: 920002, type: "private", username: "member_bogota", first_name: "Ana" };

    const updates: TelegramUpdate[] = [
      // 1. Missing code -> usage reply
      {
        update_id: 9001,
        message: { message_id: 1, chat: chatA, date: 1700000001, text: "/vincular" }
      },
      // 2. Invalid code -> generic invalid reply
      {
        update_id: 9002,
        message: { message_id: 2, chat: chatA, date: 1700000002, text: "/vincular NOEXIS" }
      },
      // 3. Expired code -> generic invalid reply
      {
        update_id: 9003,
        message: {
          message_id: 3,
          chat: chatB,
          date: 1700000003,
          text: `/vincular ${expiredToken.code}`
        }
      },
      // 4. Valid code for unlinked chatA (lowercase accepted) -> links userA
      {
        update_id: 9004,
        message: {
          message_id: 4,
          chat: chatA,
          date: 1700000004,
          text: `/vincular ${tokenA.code.toLowerCase()}`
        }
      },
      // 5. Reusing tokenA -> generic invalid reply
      {
        update_id: 9005,
        message: {
          message_id: 5,
          chat: chatB,
          date: 1700000005,
          text: `/vincular ${tokenA.code}`
        }
      },
      // 6. Cross-user hijack: chatA (owned by userA) submitting userB's valid token -> rejected without leaking account info
      {
        update_id: 9006,
        message: {
          message_id: 6,
          chat: chatA,
          date: 1700000006,
          text: `/vincular ${tokenB.code}`
        }
      },
      // 7. Legitimate chatB submitting userB's token -> succeeds!
      {
        update_id: 9007,
        message: {
          message_id: 7,
          chat: chatB,
          date: 1700000007,
          text: `/vincular ${tokenB.code}`
        }
      }
    ];

    const server = createMockTelegramServer([updates]);
    const api = new TelegramBotClient({ token: "test-token", fetchFn: server.fetchFn });

    const res = await runTelegramPollOnce({
      sql,
      api,
      workerName: "us022-vincular-poller",
      pollTimeoutSec: 1,
      now: () => validNow
    });

    assert.equal(res.updatesProcessed, 7);
    assert.equal(res.pairingCompletedCount, 2);
    assert.equal(res.unauthorizedIgnoredCount, 0);

    const replies = server.calls.filter((c) => c.method === "sendMessage");
    assert.equal(replies.length, 7);
    assert.equal(replies[0]!.body.text, VINCULAR_USAGE_REPLY);
    assert.equal(replies[1]!.body.text, VINCULAR_INVALID_REPLY);
    assert.equal(replies[2]!.body.text, VINCULAR_INVALID_REPLY);
    assert.equal(replies[3]!.body.text, VINCULAR_SUCCESS_REPLY);
    assert.equal(replies[4]!.body.text, VINCULAR_INVALID_REPLY);
    assert.equal(replies[5]!.body.text, VINCULAR_INVALID_REPLY);
    assert.equal(replies[6]!.body.text, VINCULAR_SUCCESS_REPLY);

    // Verify both chats are bound strictly to their own user_ids
    const channelA = await findVerifiedTelegramChannelByChatId(sql, "910001");
    const channelB = await findVerifiedTelegramChannelByChatId(sql, "920002");
    assert.ok(channelA);
    assert.ok(channelB);
    assert.equal(channelA.user_id, userA);
    assert.equal(channelB.user_id, userB);

    // Verify both tokens are marked used_at IS NOT NULL
    const usedTokens = await db.query<{ token_hash: string; used_at: Date | null }>(
      `SELECT token_hash, used_at FROM public.telegram_pair_tokens WHERE token_hash IN ($1, $2)`,
      [tokenA.tokenHash, tokenB.tokenHash]
    );
    assert.equal(usedTokens.rows.length, 2);
    for (const row of usedTokens.rows) {
      assert.ok(row.used_at !== null);
    }
  });
});

describe("US-026 Forward-Anchored Commutes in Telegram /hoy, /rutas, and /hora", () => {
  let db: PGlite;
  let sql: DbSql;
  let forwardId: string;
  let backwardId: string;

  before(async () => {
    const setup = await createWorkerTestDb();
    db = setup.db;
    sql = setup.sql;

    await db.query(
      `INSERT INTO public.tracked_routes (route_id, short_name, rider_codes, system)
       VALUES ('R-FW26', 'B26', ARRAY['B26'], 'troncal')`
    );
    await db.query(
      `INSERT INTO public.tracked_stops (stop_id, code, name, lat, lon)
       VALUES
         ('S-FW1', '6001', 'Portal Norte', 4.754, -74.046),
         ('S-FW2', '6002', 'Calle 72', 4.658, -74.062)`
    );
    for (const hour of [7, 8, 9, 17, 18, 23]) {
      await db.query(
        `INSERT INTO public.route_leg_profiles (
           route_id, origin_stop_id, dest_stop_id, day_group, hour_bucket,
           sched_headway_min, sched_runtime_min, first_dep_sec, last_dep_sec, operates
         )
         VALUES ('R-FW26', 'S-FW1', 'S-FW2', 'weekday', $1, 6.00, 25.00, 14400, 86100, true)`,
        [hour]
      );
    }

    await db.query(
      `INSERT INTO public.notification_channels (user_id, type, destination_json, verified, active)
       VALUES ($1::uuid, 'telegram', '{"chat_id":"950026"}'::jsonb, true, true)`,
      [DEFAULT_TEST_OWNER_ID]
    );

    const bwRes = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (
         user_id, name, schedule_mode, target_arrival_sec, target_departure_sec,
         active_days_mask, safety_margin_min, z_skew, enabled
       )
       VALUES ($1::uuid, 'Oficina', 'backward', 32400, NULL, 62, 5, 1.40, true)
       RETURNING id`,
      [DEFAULT_TEST_OWNER_ID]
    );
    backwardId = bwRes.rows[0]!.id;

    // Forward commute departing at 23:40 COT (85200s) -> crosses midnight (+1d)
    const fwRes = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (
         user_id, name, schedule_mode, target_arrival_sec, target_departure_sec,
         active_days_mask, safety_margin_min, z_skew, enabled
       )
       VALUES ($1::uuid, 'Casa Noche', 'forward', 85200, 85200, 62, 5, 1.40, true)
       RETURNING id`,
      [DEFAULT_TEST_OWNER_ID]
    );
    forwardId = fwRes.rows[0]!.id;

    await db.query(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES
         ($1::uuid, $2::uuid, 1, 'walk', NULL, NULL, NULL, 5.0),
         ($1::uuid, $2::uuid, 2, 'transit', 'R-FW26', 'S-FW1', 'S-FW2', 25.0),
         ($1::uuid, $3::uuid, 1, 'walk', NULL, NULL, NULL, 5.0),
         ($1::uuid, $3::uuid, 2, 'transit', 'R-FW26', 'S-FW1', 'S-FW2', 25.0)`,
      [DEFAULT_TEST_OWNER_ID, backwardId, forwardId]
    );
  });

  after(async () => {
    await db.close();
  });

  it("displays forward plans in /hoy and /rutas and updates target_departure_sec vs target_arrival_sec via /hora", async () => {
    const now = new Date("2026-07-14T12:00:00.000Z"); // Tuesday weekday 07:00 COT
    const chat = { id: 950026, type: "private", username: "owner_fw", first_name: "Owner" };

    const updates = [
      {
        update_id: 9601,
        message: { message_id: 1, chat, date: 1700000101, text: "/hoy" }
      },
      {
        update_id: 9602,
        message: { message_id: 2, chat, date: 1700000102, text: "/rutas" }
      },
      {
        update_id: 9603,
        message: { message_id: 3, chat, date: 1700000103, text: "/hora Casa Noche 17:30" }
      },
      {
        update_id: 9604,
        message: { message_id: 4, chat, date: 1700000104, text: "/hora Oficina 09:30" }
      }
    ];

    const server = createMockTelegramServer([updates]);
    const api = new TelegramBotClient({ token: "test-token", fetchFn: server.fetchFn });

    const res = await runTelegramPollOnce({
      sql,
      api,
      workerName: "us026-telegram-poller",
      pollTimeoutSec: 1,
      now: () => now
    });
    assert.equal(res.updatesProcessed, 4);

    const replies = server.calls.filter((c) => c.method === "sendMessage");
    assert.equal(replies.length, 4);

    const emojiRegex = /\p{Extended_Pictographic}/u;
    for (const reply of replies) {
      const text = String(reply.body.text ?? "");
      assert.equal(emojiRegex.test(text), false, `Expected zero emojis in reply: ${text}`);
    }

    // 1. /hoy shows backward commute with "Hora de salida recomendada" and forward commute with "Salida programada" + "Llegada estimada" (+1d)
    const hoyText = String(replies[0]!.body.text);
    assert.match(hoyText, /Oficina/);
    assert.match(hoyText, /Hora de salida recomendada:/);
    assert.match(hoyText, /Casa Noche/);
    assert.match(hoyText, /Salida programada: <code>23:40<\/code>/);
    assert.match(hoyText, /Llegada estimada: <code>~\d{2}:\d{2}<\/code> \(\+1d\)/);

    // 2. /rutas shows "Llegada:" for backward and "Salida:" for forward
    const rutasText = String(replies[1]!.body.text);
    assert.match(rutasText, /Llegada: <code>09:00<\/code>/);
    assert.match(rutasText, /Salida: <code>23:40<\/code>/);

    // 3. /hora on forward commute updated target_departure_sec to 17:30 (63000s) without mutating target_arrival_sec
    const horaForwardText = String(replies[2]!.body.text);
    assert.match(horaForwardText, /Hora de salida actualizada/);
    assert.match(horaForwardText, /Salida programada: <code>23:40<\/code> -> <code>17:30<\/code>/);
    assert.match(horaForwardText, /Llegada estimada: <code>~18:/);

    const fwDb = await db.query<{ target_departure_sec: number | null; target_arrival_sec: number }>(
      `SELECT target_departure_sec, target_arrival_sec FROM public.commutes WHERE id = $1::uuid`,
      [forwardId]
    );
    assert.equal(fwDb.rows[0]?.target_departure_sec, 17 * 3600 + 30 * 60);
    assert.equal(fwDb.rows[0]?.target_arrival_sec, 85200);

    // 4. /hora on backward commute updated target_arrival_sec to 09:30 (34200s) and kept target_departure_sec NULL
    const horaBackwardText = String(replies[3]!.body.text);
    assert.match(horaBackwardText, /Hora de llegada actualizada/);
    assert.match(horaBackwardText, /Llegada objetivo: <code>09:00<\/code> -> <code>09:30<\/code>/);

    const bwDb = await db.query<{ target_departure_sec: number | null; target_arrival_sec: number }>(
      `SELECT target_departure_sec, target_arrival_sec FROM public.commutes WHERE id = $1::uuid`,
      [backwardId]
    );
    assert.equal(bwDb.rows[0]?.target_arrival_sec, 9 * 3600 + 30 * 60);
    assert.equal(bwDb.rows[0]?.target_departure_sec, null);
  });
});
