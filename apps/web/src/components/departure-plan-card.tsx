"use client";

import Link from "next/link";
import { useState } from "react";
import type { ForwardEtaResult, ScheduleResult } from "@transmitracker/core";
import { CommuteLegStrip, type CommuteLegStripItem } from "@/components/commute-leg-strip";
import { InfoTooltip } from "@/components/info-tooltip";
import { ScheduleBreakdown } from "@/components/schedule-breakdown";
import type { CommuteScheduleMode } from "@/lib/commutes";
import {
  formatFreshnessAge,
  type CommuteLiveTelemetryView,
  type LiveTelemetryBadgeTone
} from "@/lib/gtfsrt";
import type { TranslationKey, Translator } from "@/lib/i18n";
import { useLocale } from "@/lib/i18n/locale-context";
import { formatClockWithDayOffset, formatMinutesDecimal } from "@/lib/plans";
import { formatHumanInactiveReason } from "@/lib/ux-copy";

export type PlanCardSource = "worker_plan" | "live_preview" | "not_scheduled" | "incomplete";

export interface DeparturePlanCardProps {
  commuteId: string;
  commuteName: string;
  scheduleMode?: CommuteScheduleMode;
  targetArrivalClock: string;
  targetDepartureClock?: string | null;
  activeDaysSummary: string;
  source: PlanCardSource;
  persistedMode: string | null;
  updatedAtLabel: string | null;
  schedule: ScheduleResult | null;
  forwardEta?: ForwardEtaResult | null;
  stopNamesById: Readonly<Record<string, string>>;
  legStripItems?: readonly CommuteLegStripItem[];
  liveTelemetry?: CommuteLiveTelemetryView | null;
  errorMessage?: string | null;
  defaultExpanded?: boolean;
}

function liveToneClasses(tone: LiveTelemetryBadgeTone): { badge: string; dot: string } {
  switch (tone) {
    case "emerald":
      return {
        badge: "border-emerald-border bg-emerald-bg text-emerald-ink",
        dot: "bg-emerald-signal"
      };
    case "amber":
      return {
        badge: "border-amber-border bg-amber-bg text-amber-ink",
        dot: "bg-amber-signal"
      };
    case "crimson":
      return {
        badge: "border-crimson-border bg-crimson-bg text-crimson-ink",
        dot: "bg-crimson"
      };
  }
}

function formatVehicleSummary(live: CommuteLiveTelemetryView, t: Translator): string | null {
  if (live.upstreamVehicleCount > 0) {
    const approaching =
      live.upstreamVehicleCount === 1
        ? t("plan.liveApproachingOne")
        : t("plan.liveApproaching", { count: live.upstreamVehicleCount });
    if (live.nearestUpstreamStopsAway !== null) {
      const distance =
        live.nearestUpstreamStopsAway === 0
          ? t("plan.liveAtStop")
          : live.nearestUpstreamStopsAway === 1
            ? t("plan.liveStopsAwayOne")
            : t("plan.liveStopsAway", { stops: live.nearestUpstreamStopsAway });
      return `${approaching} · ${distance}`;
    }
    return approaching;
  }
  if (live.activeVehicleCount > 0) {
    return live.activeVehicleCount === 1
      ? t("plan.liveActiveOnlyOne")
      : t("plan.liveActiveOnly", { count: live.activeVehicleCount });
  }
  return null;
}

function resolveModeBadge(
  source: PlanCardSource,
  persistedMode: string | null,
  schedule: ScheduleResult | ForwardEtaResult | null
): { labelKey: TranslationKey; classes: string; dotClass: string; showModeTooltip: boolean } {
  if (source === "not_scheduled") {
    return {
      labelKey: "plan.notScheduledToday",
      classes: "border-line-strong bg-elevated text-muted",
      dotClass: "bg-faint",
      showModeTooltip: false
    };
  }

  const mode = persistedMode ?? schedule?.mode ?? "inactive_service";
  if (mode === "calibrated_schedule" || mode === "calibrated" || mode === "live_adjusted") {
    return {
      labelKey: "plan.calibrated",
      classes: "border-emerald-border bg-emerald-bg text-emerald-ink",
      dotClass: "bg-emerald-signal",
      showModeTooltip: true
    };
  }
  if (mode === "theoretical_schedule" || mode === "theoretical") {
    return {
      labelKey: "plan.theoretical",
      classes: "border-amber-border bg-amber-bg text-amber-ink",
      dotClass: "bg-amber-signal",
      showModeTooltip: true
    };
  }
  return {
    labelKey: "plan.inactiveService",
    classes: "border-crimson-border bg-crimson-bg text-crimson-ink",
    dotClass: "bg-crimson",
    showModeTooltip: false
  };
}

