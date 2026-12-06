/**
 * Fixed UTC offset for America/Bogota in milliseconds (UTC-5, no DST).
 */
export const BOGOTA_UTC_OFFSET_MS = -5 * 60 * 60 * 1000;

/**
 * Number of seconds in a standard 24-hour day.
 */
export const SECONDS_PER_DAY = 86_400;

const GTFS_TIME_PATTERN = /^(\d+):(\d{2}):(\d{2})$/;

export interface BogotaDateParts {
  year: number;
  month: number;
  day: number;
  isoDate: string;
  dayOfWeek: number;
  secondsOfDay: number;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function assertNonNegativeInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer, received: ${String(value)}`);
  }
}

/**
 * Parses a GTFS time string ("HH:MM:SS" or "H:MM:SS") into total seconds since
 * service-day midnight. Supports extended hours >= 24 (e.g. "25:30:00" -> 91800).
 */
export function parseGtfsTimeToSeconds(raw: string): number {
  const trimmed = raw.trim();
  const match = GTFS_TIME_PATTERN.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid GTFS time format: "${raw}". Expected "HH:MM:SS".`);
  }

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);

  if (
    !Number.isSafeInteger(hours) ||
    !Number.isSafeInteger(minutes) ||
    !Number.isSafeInteger(seconds) ||
    minutes >= 60 ||
    seconds >= 60
  ) {
    throw new RangeError(`Invalid GTFS time components in "${raw}".`);
  }

  const totalSeconds = hours * 3600 + minutes * 60 + seconds;
  if (!Number.isSafeInteger(totalSeconds)) {
    throw new RangeError(`GTFS time value overflows safe integer range: "${raw}".`);
  }

  return totalSeconds;
}

/**
 * Formats non-negative integer seconds as "HH:MM:SS", preserving hours >= 24.
 */
export function formatSecondsToClock(seconds: number): string {
  assertNonNegativeInteger(seconds, "seconds");

  const hours = Math.floor(seconds / 3600);
  const remaining = seconds % 3600;
  const minutes = Math.floor(remaining / 60);
  const secs = remaining % 60;

  return `${pad2(hours)}:${pad2(minutes)}:${pad2(secs)}`;
}

/**
 * Formats non-negative integer seconds as a 24-hour local wall clock ("HH:MM"),
 * wrapping extended GTFS times modulo 86400 seconds.
 */
export function formatLocalClock(seconds: number): string {
  assertNonNegativeInteger(seconds, "seconds");

  const wrapped = seconds % SECONDS_PER_DAY;
  const hours = Math.floor(wrapped / 3600);
  const minutes = Math.floor((wrapped % 3600) / 60);

  return `${pad2(hours)}:${pad2(minutes)}`;
}

/**
 * Maps non-negative seconds into an hour bucket 0..23 using Math.floor(seconds / 3600) % 24.
 */
export function secondsToHourBucket(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError(`seconds must be a non-negative finite number, received: ${String(seconds)}`);
  }

  return Math.floor(seconds / 3600) % 24;
}

/**
 * Extracts calendar and clock parts for an instant in America/Bogota (fixed UTC-5),
 * independent of the host machine timezone.
 */
export function toBogotaDateParts(date: Date): BogotaDateParts {
  const timestamp = date.getTime();
  if (Number.isNaN(timestamp)) {
    throw new RangeError("Invalid Date instance provided to toBogotaDateParts.");
  }

  const shifted = new Date(timestamp + BOGOTA_UTC_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const dayOfWeek = shifted.getUTCDay();
  const secondsOfDay =
    shifted.getUTCHours() * 3600 + shifted.getUTCMinutes() * 60 + shifted.getUTCSeconds();

  const isoDate = `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;

  return {
    year,
    month,
    day,
    isoDate,
    dayOfWeek,
    secondsOfDay
  };
}
