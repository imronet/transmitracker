import type { Metadata } from "next";
import Link from "next/link";
import { formatLocalClock, resolveServiceDay, toBogotaDateParts, type HolidayOverride } from "@transmitracker/core";
import { TelegramPairingPanel } from "@/components/telegram-pairing-panel";
import { requireAuthorizedOwner } from "@/lib/auth";
import {
  classifyWorkerHeartbeat,
  EXPECTED_WORKERS,
  formatBogotaTimestamp,
  formatChannelDestination,
  formatShortSha256,
  type WorkerHealthStatus
} from "@/lib/status";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const metadata: Metadata = {
  title: "Overview"
};

export const dynamic = "force-dynamic";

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

interface CommuteSummaryRecord {
  id: string;
  enabled: boolean;
}

interface CommutePlanRecord {
  id: string;
  mode: string;
  computed_leave_at: string;
  service_date: string;
}

interface NotificationChannelRecord {
  id: string;
  type: string;
  destination_json: unknown;
  verified: boolean;
  active: boolean;
  pairing_expires_at: string | null;
  last_error: string | null;
  updated_at: string;
}

interface HolidayOverrideRecord {
  holiday_date: string;
  is_holiday: boolean;
  reason: string;
  ciclovia_override: boolean | null;
}

function workerBadgeClasses(status: WorkerHealthStatus): string {
  switch (status) {
    case "healthy":
      return "border-emerald-900/80 bg-emerald-950/40 text-emerald-300";
    case "stale":
      return "border-amber-900/80 bg-amber-950/40 text-amber-300";
    case "missing":
      return "border-rose-900/80 bg-rose-950/40 text-rose-300";
  }
}

function workerDotClasses(status: WorkerHealthStatus): string {
  switch (status) {
    case "healthy":
      return "bg-emerald-400";
    case "stale":
      return "bg-amber-400";
    case "missing":
      return "bg-rose-500";
  }
}

function workerStatusLabel(status: WorkerHealthStatus): string {
  switch (status) {
    case "healthy":
      return "LIVE";
    case "stale":
      return "STALE";
    case "missing":
      return "OFFLINE";
  }
}

function dayGroupLabel(dayGroup: string): string {
  switch (dayGroup) {
    case "weekday":
      return "WEEKDAY";
    case "saturday":
      return "SATURDAY";
    case "sunday_holiday":
      return "SUNDAY / HOLIDAY";
    default:
      return dayGroup.toUpperCase();
  }
}