export function DeparturePlanCard({
  commuteId,
  commuteName,
  scheduleMode = "backward",
  targetArrivalClock,
  targetDepartureClock = null,
  activeDaysSummary,
  source,
  persistedMode,
  updatedAtLabel,
  schedule,
  forwardEta = null,
  stopNamesById,
  legStripItems,
  liveTelemetry,
  errorMessage,
  defaultExpanded = false
}: DeparturePlanCardProps) {
  const { locale, t } = useLocale();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const isForward = scheduleMode === "forward";
  const activeResult: ScheduleResult | ForwardEtaResult | null = isForward ? forwardEta : schedule;
  const badge = resolveModeBadge(source, persistedMode, activeResult);
  const activeLive = liveTelemetry?.state === "active" ? liveTelemetry : null;
  const liveTone = activeLive ? liveToneClasses(activeLive.tone) : null;
  const vehicleSummary = activeLive ? formatVehicleSummary(activeLive, t) : null;

  const leaveClockDisplay =
    source === "not_scheduled"
      ? "--:--"
      : schedule && schedule.mode !== "inactive_service" && schedule.recommendedLeaveClock
        ? schedule.recommendedLeaveClock
        : "--:--";

  const forwardDepartureClockDisplay =
    targetDepartureClock ?? forwardEta?.departureClock ?? "--:--";

  const forwardArrivalDisplay =
    source === "not_scheduled"
      ? "--:--"
      : forwardEta && forwardEta.mode !== "inactive_service" && forwardEta.expectedArrivalClock
        ? `~${forwardEta.expectedArrivalClock}`
        : "--:--";

  const forwardArrivalWithOffset =
    forwardEta && forwardEta.mode !== "inactive_service" && forwardEta.expectedArrivalClock
      ? formatClockWithDayOffset(
          forwardEta.expectedArrivalClock,
          forwardEta.expectedArrivalDayOffset
        )
      : null;

  const forwardSafeWithOffset =
    forwardEta && forwardEta.mode !== "inactive_service" && forwardEta.safeArrivalClock
      ? formatClockWithDayOffset(forwardEta.safeArrivalClock, forwardEta.safeArrivalDayOffset)
      : null;

  const hasBreakdown = activeResult !== null && source !== "not_scheduled";
  const isInactiveService =
    source !== "not_scheduled" &&
    activeResult !== null &&
    activeResult.mode === "inactive_service";

  const humanInactiveMessages =
    isInactiveService && activeResult
      ? Array.from(
          new Set(
            activeResult.inactiveReasons.map((reason) =>
              formatHumanInactiveReason(reason, activeResult.legs, t)
            )
          )
        )
      : [];

  return (
    <article className="rounded-xl border border-line bg-surface p-4 sm:p-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        {/* Left: Commute Identity & Badges */}
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold tracking-tight text-ink-strong">
              {commuteName}
            </h3>

            <span
              className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider ${badge.classes}`}
            >
              <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${badge.dotClass}`} />
              {t(badge.labelKey)}
              {badge.showModeTooltip ? (
                <InfoTooltip
                  label={t(badge.labelKey)}
                  content={t("tooltip.theoreticalVsCalibrated")}
                />
              ) : null}
            </span>

            {source === "live_preview" ? (
              <span className="rounded-md border border-info-border bg-info-bg px-2 py-0.5 font-mono text-[10px] tracking-wider text-info-ink">
                {t("plan.livePreviewBadge")}
              </span>
            ) : null}

            {activeLive && liveTone ? (
              <span
                className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider tabular-nums ${liveTone.badge}`}
              >
                <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${liveTone.dot}`} />
                {t("plan.liveBadge")}
                {activeLive.ageSec !== null ? (
                  <span className="opacity-80">
                    · {formatFreshnessAge(activeLive.ageSec, locale)}
                  </span>
                ) : null}
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs tabular-nums text-muted">
            {isForward ? (
              forwardEta &&
              forwardEta.mode !== "inactive_service" &&
              forwardArrivalWithOffset !== null ? (
                <>
                  <span className="font-medium text-ink">
                    {t("plan.forwardArrowLine", {
                      departure: forwardDepartureClockDisplay,
                      arrival: forwardArrivalWithOffset
                    })}
                  </span>
                  {forwardSafeWithOffset ? (
                    <span>
                      {t("plan.safeArrivalInline", { time: forwardSafeWithOffset })}
                    </span>
                  ) : null}
                  <span>
                    {t("plan.budget")}{" "}
                    <strong className="font-medium text-ink">
                      {formatMinutesDecimal(forwardEta.totalBudgetMin)}
                    </strong>
                  </span>
                  <span className="text-faint">
                    {t("plan.summaryLine", {
                      mean: formatMinutesDecimal(forwardEta.totalExpectedMin),
                      rss: formatMinutesDecimal(forwardEta.rssBufferMin),
                      margin: formatMinutesDecimal(forwardEta.safetyMarginMin)
                    })}
                  </span>
                </>
              ) : (
                <>
                  <span>
                    {t("plan.scheduledDeparture")}{" "}
                    <strong className="font-medium text-ink">
                      {forwardDepartureClockDisplay} COT
                    </strong>
                  </span>
                  <span className="text-faint">
                    {t("plan.activeDays", { days: activeDaysSummary })}
                  </span>
                </>
              )
            ) : (
              <>
                <span>
                  {t("plan.targetArrival")}{" "}
                  <strong className="font-medium text-ink">{targetArrivalClock} COT</strong>
                </span>
                {schedule && schedule.mode !== "inactive_service" ? (
                  <>
                    <span>
                      {t("plan.budget")}{" "}
                      <strong className="font-medium text-ink">
                        {formatMinutesDecimal(schedule.totalBudgetedMin)}
                      </strong>
                    </span>
                    <span className="text-faint">
                      {t("plan.summaryLine", {
                        mean: formatMinutesDecimal(schedule.totalMeanMin),
                        rss: formatMinutesDecimal(schedule.reliabilityBufferMin),
                        margin: formatMinutesDecimal(schedule.safetyMarginMin)
                      })}
                    </span>
                  </>
                ) : (
                  <span className="text-faint">
                    {t("plan.activeDays", { days: activeDaysSummary })}
                  </span>
                )}
              </>
            )}
          </div>

          {source === "not_scheduled" ? (
            <p className="text-xs text-muted">{t("plan.notScheduledHint")}</p>
          ) : null}

          {isInactiveService ? (
            <div
              role="status"
              className="rounded-lg border border-crimson-border bg-crimson-bg px-3 py-2.5 text-xs text-crimson-ink"
            >
              <p className="font-mono text-[10px] uppercase tracking-wider">
                {isForward ? t("plan.forwardCutoffTitle") : t("plan.inactiveServiceTitle")}
              </p>
              {humanInactiveMessages.length > 0 ? (
                <ul className="mt-1 space-y-1">
                  {humanInactiveMessages.map((msg) => (
                    <li key={msg} className="leading-snug">
                      {msg}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-1 leading-snug">
                  {isForward
                    ? t("plan.forwardCutoffBody", { departure: forwardDepartureClockDisplay })
                    : t("plan.inactiveGeneric")}
                </p>
              )}
            </div>
          ) : null}

          {activeLive ? (
            <div className="space-y-2 pt-0.5">
              <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums">
                {activeLive.status === "no_vehicles" || activeLive.noVehiclesRoutes.length > 0 ? (
                  <span className="rounded-md border border-crimson-border bg-crimson-bg px-2 py-0.5 text-crimson-ink">
                    {activeLive.noVehiclesRoutes.length > 0
                      ? t("plan.liveNoVehiclesRoutes", {
                          routes: activeLive.noVehiclesRoutes.join(", ")
                        })
                      : t("plan.liveNoVehicles")}
                  </span>
                ) : null}

                {activeLive.status !== "no_vehicles" ? (
                  <span
                    className={`rounded-md border px-2 py-0.5 ${
                      activeLive.delayMin >= 10
                        ? "border-crimson-border bg-crimson-bg text-crimson-ink"
                        : activeLive.delayMin > 0
                          ? "border-amber-border bg-amber-bg text-amber-ink"
                          : "border-emerald-border bg-emerald-bg text-emerald-ink"
                    }`}
                  >
                    {activeLive.delayMin > 0
                      ? t("plan.liveDelay", { min: activeLive.delayMin })
                      : t("plan.liveOnTime")}
                  </span>
                ) : null}

                {vehicleSummary ? (
                  <span className="rounded-md border border-line bg-subtle px-2 py-0.5 text-ink">
                    {vehicleSummary}
                  </span>
                ) : null}
              </div>

              {activeLive.alerts.length > 0 ? (
                <div
                  role="status"
                  className="rounded-lg border border-crimson-border bg-crimson-bg px-3 py-2 text-xs text-crimson-ink"
                >
                  <p className="font-mono text-[10px] uppercase tracking-wider">
                    {t("plan.liveAlertTitle")}
                  </p>
                  <ul className="mt-1 space-y-0.5">
                    {activeLive.alerts.map((header) => (
                      <li key={header} className="line-clamp-2 leading-snug">
                        {header}
                      </li>
                    ))}
                  </ul>
                  {activeLive.extraAlertsCount > 0 ? (
                    <p className="mt-1 font-mono text-[10px] opacity-80">
                      {t("plan.liveAlertMore", { count: activeLive.extraAlertsCount })}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : liveTelemetry?.state === "waiting_window" ? (
            <p className="font-mono text-[11px] text-faint">
              {t("plan.liveWindowWaiting")}
            </p>
          ) : null}

          {updatedAtLabel ? (
            <p className="font-mono text-[11px] tabular-nums text-faint">
              {t("plan.workerUpdated", { time: updatedAtLabel })}
            </p>
          ) : null}

          {errorMessage ? (
            <p className="rounded-md border border-amber-border bg-amber-bg px-2.5 py-1.5 text-xs text-amber-ink">
              {errorMessage}
            </p>
          ) : null}
        </div>

        {/* Right: Prominent Clock */}
        <div className="flex shrink-0 items-baseline justify-between gap-4 rounded-lg border border-line bg-subtle px-4 py-2.5 sm:flex-col sm:items-end sm:gap-0.5">
          <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
            {isForward ? t("plan.estimatedArrival") : t("plan.recommendedLeave")}
          </span>
          <div className="flex items-baseline gap-1.5 font-mono tabular-nums">
            <span
              className={`text-2xl font-semibold tracking-tight ${
                source === "not_scheduled" || activeResult?.mode === "inactive_service"
                  ? "text-faint"
                  : "text-ink-strong"
              }`}
            >
              {isForward ? forwardArrivalDisplay : leaveClockDisplay}
            </span>
            <span className="text-xs text-muted">
              COT
              {isForward
                ? forwardEta &&
                  forwardEta.mode !== "inactive_service" &&
                  forwardEta.expectedArrivalDayOffset > 0
                  ? ` (+${String(forwardEta.expectedArrivalDayOffset)}d)`
                  : ""
                : schedule && schedule.previousDayOffset < 0
                  ? " (-1d)"
                  : ""}
            </span>
          </div>
          {isForward ? (
            <span className="font-mono text-[10px] tabular-nums text-muted">
              {t("common.leave")} {forwardDepartureClockDisplay} COT
            </span>
          ) : null}
        </div>
      </div>

      {/* Horizontal Leg Strip */}
      {legStripItems && legStripItems.length > 0 ? (
        <div className="mt-4">
          <CommuteLegStrip legs={legStripItems} />
        </div>
      ) : null}

      {/* Action Bar */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle pt-3">
        <div className="flex flex-wrap items-center gap-2">
          {hasBreakdown ? (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              aria-expanded={expanded}
              className="rounded-md border border-line bg-subtle px-2.5 py-1.5 font-mono text-[11px] text-ink transition hover:border-line-strong hover:bg-elevated"
            >
              {expanded
                ? t("plan.hideBreakdown")
                : t("plan.showBreakdown", { count: activeResult.legs.length })}
            </button>
          ) : null}

          <Link
            href={
              isForward
                ? `/commutes/${commuteId}/simulator?mode=forward`
                : `/commutes/${commuteId}/simulator`
            }
            className="rounded-md border border-emerald-border bg-emerald-bg px-2.5 py-1.5 font-mono text-[11px] font-medium text-emerald-ink transition hover:border-emerald-border hover:bg-emerald-bg"
          >
            {t("common.simulateWhatIf")}
          </Link>

          <Link
            href={`/commutes/${commuteId}/simulator?mode=forward&now=1`}
            className="rounded-md border border-line bg-subtle px-2.5 py-1.5 font-mono text-[11px] font-medium text-ink transition hover:border-line-strong hover:bg-elevated"
          >
            {t("common.estimateArrival")}
          </Link>

          <Link
            href={`/commutes/${commuteId}/edit`}
            className="rounded-md border border-line bg-subtle px-2.5 py-1.5 font-mono text-[11px] text-muted transition hover:border-line-strong hover:text-ink-strong"
          >
            {t("common.edit")}
          </Link>
        </div>

        <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
          {activeDaysSummary}
        </span>
      </div>

      {/* Expandable Minute-by-Minute Per-Leg Breakdown */}
      {hasBreakdown && expanded ? (
        <div className="mt-4 border-t border-line-subtle pt-4">
          <ScheduleBreakdown
            schedule={activeResult}
            stopNamesById={stopNamesById}
            liveTelemetryByKey={activeLive?.legTelemetryByKey}
          />
        </div>
      ) : null}
    </article>
  );
}
