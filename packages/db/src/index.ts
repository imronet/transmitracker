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
  enqueueNotification,
  getNotificationChannelsByIds,
  markOutboxDeadLetter,
  markOutboxFailed,
  markOutboxSent,
  requeueStaleOutbox,
  rescheduleOutboxRetry,
  type DbSql,
  type EnqueueNotificationInput
} from "./outbox.js";

export {
  getCommuteById,
  listAllCommutes,
  listCommutePlansForDate,
  listHolidayOverrides,
  listSkippedCommuteIdsForDate,
  loadEvaluationContext,
  toggleCommuteEnabled,
  updateCommuteTargetArrivalSec,
  upsertCommutePlanToday,
  type CommuteWithLegs,
  type EvaluationContext,
  type TrackedRouteInfo,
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
  completeTelegramPairing,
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

export type {
  CommuteLegRow,
  CommutePlanTodayRow,
  CommuteRow,
  DayGroup,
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
  TrackedRoutePatternRow,
  TrackedRouteRow,
  TrackedStopRow,
  TransitSystem,
  TripCheckinRow,
  WorkerHeartbeatRow
} from "./schema.js";
