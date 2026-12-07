import type { Metadata } from "next";
import Link from "next/link";
import { CommuteCardActions } from "@/components/commute-card-actions";
import { requireAuthorizedOwner } from "@/lib/auth";
import {
  DAY_OF_WEEK_SPECS,
  formatActiveDaysSummary,
  secondsToClock,
  TRANSIT_SYSTEM_LABELS,
  type LegType,
  type TransitSystem
} from "@/lib/commutes";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const metadata: Metadata = {
  title: "Commutes"
};

export const dynamic = "force-dynamic";

interface CommuteRecord {
  id: string;
  name: string;
  target_arrival_sec: number;
  active_days_mask: number;
  safety_margin_min: number;
  z_skew: number | string;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

interface CommuteLegRecord {
  id: string;
  commute_id: string;
  seq: number;
  leg_type: LegType;
  route_id: string | null;
  origin_stop_id: string | null;
  dest_stop_id: string | null;
  default_minutes: number | string;
}

interface TrackedRouteLookup {
  route_id: string;
  short_name: string;
  system: TransitSystem;
}

interface TrackedStopLookup {
  stop_id: string;
  code: string | null;
  name: string;
}

interface RouteLegProfileTuple {
  route_id: string;
  origin_stop_id: string;
  dest_stop_id: string;
}

function formatMinutesCompact(value: number | string): string {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return "0m";
  }
  return Number.isInteger(num) ? `${num}m` : `${num.toFixed(1)}m`;
}

function profileTupleKey(routeId: string, originStopId: string, destStopId: string): string {
  return `${routeId}|${originStopId}|${destStopId}`;
}

