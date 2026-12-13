"use client";

import Link from "next/link";
import { useState } from "react";
import type {
  ForwardEtaResult,
  ForwardLegBreakdown,
  LegBreakdown,
  ScheduleResult
} from "@transmitracker/core";
import { InfoTooltip } from "@/components/info-tooltip";
import { TRANSIT_SYSTEM_LABELS } from "@/lib/commutes";
import { buildLegTelemetryKey, type LegLiveTelemetryChip } from "@/lib/gtfsrt";
import type { Translator } from "@/lib/i18n";
import { useLocale } from "@/lib/i18n/locale-context";
import {
  formatClockWithDayOffset,
  formatMinutesDecimal,
  formatNormalizedClockHHMM,
  formatSignedMinutes
} from "@/lib/plans";
import { formatHumanInactiveReason } from "@/lib/ux-copy";

type AnyLegBreakdown = LegBreakdown | ForwardLegBreakdown;

interface ScheduleBreakdownProps {
  schedule: ScheduleResult | ForwardEtaResult;
  stopNamesById?: Readonly<Record<string, string>> | undefined;
  liveTelemetryByKey?: Readonly<Record<string, LegLiveTelemetryChip>> | undefined;
  /**
   * "commuter" renders a calm vertical timeline with Level-3 technical metrics
   * tucked inside an explicit toggle drawer (used in Resumen).
   * "technical" shows per-leg statistical parameters and budget strip inline
   * (used in What-If Simulator).
   */
  presentation?: "commuter" | "technical";
}

function isForwardEtaResult(
  schedule: ScheduleResult | ForwardEtaResult
): schedule is ForwardEtaResult {
  return "departureSec" in schedule;
}

function isForwardLeg(leg: AnyLegBreakdown): leg is ForwardLegBreakdown {
  return "startClock" in leg;
}

function legTypeStyle(
  leg: AnyLegBreakdown,
  t: Translator
): { label: string; badge: string; node: string } {
  if (leg.legType === "walk") {
    return {
      label: t("common.walkBadge"),
      badge: "border-line-strong bg-elevated text-muted",
      node: "border-line-strong bg-surface"
    };
  }
  if (leg.legType === "transfer") {
    return {
      label: t("common.transferBadge"),
      badge: "border-amber-border bg-amber-bg text-amber-ink",
      node: "border-amber-signal bg-amber-signal"
    };
  }
  const sysLabel = leg.system ? TRANSIT_SYSTEM_LABELS[leg.system] : t("common.transitBadge");
  if (leg.system === "troncal") {
    return {
      label: sysLabel,
      badge: "border-crimson-border bg-crimson-bg text-crimson-ink",
      node: "border-crimson bg-crimson"
    };
  }
  return {
    label: sysLabel,
    badge: "border-emerald-border bg-emerald-bg text-emerald-ink",
    node: "border-emerald-signal bg-emerald-signal"
  };
}

function resolveLegStops(
  leg: AnyLegBreakdown,
  t: Translator,
  stopNamesById?: Readonly<Record<string, string>>
): { heading: string; routeCode: string | null; origin: string | null; dest: string | null } {
  if (leg.legType === "walk") {
    return {
      heading: leg.label ?? t("common.walk"),
      routeCode: null,
      origin: null,
      dest: null
    };
  }
  if (leg.legType === "transfer") {
    return {
      heading: leg.label ?? t("breakdown.stationTransfer"),
      routeCode: null,
      origin: null,
      dest: null
    };
  }
  const routeCode = leg.routeShortName ?? leg.routeId ?? t("common.transit");
  const origin =
    (leg.originStopId && stopNamesById?.[leg.originStopId]) || leg.originStopId || "?";
  const dest =
    (leg.destStopId && stopNamesById?.[leg.destStopId]) || leg.destStopId || "?";
  return {
    heading: `${origin} -> ${dest}`,
    routeCode,
    origin,
    dest
  };
}

