"use client";

import type { LegBreakdown, ScheduleResult } from "@transmitracker/core";
import { TRANSIT_SYSTEM_LABELS } from "@/lib/commutes";
import {
  formatMinutesDecimal,
  formatNormalizedClockHHMM,
  formatSignedMinutes
} from "@/lib/plans";

interface ScheduleBreakdownProps {
  schedule: ScheduleResult;
  stopNamesById?: Readonly<Record<string, string>>;
}

function legTypeBadge(leg: LegBreakdown): { label: string; classes: string } {
  if (leg.legType === "walk") {
    return {
      label: "WALK",
      classes: "border-[#2E2E2E] bg-[#141414] text-[#EDE9DD]"
    };
  }
  if (leg.legType === "transfer") {
    return {
      label: "TRANSFER",
      classes: "border-[#2E2E2E] bg-[#141414] text-[#A1A1AA]"
    };
  }
  const sysLabel = leg.system ? TRANSIT_SYSTEM_LABELS[leg.system] : "TRANSIT";
  return {
    label: sysLabel,
    classes: "border-emerald-900/70 bg-emerald-950/30 text-emerald-300"
  };
}

function resolveLegTitle(
  leg: LegBreakdown,
  stopNamesById?: Readonly<Record<string, string>>
): string {
  if (leg.legType === "walk") {
    return leg.label ?? "Walk";
  }
  if (leg.legType === "transfer") {
    return leg.label ?? "Station / Stop Transfer";
  }
  const routeName = leg.routeShortName ?? leg.routeId ?? "Transit";
  const originName =
    (leg.originStopId && stopNamesById?.[leg.originStopId]) || leg.originStopId || "?";
  const destName =
    (leg.destStopId && stopNamesById?.[leg.destStopId]) || leg.destStopId || "?";
  return `${routeName} (${originName} -> ${destName})`;
}

