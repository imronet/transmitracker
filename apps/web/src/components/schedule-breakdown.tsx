"use client";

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
}

function isForwardEtaResult(
  schedule: ScheduleResult | ForwardEtaResult
): schedule is ForwardEtaResult {
  return "departureSec" in schedule;
}

function isForwardLeg(leg: AnyLegBreakdown): leg is ForwardLegBreakdown {
  return "startClock" in leg;
}

function legTypeBadge(leg: AnyLegBreakdown, t: Translator): { label: string; classes: string } {
  if (leg.legType === "walk") {
    return {
      label: t("common.walkBadge"),
      classes: "border-line-strong bg-elevated text-ink"
    };
  }
  if (leg.legType === "transfer") {
    return {
      label: t("common.transferBadge"),
      classes: "border-line-strong bg-elevated text-muted"
    };
  }
  const sysLabel = leg.system ? TRANSIT_SYSTEM_LABELS[leg.system] : t("common.transitBadge");
  if (leg.system === "troncal") {
    return {
      label: sysLabel,
      classes: "border-crimson-border bg-crimson-bg text-crimson-ink"
    };
  }
  return {
    label: sysLabel,
    classes: "border-emerald-border bg-emerald-bg text-emerald-ink"
  };
}

function resolveLegTitle(
  leg: AnyLegBreakdown,
  t: Translator,
  stopNamesById?: Readonly<Record<string, string>>
): string {
  if (leg.legType === "walk") {
    return leg.label ?? t("common.walk");
  }
  if (leg.legType === "transfer") {
    return leg.label ?? t("breakdown.stationTransfer");
  }
  const routeName = leg.routeShortName ?? leg.routeId ?? t("common.transit");
  const originName =
    (leg.originStopId && stopNamesById?.[leg.originStopId]) || leg.originStopId || "?";
  const destName =
    (leg.destStopId && stopNamesById?.[leg.destStopId]) || leg.destStopId || "?";
  return `${routeName} (${originName} -> ${destName})`;
}

export function ScheduleBreakdown({
  schedule,
  stopNamesById,
  liveTelemetryByKey
}: ScheduleBreakdownProps) {
  const { t } = useLocale();
  const isForward = isForwardEtaResult(schedule);

  const totalMeanMin = isForward ? schedule.totalExpectedMin : schedule.totalMeanMin;
  const rssBufferMin = isForward ? schedule.rssBufferMin : schedule.reliabilityBufferMin;
  const totalBudgetMin = isForward ? schedule.totalBudgetMin : schedule.totalBudgetedMin;

  return (
    <div className="space-y-3">
      {/* Per-Leg Chronological Breakdown */}
      <div className="space-y-2">
        {schedule.legs.map((leg) => {
          const badge = legTypeBadge(leg, t);
          const title = resolveLegTitle(leg, t, stopNamesById);
          const hasBias = leg.biasMin !== null && Math.abs(leg.biasMin) >= 0.05;
          const hasCiclovia =
            leg.cicloviaApplied && (leg.cicloviaSurchargeMin ?? 0) > 0;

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
            <div
              key={`${leg.seq}-${leg.legId ?? leg.legType}`}
              className="rounded-lg border border-line-subtle bg-subtle px-3.5 py-2.5"
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="font-mono text-[10px] tabular-nums text-faint">
                    #{leg.seq}
                  </span>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] tracking-wider ${badge.classes}`}
                  >
                    {badge.label}
                  </span>
                  <span className="truncate text-xs font-medium text-ink-strong" title={title}>
                    {title}
                  </span>
                  {!leg.operates ? (
                    <span className="rounded border border-crimson-border bg-crimson-bg px-1.5 py-0.5 font-mono text-[10px] text-crimson-ink">
                      {t("breakdown.inactive")}
                    </span>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-3 font-mono text-[11px] tabular-nums">
                  {leg.operates ? (
                    <>
                      <span className="text-faint">
                        {startClockDisplay} -&gt; {endClockDisplay}
                      </span>
                      <span className="font-semibold text-ink">
                        {formatMinutesDecimal(leg.totalLegMeanMin)}
                      </span>
                    </>
                  ) : (
                    <span className="text-crimson-ink">{t("breakdown.noService")}</span>
                  )}
                </div>
              </div>

              {leg.legType === "transit" && leg.operates ? (
                <div className="mt-2 flex flex-wrap items-center gap-x-3.5 gap-y-1.5 border-t border-line-subtle pt-2 font-mono text-[11px] tabular-nums text-muted">
                  <span>
                    {t("breakdown.wait")}{" "}
                    <strong className="font-medium text-ink">
                      {formatMinutesDecimal(leg.waitMeanMin)}
                    </strong>
                    {leg.waitRegime === "discrete_dispatch" && leg.selectedDepartureSec !== null
                      ? ` ${t("breakdown.discreteAt", { time: formatNormalizedClockHHMM(leg.selectedDepartureSec) })}`
                      : leg.effectiveHeadwayMin !== null
                        ? ` (h=${formatMinutesDecimal(leg.effectiveHeadwayMin)})`
                        : ""}
                  </span>

                  <span>
                    {t("breakdown.ride")}{" "}
                    <strong className="font-medium text-ink">
                      {formatMinutesDecimal(leg.travelMeanMin)}
                    </strong>
                    {leg.baseTravelMin !== null
                      ? ` ${t("breakdown.sched", { time: formatMinutesDecimal(leg.baseTravelMin) })}`
                      : ""}
                  </span>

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

                  {hasCiclovia ? (
                    <span className="rounded border border-amber-border bg-amber-bg px-1.5 py-0.5 text-[10px] text-amber-ink">
                      {t("breakdown.ciclovia", {
                        value: formatSignedMinutes(leg.cicloviaSurchargeMin ?? 0)
                      })}
                    </span>
                  ) : leg.cicloviaApplied ? (
                    <span className="rounded border border-amber-border bg-amber-bg px-1.5 py-0.5 text-[10px] text-amber-ink">
                      {t("breakdown.cicloviaWindow")}
                    </span>
                  ) : null}

                  <span className="text-faint">
                    sigma_w {formatMinutesDecimal(leg.waitSigmaMin)} / sigma_r{" "}
                    {formatMinutesDecimal(leg.travelSigmaMin)}{" "}
                    {leg.usedCalibrationSigma ? t("breakdown.mad") : t("breakdown.priorShort")}
                  </span>

                  {legLive ? (
                    <span
                      className={`rounded border px-1.5 py-0.5 text-[10px] ${
                        legLive.status === "no_vehicles" || legLive.alertsCount > 0 || legLive.delayMin >= 10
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
              ) : leg.legType !== "transit" ? (
                <div className="mt-1.5 font-mono text-[11px] tabular-nums text-faint">
                  {leg.legType === "walk"
                    ? t("breakdown.walkDuration")
                    : t("breakdown.transferDuration")}
                  :{" "}
                  <span className="text-muted">
                    {formatMinutesDecimal(leg.travelMeanMin)}
                  </span>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      {/* Inactive Service Reasons */}
      {schedule.inactiveReasons.length > 0 ? (
        <div
          role="status"
          className="rounded-lg border border-crimson-border bg-crimson-bg px-3.5 py-2.5 text-xs text-crimson-ink"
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

      {/* Transparent Budget Summation Strip */}
      {schedule.mode !== "inactive_service" ? (
        <div className="grid grid-cols-2 gap-2 rounded-lg border border-line bg-elevated p-3 font-mono text-[11px] tabular-nums sm:grid-cols-4">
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
      ) : null}
    </div>
  );
}