export default async function OverviewPage() {
  await requireAuthorizedOwner();

  const now = new Date();
  const bogotaNow = toBogotaDateParts(now);
  const supabase = await createSupabaseServerClient();

  const [
    snapshotRes,
    routesCountRes,
    stopsCountRes,
    patternsCountRes,
    heartbeatsRes,
    commutesRes,
    plansRes,
    channelsRes,
    overridesRes
  ] = await Promise.all([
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
      .from("worker_heartbeats")
      .select("worker_name, last_seen_at, gtfs_rt_live, gtfs_version")
      .order("worker_name", { ascending: true }),
    supabase.from("commutes").select("id, enabled"),
    supabase
      .from("commute_plans_today")
      .select("id, mode, computed_leave_at, service_date")
      .eq("service_date", bogotaNow.isoDate),
    supabase
      .from("notification_channels")
      .select("id, type, destination_json, verified, active, pairing_expires_at, last_error, updated_at")
      .order("updated_at", { ascending: false }),
    supabase
      .from("holiday_overrides")
      .select("holiday_date, is_holiday, reason, ciclovia_override")
      .eq("holiday_date", bogotaNow.isoDate)
  ]);

  const snapshot = snapshotRes.data ?? null;
  const routesCount = routesCountRes.count ?? 0;
  const stopsCount = stopsCountRes.count ?? 0;
  const patternsCount = patternsCountRes.count ?? 0;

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

  const healthyWorkersCount = workerRows.filter((w) => w.classification.status === "healthy").length;

  const commutes = (commutesRes.data ?? []) as CommuteSummaryRecord[];
  const enabledCommutesCount = commutes.filter((c) => c.enabled).length;

  const plansToday = (plansRes.data ?? []) as CommutePlanRecord[];
  const calibratedPlansCount = plansToday.filter((p) => p.mode === "calibrated_schedule").length;
  const theoreticalPlansCount = plansToday.filter((p) => p.mode === "theoretical_schedule").length;
  const inactivePlansCount = plansToday.filter((p) => p.mode === "inactive_service").length;

  const channels = (channelsRes.data ?? []) as NotificationChannelRecord[];
  const verifiedTelegramCount = channels.filter(
    (ch) => ch.type === "telegram" && ch.verified && ch.active
  ).length;

  const holidayOverrides: HolidayOverride[] = (
    (overridesRes.data ?? []) as HolidayOverrideRecord[]
  ).map((o) => ({
    holidayDate: o.holiday_date,
    isHoliday: o.is_holiday,
    reason: o.reason,
    cicloviaOverride: o.ciclovia_override
  }));
  const serviceDay = resolveServiceDay(bogotaNow.isoDate, holidayOverrides);

  return (
    <div className="space-y-6">
      {/* Header Strip */}
      <div className="flex flex-col gap-3 border-b border-[#262626] pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-[#71717A]">
            System Status / Plane 1 + 2 + 3
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-[#F5F5F5]">
            Overview
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-2 font-mono text-xs tabular-nums">
          <span className="rounded-md border border-[#262626] bg-[#111111] px-2.5 py-1 text-[#EDE9DD]">
            {bogotaNow.isoDate} {formatLocalClock(bogotaNow.secondsOfDay)} COT
          </span>
          <span className="rounded-md border border-[#262626] bg-[#111111] px-2.5 py-1 text-[#A1A1AA]">
            {dayGroupLabel(serviceDay.dayGroup)}
          </span>
        </div>
      </div>

      {/* Primary Grid: GTFS Snapshot + Commutes Summary */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Active GTFS Snapshot Card */}
        <section className="rounded-xl border border-[#262626] bg-[#111111] p-5">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold tracking-tight text-[#F5F5F5]">
              Active GTFS Snapshot
            </h2>
            {snapshot ? (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-emerald-900/80 bg-emerald-950/40 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
                ACTIVE
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-900/80 bg-amber-950/40 px-2 py-0.5 font-mono text-[11px] text-amber-300">
                <span className="h-1.5 w-1.5 rounded-full bg-amber-400" aria-hidden="true" />
                NOT SYNCED
              </span>
            )}
          </div>

          {snapshot ? (
            <dl className="mt-4 grid grid-cols-2 gap-3 text-xs">
              <div className="rounded-lg border border-[#262626] bg-[#0A0A0A] px-3 py-2.5">
                <dt className="font-mono text-[10px] uppercase tracking-wider text-[#71717A]">
                  Version Date
                </dt>
                <dd className="mt-1 font-mono text-sm font-medium tabular-nums text-[#F5F5F5]">
                  {snapshot.version_date}
                </dd>
              </div>
              <div className="rounded-lg border border-[#262626] bg-[#0A0A0A] px-3 py-2.5">
                <dt className="font-mono text-[10px] uppercase tracking-wider text-[#71717A]">
                  SHA-256 Prefix
                </dt>
                <dd className="mt-1 font-mono text-sm font-medium tabular-nums text-[#EDE9DD]">
                  {formatShortSha256(snapshot.sha256)}
                </dd>
              </div>
              <div className="col-span-2 rounded-lg border border-[#262626] bg-[#0A0A0A] px-3 py-2.5">
                <dt className="font-mono text-[10px] uppercase tracking-wider text-[#71717A]">
                  Loaded At (America/Bogota)
                </dt>
                <dd className="mt-1 font-mono text-xs tabular-nums text-[#EDE9DD]">
                  {formatBogotaTimestamp(snapshot.loaded_at)}
                </dd>
              </div>
            </dl>
          ) : (
            <p className="mt-4 rounded-lg border border-[#262626] bg-[#0A0A0A] px-3.5 py-3 text-xs leading-relaxed text-[#A1A1AA]">
              No active GTFS snapshot recorded yet. Run the Plane 3 worker GTFS sync to populate
              tracked routes, stops, and patterns.
            </p>
          )}

          <div className="mt-4 grid grid-cols-3 gap-2.5">
            <div className="rounded-lg border border-[#262626] bg-[#141414] px-3 py-2.5">
              <p className="font-mono text-[10px] uppercase tracking-wider text-[#71717A]">
                Routes
              </p>
              <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-[#F5F5F5]">
                {routesCount}
              </p>
            </div>
            <div className="rounded-lg border border-[#262626] bg-[#141414] px-3 py-2.5">
              <p className="font-mono text-[10px] uppercase tracking-wider text-[#71717A]">
                Stops
              </p>
              <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-[#F5F5F5]">
                {stopsCount}
              </p>
            </div>
            <div className="rounded-lg border border-[#262626] bg-[#141414] px-3 py-2.5">
              <p className="font-mono text-[10px] uppercase tracking-wider text-[#71717A]">
                Patterns
              </p>
              <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-[#F5F5F5]">
                {patternsCount}
              </p>
            </div>
          </div>
        </section>

        {/* Active Commutes & Today's Plans Summary Card */}
        <section className="flex flex-col justify-between rounded-xl border border-[#262626] bg-[#111111] p-5">
          <div>
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold tracking-tight text-[#F5F5F5]">
                Commutes &amp; Today&apos;s Plans
              </h2>
              <span className="font-mono text-[11px] tabular-nums text-[#71717A]">
                {bogotaNow.isoDate}
              </span>
            </div>

            <div className="mt-4 grid grid-cols-2 gap-3">
              <div className="rounded-lg border border-[#262626] bg-[#0A0A0A] px-3.5 py-3">
                <p className="font-mono text-[10px] uppercase tracking-wider text-[#71717A]">
                  Active Commutes
                </p>
                <p className="mt-1 font-mono text-2xl font-semibold tabular-nums text-[#F5F5F5]">
                  {enabledCommutesCount}
                  <span className="ml-1 text-sm font-normal text-[#71717A]">
                    / {commutes.length}
                  </span>
                </p>
              </div>
              <div className="rounded-lg border border-[#262626] bg-[#0A0A0A] px-3.5 py-3">
                <p className="font-mono text-[10px] uppercase tracking-wider text-[#71717A]">
                  Plans Evaluated
                </p>
                <p className="mt-1 font-mono text-2xl font-semibold tabular-nums text-[#F5F5F5]">
                  {plansToday.length}
                </p>
              </div>
            </div>

            {commutes.length === 0 ? (
              <p className="mt-4 rounded-lg border border-[#262626] bg-[#0A0A0A] px-3.5 py-3 text-xs leading-relaxed text-[#A1A1AA]">
                No commutes configured yet.{" "}
                <Link href="/commutes/new" className="text-[#EDE9DD] underline underline-offset-4 hover:text-[#F5F5F5]">
                  Create your first commute
                </Link>{" "}
                to start deterministic departure alerts.
              </p>
            ) : (
              <div className="mt-4 flex flex-wrap gap-2 font-mono text-[11px] tabular-nums">
                <span className="rounded-md border border-emerald-900/70 bg-emerald-950/30 px-2.5 py-1 text-emerald-300">
                  Calibrated: {calibratedPlansCount}
                </span>
                <span className="rounded-md border border-amber-900/70 bg-amber-950/30 px-2.5 py-1 text-amber-300">
                  Theoretical: {theoreticalPlansCount}
                </span>
                <span className="rounded-md border border-rose-900/70 bg-rose-950/30 px-2.5 py-1 text-rose-300">
                  Inactive: {inactivePlansCount}
                </span>
              </div>
            )}
          </div>

          <div className="mt-4 flex items-center justify-between border-t border-[#262626] pt-3 font-mono text-[11px] text-[#71717A]">
            <span>Service day source: {serviceDay.source}</span>
            <span>{serviceDay.isHoliday ? "Holiday active" : "Regular service"}</span>
          </div>
        </section>
      </div>

      {/* Worker Health Card */}
      <section className="rounded-xl border border-[#262626] bg-[#111111] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-[#F5F5F5]">
              Worker Health
            </h2>
            <p className="mt-0.5 text-xs text-[#A1A1AA]">
              Plane 3 heartbeat telemetry from public.worker_heartbeats
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-[#A1A1AA]">
            {healthyWorkersCount} / {workerRows.length} live
          </span>
        </div>

        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          {workerRows.map(({ spec, row, classification }) => (
            <div
              key={spec.workerName}
              className="rounded-lg border border-[#262626] bg-[#0A0A0A] p-3.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate font-mono text-xs font-medium text-[#F5F5F5]">
                    {spec.workerName}
                  </p>
                  <p className="mt-0.5 text-[11px] text-[#71717A]">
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
                  {workerStatusLabel(classification.status)}
                </span>
              </div>

              <div className="mt-3 flex items-center justify-between border-t border-[#1C1C1C] pt-2.5 font-mono text-[11px] tabular-nums text-[#A1A1AA]">
                <span>{classification.ageLabel}</span>
                <span className="text-[#71717A]">
                  {row ? formatBogotaTimestamp(row.last_seen_at) : "No heartbeat"}
                </span>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Notification Channels Card */}
      <section className="rounded-xl border border-[#262626] bg-[#111111] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-[#F5F5F5]">
              Notification Channels
            </h2>
            <p className="mt-0.5 text-xs text-[#A1A1AA]">
              Verified Telegram destinations and one-time pairing codes
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-[#A1A1AA]">
            {verifiedTelegramCount} verified Telegram
          </span>
        </div>

        {channels.length === 0 ? (
          <p className="mt-4 rounded-lg border border-[#262626] bg-[#0A0A0A] px-3.5 py-3 text-xs leading-relaxed text-[#A1A1AA]">
            No notification channels paired yet. Generate a one-time Telegram pairing code below and
            send it to your bot.
          </p>
        ) : (
          <div className="mt-4 space-y-2.5">
            {channels.map((channel) => {
              const formatted = formatChannelDestination(channel.type, channel.destination_json);
              const badgeClass =
                channel.verified && channel.active
                  ? "border-emerald-900/80 bg-emerald-950/40 text-emerald-300"
                  : !channel.active
                    ? "border-rose-900/80 bg-rose-950/40 text-rose-300"
                    : "border-amber-900/80 bg-amber-950/40 text-amber-300";
              const statusText =
                channel.verified && channel.active
                  ? "VERIFIED"
                  : !channel.active
                    ? "INACTIVE"
                    : "PENDING PAIR";

              return (
                <div
                  key={channel.id}
                  className="flex flex-col gap-2 rounded-lg border border-[#262626] bg-[#0A0A0A] px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-medium uppercase text-[#EDE9DD]">
                        {channel.type}
                      </span>
                      <span className="text-xs text-[#F5F5F5]">{formatted.label}</span>
                      <span className="font-mono text-[11px] tabular-nums text-[#71717A]">
                        {formatted.maskedTarget}
                      </span>
                    </div>
                    {channel.last_error ? (
                      <p className="mt-1 truncate font-mono text-[11px] text-rose-300">
                        Last error: {channel.last_error}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="font-mono text-[11px] tabular-nums text-[#71717A]">
                      {formatBogotaTimestamp(channel.updated_at)}
                    </span>
                    <span
                      className={`rounded-md border px-2 py-0.5 font-mono text-[10px] tracking-wider ${badgeClass}`}
                    >
                      {statusText}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <TelegramPairingPanel />
      </section>
    </div>
  );
}
