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
  DEFAULT_STALL_TIMEOUT_MS,
  GTFS_CACHE_DIR_MODE,
  GTFS_CACHE_FILE_MODE,
  buildGcsFallbackCandidates,
  computeFileSha256,
  downloadGtfsZip,
  ensureGtfsCacheDir,
  extractStaticGtfsFromManifest,
  validateZipFile,
  type GtfsDownloadOptions,
  type GtfsDownloadResult,
  type GtfsDownloadSourceKind,
  type ManifestGtfsEntry,
  type ZipValidationResult
} from "./gtfs/downloader.js";

export {
  classifyTransitSystem,
  comparePatternCandidates,
  extractLegProfilesFromGtfsZip,
  extractRiderCodes,
  parseCsvLine,
  parseGtfsZip,
  type ExtractLegProfilesOptions,
  type ExtractLegProfilesStats,
  type ExtractedGtfsLegProfiles,
  type ParseGtfsStats,
  type ParseGtfsZipOptions,
  type ParsedGtfsCatalog,
  type RouteClassificationInput,
  type RoutePatternCandidateSummary
} from "./gtfs/parser.js";

export {
  DEFAULT_GTFS_CACHE_DIR,
  GTFS_SYNC_WORKER_NAME,
  SnapshotAttemptedLegTracker,
  backfillMissingLegProfiles,
  buildTransitLegTargetKey,
  createAsyncMutex,
  defaultGtfsSyncMutex,
  resolveGtfsCacheDir,
  resolveGtfsZipPath,
  runGtfsSync,
  runGtfsSyncCli,
  type AsyncMutex,
  type BackfillLegProfilesStatus,
  type BackfillLegProfilesSummary,
  type BackfillMissingLegProfilesOptions,
  type GtfsSyncSummary,
  type RunGtfsSyncOptions
} from "./gtfs/sync.js";

export {
  DEFAULT_GTFSRT_ALERTS_URL,
  DEFAULT_GTFSRT_FETCH_TIMEOUT_MS,
  DEFAULT_GTFSRT_POLL_INTERVAL_MS,
  DEFAULT_GTFSRT_POSITIONS_URL,
  DEFAULT_GTFSRT_TRIPUPDATES_URL,
  GTFSRT_DEADBAND_DELAY_SEC,
  GTFSRT_MAX_ACTIVE_ALERTS,
  GTFSRT_MAX_LIVE_ADJUSTMENT_SEC,
  GTFSRT_MAX_STALENESS_SEC,
  GTFSRT_MAX_VALID_DELAY_SEC,
  GTFSRT_MIN_VALID_DELAY_SEC,
  GTFSRT_MONITOR_WORKER_NAME,
  PRE_DEPARTURE_WINDOW_AFTER_SEC,
  PRE_DEPARTURE_WINDOW_BEFORE_SEC,
  computeBoundedLiveDelayAdjustmentSec,
  evaluateGtfsRtTargetsFromPayloads,
  isAlertActiveAt,
  isInsidePreDepartureWindow,
  resolveCanonicalPatternForLeg,
  runGtfsRtMonitorTick,
  type GtfsRtFeedUrls,
  type GtfsRtMonitorDependencies,
  type GtfsRtMonitorTarget,
  type GtfsRtMonitorTickSummary,
  type RawFeedFetchResult,
  type ResolvedCanonicalPattern
} from "./gtfs-rt/monitor.js";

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
  DEFAULT_ALERT_LEAD_MIN,
  DEPARTURE_ALERT_GRACE_MIN,
  EVALUATOR_WORKER_NAME,
  INACTIVE_SERVICE_WARNING_LEAD_MIN,
  LIVE_RESCHEDULE_DEBOUNCE_SEC,
  applyLiveTelemetryToSchedule,
  bogotaServiceDateSecToUtcDate,
  buildNotificationDedupeKey,
  computePlannedAlertStages,
  computeScheduledAlertAt,
  isCommuteActiveOnDay,
  isFreshGtfsRtTelemetryRow,
  runEvaluatorTick,
  type AlertBreakdownLegSummary,
  type AlertStage,
  type AlertTransitLegDescriptor,
  type ComputedAlertSchedule,
  type DepartureAlertStage,
  type EvaluatorDependencies,
  type EvaluatorTickSummary,
  type NotificationAlertPayload,
  type PlanLiveTelemetryLegSummary,
  type PlanLiveTelemetrySummary,
  type PlannedAlertStage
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
  DEFAULT_TELEGRAM_POLL_TIMEOUT_SEC,
  WorkerEnvConfigSchema,
  createWorkerRuntime,
  parseWorkerConfig,
  shouldRunDailyGtfsSync,
  startWorkerFromEnv,
  type WorkerRuntime,
  type WorkerRuntimeConfig,
  type WorkerRuntimeDependencies
} from "./runtime.js";

