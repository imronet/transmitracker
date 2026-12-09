import { z } from "zod";

export const TRANSIT_SYSTEMS = [
  "troncal",
  "zonal_urbano",
  "zonal_complementario",
  "zonal_especial",
  "alimentador",
  "dual",
  "transmicable"
] as const;

export type TransitSystem = (typeof TRANSIT_SYSTEMS)[number];

export const TransitSystemSchema = z.enum(TRANSIT_SYSTEMS);

export const TRANSIT_SYSTEM_LABELS: Readonly<Record<TransitSystem, string>> = {
  troncal: "TRONCAL",
  zonal_urbano: "ZONAL URB",
  zonal_complementario: "ZONAL COMP",
  zonal_especial: "ZONAL ESP",
  alimentador: "ALIM",
  dual: "DUAL",
  transmicable: "CABLE"
};

export const LEG_TYPES = ["walk", "transit", "transfer"] as const;
export type LegType = (typeof LEG_TYPES)[number];
export const LegTypeSchema = z.enum(LEG_TYPES);

export const COMMUTE_SCHEDULE_MODES = ["backward", "forward"] as const;
export type CommuteScheduleMode = (typeof COMMUTE_SCHEDULE_MODES)[number];
export const DEFAULT_COMMUTE_SCHEDULE_MODE: CommuteScheduleMode = "backward";
export const CommuteScheduleModeSchema = z.enum(COMMUTE_SCHEDULE_MODES);

/**
 * Resolves the primary anchor clock (seconds since midnight) for a commute:
 * `target_departure_sec` when `schedule_mode === "forward"`, otherwise `target_arrival_sec`.
 */
export function resolveCommuteAnchorSec(commute: {
  schedule_mode?: CommuteScheduleMode | string | null | undefined;
  target_arrival_sec: number;
  target_departure_sec?: number | null | undefined;
}): number {
  if (
    commute.schedule_mode === "forward" &&
    typeof commute.target_departure_sec === "number" &&
    Number.isInteger(commute.target_departure_sec) &&
    commute.target_departure_sec >= 0 &&
    commute.target_departure_sec <= 86399
  ) {
    return commute.target_departure_sec;
  }
  return commute.target_arrival_sec;
}

export const RELIABILITY_PRESETS = ["strict", "recommended", "safe"] as const;
export type ReliabilityPreset = (typeof RELIABILITY_PRESETS)[number];
export const DEFAULT_RELIABILITY_PRESET: ReliabilityPreset = "recommended";

export const RELIABILITY_PRESET_VALUES: Readonly<Record<ReliabilityPreset, number>> = {
  strict: 1.0,
  recommended: 1.4,
  safe: 2.0
};

export function presetToZSkew(preset: ReliabilityPreset): number {
  return RELIABILITY_PRESET_VALUES[preset];
}

/**
 * Snaps any numeric `z_skew` (including legacy saved values) to the nearest
 * 3-tier reliability preset:
 * - <= 1.2 -> strict (1.00)
 * - <= 1.7 -> recommended (1.40)
 * - > 1.7  -> safe (2.00)
 */
export function zSkewToPreset(value: number): ReliabilityPreset {
  if (!Number.isFinite(value)) {
    return DEFAULT_RELIABILITY_PRESET;
  }
  if (value <= 1.2) {
    return "strict";
  }
  if (value <= 1.7) {
    return "recommended";
  }
  return "safe";
}

export interface DayOfWeekSpec {
  readonly dayOfWeek: number;
  readonly bit: number;
  readonly letter: string;
  readonly shortLabel: string;
  readonly label: string;
}

/**
 * Matches worker `isCommuteActiveOnDay` bitmask convention:
 * `1 << dayOfWeek` where `0 = Sunday .. 6 = Saturday`.
 */
