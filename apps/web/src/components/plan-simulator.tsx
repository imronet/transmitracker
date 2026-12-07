"use client";

import { useMemo, useState } from "react";
import {
  resolveServiceDay,
  type CommuteLegInput,
  type DayGroup,
  type HolidayOverride,
  type LegCalibrationSnapshot,
  type LegProfileSnapshot
} from "@transmitracker/core";
import { ScheduleBreakdown } from "@/components/schedule-breakdown";
import { clockToSeconds, secondsToClock } from "@/lib/commutes";
import {
  computeLeaveTimeDelta,
  formatMinutesDecimal,
  resolveSimulationServiceDate,
  simulateCommuteSchedule
} from "@/lib/plans";

export interface PlanSimulatorProps {
  commuteName: string;
  legs: readonly CommuteLegInput[];
  profileLookup: Readonly<Record<string, LegProfileSnapshot>>;
  calibrationLookup: Readonly<Record<string, LegCalibrationSnapshot>>;
  stopNamesById: Readonly<Record<string, string>>;
  savedHolidayOverrides: readonly HolidayOverride[];
  defaultServiceDate: string;
  baselineTargetArrivalSec: number;
  baselineDayGroup: DayGroup;
  baselineCicloviaActive: boolean;
  baselineSafetyMarginMin: number;
  baselineZSkew: number;
}

const DAY_GROUP_OPTIONS: readonly { value: DayGroup; label: string }[] = [
  { value: "weekday", label: "Weekday" },
  { value: "saturday", label: "Saturday" },
  { value: "sunday_holiday", label: "Sunday / Holiday" }
];

function modeBadgeProps(mode: string): { label: string; classes: string } {
  if (mode === "calibrated_schedule") {
    return {
      label: "Calibrated",
      classes: "border-emerald-900/80 bg-emerald-950/40 text-emerald-300"
    };
  }
  if (mode === "theoretical_schedule") {
    return {
      label: "Theoretical",
      classes: "border-amber-900/80 bg-amber-950/40 text-amber-300"
    };
  }
  return {
    label: "Inactive Service",
    classes: "border-rose-900/80 bg-rose-950/40 text-rose-300"
  };
}

