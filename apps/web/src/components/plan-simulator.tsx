"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import {
  formatLocalClock,
  resolveServiceDay,
  toBogotaDateParts,
  type CommuteLegInput,
  type DayGroup,
  type HolidayOverride,
  type LegCalibrationSnapshot,
  type LegProfileSnapshot
} from "@transmitracker/core";
import { InfoTooltip } from "@/components/info-tooltip";
import { ScheduleBreakdown } from "@/components/schedule-breakdown";
import {
  clockToSeconds,
  presetToZSkew,
  RELIABILITY_PRESETS,
  secondsToClock,
  zSkewToPreset,
  type ReliabilityPreset
} from "@/lib/commutes";
import type { TranslationKey } from "@/lib/i18n";
import { useLocale } from "@/lib/i18n/locale-context";
import {
  computeLeaveTimeDelta,
  computeSimulatorBaselineSchedule,
  formatClockWithDayOffset,
  formatMinutesDecimal,
  resolveSimulationServiceDate,
  simulateCommuteSchedule,
  simulateForwardEta,
  type SimulatorDirection
} from "@/lib/plans";

export interface SimulatorCommuteOption {
  id: string;
  name: string;
  enabled: boolean;
}

export interface PlanSimulatorProps {
  commuteId?: string;
  commuteName: string;
  commuteOptions?: readonly SimulatorCommuteOption[];
  initialMode?: SimulatorDirection;
  initialLeaveNow?: boolean;
  todayIsoDate?: string;
  todayDayGroup?: DayGroup;
  todayCicloviaActive?: boolean;
  legs: readonly CommuteLegInput[];
  profileLookup: Readonly<Record<string, LegProfileSnapshot>>;
  calibrationLookup: Readonly<Record<string, LegCalibrationSnapshot>>;
  stopNamesById: Readonly<Record<string, string>>;
  savedHolidayOverrides: readonly HolidayOverride[];
  defaultServiceDate: string;
  defaultDepartureClock?: string;
  activeDaysMask?: number;
  usedBaselineFallbackDay?: boolean;
  baselineTargetArrivalSec: number;
  baselineDayGroup: DayGroup;
  baselineCicloviaActive: boolean;
  baselineSafetyMarginMin: number;
  baselineZSkew: number;
}

const DAY_GROUP_OPTIONS: readonly { value: DayGroup; labelKey: TranslationKey }[] = [
  { value: "weekday", labelKey: "dayGroup.weekday" },
  { value: "saturday", labelKey: "dayGroup.saturday" },
  { value: "sunday_holiday", labelKey: "dayGroup.sunday_holiday" }
];

function modeBadgeProps(mode: string): { labelKey: TranslationKey; classes: string } {
  if (mode === "calibrated_schedule" || mode === "calibrated") {
    return {
      labelKey: "plan.calibrated",
      classes: "border-emerald-border bg-emerald-bg text-emerald-ink"
    };
  }
  if (mode === "theoretical_schedule" || mode === "theoretical") {
    return {
      labelKey: "plan.theoretical",
      classes: "border-amber-border bg-amber-bg text-amber-ink"
    };
  }
  return {
    labelKey: "plan.inactiveService",
    classes: "border-crimson-border bg-crimson-bg text-crimson-ink"
  };
}

