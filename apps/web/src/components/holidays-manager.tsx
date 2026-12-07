"use client";

import { useRouter } from "next/navigation";
import { useMemo, useRef, useState, useTransition, type FormEvent } from "react";
import {
  deleteHolidayOverrideAction,
  upsertHolidayOverrideAction
} from "@/app/actions/holidays";
import {
  buildColombiaCalendarPreview,
  getIsoDateWeekdayInfo,
  MAX_HOLIDAY_REASON_LENGTH,
  type ColombiaCalendarPreviewRow,
  type HolidayOverrideRecord
} from "@/lib/holidays";

interface HolidaysManagerProps {
  initialOverrides: readonly HolidayOverrideRecord[];
  todayIsoDate: string;
  defaultYear: number;
}

type CicloviaMode = "auto" | "on" | "off";

function cicloviaBoolToMode(value: boolean | null): CicloviaMode {
  if (value === true) {
    return "on";
  }
  if (value === false) {
    return "off";
  }
  return "auto";
}

function cicloviaModeToBool(mode: CicloviaMode): boolean | null {
  if (mode === "on") {
    return true;
  }
  if (mode === "off") {
    return false;
  }
  return null;
}

function ruleBadgeClasses(row: ColombiaCalendarPreviewRow): string {
  if (row.isLaw2578) {
    return "border-info-border bg-info-bg text-info-ink";
  }
  if (row.isEmilianiTransfer) {
    return "border-emerald-border bg-emerald-bg text-emerald-ink";
  }
  if (row.rule === "easter_fixed") {
    return "border-amber-border bg-amber-bg text-amber-ink";
  }
  return "border-line-strong bg-elevated text-muted";
}

