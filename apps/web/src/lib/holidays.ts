import {
  getColombiaHolidays,
  resolveServiceDay,
  type ColombiaHolidayRule,
  type DayGroup,
  type HolidayOverride
} from "@transmitracker/core";
import { z } from "zod";

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const WEEKDAY_SHORT_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const WEEKDAY_FULL_LABELS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday"
] as const;

export const MAX_HOLIDAY_REASON_LENGTH = 160;

/**
 * Validates that an ISO date string ("YYYY-MM-DD") represents a real Gregorian calendar date.
 */
export function isValidIsoCalendarDate(value: string): boolean {
  const match = ISO_DATE_PATTERN.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() + 1 === month &&
    date.getUTCDate() === day
  );
}

/**
 * Returns deterministic UTC weekday metadata for an ISO date ("YYYY-MM-DD"),
 * independent of the runtime timezone.
 */
export function getIsoDateWeekdayInfo(isoDate: string): {
  dayOfWeek: number;
  shortLabel: string;
  fullLabel: string;
} {
  const match = ISO_DATE_PATTERN.exec(isoDate);
  if (!match || !isValidIsoCalendarDate(isoDate)) {
    throw new RangeError(`Invalid ISO calendar date: "${isoDate}".`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return {
    dayOfWeek,
    shortLabel: WEEKDAY_SHORT_LABELS[dayOfWeek] ?? "?",
    fullLabel: WEEKDAY_FULL_LABELS[dayOfWeek] ?? "Unknown"
  };
}

export const HolidayOverrideDateSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(
    z
      .string()
      .regex(ISO_DATE_PATTERN, "Date must follow YYYY-MM-DD format.")
      .refine(isValidIsoCalendarDate, "Date must be a valid calendar date.")
  );

/**
 * Zod contract for creating or updating a `public.holiday_overrides` row.
 * Aligns strictly with SQL columns (`holiday_date`, `is_holiday`, `reason`, `ciclovia_override`)
 * and `@transmitracker/core` `HolidayOverrideSchema`.
 */
export const HolidayOverridePayloadSchema = z.object({
  holidayDate: HolidayOverrideDateSchema,
  isHoliday: z.boolean(),
  cicloviaOverride: z.boolean().nullable().default(null),
  reason: z
    .string()
    .transform((value) => value.trim())
    .pipe(
      z
        .string()
        .min(1, "Reason is required.")
        .max(
          MAX_HOLIDAY_REASON_LENGTH,
          `Reason must be at most ${String(MAX_HOLIDAY_REASON_LENGTH)} characters.`
        )
    ),
  originalHolidayDate: z
    .preprocess(
      (value) => {
        if (value === undefined || value === null || value === "") {
          return null;
        }
        return value;
      },
      HolidayOverrideDateSchema.nullable()
    )
    .optional()
    .default(null)
});

export type HolidayOverridePayloadInput = z.input<typeof HolidayOverridePayloadSchema>;
export type HolidayOverridePayload = z.output<typeof HolidayOverridePayloadSchema>;

/**
 * Database row shape for `public.holiday_overrides`.
 */
export interface HolidayOverrideRecord {
  holiday_date: string;
  is_holiday: boolean;
  reason: string;
  ciclovia_override: boolean | null;
}

export function mapOverrideRecordsToCore(
  records: readonly HolidayOverrideRecord[]
): HolidayOverride[] {
  return records.map((row) => ({
    holidayDate: row.holiday_date,
    isHoliday: row.is_holiday,
    reason: row.reason,
    cicloviaOverride: row.ciclovia_override
  }));
}

export const COLOMBIA_HOLIDAY_RULE_LABELS: Readonly<Record<ColombiaHolidayRule, string>> = {
  fixed: "Fixed Date",
  easter_fixed: "Easter Fixed",
  emiliani: "Ley Emiliani",
  easter_emiliani: "Easter + Emiliani",
  law_2578: "Law 2578/2026"
};

export interface ColombiaCalendarPreviewRow {
  date: string;
  weekdayShort: string;
  weekdayFull: string;
  name: string;
  rule: ColombiaHolidayRule;
  ruleLabel: string;
  isLaw2578: boolean;
  isEmilianiTransfer: boolean;
  isOverridden: boolean;
  override: HolidayOverrideRecord | null;
  effectiveDayGroup: DayGroup;
  effectiveIsHoliday: boolean;
  effectiveCicloviaActive: boolean;
}

/**
 * Combines official Colombian holidays from `@transmitracker/core` (`getColombiaHolidays`)
 * with custom database `holiday_overrides` rows for display and 1-click override editing.
 */
export function buildColombiaCalendarPreview(
  year: number,
  overrides: readonly HolidayOverrideRecord[]
): ColombiaCalendarPreviewRow[] {
  const statutory = getColombiaHolidays(year);
  const coreOverrides = mapOverrideRecordsToCore(overrides);
  const overrideByDate = new Map(overrides.map((row) => [row.holiday_date, row]));

  return statutory.map((holiday) => {
    const weekday = getIsoDateWeekdayInfo(holiday.date);
    const override = overrideByDate.get(holiday.date) ?? null;
    const resolved = resolveServiceDay(holiday.date, coreOverrides);

    return {
      date: holiday.date,
      weekdayShort: weekday.shortLabel,
      weekdayFull: weekday.fullLabel,
      name: holiday.name,
      rule: holiday.rule,
      ruleLabel: COLOMBIA_HOLIDAY_RULE_LABELS[holiday.rule],
      isLaw2578: holiday.rule === "law_2578",
      isEmilianiTransfer:
        holiday.rule === "emiliani" ||
        holiday.rule === "easter_emiliani" ||
        holiday.rule === "law_2578",
      isOverridden: override !== null,
      override,
      effectiveDayGroup: resolved.dayGroup,
      effectiveIsHoliday: resolved.isHoliday,
      effectiveCicloviaActive: resolved.defaultCicloviaActive
    };
  });
}

export interface MonthlyCalendarCell {
  isoDate: string;
  dayOfMonth: number;
  inCurrentMonth: boolean;
  isToday: boolean;
  dayOfWeek: number;
  effectiveDayGroup: DayGroup;
  effectiveIsHoliday: boolean;
  effectiveCicloviaActive: boolean;
  statutoryHolidayName: string | null;
  statutoryHolidayRule: ColombiaHolidayRule | null;
  override: HolidayOverrideRecord | null;
}

function formatUtcIsoDate(date: Date): string {
  const y = String(date.getUTCFullYear()).padStart(4, "0");
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Builds a Monday-to-Sunday monthly calendar grid (35 or 42 cells) for `year`/`month` (1..12),
 * classifying each cell with Colombia statutory holidays, Ciclovia status, and personal overrides.
 */
export function buildMonthlyCalendarGrid(
  year: number,
  month: number,
  overrides: readonly HolidayOverrideRecord[],
  todayIsoDate: string
): MonthlyCalendarCell[] {
  const firstOfMonth = new Date(Date.UTC(year, month - 1, 1));
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const mondayBasedOffset = (firstOfMonth.getUTCDay() + 6) % 7;
  const totalCells = Math.ceil((mondayBasedOffset + daysInMonth) / 7) * 7;

  const gridStart = new Date(Date.UTC(year, month - 1, 1 - mondayBasedOffset));
  const gridEnd = new Date(Date.UTC(year, month - 1, 1 - mondayBasedOffset + totalCells - 1));

  const yearsNeeded = new Set<number>([
    gridStart.getUTCFullYear(),
    year,
    gridEnd.getUTCFullYear()
  ]);

  const statutoryByDate = new Map<string, { name: string; rule: ColombiaHolidayRule }>();
  for (const y of yearsNeeded) {
    for (const h of getColombiaHolidays(y)) {
      statutoryByDate.set(h.date, { name: h.name, rule: h.rule });
    }
  }

  const coreOverrides = mapOverrideRecordsToCore(overrides);
  const overrideByDate = new Map(overrides.map((row) => [row.holiday_date, row]));

  const cells: MonthlyCalendarCell[] = [];
  for (let i = 0; i < totalCells; i += 1) {
    const cellDate = new Date(Date.UTC(year, month - 1, 1 - mondayBasedOffset + i));
    const isoDate = formatUtcIsoDate(cellDate);
    const inCurrentMonth =
      cellDate.getUTCFullYear() === year && cellDate.getUTCMonth() + 1 === month;
    const statutory = statutoryByDate.get(isoDate) ?? null;
    const override = overrideByDate.get(isoDate) ?? null;
    const resolved = resolveServiceDay(isoDate, coreOverrides);

    cells.push({
      isoDate,
      dayOfMonth: cellDate.getUTCDate(),
      inCurrentMonth,
      isToday: isoDate === todayIsoDate,
      dayOfWeek: cellDate.getUTCDay(),
      effectiveDayGroup: resolved.dayGroup,
      effectiveIsHoliday: resolved.isHoliday,
      effectiveCicloviaActive: resolved.defaultCicloviaActive,
      statutoryHolidayName: statutory?.name ?? null,
      statutoryHolidayRule: statutory?.rule ?? null,
      override
    });
  }

  return cells;
}