export const DAY_OF_WEEK_SPECS: readonly DayOfWeekSpec[] = [
  { dayOfWeek: 0, bit: 1, letter: "S", shortLabel: "Sun", label: "Sunday" },
  { dayOfWeek: 1, bit: 2, letter: "M", shortLabel: "Mon", label: "Monday" },
  { dayOfWeek: 2, bit: 4, letter: "T", shortLabel: "Tue", label: "Tuesday" },
  { dayOfWeek: 3, bit: 8, letter: "W", shortLabel: "Wed", label: "Wednesday" },
  { dayOfWeek: 4, bit: 16, letter: "T", shortLabel: "Thu", label: "Thursday" },
  { dayOfWeek: 5, bit: 32, letter: "F", shortLabel: "Fri", label: "Friday" },
  { dayOfWeek: 6, bit: 64, letter: "S", shortLabel: "Sat", label: "Saturday" }
];

export const DAY_MASK_PRESETS = [
  { label: "Mon-Fri", mask: 62 },
  { label: "Mon-Sat", mask: 126 },
  { label: "Daily", mask: 127 }
] as const;

export function daysToMask(days: readonly number[]): number {
  let mask = 0;
  for (const day of days) {
    if (!Number.isInteger(day) || day < 0 || day > 6) {
      throw new RangeError(`Day of week must be an integer 0..6, received: ${String(day)}`);
    }
    mask |= 1 << day;
  }
  return mask;
}

export function maskToDays(mask: number): number[] {
  if (!Number.isInteger(mask) || mask < 0 || mask > 127) {
    throw new RangeError(`Active days mask must be an integer 0..127, received: ${String(mask)}`);
  }
  const days: number[] = [];
  for (let day = 0; day <= 6; day += 1) {
    if ((mask & (1 << day)) !== 0) {
      days.push(day);
    }
  }
  return days;
}

export function formatActiveDaysSummary(mask: number): string {
  if (mask === 62) {
    return "Mon-Fri";
  }
  if (mask === 126) {
    return "Mon-Sat";
  }
  if (mask === 127) {
    return "Daily";
  }
  if (mask === 65) {
    return "Weekends";
  }
  const days = maskToDays(mask);
  if (days.length === 0) {
    return "No days";
  }
  return days.map((day) => DAY_OF_WEEK_SPECS[day]?.shortLabel ?? String(day)).join(", ");
}

const CLOCK_PATTERN = /^(\d{2}):(\d{2})(?::(\d{2}))?$/;

/**
 * Converts a local clock string ("HH:MM" or "HH:MM:SS") to integer seconds of day (0..86399).
 */
export function clockToSeconds(clock: string): number {
  const trimmed = clock.trim();
  const match = CLOCK_PATTERN.exec(trimmed);
  if (!match) {
    throw new RangeError(`Invalid clock string "${clock}". Expected HH:MM or HH:MM:SS.`);
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] !== undefined ? Number(match[3]) : 0;

  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59 || seconds < 0 || seconds > 59) {
    throw new RangeError(`Clock time out of bounds (00:00..23:59:59): "${clock}".`);
  }

  return hours * 3600 + minutes * 60 + seconds;
}

/**
 * Formats integer seconds of day (0..86399) as zero-padded "HH:MM".
 */
export function secondsToClock(seconds: number): string {
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 86399) {
    throw new RangeError(
      `targetArrivalSec must be an integer between 0 and 86399, received: ${String(seconds)}`
    );
  }
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

const OptionalNullableUuidSchema = z.preprocess(
  (value) => {
    if (value === undefined || value === null) {
      return null;
    }
    if (typeof value === "string" && value.trim() === "") {
      return null;
    }
    return value;
  },
  z.string().uuid("Invalid UUID format.").nullable()
);