export default async function CommutesPage() {
  await requireAuthorizedOwner();

  const supabase = await createSupabaseServerClient();

  const [commutesRes, legsRes] = await Promise.all([
    supabase
      .from("commutes")
      .select(
        "id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled, created_at, updated_at"
      )
      .order("enabled", { ascending: false })
      .order("target_arrival_sec", { ascending: true })
      .order("name", { ascending: true }),
    supabase
      .from("commute_legs")
      .select(
        "id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes"
      )
      .order("commute_id", { ascending: true })
      .order("seq", { ascending: true })
  ]);

  const commutes = (commutesRes.data ?? []) as CommuteRecord[];
  const allLegs = (legsRes.data ?? []) as CommuteLegRecord[];

  const legsByCommuteId = new Map<string, CommuteLegRecord[]>();
  const referencedRouteIds = new Set<string>();
  const referencedStopIds = new Set<string>();

  for (const leg of allLegs) {
    const list = legsByCommuteId.get(leg.commute_id) ?? [];
    list.push(leg);
    legsByCommuteId.set(leg.commute_id, list);

    if (leg.route_id) {
      referencedRouteIds.add(leg.route_id);
    }
    if (leg.origin_stop_id) {
      referencedStopIds.add(leg.origin_stop_id);
    }
    if (leg.dest_stop_id) {
      referencedStopIds.add(leg.dest_stop_id);
    }
  }

  const routeIdList = Array.from(referencedRouteIds);
  const stopIdList = Array.from(referencedStopIds);

  const [routesRes, stopsRes, profilesRes] = await Promise.all([
    routeIdList.length > 0
      ? supabase
          .from("tracked_routes")
          .select("route_id, short_name, system")
          .in("route_id", routeIdList)
      : Promise.resolve({ data: [] as TrackedRouteLookup[] }),
    stopIdList.length > 0
      ? supabase
          .from("tracked_stops")
          .select("stop_id, code, name")
          .in("stop_id", stopIdList)
      : Promise.resolve({ data: [] as TrackedStopLookup[] }),
    routeIdList.length > 0
      ? supabase
          .from("route_leg_profiles")
          .select("route_id, origin_stop_id, dest_stop_id")
          .in("route_id", routeIdList)
      : Promise.resolve({ data: [] as RouteLegProfileTuple[] })
  ]);

  const routesById = new Map(
    ((routesRes.data ?? []) as TrackedRouteLookup[]).map((r) => [r.route_id, r])
  );
  const stopsById = new Map(
    ((stopsRes.data ?? []) as TrackedStopLookup[]).map((s) => [s.stop_id, s])
  );
  const syncedProfileTuples = new Set(
    ((profilesRes.data ?? []) as RouteLegProfileTuple[]).map((p) =>
      profileTupleKey(p.route_id, p.origin_stop_id, p.dest_stop_id)
    )
  );

  const enabledCount = commutes.filter((c) => c.enabled).length;

  return (
    <div className="space-y-6">
      {/* Header Strip */}
      <div className="flex flex-col gap-3 border-b border-[#262626] pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-[#71717A]">
            Multi-Leg Commute Rules / GTFS Pattern Builder
          </p>
          <div className="mt-1 flex flex-wrap items-baseline gap-3">
            <h1 className="text-2xl font-semibold tracking-tight text-[#F5F5F5]">Commutes</h1>
            <span className="font-mono text-xs tabular-nums text-[#A1A1AA]">
              {enabledCount} active / {commutes.length} total
            </span>
          </div>
        </div>

        <Link
          href="/commutes/new"
          className="inline-flex shrink-0 items-center justify-center rounded-lg border border-[#323232] bg-[#EDE9DD] px-4 py-2 text-xs font-semibold text-[#000000] transition hover:bg-[#F5F5F5] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500"
        >
          + New Commute
        </Link>
      </div>

      {commutes.length === 0 ? (
        <section className="rounded-xl border border-[#262626] bg-[#111111] p-6 sm:p-8">
          <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-[#71717A]">
            Empty Schedule
          </p>
          <h2 className="mt-2 text-lg font-semibold tracking-tight text-[#F5F5F5]">
            No commutes configured yet
          </h2>
          <p className="mt-2 max-w-xl text-sm leading-relaxed text-[#A1A1AA]">
            Define your door-to-door Bogota commutes with walk, TransMilenio/SITP transit, and
            transfer legs. Once saved, the Plane 3 worker extracts stop-to-stop GTFS profiles on the
            next sync and evaluates deterministic departure alerts automatically.
          </p>
          <div className="mt-5">
            <Link
              href="/commutes/new"
              className="inline-flex items-center rounded-lg border border-[#323232] bg-[#EDE9DD] px-4 py-2 text-xs font-semibold text-[#000000] transition hover:bg-[#F5F5F5]"
            >
              + Create First Commute
            </Link>
          </div>
        </section>
      ) : (
        <div className="space-y-4">
          {commutes.map((commute) => {
            const legs = legsByCommuteId.get(commute.id) ?? [];
            const transitLegs = legs.filter((leg) => leg.leg_type === "transit");
            const allProfilesSynced =
              transitLegs.length > 0 &&
              transitLegs.every(
                (leg) =>
                  leg.route_id !== null &&
                  leg.origin_stop_id !== null &&
                  leg.dest_stop_id !== null &&
                  syncedProfileTuples.has(
                    profileTupleKey(leg.route_id, leg.origin_stop_id, leg.dest_stop_id)
                  )
              );

            const legSummaries = legs.map((leg) => {
              if (leg.leg_type === "walk") {
                return `Walk ${formatMinutesCompact(leg.default_minutes)}`;
              }
              if (leg.leg_type === "transfer") {
                return `Transfer ${formatMinutesCompact(leg.default_minutes)}`;
              }
              const route = leg.route_id ? routesById.get(leg.route_id) : undefined;
              const originStop = leg.origin_stop_id ? stopsById.get(leg.origin_stop_id) : undefined;
              const destStop = leg.dest_stop_id ? stopsById.get(leg.dest_stop_id) : undefined;
              const sysLabel = route ? TRANSIT_SYSTEM_LABELS[route.system] : "TRANSIT";
              const routeLabel = route?.short_name ?? leg.route_id ?? "?";
              const originLabel = originStop?.name ?? leg.origin_stop_id ?? "?";
              const destLabel = destStop?.name ?? leg.dest_stop_id ?? "?";
              return `[${sysLabel}] ${routeLabel} (${originLabel} -> ${destLabel})`;
            });

            return (
              <article
                key={commute.id}
                className="rounded-xl border border-[#262626] bg-[#111111] p-5"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-base font-semibold tracking-tight text-[#F5F5F5]">
                        {commute.name}
                      </h2>
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[10px] tracking-wider ${
                          commute.enabled
                            ? "border-emerald-900/80 bg-emerald-950/40 text-emerald-300"
                            : "border-[#323232] bg-[#141414] text-[#A1A1AA]"
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 rounded-full ${
                            commute.enabled ? "bg-emerald-400" : "bg-[#71717A]"
                          }`}
                        />
                        {commute.enabled ? "ENABLED" : "PAUSED"}
                      </span>

                      {transitLegs.length > 0 ? (
                        <span
                          className={`rounded-md border px-2 py-0.5 font-mono text-[10px] tracking-wider ${
                            allProfilesSynced
                              ? "border-emerald-900/70 bg-emerald-950/30 text-emerald-300"
                              : "border-amber-900/80 bg-amber-950/35 text-amber-300"
                          }`}
                        >
                          {allProfilesSynced ? "Profiles synced" : "Pending next GTFS sync"}
                        </span>
                      ) : (
                        <span className="rounded-md border border-[#262626] bg-[#0A0A0A] px-2 py-0.5 font-mono text-[10px] text-[#71717A]">
                          Walk / transfer only
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono text-xs tabular-nums text-[#A1A1AA]">
                      <span>
                        Arrive{" "}
                        <strong className="font-semibold text-[#F5F5F5]">
                          {secondsToClock(commute.target_arrival_sec)}
                        </strong>{" "}
                        COT
                      </span>
                      <span>Margin {commute.safety_margin_min}m</span>
                      <span>z_skew {Number(commute.z_skew).toFixed(2)}</span>
                      <span className="text-[#71717A]">
                        {formatActiveDaysSummary(commute.active_days_mask)}
                      </span>
                    </div>
                  </div>

                  {/* Active Day Pills S M T W T F S */}
                  <div
                    className="flex shrink-0 items-center gap-1"
                    aria-label={`Active days: ${formatActiveDaysSummary(commute.active_days_mask)}`}
                  >
                    {DAY_OF_WEEK_SPECS.map((day) => {
                      const active = (commute.active_days_mask & day.bit) !== 0;
                      return (
                        <span
                          key={day.dayOfWeek}
                          title={day.label}
                          className={`inline-flex h-6 w-6 items-center justify-center rounded border font-mono text-[10px] ${
                            active
                              ? "border-emerald-800/80 bg-emerald-950/40 font-semibold text-emerald-300"
                              : "border-[#222222] bg-[#0A0A0A] text-[#52525B]"
                          }`}
                        >
                          {day.letter}
                        </span>
                      );
                    })}
                  </div>
                </div>

                {/* Ordered Leg Chain Summary */}
                <div className="mt-4 rounded-lg border border-[#222222] bg-[#0A0A0A] px-3.5 py-2.5">
                  <p className="font-mono text-[10px] uppercase tracking-wider text-[#71717A]">
                    Leg Chain ({legs.length})
                  </p>
                  <p className="mt-1 font-mono text-xs leading-relaxed text-[#EDE9DD]">
                    {legSummaries.length > 0 ? legSummaries.join(" -> ") : "No legs configured"}
                  </p>
                </div>

                {/* Quick Actions */}
                <div className="mt-4 border-t border-[#1F1F1F] pt-3.5">
                  <CommuteCardActions
                    commuteId={commute.id}
                    commuteName={commute.name}
                    enabled={commute.enabled}
                  />
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
