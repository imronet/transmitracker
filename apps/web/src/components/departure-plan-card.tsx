"use client";

import Link from "next/link";
import { useState } from "react";
import type { ScheduleResult } from "@transmitracker/core";
import { InfoTooltip } from "@/components/info-tooltip";
import { ScheduleBreakdown } from "@/components/schedule-breakdown";
import type { TranslationKey } from "@/lib/i18n";
import { useLocale } from "@/lib/i18n/locale-context";
import { formatMinutesDecimal } from "@/lib/plans";

export type PlanCardSource = "worker_plan" | "live_preview" | "not_scheduled" | "incomplete";

export interface DeparturePlanCardProps {
  commuteId: string;
  commuteName: string;
  targetArrivalClock: string;
  activeDaysSummary: string;
  source: PlanCardSource;
  persistedMode: string | null;
  updatedAtLabel: string | null;
  schedule: ScheduleResult | null;
  stopNamesById: Readonly<Record<string, string>>;
  errorMessage?: string | null;
  defaultExpanded?: boolean;
}

function resolveModeBadge(
  source: PlanCardSource,
  persistedMode: string | null,
  schedule: ScheduleResult | null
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
  if (mode === "calibrated_schedule" || mode === "live_adjusted") {
    return {
      labelKey: "plan.calibrated",
      classes: "border-emerald-border bg-emerald-bg text-emerald-ink",
      dotClass: "bg-emerald-signal",
      showModeTooltip: true
    };
  }
  if (mode === "theoretical_schedule") {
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
  targetArrivalClock,
  activeDaysSummary,
  source,
  persistedMode,
  updatedAtLabel,
  schedule,
  stopNamesById,
  errorMessage,
  defaultExpanded = false
}: DeparturePlanCardProps) {
  const { t } = useLocale();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const badge = resolveModeBadge(source, persistedMode, schedule);

  const leaveClockDisplay =
    source === "not_scheduled"
      ? "--:--"
      : schedule && schedule.mode !== "inactive_service" && schedule.recommendedLeaveClock
        ? schedule.recommendedLeaveClock
        : "--:--";

  const hasBreakdown = schedule !== null && source !== "not_scheduled";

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
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs tabular-nums text-muted">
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
          </div>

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

        {/* Right: Prominent Leave Clock */}
        <div className="flex shrink-0 items-baseline justify-between gap-4 rounded-lg border border-line bg-subtle px-4 py-2.5 sm:flex-col sm:items-end sm:gap-0.5">
          <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
            {t("plan.recommendedLeave")}
          </span>
          <div className="flex items-baseline gap-1.5 font-mono tabular-nums">
            <span
              className={`text-2xl font-semibold tracking-tight ${
                source === "not_scheduled" || schedule?.mode === "inactive_service"
                  ? "text-faint"
                  : "text-ink-strong"
              }`}
            >
              {leaveClockDisplay}
            </span>
            <span className="text-xs text-muted">
              COT{schedule && schedule.previousDayOffset < 0 ? " (-1d)" : ""}
            </span>
          </div>
        </div>
      </div>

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
                : t("plan.showBreakdown", { count: schedule.legs.length })}
            </button>
          ) : null}

          <Link
            href={`/commutes/${commuteId}/simulator`}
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
          <ScheduleBreakdown schedule={schedule} stopNamesById={stopNamesById} />
        </div>
      ) : null}
    </article>
  );
}