export function PlanSimulator({
  commuteId,
  commuteName,
  commuteOptions,
  initialMode = "backward",
  initialLeaveNow = false,
  todayIsoDate,
  todayDayGroup,
  todayCicloviaActive,
  legs,
  profileLookup,
  calibrationLookup,
  stopNamesById,
  savedHolidayOverrides,
  defaultServiceDate,
  defaultDepartureClock,
  activeDaysMask,
  usedBaselineFallbackDay = false,
  baselineTargetArrivalSec,
  baselineDayGroup,
  baselineCicloviaActive,
  baselineSafetyMarginMin,
  baselineZSkew
}: PlanSimulatorProps) {
  const router = useRouter();
  const { t } = useLocale();
  const initialDepartureClock = useMemo(() => {
    if (defaultDepartureClock) {
      return defaultDepartureClock;
    }
    return secondsToClock(Math.max(0, baselineTargetArrivalSec - 3600));
  }, [defaultDepartureClock, baselineTargetArrivalSec]);

  const startInNowForward = initialMode === "forward" && initialLeaveNow;

  const [direction, setDirection] = useState<SimulatorDirection>(initialMode);
  const [targetClock, setTargetClock] = useState<string>(() =>
    secondsToClock(baselineTargetArrivalSec)
  );
  const [departureClock, setDepartureClock] = useState<string>(initialDepartureClock);
  const [serviceDate, setServiceDate] = useState<string>(
    startInNowForward && todayIsoDate ? todayIsoDate : defaultServiceDate
  );
  const [dayGroup, setDayGroup] = useState<DayGroup>(
    startInNowForward && todayDayGroup ? todayDayGroup : baselineDayGroup
  );
  const [cicloviaActive, setCicloviaActive] = useState<boolean>(
    startInNowForward && todayCicloviaActive !== undefined
      ? todayCicloviaActive
      : baselineCicloviaActive
  );
  const [safetyMarginMin, setSafetyMarginMin] = useState<number>(baselineSafetyMarginMin);
  const [reliabilityPreset, setReliabilityPreset] = useState<ReliabilityPreset>(() =>
    zSkewToPreset(baselineZSkew)
  );
  const [useCalibration, setUseCalibration] = useState<boolean>(true);
  const [dateHint, setDateHint] = useState<string | null>(() =>
    startInNowForward && todayIsoDate && defaultDepartureClock
      ? t("sim.leaveNowHint", { date: todayIsoDate, time: defaultDepartureClock })
      : null
  );
  const zSkew = presetToZSkew(reliabilityPreset);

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

  const parsedDepartureSec = useMemo(() => {
    try {
      return clockToSeconds(departureClock);
    } catch {
      try {
        return clockToSeconds(initialDepartureClock);
      } catch {
        return 7 * 3600;
      }
    }
  }, [departureClock, initialDepartureClock]);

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
      computeSimulatorBaselineSchedule({
        legs,
        profileLookup,
        calibrationLookup,
        baselineTargetArrivalSec,
        baselineDayGroup,
        baselineCicloviaActive,
        baselineSafetyMarginMin,
        baselineZSkew,
        baselineServiceDate: defaultServiceDate,
        activeDaysMask,
        selectedDayGroup: dayGroup,
        selectedCicloviaActive: cicloviaActive,
        selectedServiceDate: serviceDate,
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
      activeDaysMask,
      dayGroup,
      cicloviaActive,
      serviceDate,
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

  const forwardResult = useMemo(
    () =>
      simulateForwardEta({
        legs,
        profileLookup,
        calibrationLookup,
        departureSec: parsedDepartureSec,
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
      parsedDepartureSec,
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
        setDateHint(
          t("sim.dateResolvedHoliday", {
            date: nextDate,
            name: info.holidayName,
            source: info.source
          })
        );
      } else {
        setDateHint(
          t("sim.dateResolvedDay", {
            date: nextDate,
            dayGroup: t(`dayGroup.${info.dayGroup}` as TranslationKey),
            ciclovia: info.defaultCicloviaActive ? t("common.on") : t("common.off")
          })
        );
      }
    } catch {
      setDateHint(null);
    }
  }

  function handleLeaveNow() {
    const bogotaNow = toBogotaDateParts(new Date());
    const nowClock = formatLocalClock(bogotaNow.secondsOfDay);
    setDepartureClock(nowClock);
    setServiceDate(bogotaNow.isoDate);
    try {
      const info = resolveServiceDay(bogotaNow.isoDate, savedHolidayOverrides);
      setDayGroup(info.dayGroup);
      setCicloviaActive(info.defaultCicloviaActive);
      setDateHint(
        t("sim.leaveNowHint", {
          date: bogotaNow.isoDate,
          time: nowClock
        })
      );
    } catch {
      setDateHint(null);
    }
  }

  function handleResetBaseline() {
    setTargetClock(secondsToClock(baselineTargetArrivalSec));
    setDepartureClock(initialDepartureClock);
    setServiceDate(defaultServiceDate);
    setDayGroup(baselineDayGroup);
    setCicloviaActive(baselineCicloviaActive);
    setSafetyMarginMin(baselineSafetyMarginMin);
    setReliabilityPreset(zSkewToPreset(baselineZSkew));
    setUseCalibration(true);
    setDateHint(null);
  }

  const activeBadge = modeBadgeProps(
    direction === "backward" ? simulatedResult.mode : forwardResult.mode
  );

  const deltaBadgeClass =
    delta.direction === "earlier"
      ? "border-amber-border bg-amber-bg text-amber-ink"
      : delta.direction === "later"
        ? "border-emerald-border bg-emerald-bg text-emerald-ink"
        : "border-line bg-elevated text-muted";

  const expectedArrivalDisplay =
    forwardResult.mode !== "inactive_service" && forwardResult.expectedArrivalClock
      ? formatClockWithDayOffset(
          forwardResult.expectedArrivalClock,
          forwardResult.expectedArrivalDayOffset
        )
      : "--:--";

  const bufferedArrivalDisplay =
    forwardResult.mode !== "inactive_service" && forwardResult.bufferedArrivalClock
      ? formatClockWithDayOffset(
          forwardResult.bufferedArrivalClock,
          forwardResult.bufferedArrivalDayOffset
        )
      : "--:--";

  const safeArrivalDisplay =
    forwardResult.mode !== "inactive_service" && forwardResult.safeArrivalClock
      ? formatClockWithDayOffset(
          forwardResult.safeArrivalClock,
          forwardResult.safeArrivalDayOffset
        )
      : "--:--";

  return (
    <div className="space-y-6">
      {/* Compact Commute Switcher (shown when 2+ commutes exist) */}
      {commuteOptions && commuteOptions.length >= 2 && commuteId ? (
        <div className="flex flex-col gap-2 rounded-xl border border-line bg-subtle px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <label
            htmlFor="sim-commute-switcher"
            className="font-mono text-[10px] uppercase tracking-[0.16em] text-faint"
          >
            {t("sim.switchCommute")}
          </label>
          <select
            id="sim-commute-switcher"
            value={commuteId}
            onChange={(event) => {
              const nextId = event.target.value;
              if (nextId && nextId !== commuteId) {
                router.push(`/commutes/${nextId}/simulator?mode=${direction}`);
              }
            }}
            className="w-full rounded-md border border-line bg-surface px-3 py-1.5 font-mono text-xs text-ink-strong focus:border-emerald-signal focus:outline-none sm:w-auto sm:min-w-[240px]"
          >
            {commuteOptions.map((option) => (
              <option key={option.id} value={option.id}>
                {option.name}
                {option.enabled ? "" : ` (${t("common.pausedTitle")})`}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      {/* Prominent Segmented Mode Switcher */}
      <div
        role="tablist"
        aria-label={t("sim.modeLabel")}
        className="grid grid-cols-1 gap-1.5 rounded-xl border border-line bg-subtle p-1.5 sm:grid-cols-2"
      >
        <button
          type="button"
          role="tab"
          aria-selected={direction === "backward"}
          onClick={() => setDirection("backward")}
          className={`flex items-center justify-between gap-2 rounded-lg border px-4 py-2.5 text-left transition ${
            direction === "backward"
              ? "border-emerald-border bg-surface text-ink-strong"
              : "border-transparent bg-transparent text-muted hover:bg-elevated hover:text-ink"
          }`}
        >
          <div>
            <span className="block text-sm font-semibold tracking-tight">
              {t("sim.modeBackward")}
            </span>
            <span className="mt-0.5 block font-mono text-[10px] text-faint">
              {t("sim.modeBackwardSub")}
            </span>
          </div>
          {direction === "backward" ? (
            <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-emerald-signal" />
          ) : null}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={direction === "forward"}
          onClick={() => setDirection("forward")}
          className={`flex items-center justify-between gap-2 rounded-lg border px-4 py-2.5 text-left transition ${
            direction === "forward"
              ? "border-emerald-border bg-surface text-ink-strong"
              : "border-transparent bg-transparent text-muted hover:bg-elevated hover:text-ink"
          }`}
        >
          <div>
            <span className="block text-sm font-semibold tracking-tight">
              {t("sim.modeForward")}
            </span>
            <span className="mt-0.5 block font-mono text-[10px] text-faint">
              {t("sim.modeForwardSub")}
            </span>
          </div>
          {direction === "forward" ? (
            <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-crimson" />
          ) : null}
        </button>
      </div>

      {/* Read-Only Dry-Run Notice */}
      <div className="rounded-xl border border-info-border bg-info-bg px-4 py-3 text-xs text-info-ink">
        <span className="font-mono text-[10px] uppercase tracking-wider text-info-ink">
          {t("sim.dryRunBadge")}
        </span>
        <p className="mt-1 leading-relaxed text-muted">
          {direction === "backward" ? t("sim.dryRunBody") : t("sim.dryRunBodyForward")}
        </p>
      </div>

      {/* Live Output Summary Header */}
      {direction === "backward" ? (
        <section className="rounded-xl border border-line bg-surface p-5">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-faint">
                {t("sim.planEyebrow", { name: commuteName })}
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
                  {t("sim.vsBaseline", {
                    time: baselineResult.recommendedLeaveClock ?? "--:--",
                    delta: delta.label
                  })}
                </span>
              </div>
              {usedBaselineFallbackDay ? (
                <p className="mt-1.5 font-mono text-[11px] text-faint">
                  {t("sim.baselineAdjustedNotice", { date: defaultServiceDate })}
                </p>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 font-mono text-[11px] uppercase tracking-wider ${activeBadge.classes}`}
              >
                {t(activeBadge.labelKey)}
                <InfoTooltip
                  label={t(activeBadge.labelKey)}
                  content={t("tooltip.theoreticalVsCalibrated")}
                />
              </span>
              <button
                type="button"
                onClick={handleResetBaseline}
                className="rounded-md border border-line bg-subtle px-2.5 py-1 font-mono text-[11px] text-muted transition hover:border-line-strong hover:text-ink-strong"
              >
                {t("sim.resetBaseline")}
              </button>
            </div>
          </div>

          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-lg border border-line bg-subtle px-3 py-2.5 font-mono tabular-nums">
              <p className="text-[10px] uppercase tracking-wider text-faint">
                {t("plan.targetArrival")}
              </p>
              <p className="mt-1 text-sm font-medium text-ink-strong">
                {secondsToClock(parsedTargetArrivalSec)} COT
              </p>
            </div>
            <div className="rounded-lg border border-line bg-subtle px-3 py-2.5 font-mono tabular-nums">
              <div className="flex items-center gap-1.5">
                <p className="text-[10px] uppercase tracking-wider text-faint">
                  {t("sim.expectedMean")}
                </p>
                <InfoTooltip
                  label={t("sim.expectedMean")}
                  content={t("tooltip.expectedMean")}
                />
              </div>
              <p className="mt-1 text-sm font-medium text-ink">
                {simulatedResult.mode === "inactive_service"
                  ? "--"
                  : formatMinutesDecimal(simulatedResult.totalMeanMin)}
              </p>
            </div>
            <div className="rounded-lg border border-line bg-subtle px-3 py-2.5 font-mono tabular-nums">
              <div className="flex items-center gap-1.5">
                <p className="text-[10px] uppercase tracking-wider text-faint">
                  {t("breakdown.rssBuffer")}
                </p>
                <InfoTooltip
                  label={t("breakdown.rssBuffer")}
                  content={t("tooltip.rssBuffer")}
                />
              </div>
              <p className="mt-1 text-sm font-medium text-ink">
                {simulatedResult.mode === "inactive_service"
                  ? "--"
                  : `+${formatMinutesDecimal(simulatedResult.reliabilityBufferMin)}`}
              </p>
            </div>
            <div className="rounded-lg border border-line bg-subtle px-3 py-2.5 font-mono tabular-nums">
              <p className="text-[10px] uppercase tracking-wider text-faint">
                {t("sim.totalBudget")}
              </p>
              <p className="mt-1 text-sm font-semibold text-emerald-ink">
                {simulatedResult.mode === "inactive_service"
                  ? "--"
                  : formatMinutesDecimal(simulatedResult.totalBudgetedMin)}
              </p>
            </div>
          </div>
        </section>
      ) : (
        <section className="rounded-xl border border-line bg-surface p-5">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-faint">
                {t("sim.forwardEyebrow", { name: commuteName })}
              </p>
              <div className="mt-2 flex flex-wrap items-baseline gap-3 font-mono tabular-nums">
                <span className="text-3xl font-semibold tracking-tight text-ink-strong">
                  {expectedArrivalDisplay}
                </span>
                <span className="text-sm text-muted">COT</span>
                <span className="rounded-md border border-line bg-subtle px-2 py-0.5 text-[11px] font-medium text-muted">
                  {t("sim.departingAt", { time: secondsToClock(parsedDepartureSec) })}
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 font-mono text-[11px] uppercase tracking-wider ${activeBadge.classes}`}
              >
                {t(activeBadge.labelKey)}
                <InfoTooltip
                  label={t(activeBadge.labelKey)}
                  content={t("tooltip.theoreticalVsCalibrated")}
                />
              </span>
              <button
                type="button"
                onClick={handleResetBaseline}
                className="rounded-md border border-line bg-subtle px-2.5 py-1 font-mono text-[11px] text-muted transition hover:border-line-strong hover:text-ink-strong"
              >
                {t("sim.resetBaseline")}
              </button>
            </div>
          </div>

          {/* Crimson Late-Night / Service Cutoff Warning Banner */}
          {forwardResult.mode === "inactive_service" ? (
            <div
              role="alert"
              className="mt-4 rounded-lg border border-crimson-border bg-crimson-bg px-4 py-3 text-xs text-crimson-ink"
            >
              <p className="font-mono text-[11px] font-semibold uppercase tracking-wider text-crimson-ink">
                {t("sim.cutoffWarningTitle")}
              </p>
              <p className="mt-1 leading-relaxed">{t("sim.cutoffWarningBody")}</p>
              {forwardResult.inactiveReasons.length > 0 ? (
                <ul className="mt-2 space-y-1 font-mono text-[11px]">
                  {forwardResult.inactiveReasons.map((reason) => (
                    <li key={`${reason.seq}-${reason.code}`} className="leading-relaxed">
                      {t("breakdown.legInactiveItem", {
                        seq: reason.seq,
                        code: reason.code,
                        message: reason.message
                      })}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-lg border border-line bg-subtle px-3 py-2.5 font-mono tabular-nums">
              <div className="flex items-center gap-1.5">
                <p className="text-[10px] uppercase tracking-wider text-faint">
                  {t("sim.expectedArrival")}
                </p>
                <InfoTooltip
                  label={t("sim.expectedArrival")}
                  content={t("tooltip.expectedMean")}
                />
              </div>
              <p className="mt-1 text-sm font-semibold text-ink-strong">
                {expectedArrivalDisplay}
                {forwardResult.mode !== "inactive_service" ? " COT" : ""}
              </p>
            </div>

            <div className="rounded-lg border border-line bg-subtle px-3 py-2.5 font-mono tabular-nums">
              <div className="flex items-center gap-1.5">
                <p className="text-[10px] uppercase tracking-wider text-faint">
                  {t("sim.bufferedArrival")}
                </p>
                <InfoTooltip
                  label={t("sim.bufferedArrival")}
                  content={t("tooltip.bufferedArrival")}
                />
              </div>
              <p className="mt-1 text-sm font-medium text-ink">
                {bufferedArrivalDisplay}
                {forwardResult.mode !== "inactive_service" ? " COT" : ""}
              </p>
              {forwardResult.mode !== "inactive_service" ? (
                <p className="mt-0.5 text-[10px] text-faint">
                  +{formatMinutesDecimal(forwardResult.rssBufferMin)} RSS
                </p>
              ) : null}
            </div>

            <div className="rounded-lg border border-line bg-subtle px-3 py-2.5 font-mono tabular-nums">
              <div className="flex items-center gap-1.5">
                <p className="text-[10px] uppercase tracking-wider text-faint">
                  {t("sim.safeArrival")}
                </p>
                <InfoTooltip
                  label={t("sim.safeArrival")}
                  content={t("tooltip.safeArrival")}
                />
              </div>
              <p className="mt-1 text-sm font-semibold text-emerald-ink">
                {safeArrivalDisplay}
                {forwardResult.mode !== "inactive_service" ? " COT" : ""}
              </p>
              {forwardResult.mode !== "inactive_service" ? (
                <p className="mt-0.5 text-[10px] text-faint">
                  +{formatMinutesDecimal(forwardResult.safetyMarginMin)} {t("common.margin")}
                </p>
              ) : null}
            </div>

            <div className="rounded-lg border border-line bg-subtle px-3 py-2.5 font-mono tabular-nums">
              <p className="text-[10px] uppercase tracking-wider text-faint">
                {t("sim.totalDuration")}
              </p>
              <p className="mt-1 text-sm font-medium text-ink">
                {forwardResult.mode === "inactive_service"
                  ? "--"
                  : formatMinutesDecimal(forwardResult.totalExpectedMin)}
              </p>
              {forwardResult.mode !== "inactive_service" ? (
                <p className="mt-0.5 text-[10px] text-faint">
                  {t("sim.durationSummary", {
                    expected: formatMinutesDecimal(forwardResult.totalExpectedMin),
                    budget: formatMinutesDecimal(forwardResult.totalBudgetMin)
                  })}
                </p>
              ) : null}
            </div>
          </div>
        </section>
      )}

      {/* Interactive Parameter Controls */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
          {t("sim.paramsTitle")}
        </h2>
        <p className="mt-0.5 text-xs text-muted">
          {direction === "backward" ? t("sim.paramsSubtitle") : t("sim.paramsSubtitleForward")}
        </p>

        <div className="mt-4 grid gap-4 md:grid-cols-2">
          {/* Primary Clock Input (Target Arrival in Backward mode, Departure + Leave Now in Forward mode) */}
          {direction === "backward" ? (
            <div className="rounded-lg border border-line-subtle bg-subtle p-3.5">
              <label
                htmlFor="sim-target-arrival"
                className="block font-mono text-[10px] uppercase tracking-wider text-faint"
              >
                {t("sim.targetArrivalLabel")}
              </label>
              <input
                id="sim-target-arrival"
                type="time"
                value={targetClock}
                onChange={(event) => setTargetClock(event.target.value)}
                className="mt-2 w-full rounded-md border border-line bg-surface px-3 py-2 font-mono text-sm tabular-nums text-ink-strong focus:border-emerald-signal focus:outline-none"
              />
            </div>
          ) : (
            <div className="rounded-lg border border-line-subtle bg-subtle p-3.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="sim-departure-clock"
                  className="block font-mono text-[10px] uppercase tracking-wider text-faint"
                >
                  {t("sim.departureClockLabel")}
                </label>
                <button
                  type="button"
                  onClick={handleLeaveNow}
                  className="rounded-md border border-emerald-border bg-emerald-bg px-2.5 py-1 font-mono text-[11px] font-medium text-emerald-ink transition hover:opacity-90"
                >
                  {t("sim.leaveNow")}
                </button>
              </div>
              <input
                id="sim-departure-clock"
                type="time"
                value={departureClock}
                onChange={(event) => setDepartureClock(event.target.value)}
                className="mt-2 w-full rounded-md border border-line bg-surface px-3 py-2 font-mono text-sm tabular-nums text-ink-strong focus:border-emerald-signal focus:outline-none"
              />
            </div>
          )}

          {/* Service Date Picker (auto-resolves day group + Ciclovia) */}
          <div className="rounded-lg border border-line-subtle bg-subtle p-3.5">
            <label
              htmlFor="sim-service-date"
              className="block font-mono text-[10px] uppercase tracking-wider text-faint"
            >
              {t("sim.calendarDateLabel")}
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
                {t("sim.syntheticDateNotice", {
                  date: resolvedSimDate.effectiveServiceDate,
                  reason:
                    resolvedSimDate.reason === "day_group_override"
                      ? t("sim.syntheticReasonOverride", {
                          dayGroup: t(`dayGroup.${dayGroup}` as TranslationKey),
                          date: serviceDate
                        })
                      : resolvedSimDate.reason === "empty_date"
                        ? t("sim.syntheticReasonEmpty")
                        : t("sim.syntheticReasonInvalid")
                })}
              </p>
            ) : null}
          </div>

          {/* Day Group Selector */}
          <div className="rounded-lg border border-line-subtle bg-subtle p-3.5">
            <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
              {t("sim.serviceDayGroup")}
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
                    {t(option.labelKey)}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Ciclovia & Calibration Toggles */}
          <div className="space-y-3 rounded-lg border border-line-subtle bg-subtle p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-1.5">
                  <p className="font-mono text-[11px] font-medium text-ink-strong">
                    {t("sim.cicloviaActive")}
                  </p>
                  <InfoTooltip
                    label={t("sim.cicloviaActive")}
                    content={t("tooltip.cicloviaActive")}
                  />
                </div>
                <p className="text-[11px] text-faint">{t("sim.cicloviaHint")}</p>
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
                {cicloviaActive ? t("common.on") : t("common.off")}
              </button>
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-line-subtle pt-3">
              <div>
                <div className="flex items-center gap-1.5">
                  <p className="font-mono text-[11px] font-medium text-ink-strong">
                    {t("sim.calibrationMode")}
                  </p>
                  <InfoTooltip
                    label={t("sim.calibrationMode")}
                    content={t("tooltip.calibrationMode")}
                  />
                </div>
                <p className="text-[11px] text-faint">
                  {hasCalibrationData
                    ? t("sim.calibrationHintHasData")
                    : t("sim.calibrationHintNoData")}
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
                {useCalibration ? t("sim.useEmpirical") : t("sim.forceTheoretical")}
              </button>
            </div>
          </div>

          {/* Safety Margin Slider */}
          <div className="rounded-lg border border-line-subtle bg-subtle p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <label
                  htmlFor="sim-safety-margin"
                  className="font-mono text-[10px] uppercase tracking-wider text-faint"
                >
                  {t("sim.safetyMarginLabel")}
                </label>
                <InfoTooltip
                  label={t("sim.safetyMarginLabel")}
                  content={t("tooltip.safetyMargin")}
                />
              </div>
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

          {/* 3-Tier Reliability Segmented Control */}
          <div className="rounded-lg border border-line-subtle bg-subtle p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
                  {t("sim.reliabilityLabel")}
                </span>
                <InfoTooltip
                  label={t("sim.reliabilityLabel")}
                  content={t("tooltip.reliability")}
                />
              </div>
              <span className="font-mono text-xs font-semibold text-ink-strong">
                {t(`reliability.${reliabilityPreset}.label` as TranslationKey)}
              </span>
            </div>
            <div
              role="radiogroup"
              aria-label={t("sim.reliabilityLabel")}
              className="mt-2.5 grid grid-cols-3 gap-1.5"
            >
              {RELIABILITY_PRESETS.map((preset) => {
                const selected = reliabilityPreset === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setReliabilityPreset(preset)}
                    className={`rounded-md border px-2 py-2 text-left transition ${
                      selected
                        ? "border-emerald-border bg-emerald-bg text-ink-strong"
                        : "border-line bg-surface text-muted hover:border-line-strong hover:text-ink"
                    }`}
                  >
                    <span className="block font-mono text-[11px] font-semibold leading-tight">
                      {t(`reliability.${preset}.label` as TranslationKey)}
                    </span>
                    <span className="mt-0.5 block text-[10px] text-faint">
                      {t(`reliability.${preset}.sub` as TranslationKey)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      {/* Detailed Per-Leg + RSS + Safety Margin Breakdown */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
              {direction === "backward"
                ? t("sim.breakdownTitle")
                : t("sim.breakdownTitleForward")}
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              {direction === "backward"
                ? t("sim.breakdownSubtitle")
                : t("sim.breakdownSubtitleForward")}
            </p>
          </div>
          <span className="font-mono text-[11px] tabular-nums text-faint">
            {resolvedSimDate.isSyntheticRepresentativeDate
              ? t("sim.syntheticTag", { date: resolvedSimDate.effectiveServiceDate })
              : resolvedSimDate.effectiveServiceDate}{" "}
            / {t(`dayGroup.upper.${dayGroup}` as TranslationKey)} / Ciclovía{" "}
            {cicloviaActive ? t("common.on") : t("common.off")}
          </span>
        </div>

        <ScheduleBreakdown
          schedule={direction === "backward" ? simulatedResult : forwardResult}
          stopNamesById={stopNamesById}
        />
      </section>
    </div>
  );
}
