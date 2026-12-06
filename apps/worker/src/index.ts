import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServiceHealth, type ServiceHealth } from "@transmitracker/core";
import { createLogger } from "./logger.js";
import { startWorkerFromEnv } from "./runtime.js";

export {
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_GCS_BASE_URL,
  DEFAULT_GCS_LOOKBACK_DAYS,
  DEFAULT_MANIFEST_TIMEOUT_MS,
  DEFAULT_MANIFEST_URL,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_RETRIES,
  DEFAULT_PRIMARY_GTFS_URL,
  DEFAULT_RETRY_BASE_DELAY_MS,
  buildGcsFallbackCandidates,
  computeFileSha256,
  downloadGtfsZip,
  extractStaticGtfsFromManifest,
  type GtfsDownloadOptions,
  type GtfsDownloadResult,
  type GtfsDownloadSourceKind
} from "./gtfs/downloader.js";

export {
  classifyTransitSystem,
  extractRiderCodes,
  parseCsvLine,
  parseGtfsZip,
  type ParseGtfsStats,
  type ParseGtfsZipOptions,
  type ParsedGtfsCatalog,
  type RouteClassificationInput
} from "./gtfs/parser.js";

export {
  GTFS_SYNC_WORKER_NAME,
  runGtfsSync,
  runGtfsSyncCli,
  type GtfsSyncSummary,
  type RunGtfsSyncOptions
} from "./gtfs/sync.js";

export {
  REDACTED_VALUE,
  createLogger,
  redactLogMeta,
  type CreateLoggerOptions,
  type LogLevel,
  type StructuredLogEntry,
  type WorkerLogger
} from "./logger.js";

export {
  ALERT_STAGE_OFFSETS_MIN,
  DEPARTURE_ALERT_GRACE_MIN,
  EVALUATOR_WORKER_NAME,
  INACTIVE_SERVICE_WARNING_LEAD_MIN,
  bogotaServiceDateSecToUtcDate,
  buildNotificationDedupeKey,
  isCommuteActiveOnDay,
  runEvaluatorTick,
  type AlertBreakdownLegSummary,
  type AlertStage,
  type DepartureAlertStage,
  type EvaluatorDependencies,
  type EvaluatorTickSummary,
  type NotificationAlertPayload
} from "./evaluator.js";

export {
  DEFAULT_OUTBOX_BATCH_SIZE,
  DEFAULT_OUTBOX_MAX_CONCURRENCY,
  DEFAULT_OUTBOX_STALE_AFTER_SECONDS,
  LoggingFallbackAdapter,
  OUTBOX_DISPATCHER_WORKER_NAME,
  computeRetryBackoffSeconds,
  createDefaultAdapterRegistry,
  runOutboxTick,
  type ChannelAdapter,
  type ChannelAdapterRegistry,
  type ChannelSendResult,
  type OutboxDispatcherDependencies,
  type OutboxTickSummary
} from "./outbox-dispatcher.js";

export {
  DEFAULT_EVALUATOR_INTERVAL_MS,
  DEFAULT_GTFS_DATA_DIR,
  DEFAULT_GTFS_SYNC_CHECK_INTERVAL_MS,
  DEFAULT_GTFS_SYNC_HOUR_BOGOTA,
  DEFAULT_GTFS_SYNC_MINUTE_BOGOTA,
  DEFAULT_OUTBOX_POLL_INTERVAL_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  WorkerEnvConfigSchema,
  createWorkerRuntime,
  parseWorkerConfig,
  shouldRunDailyGtfsSync,
  startWorkerFromEnv,
  type WorkerRuntime,
  type WorkerRuntimeConfig,
  type WorkerRuntimeDependencies
} from "./runtime.js";

export function getWorkerHeartbeat(): ServiceHealth {
  return createServiceHealth("worker");
}

function isDirectEntrypoint(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isDirectEntrypoint()) {
  try {
    startWorkerFromEnv();
  } catch (err: unknown) {
    const logger = createLogger();
    logger.error("runtime", "Worker failed to start", {
      error: err instanceof Error ? err.message : String(err)
    });
    process.exitCode = 1;
  }
}