export {
  DEFAULT_TELEGRAM_API_BASE_URL,
  DEFAULT_TELEGRAM_REQUEST_TIMEOUT_MS,
  TelegramApiError,
  TelegramBotClient,
  isAbortError,
  sanitizeTelegramErrorText,
  type TelegramAnswerCallbackQueryParams,
  type TelegramBotClientOptions,
  type TelegramBotCommand,
  type TelegramCallbackQuery,
  type TelegramChat,
  type TelegramEditMessageReplyMarkupParams,
  type TelegramEditMessageTextParams,
  type TelegramGetUpdatesParams,
  type TelegramInlineKeyboardButton,
  type TelegramInlineKeyboardMarkup,
  type TelegramMessage,
  type TelegramParseMode,
  type TelegramSendMessageParams,
  type TelegramSetMyCommandsParams,
  type TelegramUpdate,
  type TelegramUser
} from "./telegram/api.js";

export {
  MAX_CALLBACK_DATA_BYTES,
  assertValidCallbackDataLength,
  buildNextInlineKeyboard,
  callbackActionToEventKey,
  decodeCallbackData,
  decodeInteractiveCallbackData,
  encodeCallbackData,
  encodeInteractiveCallbackData,
  type CallbackAction,
  type InteractiveCallbackAction,
  type TransitLegButtonDescriptor
} from "./telegram/callbacks.js";

export {
  TELEGRAM_BOT_COMMANDS,
  UNAUTHORIZED_CHAT_REPLY,
  escapeTelegramHtml,
  formatActiveDaysMaskEs,
  formatAlertRuleEs,
  formatArrivalTimeErrorMessage,
  formatArrivalTimeUpdatedMessage,
  formatClockHHMM,
  formatCommutesListMessage,
  formatDayOfWeekEs,
  formatHelpMessage,
  formatNotifErrorMessage,
  formatNotifOverviewMessage,
  formatNotifUpdatedMessage,
  formatPlanModeEs,
  formatServiceDayLabelEs,
  formatSingleCommutePlanMessage,
  formatTodayPlansMessage,
  handleVerifiedInteractiveCallback,
  handleVerifiedInteractiveCommand,
  parseArrivalTimeArgs,
  parseNotifArgs,
  parseStrictHHMMToSeconds,
  parseTelegramCommand,
  registerTelegramBotCommands,
  type FormattedTelegramMessage,
  type InteractiveCommandDependencies,
  type NotifOverviewViewInput,
  type NotifSettingAction,
  type ParseArrivalTimeResult,
  type ParseNotifArgsResult,
  type ParsedTelegramCommand,
  type SingleCommutePlanViewInput,
  type TodayPlansViewInput
} from "./telegram/commands.js";

export {
  TelegramChannelAdapter,
  formatDepartureAlertMessage,
  type TelegramChannelAdapterOptions
} from "./telegram/adapter.js";

export {
  DEFAULT_POLL_CONFLICT_BACKOFF_MS,
  DEFAULT_POLL_ERROR_BACKOFF_MS,
  DEFAULT_POLL_FAST_FAILURE_DELAY_MS,
  TELEGRAM_POLLER_WORKER_NAME,
  TELEGRAM_POLL_ALLOWED_UPDATES,
  createTelegramPollerLoop,
  loadPersistedLastUpdateId,
  runTelegramPollOnce,
  type TelegramPollOnceResult,
  type TelegramPollerDependencies,
  type TelegramPollerLoop,
  type TelegramPollerOffsetState
} from "./telegram/poller.js";

export {
  runPairTelegramCli,
  type PairTelegramCliOptions
} from "./telegram/pair-cli.js";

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