const OptionalNullableTrimmedStringSchema = z.preprocess(
  (value) => {
    if (value === undefined || value === null) {
      return null;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return value;
  },
  z.string().nullable()
);

function optionalBoundedNumber(min: number, max: number, label: string) {
  return z.preprocess(
    (value) => {
      if (value === undefined || value === null || value === "") {
        return null;
      }
      if (typeof value === "string") {
        const parsed = Number(value);
        return Number.isNaN(parsed) ? value : parsed;
      }
      return value;
    },
    z
      .number()
      .finite(`${label} must be a finite number.`)
      .min(min, `${label} must be at least ${String(min)}.`)
      .max(max, `${label} must be at most ${String(max)}.`)
      .nullable()
  );
}

const RawCommuteLegSchema = z.object({
  id: OptionalNullableUuidSchema.optional().default(null),
  legType: LegTypeSchema,
  defaultMinutes: z
    .number()
    .finite("Default minutes must be a finite number.")
    .min(0.5, "Default minutes must be at least 0.5.")
    .max(180, "Default minutes must be at most 180."),
  routeId: OptionalNullableTrimmedStringSchema.optional().default(null),
  originStopId: OptionalNullableTrimmedStringSchema.optional().default(null),
  destStopId: OptionalNullableTrimmedStringSchema.optional().default(null),
  cvHPrior: optionalBoundedNumber(0.05, 1.5, "cv_h_prior").optional().default(null),
  initialBiasMin: optionalBoundedNumber(-30, 60, "initial_bias_min").optional().default(null),
  cicloviaSurchargeMin: optionalBoundedNumber(0, 60, "ciclovia_surcharge_min")
    .optional()
    .default(null)
});

export const CommuteLegPayloadSchema = RawCommuteLegSchema.superRefine((leg, ctx) => {
  if (leg.legType === "transit") {
    if (!leg.routeId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["routeId"],
        message: "Select a route for this transit leg."
      });
    }
    if (!leg.originStopId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["originStopId"],
        message: "Select an origin stop for this transit leg."
      });
    }
    if (!leg.destStopId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["destStopId"],
        message: "Select a destination stop for this transit leg."
      });
    }
    if (leg.originStopId && leg.destStopId && leg.originStopId === leg.destStopId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["destStopId"],
        message: "Destination stop must be different from origin stop."
      });
    }
  }
}).transform((leg) => {
  if (leg.legType !== "transit") {
    return {
      id: leg.id ?? null,
      legType: leg.legType,
      defaultMinutes: leg.defaultMinutes,
      routeId: null,
      originStopId: null,
      destStopId: null,
      cvHPrior: null,
      initialBiasMin: null,
      cicloviaSurchargeMin: null
    };
  }

  return {
    id: leg.id ?? null,
    legType: leg.legType,
    defaultMinutes: leg.defaultMinutes,
    routeId: leg.routeId,
    originStopId: leg.originStopId,
    destStopId: leg.destStopId,
    cvHPrior: leg.cvHPrior ?? null,
    initialBiasMin: leg.initialBiasMin ?? null,
    cicloviaSurchargeMin: leg.cicloviaSurchargeMin ?? null
  };
});

export type CommuteLegPayloadInput = z.input<typeof CommuteLegPayloadSchema>;
export type CommuteLegPayload = z.output<typeof CommuteLegPayloadSchema>;

const OptionalNullableClockSecSchema = z.preprocess(
  (value) => (value === undefined ? null : value),
  z
    .number()
    .int("Time must be a whole number of seconds.")
    .min(0, "Time must be at least 00:00.")
    .max(86399, "Time must be at most 23:59.")
    .nullable()
);

export const CommutePayloadSchema = z
  .object({
    id: OptionalNullableUuidSchema.optional().default(null),
    name: z
      .string()
      .transform((value) => value.trim())
      .pipe(
        z
          .string()
          .min(1, "Commute name is required.")
          .max(80, "Commute name must be at most 80 characters.")
      ),
    scheduleMode: CommuteScheduleModeSchema.optional().default(DEFAULT_COMMUTE_SCHEDULE_MODE),
    targetArrivalSec: OptionalNullableClockSecSchema.optional().default(null),
    targetDepartureSec: OptionalNullableClockSecSchema.optional().default(null),
    activeDaysMask: z
      .number()
      .int("Active days mask must be an integer.")
      .min(1, "Select at least one active day.")
      .max(127, "Active days mask cannot exceed 127."),
    safetyMarginMin: z
      .number()
      .int("Safety margin must be a whole number of minutes.")
      .min(0, "Safety margin must be between 0 and 60 minutes.")
      .max(60, "Safety margin must be between 0 and 60 minutes.")
      .default(5),
    zSkew: z
      .number()
      .finite("z_skew must be a finite number.")
      .min(0.5, "z_skew must be between 0.5 and 3.0.")
      .max(3.0, "z_skew must be between 0.5 and 3.0.")
      .default(1.4),
    enabled: z.boolean().default(true),
    legs: z
      .array(CommuteLegPayloadSchema)
      .min(1, "Add at least one leg to the commute.")
      .max(12, "A commute can contain at most 12 legs.")
  })
  .superRefine((data, ctx) => {
    if (data.scheduleMode === "forward") {
      if (data.targetDepartureSec === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["targetDepartureSec"],
          message: "Target departure time is required for departure-anchored commutes."
        });
      }
    } else if (data.targetArrivalSec === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["targetArrivalSec"],
        message: "Target arrival time is required for arrival-anchored commutes."
      });
    }
  })
  .transform((data) => ({
    ...data,
    targetDepartureSec: data.scheduleMode === "forward" ? data.targetDepartureSec : null
  }));

