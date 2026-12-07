"use client";

import Link from "next/link";
import { useState } from "react";
import type { ScheduleResult } from "@transmitracker/core";
import { ScheduleBreakdown } from "@/components/schedule-breakdown";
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
): { label: string; classes: string; dotClass: string } {
  if (source === "not_scheduled") {
    return {
      label: "Not Scheduled Today",
      classes: "border-[#323232] bg-[#141414] text-[#A1A1AA]",
      dotClass: "bg-[#71717A]"
    };
  }

  const mode = persistedMode ?? schedule?.mode ?? "inactive_service";
  if (mode === "calibrated_schedule" || mode === "live_adjusted") {
    return {
      label: "Calibrated",
      classes: "border-emerald-900/80 bg-emerald-950/40 text-emerald-300",
      dotClass: "bg-emerald-400"
    };
  }
  if (mode === "theoretical_schedule") {
    return {
      label: "Theoretical",
      classes: "border-amber-900/80 bg-amber-950/40 text-amber-300",
      dotClass: "bg-amber-400"
    };
  }
  return {
    label: "Inactive Service",
    classes: "border-rose-900/80 bg-rose-950/40 text-rose-300",
    dotClass: "bg-rose-500"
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
    <article className="rounded-xl border border-[#262626] bg-[#111111] p-4 sm:p-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        {/* Left: Commute Identity & Badges */}
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold tracking-tight text-[#F5F5F5]">
              {commuteName}
            </h3>

            <span
              className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider ${badge.classes}`}
            >
              <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${badge.dotClass}`} />
              {badge.label}
            </span>

            {source === "live_preview" ? (
              <span className="rounded-md border border-sky-900/80 bg-sky-950/35 px-2 py-0.5 font-mono text-[10px] tracking-wider text-sky-300">
                Live Preview (awaiting worker plan)
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs tabular-nums text-[#A1A1AA]">
            <span>
              Target Arrival{" "}
              <strong className="font-medium text-[#EDE9DD]">{targetArrivalClock} COT</strong>
            </span>
            {schedule && schedule.mode !== "inactive_service" ? (
              <>
                <span>
                  Budget{" "}
                  <strong className="font-medium text-[#EDE9DD]">
                    {formatMinutesDecimal(schedule.totalBudgetedMin)}
                  </strong>
                </span>
                <span className="text-[#71717A]">
                  Mean {formatMinutesDecimal(schedule.totalMeanMin)} + RSS{" "}
                  {formatMinutesDecimal(schedule.reliabilityBufferMin)} + Margin{" "}
                  {formatMinutesDecimal(schedule.safetyMarginMin)}
                </span>
              </>
            ) : (
              <span className="text-[#71717A]">Active days: {activeDaysSummary}</span>
            )}
          </div>

          {updatedAtLabel ? (
            <p className="font-mono text-[11px] tabular-nums text-[#71717A]">
              Worker plan updated: {updatedAtLabel}
            </p>
          ) : null}

          {errorMessage ? (
            <p className="rounded-md border border-amber-900/70 bg-amber-950/30 px-2.5 py-1.5 text-xs text-amber-200">
              {errorMessage}
            </p>
          ) : null}
        </div>

        {/* Right: Prominent Leave Clock */}
        <div className="flex shrink-0 items-baseline justify-between gap-4 rounded-lg border border-[#262626] bg-[#0A0A0A] px-4 py-2.5 sm:flex-col sm:items-end sm:gap-0.5">
          <span className="font-mono text-[10px] uppercase tracking-wider text-[#71717A]">
            Recommended Leave
          </span>
          <div className="flex items-baseline gap-1.5 font-mono tabular-nums">
            <span
              className={`text-2xl font-semibold tracking-tight ${
                source === "not_scheduled" || schedule?.mode === "inactive_service"
                  ? "text-[#71717A]"
                  : "text-[#F5F5F5]"
              }`}
            >
              {leaveClockDisplay}
            </span>
            <span className="text-xs text-[#A1A1AA]">
              COT{schedule && schedule.previousDayOffset < 0 ? " (-1d)" : ""}
            </span>
          </div>
        </div>
      </div>

      {/* Action Bar */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[#1F1F1F] pt-3">
        <div className="flex flex-wrap items-center gap-2">
          {hasBreakdown ? (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              aria-expanded={expanded}
              className="rounded-md border border-[#262626] bg-[#0A0A0A] px-2.5 py-1.5 font-mono text-[11px] text-[#EDE9DD] transition hover:border-[#3F3F46] hover:bg-[#141414]"
            >
              {expanded
                ? "Hide Per-Leg Breakdown"
                : `Show Per-Leg Breakdown (${schedule.legs.length} legs)`}
            </button>
          ) : null}

          <Link
            href={`/commutes/${commuteId}/simulator`}
            className="rounded-md border border-emerald-900/70 bg-emerald-950/30 px-2.5 py-1.5 font-mono text-[11px] font-medium text-emerald-300 transition hover:border-emerald-700/80 hover:bg-emerald-950/60"
          >
            Simulate What-If
          </Link>

          <Link
            href={`/commutes/${commuteId}/edit`}
            className="rounded-md border border-[#262626] bg-[#0A0A0A] px-2.5 py-1.5 font-mono text-[11px] text-[#A1A1AA] transition hover:border-[#3F3F46] hover:text-[#F5F5F5]"
          >
            Edit
          </Link>
        </div>

        <span className="font-mono text-[10px] uppercase tracking-wider text-[#71717A]">
          {activeDaysSummary}
        </span>
      </div>

      {/* Expandable Minute-by-Minute Per-Leg Breakdown */}
      {hasBreakdown && expanded ? (
        <div className="mt-4 border-t border-[#1F1F1F] pt-4">
          <ScheduleBreakdown schedule={schedule} stopNamesById={stopNamesById} />
        </div>
      ) : null}
    </article>
  );
}