export function ScheduleBreakdown({
  schedule,
  stopNamesById,
  liveTelemetryByKey,
  presentation = "technical"
}: ScheduleBreakdownProps) {
  const { t } = useLocale();
  const [showTechnical, setShowTechnical] = useState(presentation === "technical");
  const isForward = isForwardEtaResult(schedule);
  const isCommuter = presentation === "commuter";

  const totalMeanMin = isForward ? schedule.totalExpectedMin : schedule.totalMeanMin;
  const rssBufferMin = isForward ? schedule.rssBufferMin : schedule.reliabilityBufferMin;
  const totalBudgetMin = isForward ? schedule.totalBudgetMin : schedule.totalBudgetedMin;

  return (
    <div className="space-y-4">
      {/* Clean Vertical Timeline */}
      <ol className="relative space-y-2.5">
        {schedule.legs.map((leg, index) => {
          const isLast = index === schedule.legs.length - 1;
          const style = legTypeStyle(leg, t);
          const legInfo = resolveLegStops(leg, t, stopNamesById);
          const hasBias = leg.biasMin !== null && Math.abs(leg.biasMin) >= 0.05;
          const hasCiclovia = leg.cicloviaApplied && (leg.cicloviaSurchargeMin ?? 0) > 0;

          const startClockDisplay = isForwardLeg(leg)
            ? formatClockWithDayOffset(leg.startClock, leg.startDayOffset)
            : formatNormalizedClockHHMM(leg.requiredStartSec);
          const endClockDisplay = isForwardLeg(leg)
            ? formatClockWithDayOffset(leg.endClock, leg.endDayOffset)
            : formatNormalizedClockHHMM(leg.requiredArrivalSec);

          const legLive =
            leg.legType === "transit" &&
            leg.routeId &&
            leg.originStopId &&
            liveTelemetryByKey
              ? liveTelemetryByKey[buildLegTelemetryKey(leg.routeId, leg.originStopId)]
              : undefined;

          return (
            <li
              key={`${leg.seq}-${leg.legId ?? leg.legType}`}
              className="relative flex items-stretch gap-3"
            >
              {/* Timeline Clock + Vertical Rail */}
              <div className="flex w-14 shrink-0 flex-col items-end pt-2.5 font-mono text-[11px] tabular-nums">
                <span className="font-semibold text-ink-strong">
                  {leg.operates ? startClockDisplay : "--:--"}
                </span>
                {leg.operates ? (
                  <span className="mt-0.5 text-[10px] text-faint">{endClockDisplay}</span>
                ) : null}
              </div>

              <div className="relative flex w-4 shrink-0 flex-col items-center">
                <span
                  aria-hidden="true"
                  className={`z-10 mt-3 h-2.5 w-2.5 shrink-0 rounded-full border-2 ${style.node}`}
                />
                {!isLast ? (
                  <span
                    aria-hidden="true"
                    className="mt-1 w-px flex-1 bg-line"
                  />
                ) : null}
              </div>

              {/* Timeline Step Content */}
              <div className="min-w-0 flex-1 rounded-md border border-line-subtle bg-subtle px-3.5 py-2.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {legInfo.routeCode ? (
                        <span className="font-mono text-xs font-bold tracking-tight text-ink-strong">
                          {legInfo.routeCode}
                        </span>
                      ) : null}
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider ${style.badge}`}
                      >
                        {style.label}
                      </span>
                      {!leg.operates ? (
                        <span className="rounded border border-crimson-border bg-crimson-bg px-1.5 py-0.5 font-mono text-[10px] text-crimson-ink">
                          {t("breakdown.inactive")}
                        </span>
                      ) : null}
                      {hasCiclovia ? (
                        <span className="rounded border border-amber-border bg-amber-bg px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-amber-ink">
                          {t("breakdown.ciclovia", {
                            value: formatSignedMinutes(leg.cicloviaSurchargeMin ?? 0)
                          })}
                        </span>
                      ) : leg.cicloviaApplied ? (
                        <span className="rounded border border-amber-border bg-amber-bg px-1.5 py-0.5 font-mono text-[10px] text-amber-ink">
                          {t("breakdown.cicloviaWindow")}
                        </span>
                      ) : null}
                      {legLive ? (
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
                            legLive.status === "no_vehicles" ||
                            legLive.alertsCount > 0 ||
                            legLive.delayMin >= 10
                              ? "border-crimson-border bg-crimson-bg text-crimson-ink"
                              : legLive.delayMin > 0
                                ? "border-amber-border bg-amber-bg text-amber-ink"
                                : "border-emerald-border bg-emerald-bg text-emerald-ink"
                          }`}
                        >
                          {legLive.status === "no_vehicles"
                            ? t("plan.liveNoVehicles")
                            : legLive.delayMin > 0
                              ? t("plan.liveDelay", { min: legLive.delayMin })
                              : t("plan.liveOnTime")}
                        </span>
                      ) : null}
                    </div>

                    {legInfo.origin && legInfo.dest ? (
                      <p className="text-xs leading-snug text-ink">
                        <span className="font-medium text-ink-strong">{legInfo.origin}</span>
                        <span aria-hidden="true" className="mx-1.5 font-mono text-[10px] text-faint">
                          -&gt;
                        </span>
                        <span className="text-muted">{legInfo.dest}</span>
                      </p>
                    ) : (
                      <p className="text-xs font-medium text-ink">{legInfo.heading}</p>
                    )}
                  </div>

                  <div className="shrink-0 text-right font-mono text-xs tabular-nums">
                    {leg.operates ? (
                      <span className="font-semibold text-ink-strong">
                        {formatMinutesDecimal(leg.totalLegMeanMin)}
                      </span>
                    ) : (
                      <span className="text-crimson-ink">{t("breakdown.noService")}</span>
                    )}
                  </div>
                </div>

                {/* Calm Wait / Ride Line */}
                {leg.legType === "transit" && leg.operates ? (
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] tabular-nums text-muted">
                    <span>
                      {t("breakdown.wait")}{" "}
                      <strong className="font-medium text-ink">
                        {formatMinutesDecimal(leg.waitMeanMin)}
                      </strong>
                      {leg.waitRegime === "discrete_dispatch" && leg.selectedDepartureSec !== null
                        ? ` ${t("breakdown.discreteAt", { time: formatNormalizedClockHHMM(leg.selectedDepartureSec) })}`
                        : ""}
                    </span>
                    <span>
                      {t("breakdown.ride")}{" "}
                      <strong className="font-medium text-ink">
                        {formatMinutesDecimal(leg.travelMeanMin)}
                      </strong>
                    </span>

                    {/* Inline Technical Telemetry (Simulator only, or when Level-3 drawer is open) */}
                    {!isCommuter ? (
                      <>
                        {leg.effectiveHeadwayMin !== null ? (
                          <span className="text-faint">
                            h={formatMinutesDecimal(leg.effectiveHeadwayMin)}
                          </span>
                        ) : null}
                        {leg.baseTravelMin !== null ? (
                          <span className="text-faint">
                            {t("breakdown.sched", { time: formatMinutesDecimal(leg.baseTravelMin) })}
                          </span>
                        ) : null}
                        {hasBias || leg.usedCalibrationBias ? (
                          <span
                            className={
                              leg.usedCalibrationBias ? "text-emerald-ink" : "text-muted"
                            }
                          >
                            {t("breakdown.bias", { value: formatSignedMinutes(leg.biasMin ?? 0) })} (
                            {leg.usedCalibrationBias ? t("breakdown.ewma") : t("breakdown.prior")})
                          </span>
                        ) : null}
                        <span className="text-faint">
                          sigma_w {formatMinutesDecimal(leg.waitSigmaMin)} / sigma_r{" "}
                          {formatMinutesDecimal(leg.travelSigmaMin)}{" "}
                          {leg.usedCalibrationSigma ? t("breakdown.mad") : t("breakdown.priorShort")}
                        </span>
                      </>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>

      {/* Inactive Service Reasons */}
      {schedule.inactiveReasons.length > 0 ? (
        <div
          role="status"
          className="rounded-md border border-crimson-border bg-crimson-bg px-3.5 py-2.5 text-xs text-crimson-ink"
        >
          <p className="font-mono text-[10px] uppercase tracking-wider text-crimson-ink">
            {t("breakdown.inactiveDiagnostics")}
          </p>
          <ul className="mt-1.5 space-y-1">
            {Array.from(
              new Set(
                schedule.inactiveReasons.map((reason) =>
                  formatHumanInactiveReason(reason, schedule.legs, t)
                )
              )
            ).map((message) => (
              <li key={message} className="leading-relaxed">
                {message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Level 3: Explicit Advanced Technical Metrics Drawer (Commuter mode) or Inline Strip (Simulator mode) */}
      {schedule.mode !== "inactive_service" ? (
        isCommuter ? (
          <div className="border-t border-line-subtle pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setShowTechnical((prev) => !prev)}
                aria-expanded={showTechnical}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-md border border-line bg-surface px-3 py-2 font-mono text-[11px] text-muted transition hover:border-line-strong hover:text-ink-strong md:min-h-0 md:py-1.5"
              >
                <span>
                  {showTechnical
                    ? t("plan.technicalMetricsHide")
                    : t("plan.technicalMetricsShow")}
                </span>
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 12 12"
                  fill="none"
                  aria-hidden="true"
                  className={`transition-transform duration-200 ${showTechnical ? "rotate-180" : ""}`}
                >
                  <path
                    d="M2.5 4.5L6 8L9.5 4.5"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>

              <Link
                href="/calibration"
                className="inline-flex min-h-[44px] items-center font-mono text-[11px] text-emerald-ink underline decoration-emerald-border underline-offset-4 transition hover:opacity-85 md:min-h-0"
              >
                {t("plan.calibrationLink")} -&gt;
              </Link>
            </div>

            <div className="cards-disclosure" data-open={showTechnical ? "true" : "false"}>
              <div className="cards-disclosure__inner">
                <div className="mt-3 space-y-3">
                  <div className="grid grid-cols-2 gap-2 rounded-md border border-line bg-elevated p-3 font-mono text-[11px] tabular-nums sm:grid-cols-4">
                    <div>
                      <div className="flex items-center gap-1.5">
                        <p className="text-[10px] uppercase tracking-wider text-faint">
                          {t("breakdown.legMeansSum")}
                        </p>
                        <InfoTooltip
                          label={t("breakdown.legMeansSum")}
                          content={t("tooltip.expectedMean")}
                        />
                      </div>
                      <p className="mt-0.5 text-xs font-medium text-ink-strong">
                        {formatMinutesDecimal(totalMeanMin)}
                      </p>
                    </div>
                    <div>
                      <div className="flex items-center gap-1.5">
                        <p className="text-[10px] uppercase tracking-wider text-faint">
                          {t("breakdown.rssBuffer")} (z={schedule.zSkew.toFixed(2)}, s=
                          {schedule.rssSigmaMin.toFixed(1)}m)
                        </p>
                        <InfoTooltip
                          label={t("breakdown.rssBuffer")}
                          content={t("tooltip.rssBuffer")}
                        />
                      </div>
                      <p className="mt-0.5 text-xs font-medium text-ink">
                        +{formatMinutesDecimal(rssBufferMin)}
                      </p>
                    </div>
                    <div>
                      <div className="flex items-center gap-1.5">
                        <p className="text-[10px] uppercase tracking-wider text-faint">
                          {t("breakdown.safetyMargin")}
                        </p>
                        <InfoTooltip
                          label={t("breakdown.safetyMargin")}
                          content={t("tooltip.safetyMargin")}
                        />
                      </div>
                      <p className="mt-0.5 text-xs font-medium text-ink">
                        +{formatMinutesDecimal(schedule.safetyMarginMin)}
                      </p>
                    </div>
                    <div>
                      <p className="text-[10px] uppercase tracking-wider text-faint">
                        {isForward
                          ? t("breakdown.totalBudgetArrival")
                          : t("breakdown.totalBudgetLeave")}
                      </p>
                      <p className="mt-0.5 text-xs font-semibold text-emerald-ink">
                        {isForward
                          ? `${formatMinutesDecimal(totalBudgetMin)} -> ${
                              schedule.safeArrivalClock
                                ? formatClockWithDayOffset(
                                    schedule.safeArrivalClock,
                                    schedule.safeArrivalDayOffset
                                  )
                                : "--:--"
                            } COT`
                          : `${formatMinutesDecimal(totalBudgetMin)} -> ${
                              schedule.recommendedLeaveClock ?? "--:--"
                            } COT${schedule.previousDayOffset < 0 ? " (-1d)" : ""}`}
                      </p>
                    </div>
                  </div>

                  {/* Per-leg EWMA/MAD & sigma diagnostics */}
                  <div className="space-y-1.5">
                    {schedule.legs
                      .filter((leg) => leg.legType === "transit" && leg.operates)
                      .map((leg) => (
                        <div
                          key={`diag-${leg.seq}-${leg.legId ?? leg.routeId ?? "transit"}`}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line-subtle bg-surface px-3 py-2 font-mono text-[11px] tabular-nums text-muted"
                        >
                          <span className="font-semibold text-ink-strong">
                            #{leg.seq} {leg.routeShortName ?? leg.routeId ?? "?"}
                          </span>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                            {leg.effectiveHeadwayMin !== null ? (
                              <span>h={formatMinutesDecimal(leg.effectiveHeadwayMin)}</span>
                            ) : null}
                            {leg.baseTravelMin !== null ? (
                              <span>
                                {t("breakdown.sched", {
                                  time: formatMinutesDecimal(leg.baseTravelMin)
                                })}
                              </span>
                            ) : null}
                            <span
                              className={
                                leg.usedCalibrationBias ? "text-emerald-ink" : "text-muted"
                              }
                            >
                              {t("breakdown.bias", {
                                value: formatSignedMinutes(leg.biasMin ?? 0)
                              })}{" "}
                              ({leg.usedCalibrationBias ? t("breakdown.ewma") : t("breakdown.prior")})
                            </span>
                            <span className="text-faint">
                              sigma_w {formatMinutesDecimal(leg.waitSigmaMin)} / sigma_r{" "}
                              {formatMinutesDecimal(leg.travelSigmaMin)}{" "}
                              {leg.usedCalibrationSigma
                                ? t("breakdown.mad")
                                : t("breakdown.priorShort")}
                            </span>
                          </div>
                        </div>
                      ))}
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2 rounded-md border border-line bg-elevated p-3 font-mono text-[11px] tabular-nums sm:grid-cols-4">
            <div>
              <div className="flex items-center gap-1.5">
                <p className="text-[10px] uppercase tracking-wider text-faint">
                  {t("breakdown.legMeansSum")}
                </p>
                <InfoTooltip
                  label={t("breakdown.legMeansSum")}
                  content={t("tooltip.expectedMean")}
                />
              </div>
              <p className="mt-0.5 text-xs font-medium text-ink-strong">
                {formatMinutesDecimal(totalMeanMin)}
              </p>
            </div>
            <div>
              <div className="flex items-center gap-1.5">
                <p className="text-[10px] uppercase tracking-wider text-faint">
                  {t("breakdown.rssBuffer")} ({schedule.zSkew.toFixed(2)} x{" "}
                  {schedule.rssSigmaMin.toFixed(1)}m)
                </p>
                <InfoTooltip
                  label={t("breakdown.rssBuffer")}
                  content={t("tooltip.rssBuffer")}
                />
              </div>
              <p className="mt-0.5 text-xs font-medium text-ink">
                +{formatMinutesDecimal(rssBufferMin)}
              </p>
            </div>
            <div>
              <div className="flex items-center gap-1.5">
                <p className="text-[10px] uppercase tracking-wider text-faint">
                  {t("breakdown.safetyMargin")}
                </p>
                <InfoTooltip
                  label={t("breakdown.safetyMargin")}
                  content={t("tooltip.safetyMargin")}
                />
              </div>
              <p className="mt-0.5 text-xs font-medium text-ink">
                +{formatMinutesDecimal(schedule.safetyMarginMin)}
              </p>
            </div>
            <div>
              <p className="text-[10px] uppercase tracking-wider text-faint">
                {isForward
                  ? t("breakdown.totalBudgetArrival")
                  : t("breakdown.totalBudgetLeave")}
              </p>
              <p className="mt-0.5 text-xs font-semibold text-emerald-ink">
                {isForward
                  ? `${formatMinutesDecimal(totalBudgetMin)} -> ${
                      schedule.safeArrivalClock
                        ? formatClockWithDayOffset(
                            schedule.safeArrivalClock,
                            schedule.safeArrivalDayOffset
                          )
                        : "--:--"
                    } COT`
                  : `${formatMinutesDecimal(totalBudgetMin)} -> ${
                      schedule.recommendedLeaveClock ?? "--:--"
                    } COT${schedule.previousDayOffset < 0 ? " (-1d)" : ""}`}
              </p>
            </div>
          </div>
        )
      ) : null}
    </div>
  );
}
