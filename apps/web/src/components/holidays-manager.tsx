"use client";

import { useRouter } from "next/navigation";
import { useMemo, useRef, useState, useTransition, type FormEvent } from "react";
import {
  deleteHolidayOverrideAction,
  upsertHolidayOverrideAction
} from "@/app/actions/holidays";
import {
  buildColombiaCalendarPreview,
  buildMonthlyCalendarGrid,
  COLOMBIA_HOLIDAY_RULE_LABELS,
  getIsoDateWeekdayInfo,
  MAX_HOLIDAY_REASON_LENGTH,
  type ColombiaCalendarPreviewRow,
  type HolidayOverrideRecord,
  type MonthlyCalendarCell
} from "@/lib/holidays";
import type { TranslationKey } from "@/lib/i18n";
import { useLocale } from "@/lib/i18n/locale-context";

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
  const { t } = useLocale();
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

  // View switcher & calendar navigation
  const [viewMode, setViewMode] = useState<"calendar" | "list">("calendar");
  const initialMonth = useMemo(() => {
    const parts = todayIsoDate.split("-");
    const parsedMonth = Number(parts[1]);
    return Number.isInteger(parsedMonth) && parsedMonth >= 1 && parsedMonth <= 12
      ? parsedMonth
      : 1;
  }, [todayIsoDate]);
  const [calendarYear, setCalendarYear] = useState<number>(defaultYear);
  const [calendarMonth, setCalendarMonth] = useState<number>(initialMonth);
  const [selectedIsoDate, setSelectedIsoDate] = useState<string>(todayIsoDate);

  // Statutory preview year tabs (List view)
  const selectableYears = useMemo(
    () => [defaultYear, defaultYear + 1],
    [defaultYear]
  );
  const [selectedYear, setSelectedYear] = useState<number>(defaultYear);

  const calendarRows = useMemo(
    () => buildColombiaCalendarPreview(selectedYear, overrides),
    [selectedYear, overrides]
  );

  const monthCells = useMemo(
    () => buildMonthlyCalendarGrid(calendarYear, calendarMonth, overrides, todayIsoDate),
    [calendarYear, calendarMonth, overrides, todayIsoDate]
  );

  const selectedCell: MonthlyCalendarCell | null = useMemo(() => {
    const direct = monthCells.find((cell) => cell.isoDate === selectedIsoDate);
    if (direct) {
      return direct;
    }
    return monthCells.find((cell) => cell.inCurrentMonth) ?? monthCells[0] ?? null;
  }, [monthCells, selectedIsoDate]);

  function goToPrevMonth() {
    if (calendarMonth === 1) {
      setCalendarYear((y) => y - 1);
      setCalendarMonth(12);
    } else {
      setCalendarMonth((m) => m - 1);
    }
  }

  function goToNextMonth() {
    if (calendarMonth === 12) {
      setCalendarYear((y) => y + 1);
      setCalendarMonth(1);
    } else {
      setCalendarMonth((m) => m + 1);
    }
  }

  function goToToday() {
    setCalendarYear(defaultYear);
    setCalendarMonth(initialMonth);
    setSelectedIsoDate(todayIsoDate);
  }

  function prefillFromCalendarCell(cell: MonthlyCalendarCell) {
    if (cell.override) {
      startEditOverride(cell.override);
      return;
    }
    setEditingDate(null);
    setHolidayDate(cell.isoDate);
    if (cell.statutoryHolidayName) {
      setIsHoliday(false);
      setCicloviaMode("off");
      const ruleLabel = cell.statutoryHolidayRule
        ? COLOMBIA_HOLIDAY_RULE_LABELS[cell.statutoryHolidayRule]
        : "Colombia";
      setReason(t("holidays.prefillReason", { name: cell.statutoryHolidayName, rule: ruleLabel }));
    } else {
      setIsHoliday(true);
      setCicloviaMode("auto");
      setReason("");
    }
    setFormError(null);
    setFieldErrors({});
    setStatusMessage(null);
    setConfirmDeleteDate(null);
    formSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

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
    setReason(t("holidays.prefillReason", { name: row.name, rule: row.ruleLabel }));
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
          ? t("holidays.updatedMsg", { date: saved.holiday_date })
          : t("holidays.savedMsg", { date: saved.holiday_date })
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
      setStatusMessage(t("holidays.deletedMsg", { date: targetDate }));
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
                {editingDate
                  ? t("holidays.editOverrideTitle", { date: editingDate })
                  : t("holidays.newOverrideTitle")}
              </h2>
              <p className="mt-0.5 text-xs text-muted">{t("holidays.formSubtitle")}</p>
            </div>
            {editingDate ? (
              <button
                type="button"
                onClick={resetForm}
                className="rounded-md border border-line bg-subtle px-2 py-1 font-mono text-[10px] text-muted transition hover:text-ink-strong"
              >
                {t("holidays.cancelEdit")}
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
                {t("holidays.overrideDate")}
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
                {t("holidays.classification")}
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
                  <span className="block">{t("holidays.holidayBtn")}</span>
                  <span className="mt-0.5 block text-[10px] font-normal text-muted">
                    {t("holidays.holidayBtnSub")}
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
                  <span className="block">{t("holidays.regularBtn")}</span>
                  <span className="mt-0.5 block text-[10px] font-normal text-muted">
                    {t("holidays.regularBtnSub")}
                  </span>
                </button>
              </div>
            </div>

            {/* Ciclovia Override 3-Way Toggle */}
            <div>
              <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
                {t("holidays.cicloviaOverride")}
              </p>
              <div className="mt-1.5 grid grid-cols-3 gap-1.5">
                {(
                  [
                    { value: "auto", labelKey: "holidays.cicloviaAuto" },
                    { value: "on", labelKey: "holidays.cicloviaOn" },
                    { value: "off", labelKey: "holidays.cicloviaOff" }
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
                      {t(opt.labelKey)}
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
                  {t("holidays.reason")}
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
                placeholder={t("holidays.reasonPlaceholder")}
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
                ? t("common.saving")
                : editingDate
                  ? t("holidays.updateOverride")
                  : t("holidays.saveOverride")}
            </button>
          </form>
        </section>

        {/* Saved Overrides List Card */}
        <section className="rounded-xl border border-line bg-surface p-5 lg:col-span-7">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
                {t("holidays.savedListTitle")}
              </h2>
              <p className="mt-0.5 text-xs text-muted">{t("holidays.savedListSubtitle")}</p>
            </div>
            <span className="font-mono text-xs tabular-nums text-muted">
              {t("holidays.savedCount", { count: overrides.length })}
            </span>
          </div>

          {overrides.length === 0 ? (
            <div className="mt-4 rounded-lg border border-line bg-subtle p-4 text-xs leading-relaxed text-muted">
              {t("holidays.savedEmpty")}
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
                          <span className="text-xs text-faint">
                            {t(`day.short.${weekday.dayOfWeek}` as TranslationKey)}
                          </span>

                          <span
                            className={`rounded border px-1.5 py-0.5 text-[10px] tracking-wider ${
                              item.is_holiday
                                ? "border-amber-border bg-amber-bg text-amber-ink"
                                : "border-emerald-border bg-emerald-bg text-emerald-ink"
                            }`}
                          >
                            {item.is_holiday ? t("holidays.holidayBtn") : t("holidays.regularBtn")}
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
                              ? t("holidays.cicloviaOn").toUpperCase()
                              : item.ciclovia_override === false
                                ? t("holidays.cicloviaOff").toUpperCase()
                                : t("holidays.cicloviaAutoBadge")}
                          </span>

                          {isPast ? (
                            <span className="text-[10px] uppercase text-faint">
                              {t("holidays.past")}
                            </span>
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
                          {t("common.edit")}
                        </button>

                        {isConfirming ? (
                          <div className="inline-flex items-center gap-1.5 rounded-md border border-crimson-border bg-crimson-bg px-2 py-1">
                            <span className="font-mono text-[10px] text-crimson-ink">
                              {t("holidays.deletePrompt")}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleConfirmDelete(item.holiday_date)}
                              disabled={isPending}
                              className="rounded border border-crimson-border bg-crimson px-2 py-0.5 font-mono text-[10px] font-medium text-white hover:bg-crimson disabled:opacity-50"
                            >
                              {isPending ? "..." : t("common.confirm")}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteDate(null)}
                              disabled={isPending}
                              className="rounded border border-line bg-subtle px-2 py-0.5 font-mono text-[10px] text-muted hover:text-ink-strong"
                            >
                              {t("common.cancel")}
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteDate(item.holiday_date)}
                            disabled={isPending}
                            className="rounded-md border border-line bg-surface px-2.5 py-1 font-mono text-[11px] text-crimson-ink transition hover:border-crimson-border hover:bg-crimson-bg disabled:opacity-50"
                          >
                            {t("common.delete")}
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

      {/* Section B: Colombian Official Holiday Calendar & Monthly Grid */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-ink-strong">
              {viewMode === "calendar"
                ? t("holidays.calendarTitle")
                : t("holidays.officialCalendarTitle", { year: selectedYear })}
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              {viewMode === "calendar"
                ? t("holidays.calendarSubtitle")
                : t("holidays.officialCalendarSubtitle", { year: selectedYear })}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Segmented Calendar / List Switcher */}
            <div
              role="tablist"
              aria-label={t("holidays.viewSwitcherLabel")}
              className="inline-flex rounded-lg border border-line bg-subtle p-0.5 font-mono text-xs"
            >
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "calendar"}
                onClick={() => setViewMode("calendar")}
                className={`rounded-md px-3 py-1 transition ${
                  viewMode === "calendar"
                    ? "bg-cta-bg font-semibold text-cta-ink"
                    : "text-muted hover:text-ink-strong"
                }`}
              >
                {t("holidays.viewCalendar")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "list"}
                onClick={() => setViewMode("list")}
                className={`rounded-md px-3 py-1 transition ${
                  viewMode === "list"
                    ? "bg-cta-bg font-semibold text-cta-ink"
                    : "text-muted hover:text-ink-strong"
                }`}
              >
                {t("holidays.viewList")}
              </button>
            </div>

            {viewMode === "list" ? (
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
            ) : null}
          </div>
        </div>

        {viewMode === "calendar" ? (
          <div className="mt-4 grid gap-5 lg:grid-cols-12">
            {/* Monthly Calendar Grid */}
            <div className="space-y-3 lg:col-span-8">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line-subtle bg-subtle px-3 py-2">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={goToPrevMonth}
                    className="rounded-md border border-line bg-surface px-2.5 py-1 font-mono text-xs text-ink transition hover:border-line-strong hover:bg-elevated"
                  >
                    &lt; {t("holidays.prevMonth")}
                  </button>
                  <button
                    type="button"
                    onClick={goToNextMonth}
                    className="rounded-md border border-line bg-surface px-2.5 py-1 font-mono text-xs text-ink transition hover:border-line-strong hover:bg-elevated"
                  >
                    {t("holidays.nextMonth")} &gt;
                  </button>
                </div>

                <p className="font-mono text-sm font-semibold tabular-nums text-ink-strong">
                  {t(`month.${calendarMonth}` as TranslationKey)} {calendarYear}
                </p>

                <button
                  type="button"
                  onClick={goToToday}
                  className="rounded-md border border-emerald-border bg-emerald-bg px-2.5 py-1 font-mono text-xs font-medium text-emerald-ink transition hover:bg-emerald-bg/80"
                >
                  {t("holidays.todayBadge")}
                </button>
              </div>

              {/* Monday-to-Sunday Column Headers */}
              <div className="grid grid-cols-7 gap-1 text-center font-mono text-[10px] uppercase tracking-wider text-faint">
                {[1, 2, 3, 4, 5, 6, 0].map((dow) => (
                  <div key={dow} className="py-1">
                    {t(`day.short.${dow}` as TranslationKey)}
                  </div>
                ))}
              </div>

              {/* Calendar Day Cells */}
              <div className="grid grid-cols-7 gap-1">
                {monthCells.map((cell) => {
                  const isSelected = selectedCell?.isoDate === cell.isoDate;
                  const hasOfficialHoliday = cell.statutoryHolidayName !== null;
                  const hasOverride = cell.override !== null;

                  return (
                    <button
                      key={cell.isoDate}
                      type="button"
                      onClick={() => setSelectedIsoDate(cell.isoDate)}
                      aria-pressed={isSelected}
                      title={cell.statutoryHolidayName ?? cell.isoDate}
                      className={`group relative flex min-h-[3.5rem] flex-col justify-between rounded-lg border p-1.5 text-left transition ${
                        isSelected
                          ? "border-emerald-signal bg-emerald-bg/35 ring-1 ring-emerald-signal"
                          : cell.isToday
                            ? "border-emerald-border bg-subtle"
                            : cell.inCurrentMonth
                              ? "border-line-subtle bg-subtle hover:border-line-strong hover:bg-elevated"
                              : "border-transparent bg-subtle/40 opacity-45 hover:opacity-75"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span
                          className={`font-mono text-xs tabular-nums ${
                            cell.isToday
                              ? "font-bold text-emerald-ink"
                              : cell.effectiveIsHoliday
                                ? "font-semibold text-crimson-ink"
                                : "font-medium text-ink"
                          }`}
                        >
                          {cell.dayOfMonth}
                        </span>
                        {hasOverride ? (
                          <span
                            aria-label={t("holidays.legendOverride")}
                            className="h-1.5 w-1.5 rounded-full bg-emerald-signal"
                          />
                        ) : null}
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        {hasOfficialHoliday ? (
                          <span
                            aria-label={t("holidays.legendHoliday")}
                            className="h-1.5 w-1.5 rounded-full bg-crimson"
                          />
                        ) : null}
                        {cell.effectiveCicloviaActive ? (
                          <span
                            aria-label={t("holidays.legendCiclovia")}
                            className="h-1.5 w-1.5 rounded-full bg-amber-signal"
                          />
                        ) : null}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Compact Legend */}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-1 font-mono text-[11px] text-muted">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-crimson" />
                  {t("holidays.legendHoliday")}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-amber-signal" />
                  {t("holidays.legendCiclovia")}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-emerald-signal" />
                  {t("holidays.legendOverride")}
                </span>
              </div>
            </div>

            {/* Selected Date Detail Panel */}
            <aside className="flex flex-col justify-between rounded-xl border border-line-subtle bg-subtle p-4 lg:col-span-4">
              {selectedCell ? (
                <div className="space-y-3">
                  <div className="border-b border-line-subtle pb-3">
                    <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
                      {t(`day.full.${selectedCell.dayOfWeek}` as TranslationKey)}
                    </p>
                    <div className="mt-0.5 flex items-center gap-2">
                      <p className="font-mono text-lg font-semibold tabular-nums text-ink-strong">
                        {selectedCell.isoDate}
                      </p>
                      {selectedCell.isToday ? (
                        <span className="rounded border border-emerald-border bg-emerald-bg px-1.5 py-0.5 font-mono text-[9px] uppercase text-emerald-ink">
                          {t("holidays.todayBadge")}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="space-y-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted">{t("holidays.detailServiceDay")}</span>
                      <span className="font-mono font-semibold text-ink-strong">
                        {t(`dayGroup.${selectedCell.effectiveDayGroup}` as TranslationKey)}
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted">{t("holidays.detailCiclovia")}</span>
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                          selectedCell.effectiveCicloviaActive
                            ? "border-amber-border bg-amber-bg text-amber-ink"
                            : "border-line bg-surface text-muted"
                        }`}
                      >
                        {selectedCell.effectiveCicloviaActive
                          ? t("holidays.cicloviaOn")
                          : t("holidays.cicloviaOff")}
                      </span>
                    </div>
                  </div>

                  {selectedCell.statutoryHolidayName ? (
                    <div className="rounded-lg border border-crimson-border/60 bg-crimson-bg/40 p-2.5 text-xs">
                      <p className="font-semibold text-crimson-ink">
                        {selectedCell.statutoryHolidayName}
                      </p>
                      {selectedCell.statutoryHolidayRule ? (
                        <p className="mt-0.5 font-mono text-[10px] text-muted">
                          {COLOMBIA_HOLIDAY_RULE_LABELS[selectedCell.statutoryHolidayRule]}
                        </p>
                      ) : null}
                    </div>
                  ) : null}

                  {selectedCell.override ? (
                    <div className="rounded-lg border border-emerald-border/60 bg-emerald-bg/40 p-2.5 text-xs">
                      <p className="font-mono text-[10px] uppercase tracking-wider text-emerald-ink">
                        {t("holidays.legendOverride")}
                      </p>
                      <p className="mt-0.5 text-ink">{selectedCell.override.reason}</p>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {selectedCell ? (
                <button
                  type="button"
                  onClick={() => prefillFromCalendarCell(selectedCell)}
                  className="mt-4 w-full rounded-lg border border-line-strong bg-cta-bg px-3 py-2 font-mono text-xs font-semibold text-cta-ink transition hover:bg-cta-hover"
                >
                  {selectedCell.override
                    ? t("holidays.editOverrideBtn")
                    : t("holidays.addOverrideForDate")}
                </button>
              ) : null}
            </aside>
          </div>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-line font-mono text-[10px] uppercase tracking-wider text-faint">
                  <th className="py-2.5 pr-4">{t("holidays.colDate")}</th>
                  <th className="py-2.5 pr-4">{t("holidays.colDay")}</th>
                  <th className="py-2.5 pr-4">{t("holidays.colHoliday")}</th>
                  <th className="py-2.5 pr-4">{t("holidays.colRule")}</th>
                  <th className="py-2.5 pr-4">{t("holidays.colStatus")}</th>
                  <th className="py-2.5 text-right">{t("holidays.colAction")}</th>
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
                            {t("holidays.todayBadge")}
                          </span>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap py-2.5 pr-4 font-mono text-muted">
                        {t(`day.short.${getIsoDateWeekdayInfo(row.date).dayOfWeek}` as TranslationKey)}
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
                            {t("holidays.overriddenBadge", {
                              type: row.effectiveIsHoliday
                                ? t("holidays.holidayBtn")
                                : t("holidays.regularBtn")
                            })}
                          </span>
                        ) : (
                          <span className="text-faint">{t("holidays.defaultStatus")}</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap py-2.5 text-right">
                        <button
                          type="button"
                          onClick={() => prefillFromStatutoryHoliday(row)}
                          className="rounded-md border border-line bg-subtle px-2.5 py-1 font-mono text-[11px] text-ink transition hover:border-line-strong hover:bg-elevated"
                        >
                          {row.isOverridden
                            ? t("holidays.editOverrideBtn")
                            : t("holidays.addOverrideBtn")}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
