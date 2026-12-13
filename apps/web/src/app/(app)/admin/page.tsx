import type { Metadata } from "next";
import { formatLocalClock, toBogotaDateParts } from "@transmitracker/core";
import {
  AdminAccessManager,
  type AdminAccessRequestItem,
  type AdminAuthorizedUserItem
} from "@/components/admin-access-manager";
import type { AccessRequestStatus } from "@/lib/access-portal";
import { requireOwner } from "@/lib/auth";
import { createTranslator, type Translator } from "@/lib/i18n";
import { getServerLocale } from "@/lib/i18n/server";
import {
  classifyWorkerHeartbeat,
  EXPECTED_WORKERS,
  formatBogotaTimestamp,
  formatShortSha256,
  type WorkerHealthStatus
} from "@/lib/status";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { FeedbackInbox } from "./feedback-inbox";

export const metadata: Metadata = {
  title: "Admin"
};

export const dynamic = "force-dynamic";

interface AccessRequestRowRecord {
  id: string;
  user_id: string;
  email: string;
  display_name: string;
  note: string;
  status: AccessRequestStatus;
  created_at: string;
  reviewed_at: string | null;
}

interface AdminAuthorizedUserRowRecord {
  user_id: string;
  email: string;
  role: string;
  status: string;
  max_commutes: number;
  commute_count: number;
}

interface GtfsSnapshotRecord {
  id: string;
  version_date: string;
  source_url: string;
  sha256: string;
  loaded_at: string;
  is_active: boolean;
}

interface WorkerHeartbeatRecord {
  worker_name: string;
  last_seen_at: string;
  gtfs_rt_live: boolean;
  gtfs_version: string | null;
}

interface RawPlanRecord {
  id: string;
  commute_id: string;
  service_date: string;
  computed_leave_at: string;
  mode: string;
  updated_at: string;
}

interface CommuteNameRecord {
  id: string;
  name: string;
}

interface RawGtfsRtTelemetryRecord {
  route_id: string;
  direction_id: number;
  origin_stop_id: string;
  status: string;
  feed_timestamp: string | null;
  polled_at: string;
  active_vehicle_count: number;
  upstream_vehicle_count: number;
  live_delay_adjustment_sec: number;
  active_alerts: unknown;
}

function workerBadgeClasses(status: WorkerHealthStatus): string {
  switch (status) {
    case "healthy":
      return "border-emerald-border bg-emerald-bg text-emerald-ink";
    case "stale":
      return "border-amber-border bg-amber-bg text-amber-ink";
    case "missing":
      return "border-crimson-border bg-crimson-bg text-crimson-ink";
  }
}

function workerDotClasses(status: WorkerHealthStatus): string {
  switch (status) {
    case "healthy":
      return "bg-emerald-signal";
    case "stale":
      return "bg-amber-signal";
    case "missing":
      return "bg-crimson";
  }
}

function workerStatusLabel(status: WorkerHealthStatus, t: Translator): string {
  switch (status) {
    case "healthy":
      return t("overview.workerStatusLive");
    case "stale":
      return t("overview.workerStatusStale");
    case "missing":
      return t("overview.workerStatusOffline");
  }
}

function telemetryStatusBadge(status: string): string {
  switch (status) {
    case "live":
      return "border-emerald-border bg-emerald-bg text-emerald-ink";
    case "stale":
      return "border-amber-border bg-amber-bg text-amber-ink";
    default:
      return "border-crimson-border bg-crimson-bg text-crimson-ink";
  }
}

