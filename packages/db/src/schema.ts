export type UserRole = "owner" | "member";

export type UserStatus = "active" | "suspended";

export type AccessRequestStatus = "pending" | "approved" | "rejected";

export interface AuthorizedUserRow {
  user_id: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  max_commutes: number;
  created_at: Date;
  updated_at: Date;
}

export interface AccessRequestRow {
  id: string;
  user_id: string;
  email: string;
  display_name: string;
  note: string;
  status: AccessRequestStatus;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface TelegramPairTokenRow {
  token_hash: string;
  user_id: string;
  expires_at: Date;
  used_at: Date | null;
  created_at: Date;
}

export type TransitSystem =
  | "troncal"
  | "zonal_urbano"
  | "zonal_complementario"
  | "zonal_especial"
  | "alimentador"
  | "dual"
  | "transmicable";

export type DayGroup = "weekday" | "saturday" | "sunday_holiday";

export type LegType = "walk" | "transit" | "transfer";

export type CommuteScheduleMode = "backward" | "forward";

export type PlanMode =
  | "calibrated_schedule"
  | "theoretical_schedule"
  | "inactive_service"
  | "live_adjusted";

export type ObservationStatus = "accepted" | "clamped" | "rejected_outlier";

export type NotificationChannelType = "telegram" | "webpush";

export type OutboxStatus = "pending" | "processing" | "sent" | "dead_letter";

export type GtfsRtTelemetryStatus = "live" | "stale" | "no_vehicles" | "unavailable";

export type GtfsRtAlertMatchedBy = "route" | "stop" | "route_and_stop";

export interface GtfsRtActiveAlert {
  id: string;
  header: string;
  description: string | null;
  effect: string;
  matchedBy: GtfsRtAlertMatchedBy;
}

export type JsonObject = Record<string, unknown>;

export interface GtfsSnapshotRow {
  id: string;
  version_date: string;
  source_url: string;
  sha256: string;
  loaded_at: Date;
  is_active: boolean;
}

export interface TrackedRouteRow {
  route_id: string;
  short_name: string;
  long_name: string | null;
  rider_codes: string[];
  system: TransitSystem;
  direction_label: string | null;
  updated_at: Date;
}

export interface TrackedStopRow {
  stop_id: string;
  code: string | null;
  name: string;
  lat: number;
  lon: number;
  parent_station: string | null;
  updated_at: Date;
}

export interface TrackedRoutePatternRow {
  route_id: string;
  direction_id: 0 | 1;
  headsign: string | null;
  stop_ids: string[];
  updated_at: Date;
}

export interface RouteLegProfileRow {
  route_id: string;
  origin_stop_id: string;
  dest_stop_id: string;
  day_group: DayGroup;
  hour_bucket: number;
  sched_headway_min: string | null;
  sched_runtime_min: string | null;
  first_dep_sec: number | null;
  last_dep_sec: number | null;
  operates: boolean;
  snapshot_id: string | null;
  updated_at: Date;
}

export interface CommuteRow {
  id: string;
  user_id: string;
  name: string;
  schedule_mode: CommuteScheduleMode;
  target_arrival_sec: number;
  target_departure_sec: number | null;
  active_days_mask: number;
  safety_margin_min: number;
  z_skew: string;
  enabled: boolean;
  alert_lead_min: number;
  alert_fixed_sec: number | null;
  created_at: Date;
  updated_at: Date;
}

export interface CommuteLegRow {
  id: string;
  user_id: string;
  commute_id: string;
  seq: number;
  leg_type: LegType;
  route_id: string | null;
  origin_stop_id: string | null;
  dest_stop_id: string | null;
  default_minutes: string;
  cv_h_prior: string | null;
  initial_bias_min?: string | null;
  ciclovia_surcharge_min?: string | null;
}

export interface HolidayOverrideRow {
  user_id: string;
  holiday_date: string;
  is_holiday: boolean;
  reason: string;
  ciclovia_override: boolean | null;
}

export interface CommutePlanTodayRow {
  id: string;
  user_id: string;
  commute_id: string;
  service_date: string;
  computed_leave_at: Date;
  mode: PlanMode;
  breakdown_json: JsonObject;
  updated_at: Date;
}

export interface TripCheckinRow {
  id: string;
  user_id: string;
  plan_id: string;
  event_key: string;
  leg_id: string | null;
  recorded_at: Date;
  telegram_callback_id: string | null;
}

export interface LegObservationRow {
  id: string;
  user_id: string;
  plan_id: string | null;
  leg_id: string;
  day_group: DayGroup;
  hour_bucket: number;
  raw_minutes: string;
  sched_minutes: string;
  status: ObservationStatus;
  recorded_at: Date;
}

export interface LegCalibrationStateRow {
  user_id: string;
  leg_id: string;
  day_group: DayGroup;
  hour_bucket: number;
  n_valid: number;
  ewma_bias_min: string;
  robust_sigma_min: string;
  rolling_p85_min: string | null;
  updated_at: Date;
}

export interface NotificationChannelRow {
  id: string;
  user_id: string;
  type: NotificationChannelType;
  destination_json: JsonObject;
  pairing_code_hash: string | null;
  pairing_expires_at: Date | null;
  verified: boolean;
  active: boolean;
  last_error: string | null;
  updated_at: Date;
}

export interface NotificationOutboxRow {
  id: string;
  user_id: string;
  dedupe_key: string;
  channel_id: string;
  payload_json: JsonObject;
  scheduled_for: Date;
  status: OutboxStatus;
  attempts: number;
  max_attempts: number;
  locked_at: Date | null;
  sent_at: Date | null;
  last_error: string | null;
  created_at: Date;
}

export interface WorkerHeartbeatRow {
  worker_name: string;
  last_seen_at: Date;
  gtfs_rt_live: boolean;
  gtfs_version: string | null;
  meta_json: JsonObject;
}

export interface GtfsRtLegTelemetryRow {
  route_id: string;
  direction_id: 0 | 1;
  origin_stop_id: string;
  status: GtfsRtTelemetryStatus;
  feed_timestamp: Date | null;
  polled_at: Date;
  active_vehicle_count: number;
  upstream_vehicle_count: number;
  nearest_upstream_stop_id: string | null;
  nearest_upstream_stop_name: string | null;
  nearest_upstream_stops_away: number | null;
  median_delay_sec: number | null;
  upstream_median_delay_sec: number | null;
  live_delay_adjustment_sec: number;
  active_alerts: GtfsRtActiveAlert[];
  updated_at: Date;
}
