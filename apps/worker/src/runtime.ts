import path from "node:path";
import { toBogotaDateParts } from "@transmitracker/core";
import { createDbClient, type DbSql } from "@transmitracker/db";
import { z } from "zod";
import { runEvaluatorTick, type EvaluatorTickSummary } from "./evaluator.js";
import {
  DEFAULT_GTFS_CACHE_DIR,
  SnapshotAttemptedLegTracker,
  backfillMissingLegProfiles,
  createAsyncMutex,
  runGtfsSync,
  type AsyncMutex,
  type BackfillLegProfilesSummary,
  type GtfsSyncSummary
} from "./gtfs/sync.js";
import {
  DEFAULT_GTFSRT_FETCH_TIMEOUT_MS,
  DEFAULT_GTFSRT_POLL_INTERVAL_MS,
  runGtfsRtMonitorTick,
  type GtfsRtMonitorTickSummary
} from "./gtfs-rt/monitor.js";
import { createLogger, type WorkerLogger } from "./logger.js";
import {
  createDefaultAdapterRegistry,
  runOutboxTick,
  type ChannelAdapter,
  type ChannelAdapterRegistry,
  type OutboxTickSummary
} from "./outbox-dispatcher.js";
import { TelegramChannelAdapter } from "./telegram/adapter.js";
import {
  DEFAULT_TELEGRAM_POLL_TIMEOUT_SEC,
  TelegramBotClient
} from "./telegram/api.js";
import {
  createTelegramPollerLoop,
  type TelegramPollerLoop
} from "./telegram/poller.js";

export const DEFAULT_EVALUATOR_INTERVAL_MS = 60_000;
export const DEFAULT_OUTBOX_POLL_INTERVAL_MS = 15_000;
export const DEFAULT_GTFS_SYNC_CHECK_INTERVAL_MS = 60_000;
export const DEFAULT_GTFS_SYNC_HOUR_BOGOTA = 3;
export const DEFAULT_GTFS_SYNC_MINUTE_BOGOTA = 30;
export const DEFAULT_GTFS_DATA_DIR = DEFAULT_GTFS_CACHE_DIR;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
export {
  DEFAULT_GTFSRT_FETCH_TIMEOUT_MS,
  DEFAULT_GTFSRT_POLL_INTERVAL_MS,
  DEFAULT_TELEGRAM_POLL_TIMEOUT_SEC
};

function parseOptionalTrimmedString(value: unknown): unknown {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseEnvBoolean(value: unknown): unknown {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1" || normalized === "yes") {
      return true;
    }
    if (normalized === "false" || normalized === "0" || normalized === "no") {
      return false;
    }
  }
  return value;
}

export const WorkerEnvConfigSchema = z.object({
  DATABASE_URL_SESSION: z
    .string()
    .trim()
    .min(1, "DATABASE_URL_SESSION is required"),
  EVALUATOR_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(10)
    .default(DEFAULT_EVALUATOR_INTERVAL_MS),
  OUTBOX_POLL_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(10)
    .default(DEFAULT_OUTBOX_POLL_INTERVAL_MS),
  ENABLE_GTFS_DAILY_SYNC: z
    .preprocess(parseEnvBoolean, z.boolean())
    .default(true),
  GTFS_SYNC_HOUR_BOGOTA: z.coerce
    .number()
    .int()
    .min(0)
    .max(23)
    .default(DEFAULT_GTFS_SYNC_HOUR_BOGOTA),
  GTFS_SYNC_MINUTE_BOGOTA: z.coerce
    .number()
    .int()
    .min(0)
    .max(59)
    .default(DEFAULT_GTFS_SYNC_MINUTE_BOGOTA),
  GTFS_DATA_DIR: z.string().trim().min(1).default(DEFAULT_GTFS_DATA_DIR),
  TELEGRAM_BOT_TOKEN: z.preprocess(
    parseOptionalTrimmedString,
    z.string().min(1).optional()
  ),
  TELEGRAM_POLL_TIMEOUT_SEC: z.coerce
    .number()
    .int()
    .min(1)
    .max(60)
    .default(DEFAULT_TELEGRAM_POLL_TIMEOUT_SEC),
  ENABLE_GTFSRT_MONITOR: z
    .preprocess(parseEnvBoolean, z.boolean())
    .default(true),
  GTFSRT_POLL_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(10)
    .default(DEFAULT_GTFSRT_POLL_INTERVAL_MS),
  GTFSRT_FETCH_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(100)
    .default(DEFAULT_GTFSRT_FETCH_TIMEOUT_MS)
});

