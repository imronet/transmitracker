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
      classes: "border-emerald-border bg-emerald-bg text-emerald-ink"
    };
  }
  if (mode === "theoretical_schedule") {
    return {
      label: "Theoretical",
      classes: "border-amber-border bg-amber-bg text-amber-ink"
    };
  }
  return {
    label: "Inactive Service",
    classes: "border-crimson-border bg-crimson-bg text-crimson-ink"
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
      ? "border-amber-border bg-amber-bg text-amber-ink"
      : delta.direction === "later"
        ? "border-emerald-border bg-emerald-bg text-emerald-ink"
        : "border-line bg-elevated text-muted";

  return (
    <div className="space-y-6">
      {/* Read-Only Dry-Run Notice */}
      <div className="rounded-xl border border-info-border bg-info-bg px-4 py-3 text-xs text-info-ink">
        <span className="font-mono text-[10px] uppercase tracking-wider text-info-ink">
          Read-Only Dry-Run Simulator
        </span>
        <p className="mt-1 leading-relaxed text-muted">
          Evaluated instantaneously in your browser via{" "}
          <code className="font-mono text-ink">computeBackwardSchedule()</code> from{" "}
          <code className="font-mono text-ink">@transmitracker/core</code>. Tweaking controls
          never modifies <code className="font-mono text-ink">commute_plans_today</code> or
          enqueues Telegram alerts.
        </p>
      </div>

      {/* Live Output Summary Header */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-faint">
              Simulated Departure Plan / {commuteName}
            </p>
            <div className="mt-2 flex flex-wrap items-baseline gap-3 font-mono tabular-nums">
              <span className="text-3xl font-semibold tracking-tight text-ink-strong">
                {simulatedResult.recommendedLeaveClock ?? "--:--"}
              </span>
              <span className="text-sm text-muted">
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
              className="rounded-md border border-line bg-subtle px-2.5 py-1 font-mono text-[11px] text-muted transition hover:border-line-strong hover:text-ink-strong"
            >
              Reset to Baseline
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-lg border border-line bg-subtle px-3 py-2.5 font-mono tabular-nums">
            <p className="text-[10px] uppercase tracking-wider text-faint">Target Arrival</p>
            <p className="mt-1 text-sm font-medium text-ink-strong">
              {secondsToClock(parsedTargetArrivalSec)} COT
            </p>
          </div>
          <div className="rounded-lg border border-line bg-subtle px-3 py-2.5 font-mono tabular-nums">
            <p className="text-[10px] uppercase tracking-wider text-faint">Expected Mean</p>
            <p className="mt-1 text-sm font-medium text-ink">
              {simulatedResult.mode === "inactive_service"
                ? "--"
                : formatMinutesDecimal(simulatedResult.totalMeanMin)}
            </p>
          </div>
          <div className="rounded-lg border border-line bg-subtle px-3 py-2.5 font-mono tabular-nums">
            <p className="text-[10px] uppercase tracking-wider text-faint">RSS Buffer</p>
            <p className="mt-1 text-sm font-medium text-ink">
              {simulatedResult.mode === "inactive_service"
                ? "--"
                : `+${formatMinutesDecimal(simulatedResult.reliabilityBufferMin)}`}
            </p>
          </div>
          <div className="rounded-lg border border-line bg-subtle px-3 py-2.5 font-mono tabular-nums">
            <p className="text-[10px] uppercase tracking-wider text-faint">Total Budget</p>
            <p className="mt-1 text-sm font-semibold text-emerald-ink">
              {simulatedResult.mode === "inactive_service"
                ? "--"
                : formatMinutesDecimal(simulatedResult.totalBudgetedMin)}
            </p>
          </div>
        </div>
      </section>

      {/* Interactive Parameter Controls */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
          Simulation Parameters
        </h2>
        <p className="mt-0.5 text-xs text-muted">
          Adjust arrival time, service calendar regime, Ciclovia surcharge, uncertainty buffers, or
          calibration mode to test schedule sensitivity.
        </p>

        <div className="mt-4 grid gap-4 md:grid-cols-2">
          {/* Target Arrival Clock */}
          <div className="rounded-lg border border-line-subtle bg-subtle p-3.5">
            <label
              htmlFor="sim-target-arrival"
              className="block font-mono text-[10px] uppercase tracking-wider text-faint"
            >
              Target Arrival Time (COT)
            </label>
            <input
              id="sim-target-arrival"
              type="time"
              value={targetClock}
              onChange={(event) => setTargetClock(event.target.value)}
              className="mt-2 w-full rounded-md border border-line bg-surface px-3 py-2 font-mono text-sm tabular-nums text-ink-strong focus:border-emerald-signal focus:outline-none"
            />
          </div>

          {/* Service Date Picker (auto-resolves day group + Ciclovia) */}
          <div className="rounded-lg border border-line-subtle bg-subtle p-3.5">
            <label
              htmlFor="sim-service-date"
              className="block font-mono text-[10px] uppercase tracking-wider text-faint"
            >
              Inspect Calendar Date (Optional)
            </label>
            <input
              id="sim-service-date"
              type="date"
              value={serviceDate}
              onChange={(event) => handleServiceDateChange(event.target.value)}
              className="mt-2 w-full rounded-md border border-line bg-surface px-3 py-2 font-mono text-sm tabular-nums text-ink-strong focus:border-emerald-signal focus:outline-none"
            />
            {dateHint ? (
              <p className="mt-1.5 font-mono text-[11px] text-muted">{dateHint}</p>
            ) : null}
            {resolvedSimDate.isSyntheticRepresentativeDate ? (
              <p className="mt-1.5 rounded border border-amber-border bg-amber-bg px-2 py-1 font-mono text-[11px] text-amber-ink">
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
          <div className="rounded-lg border border-line-subtle bg-subtle p-3.5">
            <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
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
                        ? "border-emerald-border bg-emerald-bg font-medium text-emerald-ink"
                        : "border-line bg-surface text-muted hover:border-line-strong hover:text-ink"
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Ciclovia & Calibration Toggles */}
          <div className="space-y-3 rounded-lg border border-line-subtle bg-subtle p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="font-mono text-[11px] font-medium text-ink-strong">Ciclovia Active</p>
                <p className="text-[11px] text-faint">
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
                    ? "border-amber-border bg-amber-bg text-amber-ink"
                    : "border-line bg-surface text-muted"
                }`}
              >
                {cicloviaActive ? "ON" : "OFF"}
              </button>
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-line-subtle pt-3">
              <div>
                <p className="font-mono text-[11px] font-medium text-ink-strong">
                  Calibration Mode
                </p>
                <p className="text-[11px] text-faint">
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
                    ? "border-emerald-border bg-emerald-bg text-emerald-ink"
                    : "border-amber-border bg-amber-bg text-amber-ink"
                }`}
              >
                {useCalibration ? "Use Empirical" : "Force Theoretical"}
              </button>
            </div>
          </div>

          {/* Safety Margin Slider */}
          <div className="rounded-lg border border-line-subtle bg-subtle p-3.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="sim-safety-margin"
                className="font-mono text-[10px] uppercase tracking-wider text-faint"
              >
                Safety Margin (min)
              </label>
              <span className="font-mono text-sm font-semibold tabular-nums text-ink-strong">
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
              className="mt-3 w-full accent-emerald-signal"
            />
            <div className="mt-1 flex justify-between font-mono text-[10px] tabular-nums text-faint">
              <span>0m</span>
              <span>30m</span>
              <span>60m</span>
            </div>
          </div>

          {/* z_skew Slider */}
          <div className="rounded-lg border border-line-subtle bg-subtle p-3.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="sim-z-skew"
                className="font-mono text-[10px] uppercase tracking-wider text-faint"
              >
                Reliability Multiplier (z_skew)
              </label>
              <span className="font-mono text-sm font-semibold tabular-nums text-ink-strong">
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
              className="mt-3 w-full accent-emerald-signal"
            />
            <div className="mt-1 flex justify-between font-mono text-[10px] tabular-nums text-faint">
              <span>0.50 (relaxed)</span>
              <span>1.40 (P90)</span>
              <span>3.00 (strict)</span>
            </div>
          </div>
        </div>
      </section>

      {/* Detailed Per-Leg + RSS + Safety Margin Breakdown */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
              Simulated Per-Leg Breakdown
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              Chronological backward-propagated legs, RSS reliability buffer, and safety margin
            </p>
          </div>
          <span className="font-mono text-[11px] tabular-nums text-faint">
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
