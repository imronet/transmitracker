"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import { saveCommuteAction } from "@/app/actions/commutes";
import { InfoTooltip } from "@/components/info-tooltip";
import {
  clockToSeconds,
  COMMUTE_SCHEDULE_MODES,
  DAY_MASK_PRESETS,
  DAY_OF_WEEK_SPECS,
  presetToZSkew,
  RELIABILITY_PRESETS,
  secondsToClock,
  zSkewToPreset,
  type CatalogRouteItem,
  type CommutePayloadInput,
  type CommuteScheduleMode,
  type LegType,
  type ReliabilityPreset,
  type RoutePatternItem
} from "@/lib/commutes";
import {
  formatActiveDaysSummaryLocalized,
  type TranslationKey
} from "@/lib/i18n";
import { useLocale } from "@/lib/i18n/locale-context";
import { TransitLegEditor, type TransitLegDraftState } from "./transit-leg-editor";

export interface InitialCommuteLegData {
  id: string;
  legType: LegType;
  defaultMinutes: number;
  routeId: string | null;
  originStopId: string | null;
  destStopId: string | null;
  cvHPrior: number | null;
  initialBiasMin: number | null;
  cicloviaSurchargeMin: number | null;
  route: CatalogRouteItem | null;
  patterns: RoutePatternItem[];
  selectedDirectionId: 0 | 1 | null;
}

export interface InitialCommuteData {
  id: string;
  name: string;
  scheduleMode?: CommuteScheduleMode;
  targetArrivalSec: number;
  targetDepartureSec?: number | null;
  activeDaysMask: number;
  safetyMarginMin: number;
  zSkew: number;
  enabled: boolean;
  legs: InitialCommuteLegData[];
}

interface BuilderLegItem extends TransitLegDraftState {
  clientKey: string;
  id: string | null;
  legType: LegType;
}

interface CommuteBuilderFormProps {
  mode: "create" | "edit";
  initialData?: InitialCommuteData;
}

const MAX_LEGS = 12;

function createEmptyLeg(legType: LegType, clientKey: string): BuilderLegItem {
  return {
    clientKey,
    id: null,
    legType,
    defaultMinutes: legType === "transit" ? "25" : legType === "transfer" ? "4" : "6",
    routeId: null,
    route: null,
    patterns: [],
    selectedDirectionId: null,
    originStopId: null,
    destStopId: null,
    cvHPrior: "",
    initialBiasMin: "",
    cicloviaSurchargeMin: ""
  };
}

function toInitialLegs(initialData?: InitialCommuteData): BuilderLegItem[] {
  if (!initialData || initialData.legs.length === 0) {
    return [
      createEmptyLeg("walk", "init-1"),
      createEmptyLeg("transit", "init-2"),
      createEmptyLeg("walk", "init-3")
    ];
  }

  return initialData.legs.map((leg, idx) => ({
    clientKey: leg.id || `loaded-${idx}`,
    id: leg.id || null,
    legType: leg.legType,
    defaultMinutes: String(leg.defaultMinutes),
    routeId: leg.routeId,
    route: leg.route,
    patterns: leg.patterns,
    selectedDirectionId: leg.selectedDirectionId,
    originStopId: leg.originStopId,
    destStopId: leg.destStopId,
    cvHPrior: leg.cvHPrior !== null ? String(leg.cvHPrior) : "",
    initialBiasMin: leg.initialBiasMin !== null ? String(leg.initialBiasMin) : "",
    cicloviaSurchargeMin: leg.cicloviaSurchargeMin !== null ? String(leg.cicloviaSurchargeMin) : ""
  }));
}

function legTypeBadgeClass(legType: LegType): string {
  switch (legType) {
    case "transit":
      return "border-emerald-border bg-emerald-bg text-emerald-ink";
    case "transfer":
      return "border-amber-border bg-amber-bg text-amber-ink";
    case "walk":
      return "border-line-strong bg-elevated text-ink";
  }
}

function parseOptionalNumberInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : Number.NaN;
}

