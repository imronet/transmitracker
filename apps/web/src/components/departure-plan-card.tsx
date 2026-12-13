"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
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
import { formatClockWithDayOffset } from "@/lib/plans";
import { formatHumanInactiveReason, formatRelativeCountdown } from "@/lib/ux-copy";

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
  schedule: ScheduleResult | null;
  forwardEta?: ForwardEtaResult | null;
  stopNamesById: Readonly<Record<string, string>>;
  legStripItems?: readonly CommuteLegStripItem[];
  liveTelemetry?: CommuteLiveTelemetryView | null;
  nowSecOfDay?: number;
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
  schedule,
  forwardEta = null,
  stopNamesById,
  legStripItems,
  liveTelemetry,
  nowSecOfDay,
  errorMessage,
  defaultExpanded = false
}: DeparturePlanCardProps) {
  const { locale, t } = useLocale();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [elapsedSec, setElapsedSec] = useState(0);

  // Tick relative countdown gently every 30s without hydration mismatch
  useEffect(() => {
    if (nowSecOfDay === undefined) {
      return;
    }
    const interval = window.setInterval(() => {
      setElapsedSec((prev) => prev + 30);
    }, 30_000);
    return () => window.clearInterval(interval);
  }, [nowSecOfDay]);

  const isForward = scheduleMode === "forward";
  const activeResult: ScheduleResult | ForwardEtaResult | null = isForward ? forwardEta : schedule;
  const badge = resolveModeBadge(source, persistedMode, activeResult);
  const activeLive = liveTelemetry?.state === "active" ? liveTelemetry : null;
  const liveTone = activeLive ? liveToneClasses(activeLive.tone) : null;
  const vehicleSummary = activeLive ? formatVehicleSummary(activeLive, t) : null;

  const isInactiveService =
    source !== "not_scheduled" &&
    activeResult !== null &&
    activeResult.mode === "inactive_service";

  const hasBreakdown = activeResult !== null && source !== "not_scheduled";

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

  const forwardSafeWithOffset =
    forwardEta && forwardEta.mode !== "inactive_service" && forwardEta.safeArrivalClock
      ? formatClockWithDayOffset(forwardEta.safeArrivalClock, forwardEta.safeArrivalDayOffset)
      : null;

  const totalDurationMin =
    source === "not_scheduled" || isInactiveService || !activeResult
      ? null
      : isForward && forwardEta
        ? Math.round(forwardEta.totalExpectedMin)
        : !isForward && schedule
          ? Math.round(schedule.totalBudgetedMin)
          : null;

  const currentSecOfDay =
    nowSecOfDay !== undefined ? nowSecOfDay + elapsedSec : undefined;

  const countdown =
    currentSecOfDay !== undefined &&
    source !== "not_scheduled" &&
    !isInactiveService &&
    activeResult
      ? isForward && forwardEta
        ? formatRelativeCountdown({
            targetSec: forwardEta.departureSec,
            dayOffset: 0,
            nowSecOfDay: currentSecOfDay,
            isForward: true,
            t
          })
        : !isForward && schedule && schedule.recommendedLeaveSec !== null
          ? formatRelativeCountdown({
              targetSec: schedule.recommendedLeaveSec,
              dayOffset: schedule.previousDayOffset,
              nowSecOfDay: currentSecOfDay,
              isForward: false,
              t
            })
          : null
      : null;

  const countdownClasses =
    countdown?.tone === "urgent"
      ? "border-emerald-border bg-emerald-bg text-emerald-ink"
      : countdown?.tone === "upcoming"
        ? "border-line-strong bg-subtle text-ink"
        : "border-line-subtle bg-subtle text-faint";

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

  const heroTime = isForward ? forwardArrivalDisplay : leaveClockDisplay;
  const heroDayOffset = isForward
    ? forwardEta &&
      forwardEta.mode !== "inactive_service" &&
      forwardEta.expectedArrivalDayOffset > 0
      ? ` (+${String(forwardEta.expectedArrivalDayOffset)}d)`
      : ""
    : schedule && schedule.previousDayOffset < 0
      ? " (-1d)"
      : "";

  const secondaryAnchorLine = isForward
    ? t("plan.departAtLine", { time: `${forwardDepartureClockDisplay} COT` })
    : t("plan.arriveAtLine", { time: `${targetArrivalClock} COT` });

  const primarySimulatorHref = isForward
    ? `/commutes/${commuteId}/simulator?mode=forward`
    : `/commutes/${commuteId}/simulator`;

  return (
    <article
      className="cards-card p-4 sm:p-5"
      data-cards-collapsed={!expanded ? "true" : undefined}
    >
      {/* Level 1: Calm Scannable Summary */}
      <div className="space-y-4">
        {/* Top Row: Name + Compact Status Badge */}
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold tracking-tight text-ink-strong sm:text-lg">
              {commuteName}
            </h3>

            {activeLive && liveTone ? (
              <span
                className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider tabular-nums ${liveTone.badge}`}
              >
                <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${liveTone.dot}`} />
                {t("plan.statusLiveShort")}
                {activeLive.ageSec !== null ? (
                  <span className="font-normal opacity-85">
                    · {formatFreshnessAge(activeLive.ageSec, locale)}
                  </span>
                ) : null}
              </span>
            ) : (
              <span
                className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider ${badge.classes}`}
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
            )}
          </div>

          {countdown ? (
            <span
              className={`inline-flex shrink-0 items-center rounded border px-2.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${countdownClasses}`}
            >
              {countdown.label}
            </span>
          ) : (
            <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
              {activeDaysSummary}
            </span>
          )}
        </div>

        {/* Hero Time + Secondary Anchor Line */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-faint">
              {isForward ? t("plan.estimatedArrival") : t("plan.recommendedLeave")}
            </p>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <div className="flex items-baseline gap-1.5 font-mono tabular-nums">
                <span
                  className={`text-3xl font-semibold leading-none tracking-tight sm:text-4xl ${
                    source === "not_scheduled" || isInactiveService
                      ? "text-faint"
                      : "text-ink-strong"
                  }`}
                >
                  {heroTime}
                </span>
                <span className="text-xs font-medium text-muted">
                  COT{heroDayOffset}
                </span>
              </div>

              <span className="font-mono text-xs font-medium tabular-nums text-muted">
                {secondaryAnchorLine}
              </span>
            </div>
          </div>

          {/* Concise Duration / Safe ETA Meta */}
          {source === "not_scheduled" ? (
            <p className="text-xs text-muted">{t("plan.notScheduledHint")}</p>
          ) : (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs tabular-nums text-muted">
              {totalDurationMin !== null ? (
                <span>{t("plan.totalDurationShort", { min: totalDurationMin })}</span>
              ) : null}
              {isForward && forwardSafeWithOffset ? (
                <span className="text-faint">
                  {t("plan.safeArrivalInline", { time: forwardSafeWithOffset })}
                </span>
              ) : null}
            </div>
          )}
        </div>

        {/* Live Telemetry Chips (only when active inside pre-departure window) */}
        {activeLive ? (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] tabular-nums">
              {activeLive.status === "no_vehicles" || activeLive.noVehiclesRoutes.length > 0 ? (
                <span className="rounded border border-crimson-border bg-crimson-bg px-2 py-0.5 text-crimson-ink">
                  {activeLive.noVehiclesRoutes.length > 0
                    ? t("plan.liveNoVehiclesRoutes", {
                        routes: activeLive.noVehiclesRoutes.join(", ")
                      })
                    : t("plan.liveNoVehicles")}
                </span>
              ) : null}

              {activeLive.status !== "no_vehicles" ? (
                <span
                  className={`rounded border px-2 py-0.5 ${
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
                <span className="rounded border border-line bg-subtle px-2 py-0.5 text-ink">
                  {vehicleSummary}
                </span>
              ) : null}
            </div>

            {activeLive.alerts.length > 0 ? (
              <div
                role="status"
                className="rounded-md border border-crimson-border bg-crimson-bg px-3 py-2 text-xs text-crimson-ink"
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
        ) : null}

        {/* Human-Friendly Inactive Service Notice */}
        {isInactiveService ? (
          <div
            role="status"
            className="rounded-md border border-crimson-border bg-crimson-bg px-3 py-2.5 text-xs text-crimson-ink"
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

        {errorMessage ? (
          <p className="rounded-md border border-amber-border bg-amber-bg px-3 py-2 text-xs text-amber-ink">
            {errorMessage}
          </p>
        ) : null}

        {/* Single-Line Pill Strip of Legs */}
        {legStripItems && legStripItems.length > 0 ? (
          <CommuteLegStrip legs={legStripItems} variant="pills" />
        ) : null}

        {/* Clean Action Bar (>= 44px touch targets on mobile) */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle pt-3">
          <div className="flex flex-wrap items-center gap-2">
            {hasBreakdown ? (
              <button
                type="button"
                onClick={() => setExpanded((prev) => !prev)}
                aria-expanded={expanded}
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md border border-line bg-subtle px-3 py-2 font-mono text-xs font-medium text-ink transition hover:border-line-strong hover:bg-elevated md:min-h-0 md:px-2.5 md:py-1.5 md:text-[11px]"
              >
                <span>
                  {expanded
                    ? t("plan.hideRouteDetails")
                    : t("plan.showRouteDetails", { count: activeResult.legs.length })}
                </span>
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 12 12"
                  fill="none"
                  aria-hidden="true"
                  className={`transition-transform duration-200 ${expanded ? "rotate-180" : ""}`}
                >
                  <path
                    d="M2.5 4.5L6 8L9.5 4.5"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            ) : null}

            <Link
              href={primarySimulatorHref}
              className="inline-flex min-h-[44px] items-center rounded-md border border-emerald-border bg-emerald-bg px-3 py-2 font-mono text-xs font-semibold text-emerald-ink transition hover:opacity-90 md:min-h-0 md:px-2.5 md:py-1.5 md:text-[11px]"
            >
              {t("common.simulateWhatIf")}
            </Link>
          </div>

          <div className="flex items-center gap-2">
            <Link
              href={`/commutes/${commuteId}/simulator?mode=forward&now=1`}
              className="inline-flex min-h-[44px] items-center rounded-md border border-line bg-surface px-2.5 py-2 font-mono text-[11px] text-muted transition hover:border-line-strong hover:text-ink-strong md:min-h-0 md:py-1.5"
            >
              {t("common.estimateArrival")}
            </Link>
            <Link
              href={`/commutes/${commuteId}/edit`}
              className="inline-flex min-h-[44px] items-center rounded-md border border-transparent px-2.5 py-2 font-mono text-[11px] text-muted transition hover:border-line hover:bg-subtle hover:text-ink-strong md:min-h-0 md:py-1.5"
            >
              {t("common.edit")}
            </Link>
          </div>
        </div>
      </div>

      {/* Level 2: Smooth 0fr/1fr Vertical Timeline + Level 3 Technical Drawer */}
      {hasBreakdown ? (
        <div
          className="cards-disclosure"
          data-open={expanded ? "true" : "false"}
          aria-hidden={!expanded}
        >
          <div className="cards-disclosure__inner">
            <div className="mt-4 border-t border-line-subtle pt-4">
              <ScheduleBreakdown
                schedule={activeResult}
                stopNamesById={stopNamesById}
                liveTelemetryByKey={activeLive?.legTelemetryByKey}
                presentation="commuter"
              />
            </div>
          </div>
        </div>
      ) : null}
    </article>
  );
}
