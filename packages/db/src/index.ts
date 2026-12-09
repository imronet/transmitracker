export {
  buildPostgresOptions,
  createDbClient,
  type DbClientConfig,
  type DbConnectionProfile,
  type ResolvedPostgresOptions
} from "./client.js";

export {
  normalizeJsonObject,
  toJsonbText
} from "./jsonb.js";

export {
  claimOutboxBatch,
  deletePendingOutboxForCommuteDate,
  deletePendingOutboxRowsByIds,
  enqueueNotification,
  getNotificationChannelsByIds,
  listPendingOutboxForCommuteDate,
  markOutboxDeadLetter,
  markOutboxFailed,
  markOutboxSent,
  requeueStaleOutbox,
  rescheduleOutboxRetry,
  reschedulePendingOutboxRow,
  type DbSql,
  type EnqueueNotificationInput,
  type ReschedulePendingOutboxInput
} from "./outbox.js";

export {
  DEFAULT_ALERT_LEAD_MIN,
  MAX_ALERT_LEAD_MIN,
  MIN_ALERT_LEAD_MIN,
  getCommuteById,
  listAllCommutes,
  listCommutePlansForDate,
  listHolidayOverrides,
  listSkippedCommuteIdsForDate,
  loadEvaluationContext,
  toggleCommuteEnabled,
  updateCommuteAlertTiming,
  updateCommuteTargetArrivalSec,
  updateCommuteTargetDepartureSec,
  upsertCommutePlanToday,
  type CommuteWithLegs,
  type EvaluationContext,
  type TrackedRouteInfo,
  type UpdateCommuteAlertTimingInput,
  type UpsertCommutePlanTodayInput
} from "./commutes.js";

export {
  getWorkerHeartbeat,
  upsertWorkerHeartbeat,
  type UpsertWorkerHeartbeatInput
} from "./heartbeats.js";

export {
  DEFAULT_PAIRING_TTL_MINUTES,
  PAIRING_CODE_LENGTH,
  SELF_SERVICE_PAIRING_CODE_LENGTH,
  SELF_SERVICE_PAIRING_TTL_MINUTES,
  completeTelegramPairing,
  consumeTelegramPairToken,
  createTelegramPairToken,
  createTelegramPairingRequest,
  findVerifiedTelegramChannelByChatId,
  getPlanContextForCheckin,
  getVerifiedTelegramChannelById,
  hashPairingCode,
  listTripCheckins,
  recordLegObservationAndRecalibrate,
  recordTripCheckin,
  type PlanCheckinContext,
  type PlanCheckinRouteInfo,
  type RecordLegObservationInput,
  type RecordLegObservationResult,
  type RecordTripCheckinInput,
  type RecordTripCheckinResult,
  type TelegramPairTokenResult,
  type TelegramPairingChatInfo,
  type TelegramPairingRequest
} from "./telegram.js";

export {
  DEFAULT_CATALOG_BATCH_SIZE,
  getActiveGtfsSnapshot,
  getActiveTransitLegTargets,
  getMissingTransitLegTargets,
  upsertGtfsCatalogSync,
  upsertRouteLegProfiles,
  type GtfsCatalogSyncPayload,
  type GtfsCatalogSyncResult,
  type GtfsSnapshotInput,
  type RouteLegProfileUpsertInput,
  type TrackedRoutePatternUpsertInput,
  type TrackedRouteUpsertInput,
  type TrackedStopUpsertInput,
  type TransitLegTarget,
  type UpsertRouteLegProfilesInput
} from "./catalog.js";

export {
  buildGtfsRtTelemetryKey,
  listGtfsRtLegTelemetryForKeys,
  listTrackedRoutePatternsByRouteIds,
  listTrackedStopNamesByIds,
  upsertGtfsRtLegTelemetry,
  type GtfsRtTelemetryKey,
  type UpsertGtfsRtLegTelemetryInput
} from "./gtfsrt.js";

export type {
  AccessRequestRow,
  AccessRequestStatus,
  AuthorizedUserRow,
  CommuteLegRow,
  CommutePlanTodayRow,
  CommuteRow,
  CommuteScheduleMode,
  DayGroup,
  GtfsRtActiveAlert,
  GtfsRtAlertMatchedBy,
  GtfsRtLegTelemetryRow,
  GtfsRtTelemetryStatus,
  GtfsSnapshotRow,
  HolidayOverrideRow,
  JsonObject,
  LegCalibrationStateRow,
  LegObservationRow,
  LegType,
  NotificationChannelRow,
  NotificationChannelType,
  NotificationOutboxRow,
  ObservationStatus,
  OutboxStatus,
  PlanMode,
  RouteLegProfileRow,
  TelegramPairTokenRow,
  TrackedRoutePatternRow,
  TrackedRouteRow,
  TrackedStopRow,
  TransitSystem,
  TripCheckinRow,
  UserRole,
  UserStatus,
  WorkerHeartbeatRow
} from "./schema.js";
