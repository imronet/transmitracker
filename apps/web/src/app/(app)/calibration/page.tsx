import type { Metadata } from "next";
import Link from "next/link";
import { CALIBRATION_SIGMA_MIN_SAMPLES, type DayGroup } from "@transmitracker/core";
import {
  CalibrationObservationsTable,
  type CalibrationObservationRowView
} from "@/components/calibration-observations-table";
import { InfoTooltip } from "@/components/info-tooltip";
import { requireAuthorizedUser } from "@/lib/auth";
import { TRANSIT_SYSTEM_LABELS } from "@/lib/commutes";
import { createTranslator, type Translator } from "@/lib/i18n";
import { getServerLocale } from "@/lib/i18n/server";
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
import { summarizeCalibrationLegInsight } from "@/lib/ux-copy";

export const metadata: Metadata = {
  title: "Calibration"
};

export const dynamic = "force-dynamic";

function formatDayGroupShort(dayGroup: DayGroup, t: Translator): string {
  switch (dayGroup) {
    case "weekday":
      return t("dayGroup.short.weekday");
    case "saturday":
      return t("dayGroup.short.saturday");
    case "sunday_holiday":
      return t("dayGroup.short.sunday_holiday");
  }
}

function formatHourBucket(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

export default async function CalibrationPage() {
  await requireAuthorizedUser();
  const locale = await getServerLocale();
  const t = createTranslator(locale);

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
        systemLabel: t("common.transitBadge"),
        corridorLabel: t("cal.unknownLeg"),
        compactLabel: t("cal.unknownLeg")
      };
    }
    const route = leg.route_id ? routesById.get(leg.route_id) : undefined;
    const origin = leg.origin_stop_id ? stopsById.get(leg.origin_stop_id) : undefined;
    const dest = leg.dest_stop_id ? stopsById.get(leg.dest_stop_id) : undefined;
    const routeShortName = route?.short_name ?? leg.route_id ?? "?";
    const systemLabel = route ? TRANSIT_SYSTEM_LABELS[route.system] : t("common.transitBadge");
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
      commuteName: commute?.name ?? t("cal.deletedCommute"),
      legLabel: display.compactLabel,
      dayGroupLabel: formatDayGroupShort(obs.day_group, t),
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
            {t("cal.eyebrow")}
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink-strong">
            {t("cal.title")}
          </h1>
        </div>

        <span className="self-start rounded-md border border-line bg-surface px-2.5 py-1 font-mono text-xs tabular-nums text-muted sm:self-auto">
          {t("cal.calibratedSummaryPill", {
            calibrated: summary.calibratedLegsCount,
            total: summary.totalTransitLegs
          })}
        </span>
      </div>

      {/* Friendly 2-Step Explainer Card */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <p className="text-sm font-semibold tracking-tight text-ink-strong">
          {t("cal.explainerTitle")}
        </p>
        <p className="mt-1 text-xs leading-relaxed text-muted">
          {t("cal.explainerSubtitle")}
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <div className="rounded-lg border border-line-subtle bg-subtle p-3.5">
            <span className="inline-flex h-5 w-5 items-center justify-center rounded border border-emerald-border bg-emerald-bg font-mono text-[11px] font-semibold text-emerald-ink">
              1
            </span>
            <p className="mt-2 text-xs font-semibold text-ink-strong">
              {t("cal.step1Title")}
            </p>
            <p className="mt-0.5 text-xs leading-relaxed text-muted">
              {t("cal.step1Body")}
            </p>
          </div>
          <div className="rounded-lg border border-line-subtle bg-subtle p-3.5">
            <span className="inline-flex h-5 w-5 items-center justify-center rounded border border-emerald-border bg-emerald-bg font-mono text-[11px] font-semibold text-emerald-ink">
              2
            </span>
            <p className="mt-2 text-xs font-semibold text-ink-strong">
              {t("cal.step2Title")}
            </p>
            <p className="mt-0.5 text-xs leading-relaxed text-muted">
              {t("cal.step2Body")}
            </p>
          </div>
        </div>
      </section>

      {/* Per-Leg Calibration State Cards Grouped by Commute */}
      <section className="space-y-4">
        <div>
          <h2 className="text-base font-semibold tracking-tight text-ink-strong">
            {t("cal.perLegTitle")}
          </h2>
          <p className="mt-0.5 text-xs text-muted">{t("cal.perLegSubtitle")}</p>
        </div>

        {commutesWithTransitLegs.length === 0 ? (
          <div className="rounded-xl border border-line bg-surface p-5 text-xs leading-relaxed text-muted">
            {t("cal.emptyBefore")}{" "}
            <Link
              href="/commutes/new"
              className="text-ink underline underline-offset-4 hover:text-ink-strong"
            >
              {t("cal.emptyLink")}
            </Link>{" "}
            {t("cal.emptyAfter")}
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
                        {commute.enabled ? t("common.enabled") : t("common.paused")}
                      </span>
                    </div>
                    <Link
                      href={`/commutes/${commute.id}/simulator`}
                      className="font-mono text-[11px] text-emerald-ink transition hover:text-emerald-ink"
                    >
                      {t("common.simulateWhatIf")} -&gt;
                    </Link>
                  </div>

                  <div className="mt-4 space-y-3">
                    {legs.map((leg) => {
                      const display = buildLegDisplay(leg);
                      const states = statesByLegId.get(leg.id) ?? [];
                      const insight = summarizeCalibrationLegInsight(
                        states,
                        CALIBRATION_SIGMA_MIN_SAMPLES
                      );
                      const progressPct = Math.round(insight.progressRatio * 100);

                      const insightText =
                        insight.kind === "empty"
                          ? t("cal.insightEmpty")
                          : insight.kind === "learning"
                            ? t("cal.insightLearning", {
                                count: insight.bestSamples,
                                min: insight.minSamples
                              })
                            : insight.kind === "on_schedule"
                              ? t("cal.insightOnSchedule")
                              : insight.kind === "slower"
                                ? t("cal.insightSlower", { min: insight.roundedDeltaMin })
                                : t("cal.insightFaster", { min: insight.roundedDeltaMin });

                      return (
                        <div
                          key={leg.id}
                          className="rounded-lg border border-line-subtle bg-subtle p-4"
                        >
                          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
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

                            {insight.latestUpdatedAt ? (
                              <span className="font-mono text-[10px] tabular-nums text-faint">
                                {t("cal.lastUpdated", {
                                  time: formatBogotaTimestamp(insight.latestUpdatedAt)
                                })}
                              </span>
                            ) : null}
                          </div>

                          {/* Plain-Language Insight & Confidence Progress Bar */}
                          <div className="mt-3 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <p
                                className={`text-xs font-medium ${
                                  insight.kind === "slower"
                                    ? "text-amber-ink"
                                    : insight.isCalibrated
                                      ? "text-emerald-ink"
                                      : "text-ink"
                                }`}
                              >
                                {insightText}
                              </p>
                              <span className="font-mono text-[10px] tabular-nums text-faint">
                                {progressPct}%
                              </span>
                            </div>

                            <div
                              aria-hidden="true"
                              className="h-1.5 w-full overflow-hidden rounded-full bg-elevated"
                            >
                              <div
                                className={`h-full rounded-full transition-all ${
                                  insight.isCalibrated ? "bg-emerald-signal" : "bg-amber-signal"
                                }`}
                                style={{ width: `${Math.max(progressPct, insight.bestSamples > 0 ? 12 : 0)}%` }}
                              />
                            </div>
                          </div>

                          {/* Progressive Disclosure: Technical EWMA/MAD Details */}
                          {states.length > 0 ? (
                            <details className="mt-3 border-t border-line-subtle pt-2.5">
                              <summary className="cursor-pointer select-none font-mono text-[11px] text-muted transition hover:text-ink-strong">
                                {t("cal.viewTechnicalDetails")}
                              </summary>
                              <div className="mt-2.5 space-y-2">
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
                                        <p className="text-[10px] uppercase text-faint">
                                          {t("cal.bucket")}
                                        </p>
                                        <p className="mt-0.5 text-ink-strong">
                                          {formatDayGroupShort(state.day_group, t)}{" "}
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
                                        <div className="flex items-center gap-1">
                                          <p className="text-[10px] uppercase text-faint">
                                            {t("cal.ewmaBias")}
                                          </p>
                                          <InfoTooltip
                                            label={t("cal.ewmaBias")}
                                            content={t("tooltip.ewmaBias")}
                                          />
                                        </div>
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
                                        <div className="flex items-center gap-1">
                                          <p className="text-[10px] uppercase text-faint">
                                            {t("cal.robustSigma")}
                                          </p>
                                          <InfoTooltip
                                            label={t("cal.robustSigma")}
                                            content={t("tooltip.madRobustSigma")}
                                          />
                                        </div>
                                        <p className="mt-0.5 text-ink">
                                          {formatMinutesDecimal(robustSigma)}
                                        </p>
                                      </div>
                                      <div>
                                        <div className="flex items-center gap-1">
                                          <p className="text-[10px] uppercase text-faint">
                                            {t("cal.rollingP85")}
                                          </p>
                                          <InfoTooltip
                                            label={t("cal.rollingP85")}
                                            content={t("tooltip.rollingP85")}
                                          />
                                        </div>
                                        <p className="mt-0.5 text-ink">
                                          {rollingP85 !== null
                                            ? formatMinutesDecimal(rollingP85)
                                            : "--"}
                                        </p>
                                      </div>
                                      <div>
                                        <p className="text-[10px] uppercase text-faint">
                                          {t("cal.updatedCot")}
                                        </p>
                                        <p className="mt-0.5 text-[11px] text-muted">
                                          {formatBogotaTimestamp(state.updated_at)}
                                        </p>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </details>
                          ) : null}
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

      {/* Collapsible Recent Observations Audit Log */}
      <details className="rounded-xl border border-line bg-surface p-5">
        <summary className="flex cursor-pointer select-none flex-wrap items-center justify-between gap-2">
          <div>
            <span className="text-sm font-semibold tracking-tight text-ink-strong">
              {t("cal.recentLogTitle")}
            </span>
            <p className="mt-0.5 text-xs text-muted">{t("cal.recentLogSubtitle")}</p>
          </div>
          <span className="font-mono text-xs tabular-nums text-faint">
            {t("cal.loadedTotal", {
              loaded: recentObservations.length,
              total: summary.totalObservationsCount
            })}
          </span>
        </summary>

        <div className="mt-4">
          <CalibrationObservationsTable rows={observationRows} />
        </div>
      </details>
    </div>
  );
}