export function PlanSimulator({
  commuteName,
  legs,
  profileLookup,
  calibrationLookup,
  stopNamesById,
  savedHolidayOverrides,
  defaultServiceDate,
  baselineTargetArrivalSec,
  baselineDayGroup,
  baselineCicloviaActive,
  baselineSafetyMarginMin,
  baselineZSkew
}: PlanSimulatorProps) {
  const [targetClock, setTargetClock] = useState<string>(() =>
    secondsToClock(baselineTargetArrivalSec)
  );
  const [serviceDate, setServiceDate] = useState<string>(defaultServiceDate);
  const [dayGroup, setDayGroup] = useState<DayGroup>(baselineDayGroup);
  const [cicloviaActive, setCicloviaActive] = useState<boolean>(baselineCicloviaActive);
  const [safetyMarginMin, setSafetyMarginMin] = useState<number>(baselineSafetyMarginMin);
  const [zSkew, setZSkew] = useState<number>(baselineZSkew);
  const [useCalibration, setUseCalibration] = useState<boolean>(true);
  const [dateHint, setDateHint] = useState<string | null>(null);

  const hasCalibrationData = useMemo(
    () => Object.values(calibrationLookup).some((snap) => snap.nValid > 0),
    [calibrationLookup]
  );

  const parsedTargetArrivalSec = useMemo(() => {
    try {
      return clockToSeconds(targetClock);
    } catch {
      return baselineTargetArrivalSec;
    }
  }, [targetClock, baselineTargetArrivalSec]);

  const resolvedSimDate = useMemo(
    () =>
      resolveSimulationServiceDate({
        selectedServiceDate: serviceDate,
        dayGroup,
        holidayOverrides: savedHolidayOverrides
      }),
    [serviceDate, dayGroup, savedHolidayOverrides]
  );

  const baselineResult = useMemo(
    () =>
      simulateCommuteSchedule({
        legs,
        profileLookup,
        calibrationLookup,
        targetArrivalSec: baselineTargetArrivalSec,
        dayGroup: baselineDayGroup,
        cicloviaActive: baselineCicloviaActive,
        safetyMarginMin: baselineSafetyMarginMin,
        zSkew: baselineZSkew,
        useCalibration: true,
        serviceDate: defaultServiceDate,
        holidayOverrides: savedHolidayOverrides
      }),
    [
      legs,
      profileLookup,
      calibrationLookup,
      baselineTargetArrivalSec,
      baselineDayGroup,
      baselineCicloviaActive,
      baselineSafetyMarginMin,
      baselineZSkew,
      defaultServiceDate,
      savedHolidayOverrides
    ]
  );

  const simulatedResult = useMemo(
    () =>
      simulateCommuteSchedule({
        legs,
        profileLookup,
        calibrationLookup,
        targetArrivalSec: parsedTargetArrivalSec,
        dayGroup,
        cicloviaActive,
        safetyMarginMin,
        zSkew,
        useCalibration,
        serviceDate,
        holidayOverrides: savedHolidayOverrides
      }),
    [
      legs,
      profileLookup,
      calibrationLookup,
      parsedTargetArrivalSec,
      dayGroup,
      cicloviaActive,
      safetyMarginMin,
      zSkew,
      useCalibration,
      serviceDate,
      savedHolidayOverrides
    ]
  );

  const delta = useMemo(
    () => computeLeaveTimeDelta(simulatedResult, baselineResult),
    [simulatedResult, baselineResult]
  );

  function handleServiceDateChange(nextDate: string) {
    setServiceDate(nextDate);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
      setDateHint(null);
      return;
    }
    try {
      const info = resolveServiceDay(nextDate, savedHolidayOverrides);
      setDayGroup(info.dayGroup);
      setCicloviaActive(info.defaultCicloviaActive);
      if (info.holidayName) {
        setDateHint(`Resolved ${nextDate}: ${info.holidayName} (${info.source})`);
      } else {
        setDateHint(
          `Resolved ${nextDate}: ${info.dayGroup.replace("_", " ")} (Ciclovia ${info.defaultCicloviaActive ? "ON" : "OFF"})`
        );
      }
    } catch {
      setDateHint(null);
    }
  }

  function handleResetBaseline() {
    setTargetClock(secondsToClock(baselineTargetArrivalSec));
    setServiceDate(defaultServiceDate);
    setDayGroup(baselineDayGroup);
    setCicloviaActive(baselineCicloviaActive);
    setSafetyMarginMin(baselineSafetyMarginMin);
    setZSkew(baselineZSkew);
    setUseCalibration(true);
    setDateHint(null);
  }

  const badge = modeBadgeProps(simulatedResult.mode);

  const deltaBadgeClass =
    delta.direction === "earlier"
      ? "border-amber-900/80 bg-amber-950/40 text-amber-300"
      : delta.direction === "later"
        ? "border-emerald-900/80 bg-emerald-950/40 text-emerald-300"
        : "border-[#262626] bg-[#141414] text-[#A1A1AA]";

  return (
    <div className="space-y-6">
      {/* Read-Only Dry-Run Notice */}
      <div className="rounded-xl border border-sky-900/70 bg-sky-950/20 px-4 py-3 text-xs text-sky-200">
        <span className="font-mono text-[10px] uppercase tracking-wider text-sky-300">
          Read-Only Dry-Run Simulator
        </span>
        <p className="mt-1 leading-relaxed text-[#A1A1AA]">
          Evaluated instantaneously in your browser via{" "}
          <code className="font-mono text-[#EDE9DD]">computeBackwardSchedule()</code> from{" "}
          <code className="font-mono text-[#EDE9DD]">@transmitracker/core</code>. Tweaking controls
          never modifies <code className="font-mono text-[#EDE9DD]">commute_plans_today</code> or
          enqueues Telegram alerts.
        </p>
      </div>

      {/* Live Output Summary Header */}
      <section className="rounded-xl border border-[#262626] bg-[#111111] p-5">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-[#71717A]">
              Simulated Departure Plan / {commuteName}
            </p>
            <div className="mt-2 flex flex-wrap items-baseline gap-3 font-mono tabular-nums">
              <span className="text-3xl font-semibold tracking-tight text-[#F5F5F5]">
                {simulatedResult.recommendedLeaveClock ?? "--:--"}
              </span>
              <span className="text-sm text-[#A1A1AA]">
                COT{simulatedResult.previousDayOffset < 0 ? " (-1d)" : ""}
              </span>
              <span
                className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${deltaBadgeClass}`}
              >
                vs baseline ({baselineResult.recommendedLeaveClock ?? "--:--"}): {delta.label}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded-md border px-2.5 py-1 font-mono text-[11px] uppercase tracking-wider ${badge.classes}`}
            >
              {badge.label}
            </span>
            <button
              type="button"
              onClick={handleResetBaseline}
              className="rounded-md border border-[#262626] bg-[#0A0A0A] px-2.5 py-1 font-mono text-[11px] text-[#A1A1AA] transition hover:border-[#3F3F46] hover:text-[#F5F5F5]"
            >
              Reset to Baseline
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-lg border border-[#262626] bg-[#0A0A0A] px-3 py-2.5 font-mono tabular-nums">
            <p className="text-[10px] uppercase tracking-wider text-[#71717A]">Target Arrival</p>
            <p className="mt-1 text-sm font-medium text-[#F5F5F5]">
              {secondsToClock(parsedTargetArrivalSec)} COT
            </p>
          </div>
          <div className="rounded-lg border border-[#262626] bg-[#0A0A0A] px-3 py-2.5 font-mono tabular-nums">
            <p className="text-[10px] uppercase tracking-wider text-[#71717A]">Expected Mean</p>
            <p className="mt-1 text-sm font-medium text-[#EDE9DD]">
              {simulatedResult.mode === "inactive_service"
                ? "--"
                : formatMinutesDecimal(simulatedResult.totalMeanMin)}
            </p>
          </div>
          <div className="rounded-lg border border-[#262626] bg-[#0A0A0A] px-3 py-2.5 font-mono tabular-nums">
            <p className="text-[10px] uppercase tracking-wider text-[#71717A]">RSS Buffer</p>
            <p className="mt-1 text-sm font-medium text-[#EDE9DD]">
              {simulatedResult.mode === "inactive_service"
                ? "--"
                : `+${formatMinutesDecimal(simulatedResult.reliabilityBufferMin)}`}
            </p>
          </div>
          <div className="rounded-lg border border-[#262626] bg-[#0A0A0A] px-3 py-2.5 font-mono tabular-nums">
            <p className="text-[10px] uppercase tracking-wider text-[#71717A]">Total Budget</p>
            <p className="mt-1 text-sm font-semibold text-emerald-300">
              {simulatedResult.mode === "inactive_service"
                ? "--"
                : formatMinutesDecimal(simulatedResult.totalBudgetedMin)}
            </p>
          </div>
        </div>
      </section>

      {/* Interactive Parameter Controls */}
      <section className="rounded-xl border border-[#262626] bg-[#111111] p-5">
        <h2 className="text-sm font-semibold tracking-tight text-[#F5F5F5]">
          Simulation Parameters
        </h2>
        <p className="mt-0.5 text-xs text-[#A1A1AA]">
          Adjust arrival time, service calendar regime, Ciclovia surcharge, uncertainty buffers, or
          calibration mode to test schedule sensitivity.
        </p>

        <div className="mt-4 grid gap-4 md:grid-cols-2">
          {/* Target Arrival Clock */}
          <div className="rounded-lg border border-[#222222] bg-[#0A0A0A] p-3.5">
            <label
              htmlFor="sim-target-arrival"
              className="block font-mono text-[10px] uppercase tracking-wider text-[#71717A]"
            >
              Target Arrival Time (COT)
            </label>
            <input
              id="sim-target-arrival"
              type="time"
              value={targetClock}
              onChange={(event) => setTargetClock(event.target.value)}
              className="mt-2 w-full rounded-md border border-[#262626] bg-[#111111] px-3 py-2 font-mono text-sm tabular-nums text-[#F5F5F5] focus:border-emerald-500 focus:outline-none"
            />
          </div>

          {/* Service Date Picker (auto-resolves day group + Ciclovia) */}
          <div className="rounded-lg border border-[#222222] bg-[#0A0A0A] p-3.5">
            <label
              htmlFor="sim-service-date"
              className="block font-mono text-[10px] uppercase tracking-wider text-[#71717A]"
            >
              Inspect Calendar Date (Optional)
            </label>
            <input
              id="sim-service-date"
              type="date"
              value={serviceDate}
              onChange={(event) => handleServiceDateChange(event.target.value)}
              className="mt-2 w-full rounded-md border border-[#262626] bg-[#111111] px-3 py-2 font-mono text-sm tabular-nums text-[#F5F5F5] focus:border-emerald-500 focus:outline-none"
            />
            {dateHint ? (
              <p className="mt-1.5 font-mono text-[11px] text-[#A1A1AA]">{dateHint}</p>
            ) : null}
            {resolvedSimDate.isSyntheticRepresentativeDate ? (
              <p className="mt-1.5 rounded border border-amber-900/70 bg-amber-950/30 px-2 py-1 font-mono text-[11px] text-amber-200">
                Synthetic representative date active ({resolvedSimDate.effectiveServiceDate}):{" "}
                {resolvedSimDate.reason === "day_group_override"
                  ? `Service Day Group override (${dayGroup.replace("_", " ")}) differs from selected date ${serviceDate}.`
                  : resolvedSimDate.reason === "empty_date"
                    ? "calendar date cleared."
                    : "invalid calendar date input."}
              </p>
            ) : null}
          </div>

          {/* Day Group Selector */}
          <div className="rounded-lg border border-[#222222] bg-[#0A0A0A] p-3.5">
            <p className="font-mono text-[10px] uppercase tracking-wider text-[#71717A]">
              Service Day Group
            </p>
            <div className="mt-2 grid grid-cols-3 gap-1.5">
              {DAY_GROUP_OPTIONS.map((option) => {
                const selected = dayGroup === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => {
                      setDayGroup(option.value);
                      setCicloviaActive(option.value === "sunday_holiday");
                      setDateHint(null);
                    }}
                    className={`rounded-md border px-2 py-2 font-mono text-[11px] transition ${
                      selected
                        ? "border-emerald-700/80 bg-emerald-950/40 font-medium text-emerald-200"
                        : "border-[#262626] bg-[#111111] text-[#A1A1AA] hover:border-[#3F3F46] hover:text-[#EDE9DD]"
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Ciclovia & Calibration Toggles */}
          <div className="space-y-3 rounded-lg border border-[#222222] bg-[#0A0A0A] p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="font-mono text-[11px] font-medium text-[#F5F5F5]">Ciclovia Active</p>
                <p className="text-[11px] text-[#71717A]">
                  Applies zonal surcharge during 07:00-14:00 COT
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={cicloviaActive}
                onClick={() => setCicloviaActive((prev) => !prev)}
                className={`rounded-md border px-3 py-1.5 font-mono text-[11px] font-medium transition ${
                  cicloviaActive
                    ? "border-amber-700/80 bg-amber-950/40 text-amber-200"
                    : "border-[#262626] bg-[#111111] text-[#A1A1AA]"
                }`}
              >
                {cicloviaActive ? "ON" : "OFF"}
              </button>
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-[#1A1A1A] pt-3">
              <div>
                <p className="font-mono text-[11px] font-medium text-[#F5F5F5]">
                  Calibration Mode
                </p>
                <p className="text-[11px] text-[#71717A]">
                  {hasCalibrationData
                    ? "Compare empirical EWMA/MAD vs theoretical prior"
                    : "No empirical observations recorded yet (prior active)"}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={useCalibration}
                onClick={() => setUseCalibration((prev) => !prev)}
                className={`rounded-md border px-2.5 py-1.5 font-mono text-[11px] font-medium transition ${
                  useCalibration
                    ? "border-emerald-800/80 bg-emerald-950/40 text-emerald-200"
                    : "border-amber-800/80 bg-amber-950/40 text-amber-200"
                }`}
              >
                {useCalibration ? "Use Empirical" : "Force Theoretical"}
              </button>
            </div>
          </div>

          {/* Safety Margin Slider */}
          <div className="rounded-lg border border-[#222222] bg-[#0A0A0A] p-3.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="sim-safety-margin"
                className="font-mono text-[10px] uppercase tracking-wider text-[#71717A]"
              >
                Safety Margin (min)
              </label>
              <span className="font-mono text-sm font-semibold tabular-nums text-[#F5F5F5]">
                {safetyMarginMin} min
              </span>
            </div>
            <input
              id="sim-safety-margin"
              type="range"
              min={0}
              max={60}
              step={1}
              value={safetyMarginMin}
              onChange={(event) => setSafetyMarginMin(Number(event.target.value))}
              className="mt-3 w-full accent-emerald-400"
            />
            <div className="mt-1 flex justify-between font-mono text-[10px] tabular-nums text-[#71717A]">
              <span>0m</span>
              <span>30m</span>
              <span>60m</span>
            </div>
          </div>

          {/* z_skew Slider */}
          <div className="rounded-lg border border-[#222222] bg-[#0A0A0A] p-3.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="sim-z-skew"
                className="font-mono text-[10px] uppercase tracking-wider text-[#71717A]"
              >
                Reliability Multiplier (z_skew)
              </label>
              <span className="font-mono text-sm font-semibold tabular-nums text-[#F5F5F5]">
                {zSkew.toFixed(2)}
              </span>
            </div>
            <input
              id="sim-z-skew"
              type="range"
              min={0.5}
              max={3.0}
              step={0.05}
              value={zSkew}
              onChange={(event) => setZSkew(Number(event.target.value))}
              className="mt-3 w-full accent-emerald-400"
            />
            <div className="mt-1 flex justify-between font-mono text-[10px] tabular-nums text-[#71717A]">
              <span>0.50 (relaxed)</span>
              <span>1.40 (P90)</span>
              <span>3.00 (strict)</span>
            </div>
          </div>
        </div>
      </section>

      {/* Detailed Per-Leg + RSS + Safety Margin Breakdown */}
      <section className="rounded-xl border border-[#262626] bg-[#111111] p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-[#F5F5F5]">
              Simulated Per-Leg Breakdown
            </h2>
            <p className="mt-0.5 text-xs text-[#A1A1AA]">
              Chronological backward-propagated legs, RSS reliability buffer, and safety margin
            </p>
          </div>
          <span className="font-mono text-[11px] tabular-nums text-[#71717A]">
            {resolvedSimDate.isSyntheticRepresentativeDate
              ? `SYNTHETIC ${resolvedSimDate.effectiveServiceDate}`
              : resolvedSimDate.effectiveServiceDate}{" "}
            / {dayGroup.replace("_", " ").toUpperCase()} / Ciclovia{" "}
            {cicloviaActive ? "ON" : "OFF"}
          </span>
        </div>

        <ScheduleBreakdown schedule={simulatedResult} stopNamesById={stopNamesById} />
      </section>
    </div>
  );
}