export interface WorkerRuntimeConfig {
  databaseUrlSession: string;
  evaluatorIntervalMs: number;
  outboxPollIntervalMs: number;
  enableGtfsDailySync: boolean;
  gtfsSyncHourBogota: number;
  gtfsSyncMinuteBogota: number;
  gtfsDataDir: string;
  telegramBotToken?: string | undefined;
  telegramPollTimeoutSec?: number | undefined;
  enableGtfsRtMonitor?: boolean | undefined;
  gtfsRtPollIntervalMs?: number | undefined;
  gtfsRtFetchTimeoutMs?: number | undefined;
}

/**
 * Parses and validates worker runtime environment variables using Zod.
 */
export function parseWorkerConfig(
  env: Readonly<Record<string, string | undefined>> = process.env
): WorkerRuntimeConfig {
  const resolvedGtfsDir =
    parseOptionalTrimmedString(env.GTFS_DATA_DIR) ??
    parseOptionalTrimmedString(env.GTFS_CACHE_DIR);

  const parsed = WorkerEnvConfigSchema.parse({
    DATABASE_URL_SESSION: env.DATABASE_URL_SESSION,
    EVALUATOR_INTERVAL_MS: env.EVALUATOR_INTERVAL_MS,
    OUTBOX_POLL_INTERVAL_MS: env.OUTBOX_POLL_INTERVAL_MS,
    ENABLE_GTFS_DAILY_SYNC: env.ENABLE_GTFS_DAILY_SYNC,
    GTFS_SYNC_HOUR_BOGOTA: env.GTFS_SYNC_HOUR_BOGOTA,
    GTFS_SYNC_MINUTE_BOGOTA: env.GTFS_SYNC_MINUTE_BOGOTA,
    GTFS_DATA_DIR: resolvedGtfsDir,
    TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN,
    TELEGRAM_POLL_TIMEOUT_SEC: env.TELEGRAM_POLL_TIMEOUT_SEC,
    ENABLE_GTFSRT_MONITOR: env.ENABLE_GTFSRT_MONITOR,
    GTFSRT_POLL_INTERVAL_MS: env.GTFSRT_POLL_INTERVAL_MS,
    GTFSRT_FETCH_TIMEOUT_MS: env.GTFSRT_FETCH_TIMEOUT_MS
  });

  return {
    databaseUrlSession: parsed.DATABASE_URL_SESSION,
    evaluatorIntervalMs: parsed.EVALUATOR_INTERVAL_MS,
    outboxPollIntervalMs: parsed.OUTBOX_POLL_INTERVAL_MS,
    enableGtfsDailySync: parsed.ENABLE_GTFS_DAILY_SYNC,
    gtfsSyncHourBogota: parsed.GTFS_SYNC_HOUR_BOGOTA,
    gtfsSyncMinuteBogota: parsed.GTFS_SYNC_MINUTE_BOGOTA,
    gtfsDataDir: parsed.GTFS_DATA_DIR,
    telegramBotToken: parsed.TELEGRAM_BOT_TOKEN,
    telegramPollTimeoutSec: parsed.TELEGRAM_POLL_TIMEOUT_SEC,
    enableGtfsRtMonitor: parsed.ENABLE_GTFSRT_MONITOR,
    gtfsRtPollIntervalMs: parsed.GTFSRT_POLL_INTERVAL_MS,
    gtfsRtFetchTimeoutMs: parsed.GTFSRT_FETCH_TIMEOUT_MS
  };
}

/**
 * Determines whether the daily America/Bogota GTFS sync should run for `now`
 * given the configured Bogota hour/minute and the last synced Bogota service date.
 */
export function shouldRunDailyGtfsSync(
  now: Date,
  syncHourBogota: number,
  syncMinuteBogota: number,
  lastSyncedServiceDate: string | null
): { shouldRun: boolean; serviceDate: string } {
  const bogota = toBogotaDateParts(now);
  if (lastSyncedServiceDate === bogota.isoDate) {
    return { shouldRun: false, serviceDate: bogota.isoDate };
  }

  const targetSec = syncHourBogota * 3600 + syncMinuteBogota * 60;
  return {
    shouldRun: bogota.secondsOfDay >= targetSec,
    serviceDate: bogota.isoDate
  };
}

interface NonOverlappingLoop {
  start(): void;
  stop(): Promise<void>;
}

