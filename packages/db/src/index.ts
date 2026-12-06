export {
  buildPostgresOptions,
  createDbClient,
  type DbClientConfig,
  type DbConnectionProfile,
  type ResolvedPostgresOptions
} from "./client.js";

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
  listHolidayOverrides,
  loadEvaluationContext,
  upsertCommutePlanToday,
  type CommuteWithLegs,
  type EvaluationContext,
  type TrackedRouteInfo,
  type UpsertCommutePlanTodayInput
} from "./commutes.js";

export {
  upsertWorkerHeartbeat,
  type UpsertWorkerHeartbeatInput
} from "./heartbeats.js";

export {
  DEFAULT_CATALOG_BATCH_SIZE,
  getActiveGtfsSnapshot,
  getActiveTransitLegTargets,
  upsertGtfsCatalogSync,
  type GtfsCatalogSyncPayload,
  type GtfsCatalogSyncResult,
  type GtfsSnapshotInput,
  type RouteLegProfileUpsertInput,
  type TrackedRoutePatternUpsertInput,
  type TrackedRouteUpsertInput,
  type TrackedStopUpsertInput,
  type TransitLegTarget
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
  WorkerHeartbeatRow
} from "./schema.js";
