"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import { saveCommuteAction } from "@/app/actions/commutes";
import {
  clockToSeconds,
  DAY_MASK_PRESETS,
  DAY_OF_WEEK_SPECS,
  formatActiveDaysSummary,
  secondsToClock,
  type CatalogRouteItem,
  type CommutePayloadInput,
  type LegType,
  type RoutePatternItem
} from "@/lib/commutes";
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
  targetArrivalSec: number;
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
      return "border-emerald-900/80 bg-emerald-950/40 text-emerald-300";
    case "transfer":
      return "border-amber-900/80 bg-amber-950/40 text-amber-300";
    case "walk":
      return "border-[#323232] bg-[#141414] text-[#EDE9DD]";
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
  const [isPending, startTransition] = useTransition();

  const [name, setName] = useState(initialData?.name ?? "");
  const [targetClock, setTargetClock] = useState(
    initialData ? secondsToClock(initialData.targetArrivalSec) : "09:00"
  );
  const [activeDaysMask, setActiveDaysMask] = useState(initialData?.activeDaysMask ?? 62);
  const [safetyMarginMin, setSafetyMarginMin] = useState(
    String(initialData?.safetyMarginMin ?? 5)
  );
  const [zSkew, setZSkew] = useState(String(initialData?.zSkew ?? 1.4));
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

    let targetArrivalSec: number;
    try {
      targetArrivalSec = clockToSeconds(targetClock);
    } catch {
      setFieldErrors({ targetArrivalSec: "Enter a valid arrival time (HH:MM)." });
      setFormError("Enter a valid target arrival time.");
      return;
    }

    const parsedSafety = Number(safetyMarginMin);
    const parsedZSkew = Number(zSkew);

    const payload: CommutePayloadInput = {
      id: mode === "edit" ? initialData?.id ?? null : null,
      name,
      targetArrivalSec,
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
          className="rounded-xl border border-rose-900/80 bg-rose-950/40 px-4 py-3 text-xs text-rose-200"
        >
          {formError}
        </div>
      ) : null}

      {/* Commute Settings Card */}
      <section className="rounded-xl border border-[#262626] bg-[#111111] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#262626] pb-4">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-[#F5F5F5]">
              Commute Settings
            </h2>
            <p className="mt-0.5 text-xs text-[#A1A1AA]">
              Target arrival clock, active weekdays, and backward-scheduler reliability controls
            </p>
          </div>

          <label className="inline-flex cursor-pointer items-center gap-2.5 rounded-lg border border-[#262626] bg-[#0A0A0A] px-3 py-1.5">
            <input
              type="checkbox"
              checked={enabled}
              disabled={isPending}
              onChange={(e) => setEnabled(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-[#3F3F46] bg-[#000000] accent-emerald-500"
            />
            <span className="font-mono text-xs text-[#EDE9DD]">
              {enabled ? "Enabled" : "Paused"}
            </span>
          </label>
        </div>

        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label
              htmlFor="commute-name"
              className="block font-mono text-[11px] uppercase tracking-wider text-[#A1A1AA]"
            >
              Commute Name
            </label>
            <input
              id="commute-name"
              type="text"
              required
              maxLength={80}
              disabled={isPending}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Morning Office via NQS"
              className="mt-1.5 w-full rounded-lg border border-[#262626] bg-[#0A0A0A] px-3.5 py-2.5 text-sm text-[#F5F5F5] placeholder-[#71717A] focus:border-emerald-600 focus:outline-none"
            />
            {fieldErrors.name ? (
              <p className="mt-1 text-xs text-rose-300">{fieldErrors.name}</p>
            ) : null}
          </div>

          <div>
            <label
              htmlFor="target-arrival"
              className="block font-mono text-[11px] uppercase tracking-wider text-[#A1A1AA]"
            >
              Target Arrival (Bogota COT)
            </label>
            <input
              id="target-arrival"
              type="time"
              required
              disabled={isPending}
              value={targetClock}
              onChange={(e) => setTargetClock(e.target.value)}
              className="mt-1.5 w-full rounded-lg border border-[#262626] bg-[#0A0A0A] px-3.5 py-2 font-mono text-sm tabular-nums text-[#F5F5F5] focus:border-emerald-600 focus:outline-none"
            />
            {fieldErrors.targetArrivalSec ? (
              <p className="mt-1 text-xs text-rose-300">{fieldErrors.targetArrivalSec}</p>
            ) : null}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="safety-margin"
                className="block font-mono text-[11px] uppercase tracking-wider text-[#A1A1AA]"
              >
                Safety Margin (min)
              </label>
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
                className="mt-1.5 w-full rounded-lg border border-[#262626] bg-[#0A0A0A] px-3 py-2 font-mono text-sm tabular-nums text-[#F5F5F5] focus:border-emerald-600 focus:outline-none"
              />
              {fieldErrors.safetyMarginMin ? (
                <p className="mt-1 text-xs text-rose-300">{fieldErrors.safetyMarginMin}</p>
              ) : null}
            </div>

            <div>
              <label
                htmlFor="z-skew"
                className="block font-mono text-[11px] uppercase tracking-wider text-[#A1A1AA]"
              >
                z_skew (0.5..3.0)
              </label>
              <input
                id="z-skew"
                type="number"
                min={0.5}
                max={3.0}
                step={0.05}
                required
                disabled={isPending}
                value={zSkew}
                onChange={(e) => setZSkew(e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-[#262626] bg-[#0A0A0A] px-3 py-2 font-mono text-sm tabular-nums text-[#F5F5F5] focus:border-emerald-600 focus:outline-none"
              />
              {fieldErrors.zSkew ? (
                <p className="mt-1 text-xs text-rose-300">{fieldErrors.zSkew}</p>
              ) : null}
            </div>
          </div>

          {/* Active Days Mask */}
          <div className="sm:col-span-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-[11px] uppercase tracking-wider text-[#A1A1AA]">
                Active Days ({formatActiveDaysSummary(activeDaysMask)})
              </span>
              <div className="flex flex-wrap gap-1.5">
                {DAY_MASK_PRESETS.map((preset) => {
                  const active = activeDaysMask === preset.mask;
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      disabled={isPending}
                      onClick={() => setActiveDaysMask(preset.mask)}
                      className={`rounded border px-2 py-0.5 font-mono text-[10px] transition ${
                        active
                          ? "border-[#EDE9DD] bg-[#EDE9DD] text-[#000000]"
                          : "border-[#262626] bg-[#0A0A0A] text-[#A1A1AA] hover:border-[#3F3F46] hover:text-[#F5F5F5]"
                      }`}
                    >
                      {preset.label}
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
                    className={`flex cursor-pointer flex-col items-center justify-center rounded-lg border py-2 text-center transition ${
                      checked
                        ? "border-emerald-700/80 bg-emerald-950/35 text-[#F5F5F5]"
                        : "border-[#262626] bg-[#0A0A0A] text-[#71717A] hover:border-[#3F3F46] hover:text-[#A1A1AA]"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={isPending}
                      onChange={() => toggleDayBit(day.bit)}
                      className="sr-only"
                    />
                    <span className="font-mono text-xs font-semibold">{day.letter}</span>
                    <span className="mt-0.5 hidden font-mono text-[10px] sm:inline">
                      {day.shortLabel}
                    </span>
                  </label>
                );
              })}
            </div>
            {fieldErrors.activeDaysMask ? (
              <p className="mt-1.5 text-xs text-rose-300">{fieldErrors.activeDaysMask}</p>
            ) : null}
          </div>
        </div>
      </section>

      {/* Ordered Leg Builder */}
      <section className="space-y-4 rounded-xl border border-[#262626] bg-[#111111] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#262626] pb-4">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-[#F5F5F5]">
              Ordered Commute Legs
            </h2>
            <p className="mt-0.5 text-xs text-[#A1A1AA]">
              Compose door-to-door legs in travel order ({legs.length} / {MAX_LEGS}). Existing leg
              calibration history is preserved when reordering.
            </p>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={isPending || legs.length >= MAX_LEGS}
              onClick={() => handleAddLeg("walk")}
              className="rounded-md border border-[#262626] bg-[#0A0A0A] px-2.5 py-1.5 font-mono text-[11px] text-[#EDE9DD] transition hover:border-[#3F3F46] hover:bg-[#141414] disabled:cursor-not-allowed disabled:opacity-40"
            >
              + Walk
            </button>
            <button
              type="button"
              disabled={isPending || legs.length >= MAX_LEGS}
              onClick={() => handleAddLeg("transit")}
              className="rounded-md border border-emerald-900/80 bg-emerald-950/35 px-2.5 py-1.5 font-mono text-[11px] text-emerald-300 transition hover:border-emerald-700 hover:bg-emerald-950/60 disabled:cursor-not-allowed disabled:opacity-40"
            >
              + Transit
            </button>
            <button
              type="button"
              disabled={isPending || legs.length >= MAX_LEGS}
              onClick={() => handleAddLeg("transfer")}
              className="rounded-md border border-amber-900/80 bg-amber-950/35 px-2.5 py-1.5 font-mono text-[11px] text-amber-300 transition hover:border-amber-700 hover:bg-amber-950/60 disabled:cursor-not-allowed disabled:opacity-40"
            >
              + Transfer
            </button>
          </div>
        </div>

        <div className="space-y-3">
          {legs.map((leg, index) => (
            <div
              key={leg.clientKey}
              className="rounded-xl border border-[#262626] bg-[#0D0D0D] p-4"
            >
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-[#1F1F1F] pb-3">
                <div className="flex items-center gap-2.5">
                  <span className="inline-flex h-6 w-7 items-center justify-center rounded border border-[#2E2E2E] bg-[#000000] font-mono text-xs font-semibold tabular-nums text-[#F5F5F5]">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <span
                    className={`rounded border px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider ${legTypeBadgeClass(leg.legType)}`}
                  >
                    {leg.legType}
                  </span>
                  {leg.id ? (
                    <span className="font-mono text-[10px] text-[#71717A]">
                      Saved leg (calibration kept)
                    </span>
                  ) : null}
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isPending || index === 0}
                    onClick={() => handleMoveLeg(index, -1)}
                    aria-label={`Move leg ${index + 1} up`}
                    className="rounded border border-[#262626] bg-[#0A0A0A] px-2 py-1 font-mono text-[10px] text-[#A1A1AA] transition hover:border-[#3F3F46] hover:text-[#F5F5F5] disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    Up
                  </button>
                  <button
                    type="button"
                    disabled={isPending || index === legs.length - 1}
                    onClick={() => handleMoveLeg(index, 1)}
                    aria-label={`Move leg ${index + 1} down`}
                    className="rounded border border-[#262626] bg-[#0A0A0A] px-2 py-1 font-mono text-[10px] text-[#A1A1AA] transition hover:border-[#3F3F46] hover:text-[#F5F5F5] disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    Down
                  </button>
                  <button
                    type="button"
                    disabled={isPending || legs.length <= 1}
                    onClick={() => handleRemoveLeg(index)}
                    aria-label={`Remove leg ${index + 1}`}
                    className="rounded border border-[#262626] bg-[#0A0A0A] px-2 py-1 font-mono text-[10px] text-rose-300/90 transition hover:border-rose-900/80 hover:bg-rose-950/40 disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    Remove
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
                      className="block font-mono text-[11px] uppercase tracking-wider text-[#A1A1AA]"
                    >
                      {leg.legType === "walk" ? "Walk Duration (min)" : "Transfer Duration (min)"}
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
                      className="mt-1.5 w-full rounded-md border border-[#262626] bg-[#0A0A0A] px-3 py-2 font-mono text-xs tabular-nums text-[#F5F5F5] focus:border-emerald-600 focus:outline-none"
                    />
                  </div>
                  {legErrors[index] ? (
                    <p
                      role="alert"
                      className="rounded-md border border-rose-900/80 bg-rose-950/40 px-3 py-2 text-xs text-rose-200"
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
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#262626] pt-4">
        <Link
          href="/commutes"
          className="rounded-lg border border-[#262626] bg-[#111111] px-4 py-2.5 font-mono text-xs text-[#A1A1AA] transition hover:border-[#3F3F46] hover:text-[#F5F5F5]"
        >
          Cancel
        </Link>

        <button
          type="submit"
          disabled={isPending}
          className="rounded-lg border border-[#323232] bg-[#EDE9DD] px-5 py-2.5 text-xs font-semibold text-[#000000] transition hover:bg-[#F5F5F5] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isPending
            ? mode === "edit"
              ? "Saving changes..."
              : "Creating commute..."
            : mode === "edit"
              ? "Save Commute"
              : "Create Commute"}
        </button>
      </div>
    </form>
  );
}