export function CommuteBuilderForm({ mode, initialData }: CommuteBuilderFormProps) {
  const router = useRouter();
  const { locale, t } = useLocale();
  const [isPending, startTransition] = useTransition();

  const [name, setName] = useState(initialData?.name ?? "");
  const [scheduleMode, setScheduleMode] = useState<CommuteScheduleMode>(
    initialData?.scheduleMode ?? "backward"
  );
  const [targetClock, setTargetClock] = useState(
    initialData ? secondsToClock(initialData.targetArrivalSec) : "09:00"
  );
  const [targetDepartureClock, setTargetDepartureClock] = useState(() => {
    if (initialData?.targetDepartureSec !== undefined && initialData.targetDepartureSec !== null) {
      return secondsToClock(initialData.targetDepartureSec);
    }
    return "08:00";
  });
  const [activeDaysMask, setActiveDaysMask] = useState(initialData?.activeDaysMask ?? 62);
  const [safetyMarginMin, setSafetyMarginMin] = useState(
    String(initialData?.safetyMarginMin ?? 5)
  );
  const [reliabilityPreset, setReliabilityPreset] = useState<ReliabilityPreset>(() =>
    initialData ? zSkewToPreset(initialData.zSkew) : "recommended"
  );
  const [enabled, setEnabled] = useState(initialData?.enabled ?? true);

  const [legs, setLegs] = useState<BuilderLegItem[]>(() => toInitialLegs(initialData));
  const [nextLegCounter, setNextLegCounter] = useState(1);

  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [legErrors, setLegErrors] = useState<Record<number, string>>({});

  function toggleDayBit(bit: number) {
    setActiveDaysMask((prev) => prev ^ bit);
  }

  function handleAddLeg(legType: LegType) {
    if (legs.length >= MAX_LEGS) {
      return;
    }
    const key = `new-${nextLegCounter}`;
    setNextLegCounter((c) => c + 1);
    setLegs((prev) => [...prev, createEmptyLeg(legType, key)]);
    setFormError(null);
  }

  function handleMoveLeg(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= legs.length) {
      return;
    }
    setLegs((prev) => {
      const copy = prev.slice();
      const item = copy[index];
      const swap = copy[target];
      if (!item || !swap) {
        return prev;
      }
      copy[index] = swap;
      copy[target] = item;
      return copy;
    });
    setLegErrors({});
  }

  function handleRemoveLeg(index: number) {
    if (legs.length <= 1) {
      return;
    }
    setLegs((prev) => prev.filter((_, i) => i !== index));
    setLegErrors({});
  }

  function handleUpdateLeg(index: number, patch: Partial<BuilderLegItem>) {
    setLegs((prev) =>
      prev.map((item, i) => (i === index ? { ...item, ...patch } : item))
    );
    setLegErrors((prev) => {
      if (prev[index] === undefined) {
        return prev;
      }
      const next = { ...prev };
      delete next[index];
      return next;
    });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);
    setFieldErrors({});
    setLegErrors({});

    let targetArrivalSec: number | null = null;
    let targetDepartureSec: number | null = null;

    if (scheduleMode === "forward") {
      try {
        targetDepartureSec = clockToSeconds(targetDepartureClock);
      } catch {
        setFieldErrors({ targetDepartureSec: t("builder.invalidDepartureField") });
        setFormError(t("builder.invalidDepartureForm"));
        return;
      }
    } else {
      try {
        targetArrivalSec = clockToSeconds(targetClock);
      } catch {
        setFieldErrors({ targetArrivalSec: t("builder.invalidArrivalField") });
        setFormError(t("builder.invalidArrivalForm"));
        return;
      }
    }

    const parsedSafety = Number(safetyMarginMin);
    const parsedZSkew = presetToZSkew(reliabilityPreset);

    const payload: CommutePayloadInput = {
      id: mode === "edit" ? initialData?.id ?? null : null,
      name,
      scheduleMode,
      targetArrivalSec,
      targetDepartureSec,
      activeDaysMask,
      safetyMarginMin: parsedSafety,
      zSkew: parsedZSkew,
      enabled,
      legs: legs.map((leg) => ({
        id: leg.id,
        legType: leg.legType,
        defaultMinutes: Number(leg.defaultMinutes),
        routeId: leg.legType === "transit" ? leg.routeId : null,
        originStopId: leg.legType === "transit" ? leg.originStopId : null,
        destStopId: leg.legType === "transit" ? leg.destStopId : null,
        cvHPrior: leg.legType === "transit" ? parseOptionalNumberInput(leg.cvHPrior) : null,
        initialBiasMin:
          leg.legType === "transit" ? parseOptionalNumberInput(leg.initialBiasMin) : null,
        cicloviaSurchargeMin:
          leg.legType === "transit" ? parseOptionalNumberInput(leg.cicloviaSurchargeMin) : null
      }))
    };

    startTransition(async () => {
      const result = await saveCommuteAction(payload);
      if (!result.ok) {
        setFormError(result.error);
        setFieldErrors(result.fieldErrors ?? {});
        setLegErrors(result.legErrors ?? {});
        return;
      }
      router.push("/commutes");
      router.refresh();
    });
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      {formError ? (
        <div
          role="alert"
          className="rounded-xl border border-crimson-border bg-crimson-bg px-4 py-3 text-xs text-crimson-ink"
        >
          {formError}
        </div>
      ) : null}

      {/* Commute Settings Card */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-4">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
              {t("builder.settingsTitle")}
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              {scheduleMode === "forward"
                ? t("builder.settingsSubtitleForward")
                : t("builder.settingsSubtitle")}
            </p>
          </div>

          <label className="inline-flex cursor-pointer items-center gap-2.5 rounded-lg border border-line bg-subtle px-3 py-1.5">
            <input
              type="checkbox"
              checked={enabled}
              disabled={isPending}
              onChange={(e) => setEnabled(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-line-strong bg-canvas accent-emerald-signal"
            />
            <span className="font-mono text-xs text-ink">
              {enabled ? t("common.enabledTitle") : t("common.pausedTitle")}
            </span>
          </label>
        </div>

        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          {/* Segmented Schedule Mode Picker */}
          <div className="sm:col-span-2">
            <span className="block font-mono text-[11px] uppercase tracking-wider text-muted">
              {t("builder.scheduleModeLabel")}
            </span>
            <div
              role="radiogroup"
              aria-label={t("builder.scheduleModeLabel")}
              className="mt-1.5 grid grid-cols-1 gap-2 sm:grid-cols-2"
            >
              {COMMUTE_SCHEDULE_MODES.map((option) => {
                const selected = scheduleMode === option;
                const labelKey: TranslationKey =
                  option === "forward"
                    ? "builder.modeForwardLabel"
                    : "builder.modeBackwardLabel";
                const subKey: TranslationKey =
                  option === "forward"
                    ? "builder.modeForwardSub"
                    : "builder.modeBackwardSub";
                return (
                  <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={isPending}
                    onClick={() => {
                      setScheduleMode(option);
                      setFieldErrors((prev) => {
                        const next = { ...prev };
                        delete next.targetArrivalSec;
                        delete next.targetDepartureSec;
                        return next;
                      });
                    }}
                    className={`rounded-lg border px-3.5 py-2.5 text-left transition ${
                      selected
                        ? "border-emerald-border bg-emerald-bg text-ink-strong"
                        : "border-line bg-subtle text-muted hover:border-line-strong hover:text-ink"
                    }`}
                  >
                    <span className="block font-mono text-xs font-semibold">
                      {t(labelKey)}
                    </span>
                    <span className="mt-0.5 block text-[11px] text-faint">
                      {t(subKey)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="sm:col-span-2">
            <label
              htmlFor="commute-name"
              className="block font-mono text-[11px] uppercase tracking-wider text-muted"
            >
              {t("builder.commuteName")}
            </label>
            <input
              id="commute-name"
              type="text"
              required
              maxLength={80}
              disabled={isPending}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("builder.commuteNamePlaceholder")}
              className="mt-1.5 w-full rounded-lg border border-line bg-subtle px-3.5 py-2.5 text-sm text-ink-strong placeholder:text-faint focus:border-emerald-signal focus:outline-none"
            />
            {fieldErrors.name ? (
              <p className="mt-1 text-xs text-crimson-ink">{fieldErrors.name}</p>
            ) : null}
          </div>

          {scheduleMode === "forward" ? (
            <div>
              <label
                htmlFor="target-departure"
                className="block font-mono text-[11px] uppercase tracking-wider text-muted"
              >
                {t("builder.targetDeparture")}
              </label>
              <input
                id="target-departure"
                type="time"
                required
                disabled={isPending}
                value={targetDepartureClock}
                onChange={(e) => setTargetDepartureClock(e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-line bg-subtle px-3.5 py-2 font-mono text-sm tabular-nums text-ink-strong focus:border-emerald-signal focus:outline-none"
              />
              {fieldErrors.targetDepartureSec ? (
                <p className="mt-1 text-xs text-crimson-ink">{fieldErrors.targetDepartureSec}</p>
              ) : null}
            </div>
          ) : (
            <div>
              <label
                htmlFor="target-arrival"
                className="block font-mono text-[11px] uppercase tracking-wider text-muted"
              >
                {t("builder.targetArrival")}
              </label>
              <input
                id="target-arrival"
                type="time"
                required
                disabled={isPending}
                value={targetClock}
                onChange={(e) => setTargetClock(e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-line bg-subtle px-3.5 py-2 font-mono text-sm tabular-nums text-ink-strong focus:border-emerald-signal focus:outline-none"
              />
              {fieldErrors.targetArrivalSec ? (
                <p className="mt-1 text-xs text-crimson-ink">{fieldErrors.targetArrivalSec}</p>
              ) : null}
            </div>
          )}

          <div>
            <div className="flex items-center gap-1.5">
              <label
                htmlFor="safety-margin"
                className="block font-mono text-[11px] uppercase tracking-wider text-muted"
              >
                {t("builder.safetyMargin")}
              </label>
              <InfoTooltip
                label={t("builder.safetyMargin")}
                content={t("tooltip.safetyMargin")}
              />
            </div>
            <input
              id="safety-margin"
              type="number"
              min={0}
              max={60}
              step={1}
              required
              disabled={isPending}
              value={safetyMarginMin}
              onChange={(e) => setSafetyMarginMin(e.target.value)}
              className="mt-1.5 w-full rounded-lg border border-line bg-subtle px-3 py-2 font-mono text-sm tabular-nums text-ink-strong focus:border-emerald-signal focus:outline-none"
            />
            {fieldErrors.safetyMarginMin ? (
              <p className="mt-1 text-xs text-crimson-ink">{fieldErrors.safetyMarginMin}</p>
            ) : null}
          </div>

          {/* 3-Tier Reliability Segmented Control */}
          <div className="sm:col-span-2">
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-[11px] uppercase tracking-wider text-muted">
                {t("builder.reliability")}
              </span>
              <InfoTooltip
                label={t("builder.reliability")}
                content={t("tooltip.reliability")}
              />
            </div>
            <div
              role="radiogroup"
              aria-label={t("builder.reliability")}
              className="mt-1.5 grid grid-cols-1 gap-2 sm:grid-cols-3"
            >
              {RELIABILITY_PRESETS.map((preset) => {
                const selected = reliabilityPreset === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={isPending}
                    onClick={() => setReliabilityPreset(preset)}
                    className={`rounded-lg border px-3 py-2 text-left transition ${
                      selected
                        ? "border-emerald-border bg-emerald-bg text-ink-strong"
                        : "border-line bg-subtle text-muted hover:border-line-strong hover:text-ink"
                    }`}
                  >
                    <span className="block font-mono text-xs font-semibold">
                      {t(`reliability.${preset}.label` as TranslationKey)}
                    </span>
                    <span className="mt-0.5 block text-[11px] text-faint">
                      {t(`reliability.${preset}.sub` as TranslationKey)}
                    </span>
                  </button>
                );
              })}
            </div>
            {fieldErrors.zSkew ? (
              <p className="mt-1 text-xs text-crimson-ink">{fieldErrors.zSkew}</p>
            ) : null}
          </div>

          {/* Active Days Mask */}
          <div className="sm:col-span-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-[11px] uppercase tracking-wider text-muted">
                {t("builder.activeDays", {
                  summary: formatActiveDaysSummaryLocalized(activeDaysMask, locale)
                })}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {DAY_MASK_PRESETS.map((preset) => {
                  const active = activeDaysMask === preset.mask;
                  const presetKey: TranslationKey =
                    preset.mask === 62
                      ? "days.preset.monFri"
                      : preset.mask === 126
                        ? "days.preset.monSat"
                        : "days.preset.daily";
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      disabled={isPending}
                      onClick={() => setActiveDaysMask(preset.mask)}
                      className={`rounded border px-2 py-0.5 font-mono text-[10px] transition ${
                        active
                          ? "border-cta-bg bg-cta-bg text-cta-ink"
                          : "border-line bg-subtle text-muted hover:border-line-strong hover:text-ink-strong"
                      }`}
                    >
                      {t(presetKey)}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="mt-2 grid grid-cols-7 gap-1.5">
              {DAY_OF_WEEK_SPECS.map((day) => {
                const checked = (activeDaysMask & day.bit) !== 0;
                return (
                  <label
                    key={day.dayOfWeek}
                    title={t(`day.full.${day.dayOfWeek}` as TranslationKey)}
                    className={`flex cursor-pointer flex-col items-center justify-center rounded-lg border py-2 text-center transition ${
                      checked
                        ? "border-emerald-border bg-emerald-bg text-ink-strong"
                        : "border-line bg-subtle text-faint hover:border-line-strong hover:text-muted"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={isPending}
                      onChange={() => toggleDayBit(day.bit)}
                      className="sr-only"
                    />
                    <span className="font-mono text-xs font-semibold">
                      {t(`day.letter.${day.dayOfWeek}` as TranslationKey)}
                    </span>
                    <span className="mt-0.5 hidden font-mono text-[10px] sm:inline">
                      {t(`day.short.${day.dayOfWeek}` as TranslationKey)}
                    </span>
                  </label>
                );
              })}
            </div>
            {fieldErrors.activeDaysMask ? (
              <p className="mt-1.5 text-xs text-crimson-ink">{fieldErrors.activeDaysMask}</p>
            ) : null}
          </div>
        </div>
      </section>

      {/* Ordered Leg Builder */}
      <section className="space-y-4 rounded-xl border border-line bg-surface p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-4">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
              {t("builder.orderedLegsTitle")}
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              {t("builder.orderedLegsSubtitle", { count: legs.length, max: MAX_LEGS })}
            </p>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={isPending || legs.length >= MAX_LEGS}
              onClick={() => handleAddLeg("walk")}
              className="rounded-md border border-line bg-subtle px-2.5 py-1.5 font-mono text-[11px] text-ink transition hover:border-line-strong hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-40"
            >
              {t("builder.addWalk")}
            </button>
            <button
              type="button"
              disabled={isPending || legs.length >= MAX_LEGS}
              onClick={() => handleAddLeg("transit")}
              className="rounded-md border border-emerald-border bg-emerald-bg px-2.5 py-1.5 font-mono text-[11px] text-emerald-ink transition hover:border-emerald-signal hover:bg-emerald-bg disabled:cursor-not-allowed disabled:opacity-40"
            >
              {t("builder.addTransit")}
            </button>
            <button
              type="button"
              disabled={isPending || legs.length >= MAX_LEGS}
              onClick={() => handleAddLeg("transfer")}
              className="rounded-md border border-amber-border bg-amber-bg px-2.5 py-1.5 font-mono text-[11px] text-amber-ink transition hover:border-amber-signal hover:bg-amber-bg disabled:cursor-not-allowed disabled:opacity-40"
            >
              {t("builder.addTransfer")}
            </button>
          </div>
        </div>

        <div className="space-y-3">
          {legs.map((leg, index) => (
            <div
              key={leg.clientKey}
              className="rounded-xl border border-line bg-subtle p-4"
            >
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle pb-3">
                <div className="flex items-center gap-2.5">
                  <span className="inline-flex h-6 w-7 items-center justify-center rounded border border-line-strong bg-canvas font-mono text-xs font-semibold tabular-nums text-ink-strong">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <span
                    className={`rounded border px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider ${legTypeBadgeClass(leg.legType)}`}
                  >
                    {leg.legType === "walk"
                      ? t("common.walkBadge")
                      : leg.legType === "transfer"
                        ? t("common.transferBadge")
                        : t("common.transitBadge")}
                  </span>
                  {leg.id ? (
                    <span className="font-mono text-[10px] text-faint">
                      {t("builder.savedLeg")}
                    </span>
                  ) : null}
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isPending || index === 0}
                    onClick={() => handleMoveLeg(index, -1)}
                    aria-label={t("builder.moveUpAria", { index: index + 1 })}
                    className="rounded border border-line bg-subtle px-2 py-1 font-mono text-[10px] text-muted transition hover:border-line-strong hover:text-ink-strong disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    {t("builder.moveUp")}
                  </button>
                  <button
                    type="button"
                    disabled={isPending || index === legs.length - 1}
                    onClick={() => handleMoveLeg(index, 1)}
                    aria-label={t("builder.moveDownAria", { index: index + 1 })}
                    className="rounded border border-line bg-subtle px-2 py-1 font-mono text-[10px] text-muted transition hover:border-line-strong hover:text-ink-strong disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    {t("builder.moveDown")}
                  </button>
                  <button
                    type="button"
                    disabled={isPending || legs.length <= 1}
                    onClick={() => handleRemoveLeg(index)}
                    aria-label={t("builder.removeAria", { index: index + 1 })}
                    className="rounded border border-line bg-subtle px-2 py-1 font-mono text-[10px] text-crimson-ink transition hover:border-crimson-border hover:bg-crimson-bg disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    {t("builder.remove")}
                  </button>
                </div>
              </div>

              {leg.legType === "transit" ? (
                <TransitLegEditor
                  legIndex={index}
                  draft={leg}
                  error={legErrors[index]}
                  disabled={isPending}
                  onChange={(patch) => handleUpdateLeg(index, patch)}
                />
              ) : (
                <div className="space-y-2">
                  <div className="max-w-xs">
                    <label
                      htmlFor={`leg-${index}-walk-min`}
                      className="block font-mono text-[11px] uppercase tracking-wider text-muted"
                    >
                      {leg.legType === "walk"
                        ? t("builder.walkDuration")
                        : t("builder.transferDuration")}
                    </label>
                    <input
                      id={`leg-${index}-walk-min`}
                      type="number"
                      min={0.5}
                      max={180}
                      step={0.5}
                      required
                      disabled={isPending}
                      value={leg.defaultMinutes}
                      onChange={(e) => handleUpdateLeg(index, { defaultMinutes: e.target.value })}
                      className="mt-1.5 w-full rounded-md border border-line bg-subtle px-3 py-2 font-mono text-xs tabular-nums text-ink-strong focus:border-emerald-signal focus:outline-none"
                    />
                  </div>
                  {legErrors[index] ? (
                    <p
                      role="alert"
                      className="rounded-md border border-crimson-border bg-crimson-bg px-3 py-2 text-xs text-crimson-ink"
                    >
                      {legErrors[index]}
                    </p>
                  ) : null}
                </div>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* Action Footer */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
        <Link
          href="/commutes"
          className="rounded-lg border border-line bg-surface px-4 py-2.5 font-mono text-xs text-muted transition hover:border-line-strong hover:text-ink-strong"
        >
          {t("common.cancel")}
        </Link>

        <button
          type="submit"
          disabled={isPending}
          className="rounded-lg border border-line-strong bg-cta-bg px-5 py-2.5 text-xs font-semibold text-cta-ink transition hover:bg-cta-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-signal disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isPending
            ? mode === "edit"
              ? t("builder.savingChanges")
              : t("builder.creatingCommute")
            : mode === "edit"
              ? t("builder.saveCommute")
              : t("builder.createCommute")}
        </button>
      </div>
    </form>
  );
}
