import { z } from "zod";

/**
 * Bogota Ciclovia operating window in local seconds of day: [07:00:00, 14:00:00).
 */
export const CICLOVIA_START_SEC = 7 * 3600;
export const CICLOVIA_END_SEC = 14 * 3600;

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatUtcDate(date: Date): string {
  return `${String(date.getUTCFullYear()).padStart(4, "0")}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function parseIsoDateUtc(isoDate: string): Date {
  const match = ISO_DATE_PATTERN.exec(isoDate);
  if (!match) {
    throw new Error(`Invalid ISO date format: "${isoDate}". Expected "YYYY-MM-DD".`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day
  ) {
    throw new RangeError(`Invalid calendar date: "${isoDate}".`);
  }

  return date;
}

function addDays(isoDate: string, days: number): string {
  const date = parseIsoDateUtc(isoDate);
  date.setUTCDate(date.getUTCDate() + days);
  return formatUtcDate(date);
}

function isValidIsoDate(value: string): boolean {
  try {
    parseIsoDateUtc(value);
    return true;
  } catch {
    return false;
  }
}

export const DayGroupSchema = z.enum(["weekday", "saturday", "sunday_holiday"]);
export type DayGroup = z.infer<typeof DayGroupSchema>;

export const HolidayOverrideSchema = z.object({
  holidayDate: z
    .string()
    .regex(ISO_DATE_PATTERN, "Expected YYYY-MM-DD date")
    .refine(isValidIsoDate, "Invalid calendar date"),
  isHoliday: z.boolean(),
  reason: z.string().min(1),
  cicloviaOverride: z.boolean().nullable()
});
export type HolidayOverride = z.infer<typeof HolidayOverrideSchema>;

export type ColombiaHolidayRule =
  | "fixed"
  | "easter_fixed"
  | "emiliani"
  | "easter_emiliani"
  | "law_2578";

export interface ColombiaHoliday {
  date: string;
  name: string;
  rule: ColombiaHolidayRule;
}

export interface ColombiaHolidayOptions {
  includeLaw2578?: boolean | undefined;
}

export type ServiceDaySource = "override" | "statutory" | "regular";

export interface ServiceDayInfo {
  serviceDate: string;
  dayOfWeek: number;
  dayGroup: DayGroup;
  isHoliday: boolean;
  holidayName: string | null;
  source: ServiceDaySource;
  defaultCicloviaActive: boolean;
}

/**
 * Computes Gregorian Easter Sunday for a given year using the
 * Meeus/Jones/Butcher algorithm. Returns an ISO date string ("YYYY-MM-DD").
 */
export function computeEasterSunday(year: number): string {
  if (!Number.isInteger(year) || year < 1583 || year > 9999) {
    throw new RangeError(`Year must be an integer between 1583 and 9999, received: ${String(year)}`);
  }

  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;

  return `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;
}

/**
 * Shifts a date to the next Monday per Colombian Law 51 of 1983 (Ley Emiliani).
 * If the date is already a Monday, returns the same date; otherwise advances to
 * the upcoming Monday (including Sunday -> Monday).
 */
export function nextMonday(isoDate: string): string {
  const date = parseIsoDateUtc(isoDate);
  const dayOfWeek = date.getUTCDay();
  if (dayOfWeek === 1) {
    return isoDate;
  }

  const daysUntilMonday = (8 - dayOfWeek) % 7;
  date.setUTCDate(date.getUTCDate() + daysUntilMonday);
  return formatUtcDate(date);
}

/**
 * Returns all official Colombian public holidays for a given year, sorted
 * chronologically. Includes Law 2578 of 2026 by default for year >= 2026.
 */
