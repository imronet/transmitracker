import type { Metadata } from "next";
import Link from "next/link";
import { CALIBRATION_SIGMA_MIN_SAMPLES, type DayGroup } from "@transmitracker/core";
import {
  CalibrationObservationsTable,
  type CalibrationObservationRowView
} from "@/components/calibration-observations-table";
import { requireAuthorizedOwner } from "@/lib/auth";
import { TRANSIT_SYSTEM_LABELS } from "@/lib/commutes";
import {
  formatMinutesDecimal,
  formatSignedMinutes,
  summarizeCalibrationDashboard,
  type CommutePlanCommuteRecord,
  type CommutePlanLegRecord,
  type LegCalibrationStateRecord,
  type LegObservationRecord,
  type PlanTrackedRouteRecord,
  type PlanTrackedStopRecord
} from "@/lib/plans";
import { formatBogotaTimestamp } from "@/lib/status";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const metadata: Metadata = {
  title: "Calibration"
};

export const dynamic = "force-dynamic";

function formatDayGroupShort(dayGroup: DayGroup): string {
  switch (dayGroup) {
    case "weekday":
      return "Weekday";
    case "saturday":
      return "Saturday";
    case "sunday_holiday":
      return "Sun/Holiday";
  }
}

function formatHourBucket(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

export default async function CalibrationPage() {
  await requireAuthorizedOwner();

  const supabase = await createSupabaseServerClient();

  const [
    commutesRes,
    legsRes,
    calibrationRes,
    observationsRes,
    observationsCountRes
  ] = await Promise.all([
    supabase
      .from("commutes")
      .select(
        "id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled"
      )
      .order("enabled", { ascending: false })
      .order("name", { ascending: true }),
    supabase
      .from("commute_legs")
      .select(
        "id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes, cv_h_prior, initial_bias_min, ciclovia_surcharge_min"
      )
      .order("commute_id", { ascending: true })
      .order("seq", { ascending: true }),
    supabase
      .from("leg_calibration_state")
      .select(
        "leg_id, day_group, hour_bucket, n_valid, ewma_bias_min, robust_sigma_min, rolling_p85_min, updated_at"
      )
      .order("day_group", { ascending: true })
      .order("hour_bucket", { ascending: true }),
    supabase
      .from("leg_observations")
      .select(
        "id, plan_id, leg_id, day_group, hour_bucket, raw_minutes, sched_minutes, status, recorded_at"
      )
      .order("recorded_at", { ascending: false })
      .limit(50),
    supabase.from("leg_observations").select("*", { count: "exact", head: true })
  ]);

  const commutes = (commutesRes.data ?? []) as CommutePlanCommuteRecord[];
  const allLegs = (legsRes.data ?? []) as CommutePlanLegRecord[];
  const calibrationStates = (calibrationRes.data ?? []) as LegCalibrationStateRecord[];
  const recentObservations = (observationsRes.data ?? []) as LegObservationRecord[];
  const totalObservationsCount = observationsCountRes.count ?? recentObservations.length;

  const transitLegs = allLegs.filter((leg) => leg.leg_type === "transit");
  const routeIdList = Array.from(
    new Set(
      transitLegs
        .map((leg) => leg.route_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    )
  );
  const stopIdList = Array.from(
    new Set(
      transitLegs
        .flatMap((leg) => [leg.origin_stop_id, leg.dest_stop_id])
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    )
  );

  const [routesRes, stopsRes] = await Promise.all([
    routeIdList.length > 0
      ? supabase
          .from("tracked_routes")
          .select("route_id, short_name, system")
          .in("route_id", routeIdList)
      : Promise.resolve({ data: [] as PlanTrackedRouteRecord[] }),
    stopIdList.length > 0
      ? supabase
          .from("tracked_stops")
          .select("stop_id, code, name")
          .in("stop_id", stopIdList)
      : Promise.resolve({ data: [] as PlanTrackedStopRecord[] })
  ]);

  const routesById = new Map(
    ((routesRes.data ?? []) as PlanTrackedRouteRecord[]).map((r) => [r.route_id, r])
  );
  const stopsById = new Map(
    ((stopsRes.data ?? []) as PlanTrackedStopRecord[]).map((s) => [s.stop_id, s])
  );
  const commutesById = new Map(commutes.map((c) => [c.id, c]));
  const legById = new Map(allLegs.map((leg) => [leg.id, leg]));

  const statesByLegId = new Map<string, LegCalibrationStateRecord[]>();
  for (const state of calibrationStates) {
    const list = statesByLegId.get(state.leg_id) ?? [];
    list.push(state);
    statesByLegId.set(state.leg_id, list);
  }

  const transitLegsByCommuteId = new Map<string, CommutePlanLegRecord[]>();
  for (const leg of transitLegs) {
    const list = transitLegsByCommuteId.get(leg.commute_id) ?? [];
    list.push(leg);
    transitLegsByCommuteId.set(leg.commute_id, list);
  }

  const summary = summarizeCalibrationDashboard(
    transitLegs.map((leg) => leg.id),
    calibrationStates,
    recentObservations,
    totalObservationsCount
  );

  function buildLegDisplay(leg: CommutePlanLegRecord | undefined): {
    routeShortName: string;
    systemLabel: string;
    corridorLabel: string;
    compactLabel: string;
  } {
    if (!leg) {
      return {
        routeShortName: "?",
        systemLabel: "TRANSIT",
        corridorLabel: "Unknown leg",
        compactLabel: "Unknown leg"
      };
    }
    const route = leg.route_id ? routesById.get(leg.route_id) : undefined;
    const origin = leg.origin_stop_id ? stopsById.get(leg.origin_stop_id) : undefined;
    const dest = leg.dest_stop_id ? stopsById.get(leg.dest_stop_id) : undefined;
    const routeShortName = route?.short_name ?? leg.route_id ?? "?";
    const systemLabel = route ? TRANSIT_SYSTEM_LABELS[route.system] : "TRANSIT";
    const originName = origin?.name ?? leg.origin_stop_id ?? "?";
    const destName = dest?.name ?? leg.dest_stop_id ?? "?";
    const corridorLabel = `${originName} -> ${destName}`;
    return {
      routeShortName,
      systemLabel,
      corridorLabel,
      compactLabel: `${routeShortName} (${corridorLabel})`
    };
  }

  const observationRows: CalibrationObservationRowView[] = recentObservations.map((obs) => {
    const leg = legById.get(obs.leg_id);
    const commute = leg ? commutesById.get(leg.commute_id) : undefined;
    const display = buildLegDisplay(leg);
    const rawMinutes = Number(obs.raw_minutes);
    const schedMinutes = Number(obs.sched_minutes);

    return {
      id: obs.id,
      recordedAtLabel: formatBogotaTimestamp(obs.recorded_at),
      commuteName: commute?.name ?? "Deleted / Unknown Commute",
      legLabel: display.compactLabel,
      dayGroupLabel: formatDayGroupShort(obs.day_group),
      hourBucketLabel: formatHourBucket(obs.hour_bucket),
      rawMinutes,
      schedMinutes,
      residualMin: rawMinutes - schedMinutes,
      status: obs.status
    };
  });

  const commutesWithTransitLegs = commutes.filter(
    (commute) => (transitLegsByCommuteId.get(commute.id)?.length ?? 0) > 0
  );

  return (
    <div className="space-y-6">
      {/* Header Strip */}
      <div className="flex flex-col gap-3 border-b border-[#262626] pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-[#71717A]">
            EWMA + MAD Telemetry / Empirical Leg Calibration
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-[#F5F5F5]">
            Calibration History
          </h1>
        </div>

        <span className="self-start rounded-md border border-[#262626] bg-[#111111] px-2.5 py-1 font-mono text-xs tabular-nums text-[#A1A1AA] sm:self-auto">
          Robust sigma threshold: {CALIBRATION_SIGMA_MIN_SAMPLES} valid obs
        </span>
      </div>

      {/* Top Summary Metrics */}
      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-[#262626] bg-[#111111] p-4 font-mono tabular-nums">
          <p className="text-[10px] uppercase tracking-wider text-[#71717A]">
            Tracked Transit Legs
          </p>
          <p className="mt-1.5 text-2xl font-semibold text-[#F5F5F5]">
            {summary.totalTransitLegs}
          </p>
          <p className="mt-1 text-[11px] text-[#71717A]">
            Across {commutesWithTransitLegs.length} commutes
          </p>
        </div>

        <div className="rounded-xl border border-[#262626] bg-[#111111] p-4 font-mono tabular-nums">
          <p className="text-[10px] uppercase tracking-wider text-[#71717A]">Calibrated Legs</p>
          <p className="mt-1.5 text-2xl font-semibold text-emerald-300">
            {summary.calibratedLegsCount}
            <span className="ml-1.5 text-sm font-normal text-[#71717A]">
              / {summary.totalTransitLegs}
            </span>
          </p>
          <p className="mt-1 text-[11px] text-[#71717A]">
            n_valid &gt;= {summary.minSamplesThreshold} ({summary.warmingLegsCount} warming up)
          </p>
        </div>

        <div className="rounded-xl border border-[#262626] bg-[#111111] p-4 font-mono tabular-nums">
          <p className="text-[10px] uppercase tracking-wider text-[#71717A]">
            Observations Recorded
          </p>
          <p className="mt-1.5 text-2xl font-semibold text-[#F5F5F5]">
            {summary.totalObservationsCount}
          </p>
          <p className="mt-1 text-[11px] text-[#71717A]">
            Showing latest {recentObservations.length} below
          </p>
        </div>

        <div className="rounded-xl border border-[#262626] bg-[#111111] p-4 font-mono tabular-nums">
          <p className="text-[10px] uppercase tracking-wider text-[#71717A]">
            Recent Classifications
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
            <span className="rounded border border-emerald-900/80 bg-emerald-950/40 px-2 py-0.5 text-emerald-300">
              Accepted: {summary.statusCounts.accepted}
            </span>
            <span className="rounded border border-amber-900/80 bg-amber-950/40 px-2 py-0.5 text-amber-300">
              Clamped: {summary.statusCounts.clamped}
            </span>
            <span className="rounded border border-rose-900/80 bg-rose-950/40 px-2 py-0.5 text-rose-300">
              Rejected: {summary.statusCounts.rejected_outlier}
            </span>
          </div>
        </div>
      </section>

      {/* Per-Leg Calibration State Cards Grouped by Commute */}
      <section className="space-y-4">
        <div>
          <h2 className="text-base font-semibold tracking-tight text-[#F5F5F5]">
            Per-Leg Calibration State
          </h2>
          <p className="mt-0.5 text-xs text-[#A1A1AA]">
            EWMA travel-time bias, MAD robust sigma, and rolling P85 per transit leg and time bucket
          </p>
        </div>

        {commutesWithTransitLegs.length === 0 ? (
          <div className="rounded-xl border border-[#262626] bg-[#111111] p-5 text-xs leading-relaxed text-[#A1A1AA]">
            No transit legs configured yet.{" "}
            <Link
              href="/commutes/new"
              className="text-[#EDE9DD] underline underline-offset-4 hover:text-[#F5F5F5]"
            >
              Add a commute with TransMilenio or SITP transit legs
            </Link>{" "}
            to start tracking personal travel-time calibration.
          </div>
        ) : (
          <div className="space-y-4">
            {commutesWithTransitLegs.map((commute) => {
              const legs = transitLegsByCommuteId.get(commute.id) ?? [];

              return (
                <article
                  key={commute.id}
                  className="rounded-xl border border-[#262626] bg-[#111111] p-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F1F1F] pb-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold tracking-tight text-[#F5F5F5]">
                        {commute.name}
                      </h3>
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider ${
                          commute.enabled
                            ? "border-emerald-900/70 bg-emerald-950/35 text-emerald-300"
                            : "border-[#323232] bg-[#141414] text-[#A1A1AA]"
                        }`}
                      >
                        {commute.enabled ? "ENABLED" : "PAUSED"}
                      </span>
                    </div>
                    <Link
                      href={`/commutes/${commute.id}/simulator`}
                      className="font-mono text-[11px] text-emerald-300 transition hover:text-emerald-200"
                    >
                      Simulate What-If -&gt;
                    </Link>
                  </div>

                  <div className="mt-4 space-y-3">
                    {legs.map((leg) => {
                      const display = buildLegDisplay(leg);
                      const states = statesByLegId.get(leg.id) ?? [];
                      const bestN = states.reduce((acc, s) => Math.max(acc, s.n_valid), 0);
                      const isCalibrated = bestN >= CALIBRATION_SIGMA_MIN_SAMPLES;

                      return (
                        <div
                          key={leg.id}
                          className="rounded-lg border border-[#222222] bg-[#0A0A0A] p-4"
                        >
                          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                              <span className="font-mono text-[10px] tabular-nums text-[#71717A]">
                                Leg #{leg.seq}
                              </span>
                              <span className="rounded border border-emerald-900/70 bg-emerald-950/30 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                                {display.systemLabel}
                              </span>
                              <span className="font-mono text-xs font-semibold text-[#F5F5F5]">
                                {display.routeShortName}
                              </span>
                              <span className="truncate text-xs text-[#EDE9DD]">
                                {display.corridorLabel}
                              </span>
                            </div>

                            <span
                              className={`self-start rounded-md border px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider sm:self-auto ${
                                isCalibrated
                                  ? "border-emerald-900/80 bg-emerald-950/40 text-emerald-300"
                                  : "border-amber-900/80 bg-amber-950/35 text-amber-300"
                              }`}
                            >
                              {isCalibrated
                                ? `Calibrated (${bestN} obs)`
                                : `Theoretical (${bestN}/${CALIBRATION_SIGMA_MIN_SAMPLES} obs)`}
                            </span>
                          </div>

                          {states.length === 0 ? (
                            <p className="mt-3 border-t border-[#1A1A1A] pt-2.5 text-xs text-[#71717A]">
                              No empirical observations recorded for this leg yet. Using GTFS
                              scheduled runtime plus system prior uncertainty until Telegram
                              check-ins (<span className="font-mono text-[#A1A1AA]">Boarded</span>{" "}
                              / <span className="font-mono text-[#A1A1AA]">Alighted</span>) are
                              logged.
                            </p>
                          ) : (
                            <div className="mt-3 space-y-2 border-t border-[#1A1A1A] pt-3">
                              {states.map((state) => {
                                const bucketCalibrated =
                                  state.n_valid >= CALIBRATION_SIGMA_MIN_SAMPLES;
                                const ewmaBias = Number(state.ewma_bias_min);
                                const robustSigma = Number(state.robust_sigma_min);
                                const rollingP85 =
                                  state.rolling_p85_min !== null
                                    ? Number(state.rolling_p85_min)
                                    : null;

                                return (
                                  <div
                                    key={`${state.leg_id}-${state.day_group}-${state.hour_bucket}`}
                                    className="grid grid-cols-2 gap-3 rounded-md border border-[#1E1E1E] bg-[#111111] px-3 py-2.5 font-mono text-xs tabular-nums sm:grid-cols-6"
                                  >
                                    <div>
                                      <p className="text-[10px] uppercase text-[#71717A]">Bucket</p>
                                      <p className="mt-0.5 text-[#F5F5F5]">
                                        {formatDayGroupShort(state.day_group)}{" "}
                                        {formatHourBucket(state.hour_bucket)}
                                      </p>
                                    </div>
                                    <div>
                                      <p className="text-[10px] uppercase text-[#71717A]">
                                        n_valid
                                      </p>
                                      <p
                                        className={`mt-0.5 font-medium ${
                                          bucketCalibrated
                                            ? "text-emerald-300"
                                            : "text-amber-300"
                                        }`}
                                      >
                                        {state.n_valid} / {CALIBRATION_SIGMA_MIN_SAMPLES}
                                      </p>
                                    </div>
                                    <div>
                                      <p className="text-[10px] uppercase text-[#71717A]">
                                        EWMA Bias
                                      </p>
                                      <p
                                        className={`mt-0.5 font-medium ${
                                          ewmaBias > 0.05
                                            ? "text-amber-300"
                                            : ewmaBias < -0.05
                                              ? "text-emerald-300"
                                              : "text-[#EDE9DD]"
                                        }`}
                                      >
                                        {formatSignedMinutes(ewmaBias)}
                                      </p>
                                    </div>
                                    <div>
                                      <p className="text-[10px] uppercase text-[#71717A]">
                                        Robust Sigma
                                      </p>
                                      <p className="mt-0.5 text-[#EDE9DD]">
                                        {formatMinutesDecimal(robustSigma)}
                                      </p>
                                    </div>
                                    <div>
                                      <p className="text-[10px] uppercase text-[#71717A]">
                                        Rolling P85
                                      </p>
                                      <p className="mt-0.5 text-[#EDE9DD]">
                                        {rollingP85 !== null
                                          ? formatMinutesDecimal(rollingP85)
                                          : "--"}
                                      </p>
                                    </div>
                                    <div>
                                      <p className="text-[10px] uppercase text-[#71717A]">
                                        Updated (COT)
                                      </p>
                                      <p className="mt-0.5 text-[11px] text-[#A1A1AA]">
                                        {formatBogotaTimestamp(state.updated_at)}
                                      </p>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Recent Observations Log */}
      <section className="rounded-xl border border-[#262626] bg-[#111111] p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-[#F5F5F5]">
              Recent Leg Observations (Latest 50)
            </h2>
            <p className="mt-0.5 text-xs text-[#A1A1AA]">
              Audit trail of observed vs scheduled transit durations classified by the EWMA/MAD
              sanity gate and winsorizer
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-[#71717A]">
            {recentObservations.length} loaded / {summary.totalObservationsCount} total
          </span>
        </div>

        <CalibrationObservationsTable rows={observationRows} />
      </section>
    </div>
  );
}
