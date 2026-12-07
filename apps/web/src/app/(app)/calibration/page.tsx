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
      <div className="flex flex-col gap-3 border-b border-line pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-faint">
            EWMA + MAD Telemetry / Empirical Leg Calibration
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink-strong">
            Calibration History
          </h1>
        </div>

        <span className="self-start rounded-md border border-line bg-surface px-2.5 py-1 font-mono text-xs tabular-nums text-muted sm:self-auto">
          Robust sigma threshold: {CALIBRATION_SIGMA_MIN_SAMPLES} valid obs
        </span>
      </div>

      {/* Top Summary Metrics */}
      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-line bg-surface p-4 font-mono tabular-nums">
          <p className="text-[10px] uppercase tracking-wider text-faint">
            Tracked Transit Legs
          </p>
          <p className="mt-1.5 text-2xl font-semibold text-ink-strong">
            {summary.totalTransitLegs}
          </p>
          <p className="mt-1 text-[11px] text-faint">
            Across {commutesWithTransitLegs.length} commutes
          </p>
        </div>

        <div className="rounded-xl border border-line bg-surface p-4 font-mono tabular-nums">
          <p className="text-[10px] uppercase tracking-wider text-faint">Calibrated Legs</p>
          <p className="mt-1.5 text-2xl font-semibold text-emerald-ink">
            {summary.calibratedLegsCount}
            <span className="ml-1.5 text-sm font-normal text-faint">
              / {summary.totalTransitLegs}
            </span>
          </p>
          <p className="mt-1 text-[11px] text-faint">
            n_valid &gt;= {summary.minSamplesThreshold} ({summary.warmingLegsCount} warming up)
          </p>
        </div>

        <div className="rounded-xl border border-line bg-surface p-4 font-mono tabular-nums">
          <p className="text-[10px] uppercase tracking-wider text-faint">
            Observations Recorded
          </p>
          <p className="mt-1.5 text-2xl font-semibold text-ink-strong">
            {summary.totalObservationsCount}
          </p>
          <p className="mt-1 text-[11px] text-faint">
            Showing latest {recentObservations.length} below
          </p>
        </div>

        <div className="rounded-xl border border-line bg-surface p-4 font-mono tabular-nums">
          <p className="text-[10px] uppercase tracking-wider text-faint">
            Recent Classifications
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
            <span className="rounded border border-emerald-border bg-emerald-bg px-2 py-0.5 text-emerald-ink">
              Accepted: {summary.statusCounts.accepted}
            </span>
            <span className="rounded border border-amber-border bg-amber-bg px-2 py-0.5 text-amber-ink">
              Clamped: {summary.statusCounts.clamped}
            </span>
            <span className="rounded border border-crimson-border bg-crimson-bg px-2 py-0.5 text-crimson-ink">
              Rejected: {summary.statusCounts.rejected_outlier}
            </span>
          </div>
        </div>
      </section>

      {/* Per-Leg Calibration State Cards Grouped by Commute */}
      <section className="space-y-4">
        <div>
          <h2 className="text-base font-semibold tracking-tight text-ink-strong">
            Per-Leg Calibration State
          </h2>
          <p className="mt-0.5 text-xs text-muted">
            EWMA travel-time bias, MAD robust sigma, and rolling P85 per transit leg and time bucket
          </p>
        </div>

        {commutesWithTransitLegs.length === 0 ? (
          <div className="rounded-xl border border-line bg-surface p-5 text-xs leading-relaxed text-muted">
            No transit legs configured yet.{" "}
            <Link
              href="/commutes/new"
              className="text-ink underline underline-offset-4 hover:text-ink-strong"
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
                  className="rounded-xl border border-line bg-surface p-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle pb-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold tracking-tight text-ink-strong">
                        {commute.name}
                      </h3>
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider ${
                          commute.enabled
                            ? "border-emerald-border bg-emerald-bg text-emerald-ink"
                            : "border-line-strong bg-elevated text-muted"
                        }`}
                      >
                        {commute.enabled ? "ENABLED" : "PAUSED"}
                      </span>
                    </div>
                    <Link
                      href={`/commutes/${commute.id}/simulator`}
                      className="font-mono text-[11px] text-emerald-ink transition hover:text-emerald-ink"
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
                          className="rounded-lg border border-line-subtle bg-subtle p-4"
                        >
                          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                              <span className="font-mono text-[10px] tabular-nums text-faint">
                                Leg #{leg.seq}
                              </span>
                              <span className="rounded border border-emerald-border bg-emerald-bg px-1.5 py-0.5 font-mono text-[10px] text-emerald-ink">
                                {display.systemLabel}
                              </span>
                              <span className="font-mono text-xs font-semibold text-ink-strong">
                                {display.routeShortName}
                              </span>
                              <span className="truncate text-xs text-ink">
                                {display.corridorLabel}
                              </span>
                            </div>

                            <span
                              className={`self-start rounded-md border px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider sm:self-auto ${
                                isCalibrated
                                  ? "border-emerald-border bg-emerald-bg text-emerald-ink"
                                  : "border-amber-border bg-amber-bg text-amber-ink"
                              }`}
                            >
                              {isCalibrated
                                ? `Calibrated (${bestN} obs)`
                                : `Theoretical (${bestN}/${CALIBRATION_SIGMA_MIN_SAMPLES} obs)`}
                            </span>
                          </div>

                          {states.length === 0 ? (
                            <p className="mt-3 border-t border-line-subtle pt-2.5 text-xs text-faint">
                              No empirical observations recorded for this leg yet. Using GTFS
                              scheduled runtime plus system prior uncertainty until Telegram
                              check-ins (<span className="font-mono text-muted">Boarded</span>{" "}
                              / <span className="font-mono text-muted">Alighted</span>) are
                              logged.
                            </p>
                          ) : (
                            <div className="mt-3 space-y-2 border-t border-line-subtle pt-3">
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
                                    className="grid grid-cols-2 gap-3 rounded-md border border-line-subtle bg-surface px-3 py-2.5 font-mono text-xs tabular-nums sm:grid-cols-6"
                                  >
                                    <div>
                                      <p className="text-[10px] uppercase text-faint">Bucket</p>
                                      <p className="mt-0.5 text-ink-strong">
                                        {formatDayGroupShort(state.day_group)}{" "}
                                        {formatHourBucket(state.hour_bucket)}
                                      </p>
                                    </div>
                                    <div>
                                      <p className="text-[10px] uppercase text-faint">
                                        n_valid
                                      </p>
                                      <p
                                        className={`mt-0.5 font-medium ${
                                          bucketCalibrated
                                            ? "text-emerald-ink"
                                            : "text-amber-ink"
                                        }`}
                                      >
                                        {state.n_valid} / {CALIBRATION_SIGMA_MIN_SAMPLES}
                                      </p>
                                    </div>
                                    <div>
                                      <p className="text-[10px] uppercase text-faint">
                                        EWMA Bias
                                      </p>
                                      <p
                                        className={`mt-0.5 font-medium ${
                                          ewmaBias > 0.05
                                            ? "text-amber-ink"
                                            : ewmaBias < -0.05
                                              ? "text-emerald-ink"
                                              : "text-ink"
                                        }`}
                                      >
                                        {formatSignedMinutes(ewmaBias)}
                                      </p>
                                    </div>
                                    <div>
                                      <p className="text-[10px] uppercase text-faint">
                                        Robust Sigma
                                      </p>
                                      <p className="mt-0.5 text-ink">
                                        {formatMinutesDecimal(robustSigma)}
                                      </p>
                                    </div>
                                    <div>
                                      <p className="text-[10px] uppercase text-faint">
                                        Rolling P85
                                      </p>
                                      <p className="mt-0.5 text-ink">
                                        {rollingP85 !== null
                                          ? formatMinutesDecimal(rollingP85)
                                          : "--"}
                                      </p>
                                    </div>
                                    <div>
                                      <p className="text-[10px] uppercase text-faint">
                                        Updated (COT)
                                      </p>
                                      <p className="mt-0.5 text-[11px] text-muted">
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
      <section className="rounded-xl border border-line bg-surface p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
              Recent Leg Observations (Latest 50)
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              Audit trail of observed vs scheduled transit durations classified by the EWMA/MAD
              sanity gate and winsorizer
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-faint">
            {recentObservations.length} loaded / {summary.totalObservationsCount} total
          </span>
        </div>

        <CalibrationObservationsTable rows={observationRows} />
      </section>
    </div>
  );
}