export function getColombiaHolidays(
  year: number,
  options?: ColombiaHolidayOptions
): ColombiaHoliday[] {
  const easter = computeEasterSunday(year);
  const y = String(year).padStart(4, "0");
  const includeLaw2578 = options?.includeLaw2578 ?? year >= 2026;

  const holidays: ColombiaHoliday[] = [
    // 6 fixed immovable holidays
    { date: `${y}-01-01`, name: "New Year's Day", rule: "fixed" },
    { date: `${y}-05-01`, name: "Labour Day", rule: "fixed" },
    { date: `${y}-07-20`, name: "Independence Day", rule: "fixed" },
    { date: `${y}-08-07`, name: "Battle of Boyaca", rule: "fixed" },
    { date: `${y}-12-08`, name: "Immaculate Conception", rule: "fixed" },
    { date: `${y}-12-25`, name: "Christmas Day", rule: "fixed" },

    // 2 fixed Easter-relative holidays
    { date: addDays(easter, -3), name: "Maundy Thursday", rule: "easter_fixed" },
    { date: addDays(easter, -2), name: "Good Friday", rule: "easter_fixed" },

    // 7 fixed + Emiliani Monday-shifted holidays
    { date: nextMonday(`${y}-01-06`), name: "Epiphany", rule: "emiliani" },
    { date: nextMonday(`${y}-03-19`), name: "Saint Joseph's Day", rule: "emiliani" },
    { date: nextMonday(`${y}-06-29`), name: "Saint Peter and Saint Paul", rule: "emiliani" },
    { date: nextMonday(`${y}-08-15`), name: "Assumption of Mary", rule: "emiliani" },
    { date: nextMonday(`${y}-10-12`), name: "Race Day", rule: "emiliani" },
    { date: nextMonday(`${y}-11-01`), name: "All Saints' Day", rule: "emiliani" },
    { date: nextMonday(`${y}-11-11`), name: "Independence of Cartagena", rule: "emiliani" },

    // 3 Easter + Emiliani Monday-shifted holidays
    { date: addDays(easter, 43), name: "Ascension of Jesus", rule: "easter_emiliani" },
    { date: addDays(easter, 64), name: "Corpus Christi", rule: "easter_emiliani" },
    { date: addDays(easter, 71), name: "Sacred Heart", rule: "easter_emiliani" }
  ];

  if (includeLaw2578) {
    holidays.push({
      date: nextMonday(`${y}-07-09`),
      name: "National Day of Religious Freedom",
      rule: "law_2578"
    });
  }

  holidays.sort((a, b) => a.date.localeCompare(b.date));
  return holidays;
}

/**
 * Resolves the TransMilenio/SITP service day classification and Ciclovia
 * default state for a given ISO date ("YYYY-MM-DD"), applying optional overrides.
 */
export function resolveServiceDay(
  isoDate: string,
  overrides?: readonly HolidayOverride[]
): ServiceDayInfo {
  const date = parseIsoDateUtc(isoDate);
  const year = date.getUTCFullYear();
  const dayOfWeek = date.getUTCDay();

  const override = overrides?.find((entry) => entry.holidayDate === isoDate);

  let isHoliday: boolean;
  let holidayName: string | null;
  let source: ServiceDaySource;
  let defaultCicloviaActive: boolean;

  if (override) {
    source = "override";
    isHoliday = override.isHoliday;
    holidayName = override.isHoliday ? override.reason : null;
    defaultCicloviaActive =
      override.cicloviaOverride !== null
        ? override.cicloviaOverride
        : dayOfWeek === 0 || isHoliday;
  } else {
    const statutory = getColombiaHolidays(year).find((h) => h.date === isoDate);
    if (statutory) {
      source = "statutory";
      isHoliday = true;
      holidayName = statutory.name;
      defaultCicloviaActive = true;
    } else {
      source = "regular";
      isHoliday = false;
      holidayName = null;
      defaultCicloviaActive = dayOfWeek === 0;
    }
  }

  let dayGroup: DayGroup;
  if (isHoliday || dayOfWeek === 0) {
    dayGroup = "sunday_holiday";
  } else if (dayOfWeek === 6) {
    dayGroup = "saturday";
  } else {
    dayGroup = "weekday";
  }

  return {
    serviceDate: isoDate,
    dayOfWeek,
    dayGroup,
    isHoliday,
    holidayName,
    source,
    defaultCicloviaActive
  };
}

/**
 * Returns true when Ciclovia is active on the service day and localSecondsOfDay
 * falls within [07:00:00 (25200), 14:00:00 (50400)).
 */
export function isCicloviaWindowActive(
  serviceDay: ServiceDayInfo,
  localSecondsOfDay: number
): boolean {
  if (!serviceDay.defaultCicloviaActive) {
    return false;
  }

  return localSecondsOfDay >= CICLOVIA_START_SEC && localSecondsOfDay < CICLOVIA_END_SEC;
}
