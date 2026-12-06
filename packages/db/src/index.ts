export {
  buildPostgresOptions,
  createDbClient,
  type DbClientConfig,
  type DbConnectionProfile,
  type ResolvedPostgresOptions
} from "./client.js";

export {
  claimOutboxBatch,
  markOutboxFailed,
  markOutboxSent,
  requeueStaleOutbox,
  type DbSql
} from "./outbox.js";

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