export default async function AdminPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { user } = await requireOwner();
  const locale = await getServerLocale();
  const t = createTranslator(locale);

  const now = new Date();
  const bogotaNow = toBogotaDateParts(now);
  const supabase = await createSupabaseServerClient();

  const [
    requestsRes,
    usersRpcRes,
    heartbeatsRes,
    snapshotRes,
    routesCountRes,
    stopsCountRes,
    patternsCountRes,
    rawPlansRes,
    commutesRes,
    telemetryRes
  ] = await Promise.all([
    supabase
      .from("access_requests")
      .select("id, user_id, email, display_name, note, status, created_at, reviewed_at")
      .order("created_at", { ascending: false }),
    supabase.rpc("admin_list_authorized_users"),
    supabase
      .from("worker_heartbeats")
      .select("worker_name, last_seen_at, gtfs_rt_live, gtfs_version")
      .order("worker_name", { ascending: true }),
    supabase
      .from("gtfs_snapshots")
      .select("id, version_date, source_url, sha256, loaded_at, is_active")
      .eq("is_active", true)
      .order("loaded_at", { ascending: false })
      .limit(1)
      .maybeSingle<GtfsSnapshotRecord>(),
    supabase.from("tracked_routes").select("*", { count: "exact", head: true }),
    supabase.from("tracked_stops").select("*", { count: "exact", head: true }),
    supabase.from("tracked_route_patterns").select("*", { count: "exact", head: true }),
    supabase
      .from("commute_plans_today")
      .select("id, commute_id, service_date, computed_leave_at, mode, updated_at")
      .eq("service_date", bogotaNow.isoDate)
      .order("updated_at", { ascending: false }),
    supabase.from("commutes").select("id, name"),
    supabase
      .from("gtfsrt_leg_telemetry")
      .select(
        "route_id, direction_id, origin_stop_id, status, feed_timestamp, polled_at, active_vehicle_count, upstream_vehicle_count, live_delay_adjustment_sec, active_alerts"
      )
      .order("polled_at", { ascending: false })
      .limit(40)
  ]);

  // Sort pending access requests first, then newest
  const rawRequests = ((requestsRes.data ?? []) as AccessRequestRowRecord[]).slice().sort((a, b) => {
    const rank = (s: AccessRequestStatus) => (s === "pending" ? 0 : s === "approved" ? 1 : 2);
    const diff = rank(a.status) - rank(b.status);
    if (diff !== 0) {
      return diff;
    }
    return b.created_at.localeCompare(a.created_at);
  });

  const accessRequests: AdminAccessRequestItem[] = rawRequests.map((req) => ({
    id: req.id,
    userId: req.user_id,
    email: req.email,
    displayName: req.display_name,
    note: req.note,
    status: req.status,
    createdAtLabel: formatBogotaTimestamp(req.created_at),
    reviewedAtLabel: req.reviewed_at ? formatBogotaTimestamp(req.reviewed_at) : null
  }));

  const rawUsers = Array.isArray(usersRpcRes.data)
    ? (usersRpcRes.data as AdminAuthorizedUserRowRecord[])
    : [];

  const authorizedUsers: AdminAuthorizedUserItem[] = rawUsers.map((row) => ({
    userId: row.user_id,
    email: row.email,
    role: row.role === "owner" ? "owner" : "member",
    status: row.status === "suspended" ? "suspended" : "active",
    maxCommutes: Number(row.max_commutes) || 5,
    commuteCount: Number(row.commute_count) || 0,
    isCurrentOwner: row.user_id === user.id
  }));

  const heartbeatRows = (heartbeatsRes.data ?? []) as WorkerHeartbeatRecord[];
  const heartbeatByName = new Map(heartbeatRows.map((row) => [row.worker_name, row]));
  const workerRows = EXPECTED_WORKERS.map((spec) => {
    const row = heartbeatByName.get(spec.workerName);
    const classification = classifyWorkerHeartbeat(spec.workerName, row?.last_seen_at, now);
    return {
      spec,
      row: row ?? null,
      classification
    };
  });
  const healthyWorkersCount = workerRows.filter(
    (w) => w.classification.status === "healthy"
  ).length;

  const snapshot = snapshotRes.data ?? null;
  const routesCount = routesCountRes.count ?? 0;
  const stopsCount = stopsCountRes.count ?? 0;
  const patternsCount = patternsCountRes.count ?? 0;

  const rawPlans = (rawPlansRes.data ?? []) as RawPlanRecord[];
  const commuteNameById = new Map(
    ((commutesRes.data ?? []) as CommuteNameRecord[]).map((c) => [c.id, c.name])
  );
  const telemetryRows = (telemetryRes.data ?? []) as RawGtfsRtTelemetryRecord[];

  return (
    <div className="space-y-8">
      {/* Header Strip */}
      <div className="flex flex-col gap-3 border-b border-line pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-faint">
            {t("admin.eyebrow")}
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink-strong">
            {t("admin.title")}
          </h1>
        </div>
        <span className="rounded-md border border-line bg-surface px-2.5 py-1 font-mono text-xs tabular-nums text-ink">
          {bogotaNow.isoDate} {formatLocalClock(bogotaNow.secondsOfDay)} COT
        </span>
      </div>

      {/* Section 1: Access & Beta Users Management */}
      <section className="space-y-4">
        <div>
          <h2 className="text-base font-semibold tracking-tight text-ink-strong">
            {t("admin.accessSectionTitle")}
          </h2>
          <p className="mt-0.5 text-xs text-muted">
            {t("admin.accessSectionSubtitle")}
          </p>
        </div>

        <AdminAccessManager requests={accessRequests} users={authorizedUsers} />
      </section>

      <FeedbackInbox supabase={supabase} params={await searchParams} t={t} />

      {/* Operations & Debug Telemetry */}
      <section className="space-y-5 border-t border-line pt-6">
        <div>
          <h2 className="text-base font-semibold tracking-tight text-ink-strong">
            {t("admin.opsSectionTitle")}
          </h2>
          <p className="mt-0.5 text-xs text-muted">
            {t("admin.opsSectionSubtitle")}
          </p>
        </div>

        {/* Worker Health (all 5 workers) */}
        <div className="cards-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold tracking-tight text-ink-strong">
                {t("overview.workerHealthTitle")}
              </h3>
              <p className="mt-0.5 text-xs text-muted">
                {t("overview.workerHealthSubtitle")}
              </p>
            </div>
            <span className="font-mono text-xs tabular-nums text-muted">
              {t("overview.workersLive", {
                healthy: healthyWorkersCount,
                total: workerRows.length
              })}
            </span>
          </div>

          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {workerRows.map(({ spec, row, classification }) => (
              <div
                key={spec.workerName}
                className="rounded-lg border border-line bg-subtle p-3.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-mono text-xs font-medium text-ink-strong">
                      {spec.workerName}
                    </p>
                    <p className="mt-0.5 text-[11px] text-faint">
                      {spec.label} / {spec.cadenceLabel}
                    </p>
                  </div>
                  <span
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[10px] tracking-wider ${workerBadgeClasses(classification.status)}`}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 rounded-full ${workerDotClasses(classification.status)}`}
                    />
                    {workerStatusLabel(classification.status, t)}
                  </span>
                </div>

                <div className="mt-3 flex items-center justify-between border-t border-line-subtle pt-2.5 font-mono text-[11px] tabular-nums text-muted">
                  <span>{classification.ageLabel}</span>
                  <span className="text-faint">
                    {row ? formatBogotaTimestamp(row.last_seen_at) : t("overview.noHeartbeat")}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Active GTFS Snapshot */}
        <div className="cards-card p-5">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-sm font-semibold tracking-tight text-ink-strong">
              {t("overview.gtfsTitle")}
            </h3>
            {snapshot ? (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-emerald-border bg-emerald-bg px-2 py-0.5 font-mono text-[11px] text-emerald-ink">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-signal" aria-hidden="true" />
                {t("overview.gtfsActive")}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-border bg-amber-bg px-2 py-0.5 font-mono text-[11px] text-amber-ink">
                <span className="h-1.5 w-1.5 rounded-full bg-amber-signal" aria-hidden="true" />
                {t("overview.gtfsNotSynced")}
              </span>
            )}
          </div>

          {snapshot ? (
            <dl className="mt-4 grid grid-cols-1 gap-3 text-xs sm:grid-cols-3">
              <div className="rounded-lg border border-line bg-subtle px-3 py-2.5">
                <dt className="font-mono text-[10px] uppercase tracking-wider text-faint">
                  {t("overview.gtfsVersionDate")}
                </dt>
                <dd className="mt-1 font-mono text-sm font-medium tabular-nums text-ink-strong">
                  {snapshot.version_date}
                </dd>
              </div>
              <div className="rounded-lg border border-line bg-subtle px-3 py-2.5">
                <dt className="font-mono text-[10px] uppercase tracking-wider text-faint">
                  {t("overview.gtfsShaPrefix")}
                </dt>
                <dd className="mt-1 font-mono text-sm font-medium tabular-nums text-ink">
                  {formatShortSha256(snapshot.sha256)}
                </dd>
              </div>
              <div className="rounded-lg border border-line bg-subtle px-3 py-2.5">
                <dt className="font-mono text-[10px] uppercase tracking-wider text-faint">
                  {t("overview.gtfsLoadedAt")}
                </dt>
                <dd className="mt-1 font-mono text-xs tabular-nums text-ink">
                  {formatBogotaTimestamp(snapshot.loaded_at)}
                </dd>
              </div>
            </dl>
          ) : (
            <p className="mt-4 rounded-lg border border-line bg-subtle px-3.5 py-3 text-xs leading-relaxed text-muted">
              {t("overview.gtfsEmpty")}
            </p>
          )}

          <div className="mt-4 grid grid-cols-3 gap-2.5">
            <div className="rounded-lg border border-line bg-elevated px-3 py-2.5">
              <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
                {t("overview.gtfsRoutes")}
              </p>
              <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-ink-strong">
                {routesCount}
              </p>
            </div>
            <div className="rounded-lg border border-line bg-elevated px-3 py-2.5">
              <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
                {t("overview.gtfsStops")}
              </p>
              <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-ink-strong">
                {stopsCount}
              </p>
            </div>
            <div className="rounded-lg border border-line bg-elevated px-3 py-2.5">
              <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
                {t("overview.gtfsPatterns")}
              </p>
              <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-ink-strong">
                {patternsCount}
              </p>
            </div>
          </div>
        </div>

        {/* Raw Plans Today Inspection Table */}
        <div className="cards-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold tracking-tight text-ink-strong">
              {t("admin.rawPlansTitle")}
            </h3>
            <span className="font-mono text-xs tabular-nums text-muted">
              {bogotaNow.isoDate} ({rawPlans.length})
            </span>
          </div>

          {rawPlans.length === 0 ? (
            <p className="mt-4 rounded-lg border border-line bg-subtle px-3.5 py-3 text-xs text-muted">
              {t("admin.rawPlansEmpty", { date: bogotaNow.isoDate })}
            </p>
          ) : (
            <div className="mt-4 overflow-x-auto">
              <table className="w-full min-w-[580px] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-line font-mono text-[10px] uppercase tracking-wider text-faint">
                    <th className="pb-2 pr-3">{t("admin.colCommute")}</th>
                    <th className="pb-2 pr-3">{t("admin.colMode")}</th>
                    <th className="pb-2 pr-3">{t("admin.colLeaveAt")}</th>
                    <th className="pb-2">{t("admin.colUpdatedAt")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-subtle font-mono text-[11px] tabular-nums">
                  {rawPlans.map((plan) => (
                    <tr key={plan.id}>
                      <td className="py-2.5 pr-3 font-sans text-xs font-medium text-ink-strong">
                        {commuteNameById.get(plan.commute_id) ?? plan.commute_id}
                      </td>
                      <td className="py-2.5 pr-3 text-muted">{plan.mode}</td>
                      <td className="py-2.5 pr-3 text-ink">
                        {formatBogotaTimestamp(plan.computed_leave_at)}
                      </td>
                      <td className="py-2.5 text-faint">
                        {formatBogotaTimestamp(plan.updated_at)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Raw GTFS-RT Telemetry Inspection Table */}
        <div className="cards-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold tracking-tight text-ink-strong">
              {t("admin.gtfsrtTitle")}
            </h3>
            <span className="font-mono text-xs tabular-nums text-muted">
              {t("admin.gtfsrtCount", { count: telemetryRows.length })}
            </span>
          </div>

          {telemetryRows.length === 0 ? (
            <p className="mt-4 rounded-lg border border-line bg-subtle px-3.5 py-3 text-xs text-muted">
              {t("admin.gtfsrtEmpty")}
            </p>
          ) : (
            <div className="mt-4 overflow-x-auto">
              <table className="w-full min-w-[700px] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-line font-mono text-[10px] uppercase tracking-wider text-faint">
                    <th className="pb-2 pr-3">{t("admin.colRouteStop")}</th>
                    <th className="pb-2 pr-3">{t("admin.colDir")}</th>
                    <th className="pb-2 pr-3">{t("admin.colStatus")}</th>
                    <th className="pb-2 pr-3">{t("admin.colVehicles")}</th>
                    <th className="pb-2 pr-3">{t("admin.colDelay")}</th>
                    <th className="pb-2 pr-3">{t("admin.colAlerts")}</th>
                    <th className="pb-2">{t("admin.colPolledAt")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-subtle font-mono text-[11px] tabular-nums">
                  {telemetryRows.map((row) => {
                    const alertsCount = Array.isArray(row.active_alerts)
                      ? row.active_alerts.length
                      : 0;
                    return (
                      <tr key={`${row.route_id}:${row.direction_id}:${row.origin_stop_id}`}>
                        <td className="py-2.5 pr-3 text-ink-strong">
                          {row.route_id} <span className="text-faint">/ {row.origin_stop_id}</span>
                        </td>
                        <td className="py-2.5 pr-3 text-muted">{row.direction_id}</td>
                        <td className="py-2.5 pr-3">
                          <span
                            className={`rounded border px-1.5 py-0.5 text-[10px] uppercase ${telemetryStatusBadge(row.status)}`}
                          >
                            {row.status}
                          </span>
                        </td>
                        <td className="py-2.5 pr-3 text-ink">
                          {row.active_vehicle_count} / {row.upstream_vehicle_count}
                        </td>
                        <td className="py-2.5 pr-3 text-muted">
                          {row.live_delay_adjustment_sec > 0
                            ? `+${Math.round(row.live_delay_adjustment_sec / 60)}m`
                            : "0m"}
                        </td>
                        <td className="py-2.5 pr-3 text-muted">{alertsCount}</td>
                        <td className="py-2.5 text-faint">
                          {formatBogotaTimestamp(row.polled_at)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
