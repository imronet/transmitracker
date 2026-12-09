import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createLogger, REDACTED_VALUE } from "./logger.js";
import {
  DEFAULT_EVALUATOR_INTERVAL_MS,
  DEFAULT_GTFS_DATA_DIR,
  DEFAULT_GTFS_SYNC_HOUR_BOGOTA,
  DEFAULT_GTFS_SYNC_MINUTE_BOGOTA,
  DEFAULT_GTFSRT_FETCH_TIMEOUT_MS,
  DEFAULT_GTFSRT_POLL_INTERVAL_MS,
  DEFAULT_OUTBOX_POLL_INTERVAL_MS,
  DEFAULT_TELEGRAM_POLL_TIMEOUT_SEC,
  createWorkerRuntime,
  parseWorkerConfig,
  shouldRunDailyGtfsSync
} from "./runtime.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Worker Runtime, Logger, and Daily GTFS Scheduler (US-007)", () => {
  it("parses worker environment configuration with Zod defaults and strict boolean handling", () => {
    const defaults = parseWorkerConfig({
      DATABASE_URL_SESSION: "postgresql://user:pass@localhost:5432/postgres"
    });
    assert.equal(defaults.databaseUrlSession, "postgresql://user:pass@localhost:5432/postgres");
    assert.equal(defaults.evaluatorIntervalMs, DEFAULT_EVALUATOR_INTERVAL_MS);
    assert.equal(defaults.outboxPollIntervalMs, DEFAULT_OUTBOX_POLL_INTERVAL_MS);
    assert.equal(defaults.enableGtfsDailySync, true);
    assert.equal(defaults.gtfsSyncHourBogota, DEFAULT_GTFS_SYNC_HOUR_BOGOTA);
    assert.equal(defaults.gtfsSyncMinuteBogota, DEFAULT_GTFS_SYNC_MINUTE_BOGOTA);
    assert.equal(defaults.gtfsDataDir, DEFAULT_GTFS_DATA_DIR);
    assert.equal(defaults.telegramBotToken, undefined);
    assert.equal(defaults.telegramPollTimeoutSec, DEFAULT_TELEGRAM_POLL_TIMEOUT_SEC);
    assert.equal(defaults.enableGtfsRtMonitor, true);
    assert.equal(defaults.gtfsRtPollIntervalMs, DEFAULT_GTFSRT_POLL_INTERVAL_MS);
    assert.equal(defaults.gtfsRtFetchTimeoutMs, DEFAULT_GTFSRT_FETCH_TIMEOUT_MS);

    const custom = parseWorkerConfig({
      DATABASE_URL_SESSION: "postgresql://user:pass@localhost:5432/postgres",
      EVALUATOR_INTERVAL_MS: "30000",
      OUTBOX_POLL_INTERVAL_MS: "5000",
      ENABLE_GTFS_DAILY_SYNC: "false",
      GTFS_SYNC_HOUR_BOGOTA: "4",
      GTFS_SYNC_MINUTE_BOGOTA: "15",
      GTFS_DATA_DIR: "/var/tmp/gtfs",
      TELEGRAM_BOT_TOKEN: "  12345:sample-token  ",
      TELEGRAM_POLL_TIMEOUT_SEC: "25",
      ENABLE_GTFSRT_MONITOR: "false",
      GTFSRT_POLL_INTERVAL_MS: "45000",
      GTFSRT_FETCH_TIMEOUT_MS: "8000"
    });
    assert.equal(custom.evaluatorIntervalMs, 30_000);
    assert.equal(custom.outboxPollIntervalMs, 5_000);
    assert.equal(custom.enableGtfsDailySync, false);
    assert.equal(custom.gtfsSyncHourBogota, 4);
    assert.equal(custom.gtfsSyncMinuteBogota, 15);
    assert.equal(custom.gtfsDataDir, "/var/tmp/gtfs");
    assert.equal(custom.telegramBotToken, "12345:sample-token");
    assert.equal(custom.telegramPollTimeoutSec, 25);
    assert.equal(custom.enableGtfsRtMonitor, false);
    assert.equal(custom.gtfsRtPollIntervalMs, 45_000);
    assert.equal(custom.gtfsRtFetchTimeoutMs, 8_000);

    const blankToken = parseWorkerConfig({
      DATABASE_URL_SESSION: "postgresql://user:pass@localhost:5432/postgres",
      TELEGRAM_BOT_TOKEN: "   "
    });
    assert.equal(blankToken.telegramBotToken, undefined);

    const cacheDirFallback = parseWorkerConfig({
      DATABASE_URL_SESSION: "postgresql://user:pass@localhost:5432/postgres",
      GTFS_CACHE_DIR: "/var/cache/transmitracker-gtfs"
    });
    assert.equal(cacheDirFallback.gtfsDataDir, "/var/cache/transmitracker-gtfs");

    assert.throws(
      () => parseWorkerConfig({}),
      /DATABASE_URL_SESSION/
    );
  });

  it("emits single-line JSON logs and recursively redacts sensitive keys", () => {
    const lines: string[] = [];
    const fixedNow = new Date("2026-07-14T12:00:00.000Z");
    const logger = createLogger({
      write: (line) => lines.push(line),
      now: () => fixedNow
    });

    logger.info("runtime", "Configured connection", {
      database_url: "postgres://owner:supersecret@db.example:5432/postgres",
      botToken: "123456:ABCDEF",
      nested: {
        password: "my-password",
        client_secret: "shhh",
        headers: {
          Authorization: "Bearer xyz"
        },
        safeField: "visible"
      },
      items: [{ access_token: "tok-1", label: "ok" }]
    });

    assert.equal(lines.length, 1);
    const rawLine = lines[0]!;
    assert.equal(rawLine.includes("\n"), false);
    assert.equal(rawLine.includes("supersecret"), false);
    assert.equal(rawLine.includes("123456:ABCDEF"), false);
    assert.equal(rawLine.includes("my-password"), false);
    assert.equal(rawLine.includes("shhh"), false);
    assert.equal(rawLine.includes("Bearer xyz"), false);
    assert.equal(rawLine.includes("tok-1"), false);

    const parsed = JSON.parse(rawLine) as {
      timestamp: string;
      level: string;
      component: string;
      message: string;
      meta: Record<string, unknown>;
    };
    assert.equal(parsed.timestamp, "2026-07-14T12:00:00.000Z");
    assert.equal(parsed.level, "info");
    assert.equal(parsed.component, "runtime");
    assert.equal(parsed.meta.database_url, REDACTED_VALUE);
    assert.equal(parsed.meta.botToken, REDACTED_VALUE);
    const nested = parsed.meta.nested as Record<string, unknown>;
    assert.equal(nested.password, REDACTED_VALUE);
    assert.equal(nested.client_secret, REDACTED_VALUE);
    assert.equal(nested.safeField, "visible");
    const headers = nested.headers as Record<string, unknown>;
    assert.equal(headers.Authorization, REDACTED_VALUE);
  });

  it("enforces non-overlapping timer loops even when a tick exceeds the loop interval", async () => {
    const logs: string[] = [];
    const logger = createLogger({ write: (line) => logs.push(line) });

    let evalInFlight = 0;
    let evalMaxConcurrent = 0;
    let evalCalls = 0;
    let outboxCalls = 0;
    let poolClosed = false;

    const runtime = createWorkerRuntime({
      config: {
        databaseUrlSession: "postgresql://unused",
        evaluatorIntervalMs: 15,
        outboxPollIntervalMs: 15,
        enableGtfsDailySync: false,
        gtfsSyncHourBogota: 3,
        gtfsSyncMinuteBogota: 30,
        gtfsDataDir: "/tmp/gtfs-test"
      },
      logger,
      closeDb: async () => {
        poolClosed = true;
      },
      evaluatorTickFn: async () => {
        evalInFlight += 1;
        evalMaxConcurrent = Math.max(evalMaxConcurrent, evalInFlight);
        evalCalls += 1;
        await delay(45);
        evalInFlight -= 1;
      },
      outboxTickFn: async () => {
        outboxCalls += 1;
        await delay(10);
      }
    });

    runtime.start();
    assert.equal(runtime.isRunning(), true);
    await delay(140);

    const stopResult = await runtime.stop("SIGTERM");
    assert.equal(stopResult.timedOut, false);
    assert.equal(runtime.isRunning(), false);
    assert.equal(poolClosed, true);
    assert.equal(evalInFlight, 0);
    assert.equal(evalMaxConcurrent, 1);
    assert.ok(evalCalls >= 2, `Expected >= 2 evaluator ticks, got ${String(evalCalls)}`);
    assert.ok(outboxCalls >= 2, `Expected >= 2 outbox ticks, got ${String(outboxCalls)}`);

    // Verify no further ticks execute after stop()
    const evalCallsAfterStop = evalCalls;
    await delay(60);
    assert.equal(evalCalls, evalCallsAfterStop);
  });

  it("enforces daily 03:30 America/Bogota GTFS sync once-per-day guard", async () => {
    // Pure guard assertions:
    // 2026-07-14 03:29 Bogota = 2026-07-14T08:29:00Z -> before 03:30 -> false
    assert.deepEqual(
      shouldRunDailyGtfsSync(new Date("2026-07-14T08:29:00.000Z"), 3, 30, null),
      { shouldRun: false, serviceDate: "2026-07-14" }
    );
    // 2026-07-14 03:30 Bogota = 2026-07-14T08:30:00Z -> at 03:30 -> true
    assert.deepEqual(
      shouldRunDailyGtfsSync(new Date("2026-07-14T08:30:00.000Z"), 3, 30, null),
      { shouldRun: true, serviceDate: "2026-07-14" }
    );
    // Same Bogota day after sync -> false
    assert.deepEqual(
      shouldRunDailyGtfsSync(new Date("2026-07-14T15:00:00.000Z"), 3, 30, "2026-07-14"),
      { shouldRun: false, serviceDate: "2026-07-14" }
    );
    // Next Bogota day at 03:31 -> true
    assert.deepEqual(
      shouldRunDailyGtfsSync(new Date("2026-07-15T08:31:00.000Z"), 3, 30, "2026-07-14"),
      { shouldRun: true, serviceDate: "2026-07-15" }
    );

    // Runtime integration with controllable clock
    let currentClock = new Date("2026-07-14T08:20:00.000Z"); // 03:20 Bogota
    const syncedDates: string[] = [];

    const runtime = createWorkerRuntime({
      config: {
        databaseUrlSession: "postgresql://unused",
        evaluatorIntervalMs: 5000,
        outboxPollIntervalMs: 5000,
        enableGtfsDailySync: true,
        gtfsSyncHourBogota: 3,
        gtfsSyncMinuteBogota: 30,
        gtfsDataDir: "/tmp/gtfs-test"
      },
      logger: createLogger({ write: () => undefined }),
      now: () => currentClock,
      gtfsSyncCheckIntervalMs: 15,
      closeDb: async () => undefined,
      evaluatorTickFn: async () => undefined,
      outboxTickFn: async () => undefined,
      gtfsSyncFn: async (_zipPath, now) => {
        syncedDates.push(now.toISOString());
      }
    });

    runtime.start();
    await delay(40);
    assert.equal(syncedDates.length, 0);

    // Advance to 03:35 Bogota on 2026-07-14 -> runs exactly once
    currentClock = new Date("2026-07-14T08:35:00.000Z");
    await delay(60);
    assert.equal(syncedDates.length, 1);
    assert.equal(runtime.getLastGtfsSyncedServiceDate(), "2026-07-14");

    // Advance later same day -> still once
    currentClock = new Date("2026-07-14T18:00:00.000Z");
    await delay(45);
    assert.equal(syncedDates.length, 1);

    // Advance to next day 03:35 Bogota -> runs a second time
    currentClock = new Date("2026-07-15T08:35:00.000Z");
    await delay(60);
    assert.equal(syncedDates.length, 2);
    assert.equal(runtime.getLastGtfsSyncedServiceDate(), "2026-07-15");

    await runtime.stop("test-complete");
  });

  it("handles graceful shutdown waiting for active ticks and enforcing bounded shutdown timeout", async () => {
    // Case 1: Active tick completes before timeout -> timedOut = false
    let tickCompleted = false;
    let dbClosed = false;
    const runtime1 = createWorkerRuntime({
      config: {
        databaseUrlSession: "postgresql://unused",
        evaluatorIntervalMs: 5000,
        outboxPollIntervalMs: 5000,
        enableGtfsDailySync: false,
        gtfsSyncHourBogota: 3,
        gtfsSyncMinuteBogota: 30,
        gtfsDataDir: "/tmp/gtfs-test"
      },
      logger: createLogger({ write: () => undefined }),
      shutdownTimeoutMs: 500,
      closeDb: async () => {
        dbClosed = true;
      },
      evaluatorTickFn: async () => {
        await delay(60);
        tickCompleted = true;
      },
      outboxTickFn: async () => undefined
    });

    runtime1.start();
    await delay(10);
    const res1 = await runtime1.stop("SIGINT");
    assert.equal(res1.timedOut, false);
    assert.equal(tickCompleted, true);
    assert.equal(dbClosed, true);

    // Case 2: Hung tick exceeds shutdownTimeoutMs -> timedOut = true and pool still closes
    let dbClosedOnTimeout = false;
    let releaseHungTick: (() => void) | undefined;
    const runtime2 = createWorkerRuntime({
      config: {
        databaseUrlSession: "postgresql://unused",
        evaluatorIntervalMs: 5000,
        outboxPollIntervalMs: 5000,
        enableGtfsDailySync: false,
        gtfsSyncHourBogota: 3,
        gtfsSyncMinuteBogota: 30,
        gtfsDataDir: "/tmp/gtfs-test"
      },
      logger: createLogger({ write: () => undefined }),
      shutdownTimeoutMs: 60,
      closeDb: async () => {
        dbClosedOnTimeout = true;
      },
      evaluatorTickFn: () =>
        new Promise<void>((resolve) => {
          releaseHungTick = resolve;
        }),
      outboxTickFn: async () => undefined
    });

    runtime2.start();
    await delay(10);
    const res2 = await runtime2.stop("SIGTERM");
    assert.equal(res2.timedOut, true);
    assert.equal(dbClosedOnTimeout, true);
    releaseHungTick?.();
  });

  it("wires Telegram poller when TELEGRAM_BOT_TOKEN is configured and skips it when omitted", async () => {
    const logsNoToken: string[] = [];
    const runtimeWithoutToken = createWorkerRuntime({
      config: {
        databaseUrlSession: "postgresql://unused",
        evaluatorIntervalMs: 5000,
        outboxPollIntervalMs: 5000,
        enableGtfsDailySync: false,
        gtfsSyncHourBogota: 3,
        gtfsSyncMinuteBogota: 30,
        gtfsDataDir: "/tmp/gtfs-test"
      },
      logger: createLogger({ write: (line) => logsNoToken.push(line) }),
      closeDb: async () => undefined,
      evaluatorTickFn: async () => undefined,
      outboxTickFn: async () => undefined
    });
    assert.equal(runtimeWithoutToken.isTelegramEnabled(), false);
    runtimeWithoutToken.start();
    await runtimeWithoutToken.stop("test");
    assert.ok(
      logsNoToken.some((l) => l.includes("LoggingFallbackAdapter") && l.includes("skipping Telegram poller"))
    );

    let pollerStarted = false;
    let pollerStopped = false;
    const runtimeWithToken = createWorkerRuntime({
      config: {
        databaseUrlSession: "postgresql://unused",
        evaluatorIntervalMs: 5000,
        outboxPollIntervalMs: 5000,
        enableGtfsDailySync: false,
        gtfsSyncHourBogota: 3,
        gtfsSyncMinuteBogota: 30,
        gtfsDataDir: "/tmp/gtfs-test",
        telegramBotToken: "12345:SECRET_RUNTIME_TOKEN",
        telegramPollTimeoutSec: 20
      },
      logger: createLogger({ write: () => undefined }),
      closeDb: async () => undefined,
      evaluatorTickFn: async () => undefined,
      outboxTickFn: async () => undefined,
      adapters: {},
      telegramPoller: {
        start: () => {
          pollerStarted = true;
        },
        stop: async () => {
          pollerStopped = true;
        },
        isRunning: () => pollerStarted && !pollerStopped
      }
    });
    assert.equal(runtimeWithToken.isTelegramEnabled(), true);
    runtimeWithToken.start();
    assert.equal(pollerStarted, true);
    await runtimeWithToken.stop("SIGTERM");
    assert.equal(pollerStopped, true);
  });

  it("US-012: runs on-demand profile backfill before each evaluation tick and isolates backfill errors", async () => {
    const events: string[] = [];
    let backfillCalls = 0;

    const runtime = createWorkerRuntime({
      config: {
        databaseUrlSession: "postgresql://unused",
        evaluatorIntervalMs: 25,
        outboxPollIntervalMs: 5000,
        enableGtfsDailySync: false,
        gtfsSyncHourBogota: 3,
        gtfsSyncMinuteBogota: 30,
        gtfsDataDir: "/tmp/gtfs-backfill-runtime"
      },
      logger: createLogger({ write: () => undefined }),
      closeDb: async () => undefined,
      outboxTickFn: async () => undefined,
      profileBackfillFn: async (zipPath) => {
        backfillCalls += 1;
        events.push(`backfill:${backfillCalls}:${zipPath.endsWith("GTFS.zip") ? "zip" : "other"}`);
        if (backfillCalls === 1) {
          throw new Error("Simulated transient backfill failure");
        }
      },
      evaluatorTickFn: async () => {
        events.push(`eval:${backfillCalls}`);
      }
    });

    runtime.start();
    await delay(90);
    await runtime.stop("test-complete");

    assert.ok(backfillCalls >= 2, `Expected >= 2 backfill checks, got ${String(backfillCalls)}`);
    assert.equal(events[0], "backfill:1:zip");
    assert.equal(events[1], "eval:1");
    assert.equal(events[2], "backfill:2:zip");
    assert.equal(events[3], "eval:2");
  });

  it("US-017: runs non-overlapping GTFS-RT live monitor loop and stops cleanly on shutdown", async () => {
    let monitorCalls = 0;
    let monitorInFlight = 0;
    let monitorMaxConcurrent = 0;
    let resolveSecondTick: (() => void) | null = null;
    const secondTickReached = new Promise<void>((resolve) => {
      resolveSecondTick = resolve;
    });

    const runtime = createWorkerRuntime({
      config: {
        databaseUrlSession: "postgresql://unused",
        evaluatorIntervalMs: 5000,
        outboxPollIntervalMs: 5000,
        enableGtfsDailySync: false,
        gtfsSyncHourBogota: 3,
        gtfsSyncMinuteBogota: 30,
        gtfsDataDir: "/tmp/gtfs-rt-runtime",
        enableGtfsRtMonitor: true,
        gtfsRtPollIntervalMs: 15
      },
      logger: createLogger({ write: () => undefined }),
      closeDb: async () => undefined,
      evaluatorTickFn: async () => undefined,
      outboxTickFn: async () => undefined,
      gtfsRtMonitorTickFn: async () => {
        monitorInFlight += 1;
        monitorMaxConcurrent = Math.max(monitorMaxConcurrent, monitorInFlight);
        monitorCalls += 1;
        await delay(25);
        monitorInFlight -= 1;
        if (monitorCalls >= 2) {
          resolveSecondTick?.();
        }
      }
    });

    runtime.start();
    await Promise.race([secondTickReached, delay(2000)]);
    const stopRes = await runtime.stop("SIGTERM");

    assert.equal(stopRes.timedOut, false);
    assert.equal(monitorInFlight, 0);
    assert.equal(monitorMaxConcurrent, 1);
    assert.ok(monitorCalls >= 2, `Expected >= 2 GTFS-RT monitor ticks, got ${String(monitorCalls)}`);
  });
});