function createNonOverlappingLoop(options: {
  name: string;
  intervalMs: number;
  runTick: () => Promise<void>;
  logger: WorkerLogger;
}): NonOverlappingLoop {
  let stopped = false;
  let started = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let activeTick: Promise<void> | null = null;

  const scheduleNext = (): void => {
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      execute();
    }, options.intervalMs);
  };

  const execute = (): void => {
    if (stopped || activeTick !== null) {
      return;
    }

    activeTick = (async () => {
      try {
        await options.runTick();
      } catch (err: unknown) {
        options.logger.error(options.name, "Tick execution failed", {
          error: err instanceof Error ? err.message : String(err)
        });
      } finally {
        activeTick = null;
        scheduleNext();
      }
    })();
  };

  return {
    start(): void {
      if (started || stopped) {
        return;
      }
      started = true;
      execute();
    },
    async stop(): Promise<void> {
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (activeTick !== null) {
        await activeTick;
      }
    }
  };
}

export interface WorkerRuntimeDependencies {
  config: WorkerRuntimeConfig;
  sql?: DbSql | undefined;
  closeDb?: (() => Promise<void>) | undefined;
  logger?: WorkerLogger | undefined;
  adapters?: ChannelAdapterRegistry | undefined;
  now?: (() => Date) | undefined;
  shutdownTimeoutMs?: number | undefined;
  gtfsSyncCheckIntervalMs?: number | undefined;
  evaluatorTickFn?: ((now: Date) => Promise<EvaluatorTickSummary | void>) | undefined;
  outboxTickFn?: ((now: Date) => Promise<OutboxTickSummary | void>) | undefined;
  gtfsSyncFn?: ((zipPath: string, now: Date) => Promise<GtfsSyncSummary | void>) | undefined;
  profileBackfillFn?:
    | ((zipPath: string, now: Date) => Promise<BackfillLegProfilesSummary | void>)
    | undefined;
  gtfsMutex?: AsyncMutex | undefined;
  attemptedLegTracker?: SnapshotAttemptedLegTracker | undefined;
  telegramFetch?: typeof fetch | undefined;
  telegramPoller?: TelegramPollerLoop | undefined;
  gtfsRtMonitorTickFn?: ((now: Date) => Promise<GtfsRtMonitorTickSummary | void>) | undefined;
  gtfsRtFetch?: typeof fetch | undefined;
}

export interface WorkerRuntime {
  start(): void;
  stop(reason?: string): Promise<{ timedOut: boolean }>;
  isRunning(): boolean;
  getLastGtfsSyncedServiceDate(): string | null;
  isTelegramEnabled(): boolean;
}

/**
 * Creates the 24/7 worker runtime coordinator with:
 * - Non-overlapping evaluator loop (default 60s)
 * - Non-overlapping outbox dispatcher loop (default 15s)
 * - Daily America/Bogota GTFS sync loop (default 03:30, once per Bogota serviceDate)
 * - Bounded graceful shutdown closing the Postgres pool cleanly
 */