export function ScheduleBreakdown({ schedule, stopNamesById }: ScheduleBreakdownProps) {
  return (
    <div className="space-y-3">
      {/* Per-Leg Chronological Breakdown */}
      <div className="space-y-2">
        {schedule.legs.map((leg) => {
          const badge = legTypeBadge(leg);
          const title = resolveLegTitle(leg, stopNamesById);
          const hasBias = leg.biasMin !== null && Math.abs(leg.biasMin) >= 0.05;
          const hasCiclovia =
            leg.cicloviaApplied && (leg.cicloviaSurchargeMin ?? 0) > 0;

          return (
            <div
              key={`${leg.seq}-${leg.legId ?? leg.legType}`}
              className="rounded-lg border border-[#222222] bg-[#0A0A0A] px-3.5 py-2.5"
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="font-mono text-[10px] tabular-nums text-[#71717A]">
                    #{leg.seq}
                  </span>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] tracking-wider ${badge.classes}`}
                  >
                    {badge.label}
                  </span>
                  <span className="truncate text-xs font-medium text-[#F5F5F5]" title={title}>
                    {title}
                  </span>
                  {!leg.operates ? (
                    <span className="rounded border border-rose-900/80 bg-rose-950/40 px-1.5 py-0.5 font-mono text-[10px] text-rose-300">
                      INACTIVE
                    </span>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-3 font-mono text-[11px] tabular-nums">
                  {leg.operates ? (
                    <>
                      <span className="text-[#71717A]">
                        {formatNormalizedClockHHMM(leg.requiredStartSec)} -&gt;{" "}
                        {formatNormalizedClockHHMM(leg.requiredArrivalSec)}
                      </span>
                      <span className="font-semibold text-[#EDE9DD]">
                        {formatMinutesDecimal(leg.totalLegMeanMin)}
                      </span>
                    </>
                  ) : (
                    <span className="text-rose-300">No service</span>
                  )}
                </div>
              </div>

              {leg.legType === "transit" && leg.operates ? (
                <div className="mt-2 flex flex-wrap items-center gap-x-3.5 gap-y-1.5 border-t border-[#1A1A1A] pt-2 font-mono text-[11px] tabular-nums text-[#A1A1AA]">
                  <span>
                    Wait{" "}
                    <strong className="font-medium text-[#EDE9DD]">
                      {formatMinutesDecimal(leg.waitMeanMin)}
                    </strong>
                    {leg.waitRegime === "discrete_dispatch" && leg.selectedDepartureSec !== null
                      ? ` (discrete @ ${formatNormalizedClockHHMM(leg.selectedDepartureSec)})`
                      : leg.effectiveHeadwayMin !== null
                        ? ` (h=${formatMinutesDecimal(leg.effectiveHeadwayMin)})`
                        : ""}
                  </span>

                  <span>
                    Ride{" "}
                    <strong className="font-medium text-[#EDE9DD]">
                      {formatMinutesDecimal(leg.travelMeanMin)}
                    </strong>
                    {leg.baseTravelMin !== null
                      ? ` (sched ${formatMinutesDecimal(leg.baseTravelMin)})`
                      : ""}
                  </span>

                  {hasBias || leg.usedCalibrationBias ? (
                    <span
                      className={
                        leg.usedCalibrationBias ? "text-emerald-300" : "text-[#A1A1AA]"
                      }
                    >
                      Bias {formatSignedMinutes(leg.biasMin ?? 0)} (
                      {leg.usedCalibrationBias ? "EWMA" : "Prior"})
                    </span>
                  ) : null}

                  {hasCiclovia ? (
                    <span className="rounded border border-amber-900/70 bg-amber-950/35 px-1.5 py-0.5 text-[10px] text-amber-300">
                      Ciclovia {formatSignedMinutes(leg.cicloviaSurchargeMin ?? 0)}
                    </span>
                  ) : leg.cicloviaApplied ? (
                    <span className="rounded border border-amber-900/60 bg-amber-950/25 px-1.5 py-0.5 text-[10px] text-amber-300/90">
                      Ciclovia window (+0.0m)
                    </span>
                  ) : null}

                  <span className="text-[#71717A]">
                    sigma_w {formatMinutesDecimal(leg.waitSigmaMin)} / sigma_r{" "}
                    {formatMinutesDecimal(leg.travelSigmaMin)}
                    {leg.usedCalibrationSigma ? " (MAD)" : " (prior)"}
                  </span>
                </div>
              ) : leg.legType !== "transit" ? (
                <div className="mt-1.5 font-mono text-[11px] tabular-nums text-[#71717A]">
                  {leg.legType === "walk" ? "Walk duration" : "Transfer duration"}:{" "}
                  <span className="text-[#A1A1AA]">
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
          className="rounded-lg border border-rose-900/80 bg-rose-950/30 px-3.5 py-2.5 text-xs text-rose-200"
        >
          <p className="font-mono text-[10px] uppercase tracking-wider text-rose-300">
            Inactive Service Diagnostics
          </p>
          <ul className="mt-1.5 space-y-1">
            {schedule.inactiveReasons.map((reason) => (
              <li key={`${reason.seq}-${reason.code}`} className="leading-relaxed">
                Leg #{reason.seq} ({reason.code}): {reason.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Transparent Budget Summation Strip */}
      {schedule.mode !== "inactive_service" ? (
        <div className="grid grid-cols-2 gap-2 rounded-lg border border-[#262626] bg-[#141414] p-3 font-mono text-[11px] tabular-nums sm:grid-cols-4">
          <div>
            <p className="text-[10px] uppercase tracking-wider text-[#71717A]">
              Leg Means Sum
            </p>
            <p className="mt-0.5 text-xs font-medium text-[#F5F5F5]">
              {formatMinutesDecimal(schedule.totalMeanMin)}
            </p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-wider text-[#71717A]">
              RSS Buffer ({schedule.zSkew.toFixed(2)} x {schedule.rssSigmaMin.toFixed(1)}m)
            </p>
            <p className="mt-0.5 text-xs font-medium text-[#EDE9DD]">
              +{formatMinutesDecimal(schedule.reliabilityBufferMin)}
            </p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-wider text-[#71717A]">
              Safety Margin
            </p>
            <p className="mt-0.5 text-xs font-medium text-[#EDE9DD]">
              +{formatMinutesDecimal(schedule.safetyMarginMin)}
            </p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-wider text-[#71717A]">
              Total Budget -&gt; Leave
            </p>
            <p className="mt-0.5 text-xs font-semibold text-emerald-300">
              {formatMinutesDecimal(schedule.totalBudgetedMin)} -&gt;{" "}
              {schedule.recommendedLeaveClock ?? "--:--"} COT
              {schedule.previousDayOffset < 0 ? " (-1d)" : ""}
            </p>
          </div>
        </div>
      ) : null}
    </div>
  );
}