export function HolidaysManager({
  initialOverrides,
  todayIsoDate,
  defaultYear
}: HolidaysManagerProps) {
  const router = useRouter();
  const formSectionRef = useRef<HTMLElement | null>(null);
  const [isPending, startTransition] = useTransition();

  const [overrides, setOverrides] = useState<HolidayOverrideRecord[]>(() =>
    [...initialOverrides].sort((a, b) => a.holiday_date.localeCompare(b.holiday_date))
  );

  // Form state
  const [editingDate, setEditingDate] = useState<string | null>(null);
  const [holidayDate, setHolidayDate] = useState<string>(todayIsoDate);
  const [isHoliday, setIsHoliday] = useState<boolean>(true);
  const [cicloviaMode, setCicloviaMode] = useState<CicloviaMode>("auto");
  const [reason, setReason] = useState<string>("");
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Inline two-step delete state
  const [confirmDeleteDate, setConfirmDeleteDate] = useState<string | null>(null);

  // Statutory preview year tabs
  const selectableYears = useMemo(
    () => [defaultYear, defaultYear + 1],
    [defaultYear]
  );
  const [selectedYear, setSelectedYear] = useState<number>(defaultYear);

  const calendarRows = useMemo(
    () => buildColombiaCalendarPreview(selectedYear, overrides),
    [selectedYear, overrides]
  );

  function resetForm() {
    setEditingDate(null);
    setHolidayDate(todayIsoDate);
    setIsHoliday(true);
    setCicloviaMode("auto");
    setReason("");
    setFormError(null);
    setFieldErrors({});
  }

  function startEditOverride(record: HolidayOverrideRecord) {
    setEditingDate(record.holiday_date);
    setHolidayDate(record.holiday_date);
    setIsHoliday(record.is_holiday);
    setCicloviaMode(cicloviaBoolToMode(record.ciclovia_override));
    setReason(record.reason);
    setFormError(null);
    setFieldErrors({});
    setStatusMessage(null);
    setConfirmDeleteDate(null);
    formSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function prefillFromStatutoryHoliday(row: ColombiaCalendarPreviewRow) {
    if (row.override) {
      startEditOverride(row.override);
      return;
    }
    setEditingDate(null);
    setHolidayDate(row.date);
    setIsHoliday(false);
    setCicloviaMode("off");
    setReason(`Override: ${row.name} (${row.ruleLabel})`);
    setFormError(null);
    setFieldErrors({});
    setStatusMessage(null);
    setConfirmDeleteDate(null);
    formSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);
    setFieldErrors({});
    setStatusMessage(null);

    startTransition(async () => {
      const result = await upsertHolidayOverrideAction({
        holidayDate,
        isHoliday,
        cicloviaOverride: cicloviaModeToBool(cicloviaMode),
        reason,
        originalHolidayDate: editingDate
      });

      if (!result.ok) {
        setFormError(result.error);
        setFieldErrors(result.fieldErrors ?? {});
        return;
      }

      const saved = result.record;
      setOverrides((prev) => {
        const filtered = prev.filter(
          (item) =>
            item.holiday_date !== saved.holiday_date &&
            (editingDate === null || item.holiday_date !== editingDate)
        );
        return [...filtered, saved].sort((a, b) =>
          a.holiday_date.localeCompare(b.holiday_date)
        );
      });

      setStatusMessage(
        editingDate
          ? `Updated override for ${saved.holiday_date}.`
          : `Saved override for ${saved.holiday_date}.`
      );
      resetForm();
      router.refresh();
    });
  }

  function handleConfirmDelete(targetDate: string) {
    setFormError(null);
    setStatusMessage(null);

    startTransition(async () => {
      const result = await deleteHolidayOverrideAction(targetDate);
      if (!result.ok) {
        setFormError(result.error);
        setConfirmDeleteDate(null);
        return;
      }

      setOverrides((prev) => prev.filter((item) => item.holiday_date !== targetDate));
      if (editingDate === targetDate) {
        resetForm();
      }
      setConfirmDeleteDate(null);
      setStatusMessage(`Deleted override for ${targetDate}.`);
      router.refresh();
    });
  }

  return (
    <div className="space-y-6">
      {/* Section A: Custom holiday_overrides CRUD */}
      <div className="grid gap-6 lg:grid-cols-12">
        {/* Form Card */}
        <section
          ref={formSectionRef}
          className="rounded-xl border border-line bg-surface p-5 lg:col-span-5"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
                {editingDate ? `Edit Override (${editingDate})` : "New Holiday / Ciclovia Override"}
              </h2>
              <p className="mt-0.5 text-xs text-muted">
                Writes directly to <code className="font-mono text-ink">holiday_overrides</code>{" "}
                under owner RLS
              </p>
            </div>
            {editingDate ? (
              <button
                type="button"
                onClick={resetForm}
                className="rounded-md border border-line bg-subtle px-2 py-1 font-mono text-[10px] text-muted transition hover:text-ink-strong"
              >
                Cancel Edit
              </button>
            ) : null}
          </div>

          <form onSubmit={handleSubmit} className="mt-4 space-y-4">
            {/* Date Input */}
            <div>
              <label
                htmlFor="override-date"
                className="block font-mono text-[10px] uppercase tracking-wider text-faint"
              >
                Override Date (YYYY-MM-DD)
              </label>
              <input
                id="override-date"
                type="date"
                required
                value={holidayDate}
                onChange={(event) => setHolidayDate(event.target.value)}
                className="mt-1.5 w-full rounded-lg border border-line bg-subtle px-3 py-2 font-mono text-sm tabular-nums text-ink-strong focus:border-emerald-signal focus:outline-none"
              />
              {fieldErrors.holidayDate ? (
                <p className="mt-1 text-xs text-crimson-ink">{fieldErrors.holidayDate}</p>
              ) : null}
            </div>

            {/* Service Day Type Toggle */}
            <div>
              <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
                Service Day Classification
              </p>
              <div className="mt-1.5 grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setIsHoliday(true)}
                  className={`rounded-lg border px-3 py-2 text-left font-mono text-xs transition ${
                    isHoliday
                      ? "border-amber-border bg-amber-bg font-medium text-amber-ink"
                      : "border-line bg-subtle text-muted hover:border-line-strong"
                  }`}
                >
                  <span className="block">HOLIDAY</span>
                  <span className="mt-0.5 block text-[10px] font-normal text-muted">
                    Use sunday_holiday
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsHoliday(false)}
                  className={`rounded-lg border px-3 py-2 text-left font-mono text-xs transition ${
                    !isHoliday
                      ? "border-emerald-border bg-emerald-bg font-medium text-emerald-ink"
                      : "border-line bg-subtle text-muted hover:border-line-strong"
                  }`}
                >
                  <span className="block">REGULAR</span>
                  <span className="mt-0.5 block text-[10px] font-normal text-muted">
                    Force weekday / Sat
                  </span>
                </button>
              </div>
            </div>

            {/* Ciclovia Override 3-Way Toggle */}
            <div>
              <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
                Ciclovia Surcharge Override (07:00-14:00 COT)
              </p>
              <div className="mt-1.5 grid grid-cols-3 gap-1.5">
                {(
                  [
                    { value: "auto", label: "Auto" },
                    { value: "on", label: "Ciclovia ON" },
                    { value: "off", label: "Ciclovia OFF" }
                  ] as const
                ).map((opt) => {
                  const active = cicloviaMode === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setCicloviaMode(opt.value)}
                      className={`rounded-md border px-2 py-2 font-mono text-[11px] transition ${
                        active
                          ? opt.value === "on"
                            ? "border-amber-border bg-amber-bg font-medium text-amber-ink"
                            : opt.value === "off"
                              ? "border-line-strong bg-elevated font-medium text-ink-strong"
                              : "border-emerald-border bg-emerald-bg font-medium text-emerald-ink"
                          : "border-line bg-subtle text-muted hover:border-line-strong"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Reason Input */}
            <div>
              <div className="flex items-center justify-between">
                <label
                  htmlFor="override-reason"
                  className="block font-mono text-[10px] uppercase tracking-wider text-faint"
                >
                  Reason
                </label>
                <span className="font-mono text-[10px] tabular-nums text-faint">
                  {reason.trim().length}/{MAX_HOLIDAY_REASON_LENGTH}
                </span>
              </div>
              <input
                id="override-reason"
                type="text"
                required
                maxLength={MAX_HOLIDAY_REASON_LENGTH}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                placeholder="e.g., Law 2578/2026 override or Special weekday service"
                className="mt-1.5 w-full rounded-lg border border-line bg-subtle px-3 py-2 text-xs text-ink-strong placeholder:text-faint focus:border-emerald-signal focus:outline-none"
              />
              {fieldErrors.reason ? (
                <p className="mt-1 text-xs text-crimson-ink">{fieldErrors.reason}</p>
              ) : null}
            </div>

            {formError ? (
              <p
                role="alert"
                className="rounded-lg border border-crimson-border bg-crimson-bg px-3 py-2 text-xs text-crimson-ink"
              >
                {formError}
              </p>
            ) : null}

            {statusMessage ? (
              <p
                role="status"
                className="rounded-lg border border-emerald-border bg-emerald-bg px-3 py-2 text-xs text-emerald-ink"
              >
                {statusMessage}
              </p>
            ) : null}

            <button
              type="submit"
              disabled={isPending}
              className="w-full rounded-lg border border-line-strong bg-cta-bg px-4 py-2 text-xs font-semibold text-cta-ink transition hover:bg-cta-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isPending
                ? "Saving..."
                : editingDate
                  ? "Update Override"
                  : "Save Override"}
            </button>
          </form>
        </section>

        {/* Saved Overrides List Card */}
        <section className="rounded-xl border border-line bg-surface p-5 lg:col-span-7">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
                Saved Custom Overrides
              </h2>
              <p className="mt-0.5 text-xs text-muted">
                Overrides take priority over statutory Colombian holiday rules
              </p>
            </div>
            <span className="font-mono text-xs tabular-nums text-muted">
              {overrides.length} saved
            </span>
          </div>

          {overrides.length === 0 ? (
            <div className="mt-4 rounded-lg border border-line bg-subtle p-4 text-xs leading-relaxed text-muted">
              No custom holiday or Ciclovia overrides configured yet. Statutory Colombian holidays
              and Sunday Ciclovia defaults apply automatically. Use the form on the left or click{" "}
              <span className="font-mono text-ink">+ Override</span> on any statutory holiday
              below to customize a date.
            </div>
          ) : (
            <div className="mt-4 space-y-2.5">
              {overrides.map((item) => {
                const weekday = getIsoDateWeekdayInfo(item.holiday_date);
                const isConfirming = confirmDeleteDate === item.holiday_date;
                const isPast = item.holiday_date < todayIsoDate;

                return (
                  <div
                    key={item.holiday_date}
                    className="rounded-lg border border-line-subtle bg-subtle p-3.5"
                  >
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums">
                          <span className="text-sm font-semibold text-ink-strong">
                            {item.holiday_date}
                          </span>
                          <span className="text-xs text-faint">{weekday.shortLabel}</span>

                          <span
                            className={`rounded border px-1.5 py-0.5 text-[10px] tracking-wider ${
                              item.is_holiday
                                ? "border-amber-border bg-amber-bg text-amber-ink"
                                : "border-emerald-border bg-emerald-bg text-emerald-ink"
                            }`}
                          >
                            {item.is_holiday ? "HOLIDAY" : "REGULAR"}
                          </span>

                          <span
                            className={`rounded border px-1.5 py-0.5 text-[10px] tracking-wider ${
                              item.ciclovia_override === true
                                ? "border-amber-border bg-amber-bg text-amber-ink"
                                : item.ciclovia_override === false
                                  ? "border-line-strong bg-elevated text-muted"
                                  : "border-line-subtle bg-surface text-faint"
                            }`}
                          >
                            {item.ciclovia_override === true
                              ? "CICLOVIA ON"
                              : item.ciclovia_override === false
                                ? "CICLOVIA OFF"
                                : "CICLOVIA AUTO"}
                          </span>

                          {isPast ? (
                            <span className="text-[10px] uppercase text-faint">Past</span>
                          ) : null}
                        </div>

                        <p className="text-xs text-ink">{item.reason}</p>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => startEditOverride(item)}
                          disabled={isPending}
                          className="rounded-md border border-line bg-surface px-2.5 py-1 font-mono text-[11px] text-ink transition hover:border-line-strong hover:bg-elevated disabled:opacity-50"
                        >
                          Edit
                        </button>

                        {isConfirming ? (
                          <div className="inline-flex items-center gap-1.5 rounded-md border border-crimson-border bg-crimson-bg px-2 py-1">
                            <span className="font-mono text-[10px] text-crimson-ink">Delete?</span>
                            <button
                              type="button"
                              onClick={() => handleConfirmDelete(item.holiday_date)}
                              disabled={isPending}
                              className="rounded border border-crimson-border bg-crimson px-2 py-0.5 font-mono text-[10px] font-medium text-white hover:bg-crimson disabled:opacity-50"
                            >
                              {isPending ? "..." : "Confirm"}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteDate(null)}
                              disabled={isPending}
                              className="rounded border border-line bg-subtle px-2 py-0.5 font-mono text-[10px] text-muted hover:text-ink-strong"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteDate(item.holiday_date)}
                            disabled={isPending}
                            className="rounded-md border border-line bg-surface px-2.5 py-1 font-mono text-[11px] text-crimson-ink transition hover:border-crimson-border hover:bg-crimson-bg disabled:opacity-50"
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Section B: Colombian Official Holiday Calendar Preview */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
              Colombian Official Holiday Calendar ({selectedYear})
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              Computed deterministically via{" "}
              <code className="font-mono text-ink">getColombiaHolidays({selectedYear})</code>{" "}
              including Ley Emiliani Monday shifts, Easter dates, and Law 2578/2026
            </p>
          </div>

          <div className="flex items-center gap-1.5 font-mono text-xs tabular-nums">
            {selectableYears.map((year) => {
              const active = year === selectedYear;
              return (
                <button
                  key={year}
                  type="button"
                  onClick={() => setSelectedYear(year)}
                  className={`rounded-md border px-3 py-1.5 transition ${
                    active
                      ? "border-line-strong bg-cta-bg font-semibold text-cta-ink"
                      : "border-line bg-subtle text-muted hover:border-line-strong hover:text-ink-strong"
                  }`}
                >
                  {year}
                </button>
              );
            })}
          </div>
        </div>

        <div className="mt-4 overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-line font-mono text-[10px] uppercase tracking-wider text-faint">
                <th className="py-2.5 pr-4">Date</th>
                <th className="py-2.5 pr-4">Day</th>
                <th className="py-2.5 pr-4">Holiday</th>
                <th className="py-2.5 pr-4">Statutory Rule</th>
                <th className="py-2.5 pr-4">Status</th>
                <th className="py-2.5 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-subtle">
              {calendarRows.map((row) => {
                const isToday = row.date === todayIsoDate;
                return (
                  <tr
                    key={row.date}
                    className={`transition hover:bg-elevated/60 ${
                      isToday ? "bg-emerald-bg" : ""
                    }`}
                  >
                    <td className="whitespace-nowrap py-2.5 pr-4 font-mono tabular-nums text-ink-strong">
                      {row.date}
                      {isToday ? (
                        <span className="ml-2 rounded border border-emerald-border bg-emerald-bg px-1.5 py-0.5 text-[9px] uppercase text-emerald-ink">
                          Today
                        </span>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4 font-mono text-muted">
                      {row.weekdayShort}
                    </td>
                    <td className="py-2.5 pr-4 font-medium text-ink">{row.name}</td>
                    <td className="whitespace-nowrap py-2.5 pr-4">
                      <span
                        className={`inline-flex rounded border px-1.5 py-0.5 font-mono text-[10px] tracking-wider ${ruleBadgeClasses(row)}`}
                      >
                        {row.ruleLabel}
                      </span>
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4 font-mono text-[10px]">
                      {row.isOverridden ? (
                        <span className="inline-flex rounded border border-amber-border bg-amber-bg px-1.5 py-0.5 uppercase tracking-wider text-amber-ink">
                          Overridden ({row.effectiveIsHoliday ? "Holiday" : "Regular"})
                        </span>
                      ) : (
                        <span className="text-faint">
                          sunday_holiday / Ciclovia ON
                        </span>
                      )}
                    </td>
                    <td className="whitespace-nowrap py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => prefillFromStatutoryHoliday(row)}
                        className="rounded-md border border-line bg-subtle px-2.5 py-1 font-mono text-[11px] text-ink transition hover:border-line-strong hover:bg-elevated"
                      >
                        {row.isOverridden ? "Edit Override" : "+ Override"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