export function createWorkerRuntime(deps: WorkerRuntimeDependencies): WorkerRuntime {
  const logger = deps.logger ?? createLogger();
  const nowFn = deps.now ?? (() => new Date());
  const shutdownTimeoutMs = Math.max(
    50,
    Math.trunc(deps.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS)
  );
  const gtfsCheckIntervalMs = Math.max(
    10,
    Math.trunc(deps.gtfsSyncCheckIntervalMs ?? DEFAULT_GTFS_SYNC_CHECK_INTERVAL_MS)
  );

  let ownedSql: DbSql | null = null;
  const getSql = (): DbSql => {
    if (deps.sql) {
      return deps.sql;
    }
    if (!ownedSql) {
      ownedSql = createDbClient({
        connectionString: deps.config.databaseUrlSession,
        profile: "session"
      });
    }
    return ownedSql;
  };

  const telegramToken = deps.config.telegramBotToken?.trim() || undefined;
  const telegramPollTimeoutSec =
    deps.config.telegramPollTimeoutSec ?? DEFAULT_TELEGRAM_POLL_TIMEOUT_SEC;
  const telegramEnabled = telegramToken !== undefined;

  let telegramApi: TelegramBotClient | null = null;
  if (telegramToken !== undefined) {
    telegramApi = new TelegramBotClient({
      token: telegramToken,
      fetchFn: deps.telegramFetch
    });
  }

  let adapters: ChannelAdapterRegistry;
  if (deps.adapters) {
    adapters = deps.adapters;
  } else {
    const registry = createDefaultAdapterRegistry(logger);
    if (telegramApi !== null) {
      const telegramAdapter: ChannelAdapter = new TelegramChannelAdapter({
        sql: getSql(),
        api: telegramApi,
        logger
      });
      registry.set("telegram", telegramAdapter);
    }
    adapters = registry;
  }

  const evaluatorTickFn =
    deps.evaluatorTickFn ??
    (async (now: Date) => {
      await runEvaluatorTick({ sql: getSql(), logger }, now);
    });

  const telegramPoller: TelegramPollerLoop | null =
    deps.telegramPoller ??
    (telegramApi !== null
      ? createTelegramPollerLoop({
          sql: getSql(),
          api: telegramApi,
          logger,
          pollTimeoutSec: telegramPollTimeoutSec,
          now: nowFn,
          refreshEvaluator: evaluatorTickFn
        })
      : null);

  let lastGtfsSyncedServiceDate: string | null = null;
  let running = false;
  let stopPromise: Promise<{ timedOut: boolean }> | null = null;

  const gtfsMutex = deps.gtfsMutex ?? createAsyncMutex();
  const attemptedLegTracker = deps.attemptedLegTracker ?? new SnapshotAttemptedLegTracker();
  const gtfsZipPath = path.join(deps.config.gtfsDataDir, "GTFS.zip");

  const profileBackfillFn:
    | ((zipPath: string, now: Date) => Promise<BackfillLegProfilesSummary | void>)
    | null =
    deps.profileBackfillFn ??
    (deps.evaluatorTickFn === undefined
      ? async (zipPath: string, now: Date) => {
          await backfillMissingLegProfiles({
            sql: getSql(),
            zipPath,
            tracker: attemptedLegTracker,
            mutex: gtfsMutex,
            logger,
            now: () => now
          });
        }
      : null);

  const outboxTickFn =
    deps.outboxTickFn ??
    (async (now: Date) => {
      await runOutboxTick({ sql: getSql(), adapters, logger }, now);
    });

  const gtfsSyncFn =
    deps.gtfsSyncFn ??
    (async (zipPath: string, now: Date) => {
      await runGtfsSync({
        sql: getSql(),
        zipPath,
        logger,
        now: () => now,
        mutex: gtfsMutex,
        attemptedLegTracker
      });
    });

  const enableGtfsRtMonitor = deps.config.enableGtfsRtMonitor ?? true;
  const gtfsRtPollIntervalMs = Math.max(
    10,
    Math.trunc(deps.config.gtfsRtPollIntervalMs ?? DEFAULT_GTFSRT_POLL_INTERVAL_MS)
  );
  const gtfsRtFetchTimeoutMs = Math.max(
    100,
    Math.trunc(deps.config.gtfsRtFetchTimeoutMs ?? DEFAULT_GTFSRT_FETCH_TIMEOUT_MS)
  );

  const gtfsRtMonitorTickFn:
    | ((now: Date) => Promise<GtfsRtMonitorTickSummary | void>)
    | null =
    deps.gtfsRtMonitorTickFn ??
    (deps.evaluatorTickFn === undefined && deps.outboxTickFn === undefined
      ? async (now: Date) => {
          await runGtfsRtMonitorTick(
            {
              sql: getSql(),
              logger,
              fetchFn: deps.gtfsRtFetch,
              fetchTimeoutMs: gtfsRtFetchTimeoutMs
            },
            now
          );
        }
      : null);

  const evaluatorLoop = createNonOverlappingLoop({
    name: "evaluator",
    intervalMs: deps.config.evaluatorIntervalMs,
    logger,
    runTick: async () => {
      const currentNow = nowFn();
      if (profileBackfillFn !== null) {
        try {
          await profileBackfillFn(gtfsZipPath, currentNow);
        } catch (err: unknown) {
          logger.error("gtfs-backfill", "On-demand leg profile backfill failed", {
            zipPath: gtfsZipPath,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
      await evaluatorTickFn(currentNow);
    }
  });

  const outboxLoop = createNonOverlappingLoop({
    name: "outbox-dispatcher",
    intervalMs: deps.config.outboxPollIntervalMs,
    logger,
    runTick: async () => {
      await outboxTickFn(nowFn());
    }
  });

  const gtfsLoop = createNonOverlappingLoop({
    name: "gtfs-sync",
    intervalMs: gtfsCheckIntervalMs,
    logger,
    runTick: async () => {
      const currentNow = nowFn();
      const decision = shouldRunDailyGtfsSync(
        currentNow,
        deps.config.gtfsSyncHourBogota,
        deps.config.gtfsSyncMinuteBogota,
        lastGtfsSyncedServiceDate
      );
      if (!decision.shouldRun) {
        return;
      }

      const zipPath = path.join(deps.config.gtfsDataDir, "GTFS.zip");
      logger.info("gtfs-sync", "Starting scheduled daily GTFS sync", {
        serviceDate: decision.serviceDate,
        zipPath
      });
      await gtfsSyncFn(zipPath, currentNow);
      lastGtfsSyncedServiceDate = decision.serviceDate;
      logger.info("gtfs-sync", "Completed scheduled daily GTFS sync", {
        serviceDate: decision.serviceDate
      });
    }
  });

  const gtfsRtMonitorLoop = createNonOverlappingLoop({
    name: "gtfsrt-monitor",
    intervalMs: gtfsRtPollIntervalMs,
    logger,
    runTick: async () => {
      if (gtfsRtMonitorTickFn === null) {
        return;
      }
      await gtfsRtMonitorTickFn(nowFn());
    }
  });

  return {
    start(): void {
      if (running || stopPromise !== null) {
        return;
      }
      running = true;
      logger.info("runtime", "Starting TransMiTracker worker runtime", {
        evaluatorIntervalMs: deps.config.evaluatorIntervalMs,
        outboxPollIntervalMs: deps.config.outboxPollIntervalMs,
        enableGtfsDailySync: deps.config.enableGtfsDailySync,
        gtfsSyncHourBogota: deps.config.gtfsSyncHourBogota,
        gtfsSyncMinuteBogota: deps.config.gtfsSyncMinuteBogota,
        gtfsDataDir: deps.config.gtfsDataDir,
        enableGtfsRtMonitor,
        gtfsRtPollIntervalMs,
        telegramEnabled,
        telegramPollTimeoutSec: telegramEnabled ? telegramPollTimeoutSec : null
      });

      evaluatorLoop.start();
      outboxLoop.start();
      if (deps.config.enableGtfsDailySync) {
        gtfsLoop.start();
      }
      if (enableGtfsRtMonitor && gtfsRtMonitorTickFn !== null) {
        gtfsRtMonitorLoop.start();
      }
      if (telegramPoller !== null) {
        telegramPoller.start();
      } else {
        logger.info(
          "runtime",
          "TELEGRAM_BOT_TOKEN not configured; using LoggingFallbackAdapter and skipping Telegram poller"
        );
      }
    },

    async stop(reason = "manual"): Promise<{ timedOut: boolean }> {
      if (stopPromise !== null) {
        return stopPromise;
      }

      running = false;
      stopPromise = (async () => {
        logger.info("runtime", "Initiating graceful worker shutdown", {
          reason,
          shutdownTimeoutMs
        });

        const drainPromise = Promise.all([
          evaluatorLoop.stop(),
          outboxLoop.stop(),
          gtfsLoop.stop(),
          gtfsRtMonitorLoop.stop(),
          telegramPoller !== null ? telegramPoller.stop() : Promise.resolve()
        ]);

        let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
        let timedOut = false;

        const timeoutPromise = new Promise<void>((resolve) => {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            resolve();
          }, shutdownTimeoutMs);
        });

        await Promise.race([drainPromise, timeoutPromise]);
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
        }

        if (timedOut) {
          logger.warn("runtime", "Shutdown timeout reached while awaiting active ticks", {
            reason,
            shutdownTimeoutMs
          });
        }

        try {
          if (deps.closeDb) {
            await deps.closeDb();
          } else if (ownedSql) {
            await ownedSql.end({ timeout: 5 });
          } else if (deps.sql && typeof deps.sql.end === "function") {
            await deps.sql.end({ timeout: 5 });
          }
        } catch (err: unknown) {
          logger.error("runtime", "Error while closing Postgres pool", {
            error: err instanceof Error ? err.message : String(err)
          });
        }

        logger.info("runtime", "Worker shutdown completed", {
          reason,
          timedOut
        });

        return { timedOut };
      })();

      return stopPromise;
    },

    isRunning(): boolean {
      return running;
    },

    getLastGtfsSyncedServiceDate(): string | null {
      return lastGtfsSyncedServiceDate;
    },

    isTelegramEnabled(): boolean {
      return telegramEnabled;
    }
  };
}

/**
 * Parses configuration from environment variables, starts the worker runtime,
 * and registers SIGINT and SIGTERM handlers for graceful shutdown.
 */
export function startWorkerFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env
): WorkerRuntime {
  const logger = createLogger();
  const config = parseWorkerConfig(env);
  const runtime = createWorkerRuntime({ config, logger });

  const handleSignal = (signal: NodeJS.Signals): void => {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    void runtime.stop(signal).finally(() => {
      process.exitCode = 0;
    });
  };

  const onSigint = (): void => handleSignal("SIGINT");
  const onSigterm = (): void => handleSignal("SIGTERM");

  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  runtime.start();
  return runtime;
}