export type CommutePayloadInput = z.input<typeof CommutePayloadSchema>;
export type CommutePayload = z.output<typeof CommutePayloadSchema>;

export interface CatalogRouteItem {
  routeId: string;
  shortName: string;
  longName: string | null;
  riderCodes: string[];
  system: TransitSystem;
  directionLabel: string | null;
}

export interface PatternStopItem {
  stopId: string;
  stopCode: string | null;
  stopName: string;
  parentStation: string | null;
  stopSequence: number;
}

export interface RoutePatternItem {
  routeId: string;
  directionId: 0 | 1;
  headsign: string | null;
  stops: PatternStopItem[];
}

export interface RoutePatternStopSequence {
  directionId: number;
  stopIds: readonly string[];
}

export type StopOrderValidationResult =
  | {
      valid: true;
      matchedDirectionId: number;
      originIndex: number;
      destIndex: number;
    }
  | {
      valid: false;
      reason: string;
    };

const POSTGREST_UNSAFE_PATTERN = /[,(){}"'*\\;%\u0000-\u001F\u007F]+/g;
const SINGLE_LETTER_DIGITS_PATTERN = /^([A-Z])(\d+)$/;

/**
 * Strips PostgREST filter control characters and collapses whitespace so user
 * search input can never inject filter expressions into `.or(...)`.
 */
export function sanitizeCatalogQuery(raw: string): string {
  return raw
    .replace(POSTGREST_UNSAFE_PATTERN, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64);
}

export function normalizeRiderCodeToken(sanitized: string): string {
  return sanitized.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

/**
 * Builds a safe PostgREST `.or(...)` expression for searching `tracked_routes`
 * across `short_name`, `long_name`, and `rider_codes` (`text[]`).
 */
export function buildRouteSearchOrFilter(rawQuery: string): string | null {
  const safe = sanitizeCatalogQuery(rawQuery);
  if (safe.length === 0) {
    return null;
  }

  const clauses = new Set<string>();
  clauses.add(`short_name.ilike.*${safe}*`);
  clauses.add(`long_name.ilike.*${safe}*`);

  const compact = normalizeRiderCodeToken(safe);
  if (compact.length > 0) {
    clauses.add(`rider_codes.cs.{${compact}}`);
    if (compact !== safe.toUpperCase()) {
      clauses.add(`short_name.ilike.*${compact}*`);
    }
    const splitMatch = SINGLE_LETTER_DIGITS_PATTERN.exec(compact);
    if (splitMatch) {
      clauses.add(`short_name.ilike.*${splitMatch[1]}*${splitMatch[2]}*`);
    }
  }

  return Array.from(clauses).join(",");
}

function computeRouteMatchTier(route: CatalogRouteItem, safeLower: string, compactUpper: string): number {
  const shortUpper = route.shortName.trim().toUpperCase();
  const shortLower = shortUpper.toLowerCase();
  const riderUpper = route.riderCodes.map((code) => code.trim().toUpperCase());
  const longLower = (route.longName ?? "").toLowerCase();

  if (shortLower === safeLower || (compactUpper.length > 0 && shortUpper === compactUpper)) {
    return 0;
  }
  if (compactUpper.length > 0 && riderUpper.includes(compactUpper)) {
    return 1;
  }
  if (shortLower.startsWith(safeLower) || (compactUpper.length > 0 && shortUpper.startsWith(compactUpper))) {
    return 2;
  }
  if (compactUpper.length > 0 && riderUpper.some((code) => code.startsWith(compactUpper))) {
    return 3;
  }
  if (
    shortLower.includes(safeLower) ||
    (compactUpper.length > 0 &&
      (shortUpper.includes(compactUpper) || riderUpper.some((code) => code.includes(compactUpper))))
  ) {
    return 4;
  }
  if (longLower.includes(safeLower)) {
    return 5;
  }
  return 6;
}

const SYSTEM_SORT_PRIORITY: Readonly<Record<TransitSystem, number>> = {
  troncal: 0,
  dual: 1,
  transmicable: 2,
  alimentador: 3,
  zonal_urbano: 4,
  zonal_complementario: 5,
  zonal_especial: 6
};

/**
 * Ranks route search results so exact `short_name` and `rider_codes` matches
 * appear first while preserving all distinct `route_id` rows (e.g. multiple C25 variants).
 */
export function rankCatalogRoutes(
  routes: readonly CatalogRouteItem[],
  rawQuery: string,
  limit = 25
): CatalogRouteItem[] {
  const safe = sanitizeCatalogQuery(rawQuery);
  const safeLower = safe.toLowerCase();
  const compactUpper = normalizeRiderCodeToken(safe);

  const uniqueByRouteId = new Map<string, CatalogRouteItem>();
  for (const route of routes) {
    if (!uniqueByRouteId.has(route.routeId)) {
      uniqueByRouteId.set(route.routeId, route);
    }
  }

  const deduped = Array.from(uniqueByRouteId.values());

  deduped.sort((a, b) => {
    if (safeLower.length > 0) {
      const tierA = computeRouteMatchTier(a, safeLower, compactUpper);
      const tierB = computeRouteMatchTier(b, safeLower, compactUpper);
      if (tierA !== tierB) {
        return tierA - tierB;
      }
    }

    const shortCmp = a.shortName.localeCompare(b.shortName, "en", { numeric: true });
    if (shortCmp !== 0) {
      return shortCmp;
    }

    const sysCmp = SYSTEM_SORT_PRIORITY[a.system] - SYSTEM_SORT_PRIORITY[b.system];
    if (sysCmp !== 0) {
      return sysCmp;
    }

    return a.routeId.localeCompare(b.routeId, "en");
  });

  return deduped.slice(0, Math.max(0, limit));
}

/**
 * Verifies against synced `tracked_route_patterns` that at least one direction
 * for `route_id` contains `originStopId` strictly before `destStopId`.
 */
export function validateTransitLegStopOrder(
  originStopId: string,
  destStopId: string,
  patterns: readonly RoutePatternStopSequence[]
): StopOrderValidationResult {
  if (!originStopId || !destStopId) {
    return {
      valid: false,
      reason: "Origin and destination stops are required for transit legs."
    };
  }
  if (originStopId === destStopId) {
    return {
      valid: false,
      reason: "Origin and destination stops must be different."
    };
  }
  if (patterns.length === 0) {
    return {
      valid: false,
      reason: "No synced GTFS stop patterns were found for this route."
    };
  }

  let sawReversedOrder = false;

  for (const pattern of patterns) {
    const firstOriginIndex = pattern.stopIds.indexOf(originStopId);
    const lastDestIndex = pattern.stopIds.lastIndexOf(destStopId);
    if (firstOriginIndex !== -1 && lastDestIndex !== -1) {
      if (firstOriginIndex < lastDestIndex) {
        return {
          valid: true,
          matchedDirectionId: pattern.directionId,
          originIndex: firstOriginIndex,
          destIndex: lastDestIndex
        };
      }
      sawReversedOrder = true;
    }
  }

  if (sawReversedOrder) {
    return {
      valid: false,
      reason:
        "Destination stop precedes origin stop on this route. Switch direction or pick a downstream destination stop."
    };
  }

  return {
    valid: false,
    reason:
      "Origin and destination stops do not appear together in valid sequence on any synced direction for this route."
  };
}
