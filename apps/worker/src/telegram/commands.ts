import {
  SECONDS_PER_DAY,
  computeForwardEta,
  formatSecondsToClock,
  resolveServiceDay,
  toBogotaDateParts,
  type ForwardEtaMode,
  type ForwardEtaResult,
  type HolidayOverride,
  type InactiveLegReason,
  type ScheduleResult,
  type ServiceDayInfo
} from "@transmitracker/core";
import {
  MAX_ALERT_LEAD_MIN,
  MIN_ALERT_LEAD_MIN,
  consumeTelegramPairToken,
  deletePendingOutboxForCommuteDate,
  getCommuteById,
  listAllCommutes,
  listCommutePlansForDate,
  listHolidayOverrides,
  listSkippedCommuteIdsForDate,
  loadEvaluationContext,
  toggleCommuteEnabled,
  updateCommuteAlertTiming,
  updateCommuteTargetArrivalSec,
  updateCommuteTargetDepartureSec,
  type CommutePlanTodayRow,
  type CommuteRow,
  type DbSql,
  type PlanMode,
  type TelegramPairingChatInfo
} from "@transmitracker/db";
import {
  DEPARTURE_ALERT_GRACE_MIN,
  buildCalibrationSnapshotMap,
  buildProfileSnapshotMap,
  computeScheduledAlertAt,
  isCommuteActiveOnDay,
  mapCommuteLegsToSchedulerInput,
  runEvaluatorTick
} from "../evaluator.js";
import type { WorkerLogger } from "../logger.js";
import {
  TelegramApiError,
  type TelegramBotClient,
  type TelegramBotCommand,
  type TelegramCallbackQuery,
  type TelegramInlineKeyboardButton,
  type TelegramInlineKeyboardMarkup
} from "./api.js";
import {
  encodeInteractiveCallbackData,
  type InteractiveCallbackAction
} from "./callbacks.js";
import {
  extractPlanLiveTelemetry,
  formatTelegramLiveTelemetryLines
} from "./live-telemetry.js";

export const TELEGRAM_BOT_COMMANDS: readonly TelegramBotCommand[] = [
  { command: "hoy", description: "Ver hora recomendada de salida de hoy" },
  {
    command: "llegada",
    description: "Calcular hora estimada de llegada (ej: /llegada o /llegada 17:30)"
  },
  { command: "rutas", description: "Ver, pausar o activar tus viajes" },
  {
    command: "hora",
    description: "Cambiar hora de llegada o salida (ej: /hora Morning 09:30)"
  },
  {
    command: "notif",
    description: "Ajustar hora o anticipación de la alerta (ej: /notif 20 o /notif 07:15)"
  },
  { command: "vincular", description: "Vincular tu chat con un código de la web" },
  { command: "ayuda", description: "Mostrar comandos disponibles" }
] as const;

export const UNAUTHORIZED_CHAT_REPLY =
  "Acceso no autorizado. Este chat no está vinculado a TransMiTracker. Genera un código en la web y envía /vincular <CÓDIGO>.";

export const VINCULAR_USAGE_REPLY =
  "Uso: /vincular <CÓDIGO>. Genera un código de 6 caracteres en la web de TransMiTracker.";

export const VINCULAR_SUCCESS_REPLY =
  "Cuenta vinculada correctamente. Este chat ya está verificado para recibir alertas de salida y usar comandos como /hoy, /llegada y /rutas.";

export const VINCULAR_INVALID_REPLY =
  "Código inválido o expirado. Genera un nuevo código en la web de TransMiTracker e intenta nuevamente.";

const COMMAND_PATTERN = /^\/([a-zA-Z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/;
const STRICT_HHMM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const STRICT_NON_NEGATIVE_INT_PATTERN = /^\d+$/;
const NUMERIC_LIKE_PATTERN = /^[+-]?\d+(?:[.,]\d+)?$/;
const MAX_ARRIVAL_MINUTE_SEC = 23 * 3600 + 59 * 60; // 23:59 -> 86340s

const DAY_MASK_ENTRIES: ReadonlyArray<{ bit: number; label: string }> = [
  { bit: 1, label: "L" },
  { bit: 2, label: "M" },
  { bit: 3, label: "X" },
  { bit: 4, label: "J" },
  { bit: 5, label: "V" },
  { bit: 6, label: "S" },
  { bit: 0, label: "D" }
];

const DAY_OF_WEEK_LABELS_ES: readonly string[] = [
  "Domingo",
  "Lunes",
  "Martes",
  "Miércoles",
  "Jueves",
  "Viernes",
  "Sábado"
];

export type ParsedTelegramCommand =
  | { kind: "pair"; code: string }
  | { kind: "link"; code: string }
  | { kind: "start"; code: string }
  | { kind: "help" }
  | { kind: "today" }
  | { kind: "commutes" }
  | { kind: "arrival_time"; args: string }
  | { kind: "notif"; args: string }
  | { kind: "eta"; args: string }
  | { kind: "unknown"; command: string };

export type ParseEtaArgsResult =
  | {
      ok: true;
      kind: "compute";
      commute: CommuteRow;
      departureSec: number;
      isNow: boolean;
    }
  | {
      ok: true;
      kind: "select";
      commutes: readonly CommuteRow[];
      departureSec: number | null;
      isNow: boolean;
    }
  | {
      ok: false;
      reason: "no_commutes" | "invalid_time" | "not_found" | "ambiguous_match";
      query?: string | undefined;
      rawTime?: string | undefined;
      matches?: readonly CommuteRow[] | undefined;
    };

export type NotifSettingAction =
  | { mode: "lead"; alertLeadMin: number }
  | { mode: "fixed"; alertFixedSec: number; timeClock: string }
  | { mode: "auto" };

export type ParseNotifArgsResult =
  | { ok: true; kind: "list" }
  | { ok: true; kind: "update"; commute: CommuteRow; action: NotifSettingAction }
  | {
      ok: false;
      reason:
        | "invalid_format"
        | "invalid_time"
        | "invalid_minutes"
        | "no_commutes"
        | "missing_query"
        | "not_found"
        | "ambiguous_match";
      query?: string | undefined;
      rawValue?: string | undefined;
      matches?: readonly CommuteRow[] | undefined;
    };

export type ParseArrivalTimeResult =
  | {
      ok: true;
      commute: CommuteRow;
      timeClock: string;
      targetArrivalSec: number;
    }
  | {
      ok: false;
      reason:
        | "invalid_format"
        | "invalid_time"
        | "no_commutes"
        | "missing_query"
        | "not_found"
        | "ambiguous_match";
      query?: string | undefined;
      rawTime?: string | undefined;
      matches?: readonly CommuteRow[] | undefined;
    };

export interface InteractiveCommandDependencies {
  sql: DbSql;
  api: TelegramBotClient;
  logger?: WorkerLogger | undefined;
  refreshEvaluator?: ((now: Date) => Promise<unknown>) | undefined;
}

export interface FormattedTelegramMessage {
  text: string;
  replyMarkup?: TelegramInlineKeyboardMarkup | undefined;
}

export interface TodayPlansViewInput {
  serviceDate: string;
  serviceDay: ServiceDayInfo;
  allCommutes: readonly CommuteRow[];
  activeTodayCommutes: readonly CommuteRow[];
  plansByCommuteId: ReadonlyMap<string, CommutePlanTodayRow>;
  skippedCommuteIds: ReadonlySet<string>;
  now?: Date | undefined;
}

export interface SingleCommutePlanViewInput {
  serviceDate: string;
  serviceDay: ServiceDayInfo;
  commute: CommuteRow;
  plan: CommutePlanTodayRow | null;
  skippedToday: boolean;
  now?: Date | undefined;
}

export interface NotifOverviewViewInput {
  serviceDate: string;
  serviceDay: ServiceDayInfo;
  commutes: readonly CommuteRow[];
  plansByCommuteId: ReadonlyMap<string, CommutePlanTodayRow>;
  now: Date;
}

/**
 * Escapes HTML special characters for Telegram `parse_mode: "HTML"`.
 */
export function escapeTelegramHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function normalizeSearchToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

/**
 * Parses an incoming Telegram text string into a recognized bot command.
 * Returns `null` when the text is not a slash command.
 */
export function parseTelegramCommand(text: string): ParsedTelegramCommand | null {
  const trimmed = text.trim();
  const match = COMMAND_PATTERN.exec(trimmed);
  if (!match) {
    return null;
  }

  const command = (match[1] ?? "").toLowerCase();
  const rawArgs = (match[2] ?? "").trim();

  if (command === "pair") {
    return { kind: "pair", code: rawArgs.split(/\s+/)[0] ?? "" };
  }
  if (command === "vincular") {
    return { kind: "link", code: rawArgs.split(/\s+/)[0] ?? "" };
  }
  if (command === "start") {
    return { kind: "start", code: rawArgs.split(/\s+/)[0] ?? "" };
  }
  if (command === "ayuda" || command === "help" || command === "menu") {
    return { kind: "help" };
  }
  if (command === "hoy" || command === "today" || command === "plan") {
    return { kind: "today" };
  }
  if (command === "rutas" || command === "commutes") {
    return { kind: "commutes" };
  }
  if (command === "hora" || command === "time") {
    return { kind: "arrival_time", args: rawArgs };
  }
  if (command === "notif" || command === "alerta" || command === "alertas") {
    return { kind: "notif", args: rawArgs };
  }
  if (command === "llegada" || command === "eta" || command === "arrival") {
    return { kind: "eta", args: rawArgs };
  }

  return { kind: "unknown", command };
}

/**
 * Parses a strict `HH:MM` (`00:00`..`23:59`) clock string into seconds since midnight,
 * or returns `null` if invalid.
 */
export function parseStrictHHMMToSeconds(raw: string): number | null {
  const match = STRICT_HHMM_PATTERN.exec(raw.trim());
  if (!match) {
    return null;
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours * 3600 + minutes * 60;
}

/**
 * Formats seconds since midnight (or an `HH:MM[:SS]` string) as `HH:MM`.
 */
export function formatClockHHMM(clockOrSec: string | number | null | undefined): string {
  if (typeof clockOrSec === "string" && clockOrSec.length >= 5) {
    return clockOrSec.slice(0, 5);
  }
  if (typeof clockOrSec === "number" && Number.isFinite(clockOrSec) && clockOrSec >= 0) {
    return formatSecondsToClock(Math.trunc(clockOrSec)).slice(0, 5);
  }
  return "--:--";
}

function formatMinutesEs(value: number): string {
  if (!Number.isFinite(value)) {
    return "0";
  }
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * Formats a `public.commutes.active_days_mask` bitmask into Spanish day letters (`L M X J V`).
 */
export function formatActiveDaysMaskEs(mask: number): string {
  const active: string[] = [];
  for (const entry of DAY_MASK_ENTRIES) {
    if ((mask & (1 << entry.bit)) !== 0) {
      active.push(entry.label);
    }
  }
  return active.length > 0 ? active.join(" ") : "Sin días";
}

export function formatDayOfWeekEs(dayOfWeek: number): string {
  return DAY_OF_WEEK_LABELS_ES[dayOfWeek] ?? "Día";
}

export function formatServiceDayLabelEs(serviceDay: ServiceDayInfo): string {
  if (serviceDay.dayGroup === "weekday") {
    return "Día hábil";
  }
  if (serviceDay.dayGroup === "saturday") {
    return "Sábado";
  }
  if (serviceDay.isHoliday && serviceDay.holidayName) {
    return `Festivo (${serviceDay.holidayName})`;
  }
  return "Domingo / Festivo";
}

export function formatPlanModeEs(mode: PlanMode): string {
  switch (mode) {
    case "calibrated_schedule":
      return "Calibrado";
    case "theoretical_schedule":
      return "Teórico";
    case "live_adjusted":
      return "En vivo";
    case "inactive_service":
      return "Sin servicio";
  }
}

/**
 * Formats a commute's configured alert timing rule in concise Colombian Spanish.
 */
export function formatAlertRuleEs(
  commute: Pick<CommuteRow, "alert_lead_min" | "alert_fixed_sec">
): string {
  if (commute.alert_fixed_sec !== null) {
    return `Hora fija ${formatClockHHMM(commute.alert_fixed_sec)} COT`;
  }
  return `${String(commute.alert_lead_min)} min antes de salir`;
}

type CommuteMatchResult =
  | { ok: true; commute: CommuteRow }
  | { ok: false; reason: "invalid_format" | "not_found" }
  | { ok: false; reason: "ambiguous_match"; matches: readonly CommuteRow[] };

function matchCommuteByQuery(
  query: string,
  commutes: readonly CommuteRow[]
): CommuteMatchResult {
  const normalizedQuery = normalizeSearchToken(query);
  if (normalizedQuery.length === 0) {
    return { ok: false, reason: "invalid_format" };
  }

  const exactMatches = commutes.filter(
    (commute) => normalizeSearchToken(commute.name) === normalizedQuery
  );
  if (exactMatches.length === 1) {
    return { ok: true, commute: exactMatches[0]! };
  }

  const substringMatches = commutes.filter((commute) =>
    normalizeSearchToken(commute.name).includes(normalizedQuery)
  );
  if (substringMatches.length === 1) {
    return { ok: true, commute: substringMatches[0]! };
  }
  if (substringMatches.length > 1) {
    return { ok: false, reason: "ambiguous_match", matches: substringMatches };
  }

  return { ok: false, reason: "not_found" };
}

function parseNotifValueToken(
  token: string
):
  | { ok: true; action: NotifSettingAction }
  | { ok: false; reason: "invalid_time" | "invalid_minutes" | "invalid_format"; rawValue: string } {
  const trimmed = token.trim();
  if (trimmed.toLowerCase() === "auto") {
    return { ok: true, action: { mode: "auto" } };
  }

  if (trimmed.includes(":")) {
    const fixedSec = parseStrictHHMMToSeconds(trimmed);
    if (fixedSec === null) {
      return { ok: false, reason: "invalid_time", rawValue: trimmed };
    }
    return {
      ok: true,
      action: {
        mode: "fixed",
        alertFixedSec: fixedSec,
        timeClock: trimmed
      }
    };
  }

  if (NUMERIC_LIKE_PATTERN.test(trimmed)) {
    if (!STRICT_NON_NEGATIVE_INT_PATTERN.test(trimmed)) {
      return { ok: false, reason: "invalid_minutes", rawValue: trimmed };
    }
    const minutes = Number(trimmed);
    if (
      !Number.isInteger(minutes) ||
      minutes < MIN_ALERT_LEAD_MIN ||
      minutes > MAX_ALERT_LEAD_MIN
    ) {
      return { ok: false, reason: "invalid_minutes", rawValue: trimmed };
    }
    return {
      ok: true,
      action: {
        mode: "lead",
        alertLeadMin: minutes
      }
    };
  }

  return { ok: false, reason: "invalid_format", rawValue: trimmed };
}

/**
 * Parses `/notif` arguments against the owner's configured commutes.
 * Supports:
 * - No args: `/notif` -> list overview
 * - 1-arg shortcut (only when exactly 1 commute exists): `/notif 20`, `/notif 07:15`, `/notif auto`
 * - Query + setting: `/notif Morning 20`, `/notif Morning Office 07:15`, `/notif Morning auto`
 */
export function parseNotifArgs(
  rawArgs: string,
  commutes: readonly CommuteRow[]
): ParseNotifArgsResult {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) {
    return { ok: true, kind: "list" };
  }

  const splitMatch = /^([\s\S]+?)\s+(\S+)$/.exec(trimmed);
  if (!splitMatch) {
    const valueParsed = parseNotifValueToken(trimmed);
    if (!valueParsed.ok) {
      return {
        ok: false,
        reason: valueParsed.reason,
        rawValue: valueParsed.rawValue
      };
    }
    if (commutes.length === 0) {
      return { ok: false, reason: "no_commutes" };
    }
    if (commutes.length > 1) {
      return { ok: false, reason: "missing_query", matches: commutes };
    }
    return {
      ok: true,
      kind: "update",
      commute: commutes[0]!,
      action: valueParsed.action
    };
  }

  const query = (splitMatch[1] ?? "").trim();
  const valueToken = (splitMatch[2] ?? "").trim();
  const valueParsed = parseNotifValueToken(valueToken);
  if (!valueParsed.ok) {
    return {
      ok: false,
      reason: valueParsed.reason,
      query,
      rawValue: valueParsed.rawValue
    };
  }

  if (commutes.length === 0) {
    return { ok: false, reason: "no_commutes" };
  }

  const matched = matchCommuteByQuery(query, commutes);
  if (!matched.ok) {
    if (matched.reason === "ambiguous_match") {
      return {
        ok: false,
        reason: "ambiguous_match",
        query,
        matches: matched.matches
      };
    }
    return {
      ok: false,
      reason: matched.reason,
      query
    };
  }

  return {
    ok: true,
    kind: "update",
    commute: matched.commute,
    action: valueParsed.action
  };
}

/**
 * Parses `/hora` arguments against the owner's configured commutes.
 * Supports:
 * - Single-commute shortcut: `/hora 09:30` (only when exactly 1 commute exists)
 * - Query + time form: `/hora Morning 09:30` or `/hora Morning Office 09:30`
 */
export function parseArrivalTimeArgs(
  rawArgs: string,
  commutes: readonly CommuteRow[]
): ParseArrivalTimeResult {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "invalid_format" };
  }

  const splitMatch = /^([\s\S]+?)\s+(\S+)$/.exec(trimmed);
  if (!splitMatch) {
    // Single token: only valid as single-commute shortcut `/hora HH:MM`
    const singleSec = parseStrictHHMMToSeconds(trimmed);
    if (singleSec === null) {
      return { ok: false, reason: "invalid_format" };
    }
    if (commutes.length === 0) {
      return { ok: false, reason: "no_commutes" };
    }
    if (commutes.length > 1) {
      return { ok: false, reason: "missing_query", matches: commutes };
    }
    return {
      ok: true,
      commute: commutes[0]!,
      timeClock: trimmed,
      targetArrivalSec: singleSec
    };
  }

  const query = (splitMatch[1] ?? "").trim();
  const timeToken = (splitMatch[2] ?? "").trim();
  const targetArrivalSec = parseStrictHHMMToSeconds(timeToken);
  if (targetArrivalSec === null) {
    return { ok: false, reason: "invalid_time", query, rawTime: timeToken };
  }

  if (commutes.length === 0) {
    return { ok: false, reason: "no_commutes" };
  }

  const matched = matchCommuteByQuery(query, commutes);
  if (!matched.ok) {
    if (matched.reason === "ambiguous_match") {
      return {
        ok: false,
        reason: "ambiguous_match",
        query,
        matches: matched.matches
      };
    }
    return {
      ok: false,
      reason: matched.reason,
      query
    };
  }

  return {
    ok: true,
    commute: matched.commute,
    timeClock: timeToken,
    targetArrivalSec
  };
}

interface ParsedPlanSummary {
  isForward: boolean;
  departureClock: string | null;
  expectedArrivalClock: string | null;
  expectedArrivalDayOffset: number;
  bufferedArrivalClock: string | null;
  bufferedArrivalDayOffset: number;
  safeArrivalClock: string | null;
  safeArrivalDayOffset: number;
  totalExpectedMin: number | null;
  recommendedLeaveClock: string | null;
  previousDayOffset: number;
  totalBudgetedMin: number | null;
  legSummaries: string[];
  inactiveReasons: InactiveLegReason[];
}

function extractPlanSummary(plan: CommutePlanTodayRow): ParsedPlanSummary {
  const raw = plan.breakdown_json as Partial<ScheduleResult> &
    Partial<ForwardEtaResult> &
    Record<string, unknown>;

  const isForward =
    raw.scheduleMode === "forward" ||
    (typeof raw.departureSec === "number" && Number.isFinite(raw.departureSec));

  const departureClock = isForward
    ? typeof raw.departureClock === "string" && raw.departureClock.length >= 5
      ? raw.departureClock.slice(0, 5)
      : typeof raw.departureSec === "number" && Number.isFinite(raw.departureSec)
        ? formatClockHHMM(raw.departureSec)
        : formatClockHHMM(toBogotaDateParts(new Date(plan.computed_leave_at)).secondsOfDay)
    : null;

  const expectedArrivalClock = isForward
    ? typeof raw.expectedArrivalClock === "string" && raw.expectedArrivalClock.length >= 5
      ? raw.expectedArrivalClock.slice(0, 5)
      : typeof raw.expectedArrivalSec === "number" && Number.isFinite(raw.expectedArrivalSec)
        ? formatClockHHMM(raw.expectedArrivalSec)
        : null
    : null;

  const expectedArrivalDayOffset =
    typeof raw.expectedArrivalDayOffset === "number" &&
    Number.isFinite(raw.expectedArrivalDayOffset)
      ? Math.max(0, Math.trunc(raw.expectedArrivalDayOffset))
      : 0;

  const bufferedArrivalClock = isForward
    ? typeof raw.bufferedArrivalClock === "string" && raw.bufferedArrivalClock.length >= 5
      ? raw.bufferedArrivalClock.slice(0, 5)
      : typeof raw.bufferedArrivalSec === "number" && Number.isFinite(raw.bufferedArrivalSec)
        ? formatClockHHMM(raw.bufferedArrivalSec)
        : null
    : null;

  const bufferedArrivalDayOffset =
    typeof raw.bufferedArrivalDayOffset === "number" &&
    Number.isFinite(raw.bufferedArrivalDayOffset)
      ? Math.max(0, Math.trunc(raw.bufferedArrivalDayOffset))
      : 0;

  const safeArrivalClock = isForward
    ? typeof raw.safeArrivalClock === "string" && raw.safeArrivalClock.length >= 5
      ? raw.safeArrivalClock.slice(0, 5)
      : typeof raw.safeArrivalSec === "number" && Number.isFinite(raw.safeArrivalSec)
        ? formatClockHHMM(raw.safeArrivalSec)
        : null
    : null;

  const safeArrivalDayOffset =
    typeof raw.safeArrivalDayOffset === "number" && Number.isFinite(raw.safeArrivalDayOffset)
      ? Math.max(0, Math.trunc(raw.safeArrivalDayOffset))
      : 0;

  const totalExpectedMin =
    typeof raw.totalExpectedMin === "number" && Number.isFinite(raw.totalExpectedMin)
      ? raw.totalExpectedMin
      : null;

  const leaveClock = isForward
    ? plan.mode !== "inactive_service"
      ? departureClock
      : null
    : typeof raw.recommendedLeaveClock === "string" && raw.recommendedLeaveClock.length >= 5
      ? raw.recommendedLeaveClock.slice(0, 5)
      : typeof raw.recommendedLeaveSec === "number" && Number.isFinite(raw.recommendedLeaveSec)
        ? formatClockHHMM(raw.recommendedLeaveSec)
        : plan.mode !== "inactive_service"
          ? formatClockHHMM(toBogotaDateParts(new Date(plan.computed_leave_at)).secondsOfDay)
          : null;

  const previousDayOffset =
    typeof raw.previousDayOffset === "number" && Number.isFinite(raw.previousDayOffset)
      ? Math.trunc(raw.previousDayOffset)
      : 0;

  const totalBudgetedMin = isForward
    ? typeof raw.totalBudgetMin === "number" && Number.isFinite(raw.totalBudgetMin)
      ? raw.totalBudgetMin
      : null
    : typeof raw.totalBudgetedMin === "number" && Number.isFinite(raw.totalBudgetedMin)
      ? raw.totalBudgetedMin
      : null;

  const legSummaries: string[] = [];
  if (Array.isArray(raw.legs)) {
    for (const item of raw.legs) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const leg = item as Record<string, unknown>;
      const legType = leg.legType;
      const travelMin =
        typeof leg.travelMeanMin === "number" && Number.isFinite(leg.travelMeanMin)
          ? leg.travelMeanMin
          : 0;
      const waitMin =
        typeof leg.waitMeanMin === "number" && Number.isFinite(leg.waitMeanMin)
          ? leg.waitMeanMin
          : 0;
      const operates = leg.operates !== false;

      if (legType === "walk") {
        legSummaries.push(`Caminata ${formatMinutesEs(travelMin)}m`);
      } else if (legType === "transfer") {
        legSummaries.push(`Trasbordo ${formatMinutesEs(travelMin)}m`);
      } else if (legType === "transit") {
        const label =
          typeof leg.routeShortName === "string" && leg.routeShortName.trim().length > 0
            ? leg.routeShortName.trim()
            : typeof leg.routeId === "string" && leg.routeId.trim().length > 0
              ? leg.routeId.trim()
              : "Ruta";
        if (!operates) {
          legSummaries.push(`${label} (sin servicio)`);
        } else {
          legSummaries.push(
            `${label} (${formatMinutesEs(waitMin)}m esp + ${formatMinutesEs(travelMin)}m viaje)`
          );
        }
      }
    }
  }

  const inactiveReasons: InactiveLegReason[] = Array.isArray(raw.inactiveReasons)
    ? (raw.inactiveReasons as InactiveLegReason[])
    : [];

  return {
    isForward,
    departureClock,
    expectedArrivalClock,
    expectedArrivalDayOffset,
    bufferedArrivalClock,
    bufferedArrivalDayOffset,
    safeArrivalClock,
    safeArrivalDayOffset,
    totalExpectedMin,
    recommendedLeaveClock: leaveClock,
    previousDayOffset,
    totalBudgetedMin,
    legSummaries,
    inactiveReasons
  };
}

function formatComputedAlertSummaryLine(
  commute: CommuteRow,
  serviceDate: string,
  plan: CommutePlanTodayRow
): string {
  const alertRule = formatAlertRuleEs(commute);
  const computed = computeScheduledAlertAt({
    serviceDate,
    computedLeaveAt: new Date(plan.computed_leave_at),
    alertLeadMin: commute.alert_lead_min,
    alertFixedSec: commute.alert_fixed_sec
  });
  const dayNote = computed.scheduledAlertDayOffset < 0 ? " (día anterior)" : "";
  if (computed.mode === "fixed") {
    return `  Alerta: <code>${escapeTelegramHtml(alertRule)}</code>`;
  }
  return `  Alerta: <code>${computed.scheduledAlertClock} COT</code>${dayNote} (${escapeTelegramHtml(alertRule)})`;
}

function appendCommutePlanLines(
  lines: string[],
  serviceDate: string,
  commute: CommuteRow,
  plan: CommutePlanTodayRow | null,
  skippedToday: boolean,
  now: Date = new Date()
): void {
  const safeName = escapeTelegramHtml(commute.name);
  const isForward = commute.schedule_mode === "forward" && commute.target_departure_sec !== null;
  const arrivalClock = formatClockHHMM(commute.target_arrival_sec);
  const departureClock =
    commute.target_departure_sec !== null ? formatClockHHMM(commute.target_departure_sec) : "--:--";
  const skippedSuffix = skippedToday ? " (Omitido hoy)" : "";

  if (!plan) {
    lines.push(`<b>${safeName}</b> [Sin plan]${skippedSuffix}`);
    if (isForward) {
      lines.push(`  Salida programada: <code>${departureClock}</code>`);
    } else {
      lines.push(`  Llegada objetivo: <code>${arrivalClock}</code>`);
    }
    lines.push(`  Alerta: <code>${escapeTelegramHtml(formatAlertRuleEs(commute))}</code>`);
    lines.push("  No hay plan calculado hoy. Revisa los tramos de este viaje en la web.");
    return;
  }

  const modeLabel = formatPlanModeEs(plan.mode);
  const summary = extractPlanSummary(plan);

  lines.push(`<b>${safeName}</b> [${modeLabel}]${skippedSuffix}`);

  if (isForward || summary.isForward) {
    const effectiveDepClock = summary.departureClock ?? departureClock;
    if (plan.mode === "inactive_service" || summary.expectedArrivalClock === null) {
      lines.push(`  Salida programada: <code>${effectiveDepClock}</code>`);
      lines.push("  Llegada estimada: <code>Sin servicio</code>");
      lines.push(`  Alerta: <code>${escapeTelegramHtml(formatAlertRuleEs(commute))}</code>`);
      lines.push("  Uno o más tramos no operan en este horario.");
      for (const reason of summary.inactiveReasons) {
        const routeLabel = escapeTelegramHtml(
          reason.routeShortName ?? reason.routeId ?? `Tramo ${String(reason.seq)}`
        );
        lines.push(`  - ${routeLabel}: ${escapeTelegramHtml(reason.message)}`);
      }
      return;
    }

    const expectedDayNote = formatDayOffsetSuffix(summary.expectedArrivalDayOffset);
    const safeDayNote = formatDayOffsetSuffix(summary.safeArrivalDayOffset);
    const durationPart =
      summary.totalExpectedMin !== null
        ? ` (${formatMinutesEs(summary.totalExpectedMin)} min)`
        : "";
    const safePart =
      summary.safeArrivalClock !== null
        ? ` | Con colchón: <code>${summary.safeArrivalClock}</code>${safeDayNote}`
        : "";

    lines.push(`  Salida programada: <code>${effectiveDepClock}</code>`);
    lines.push(
      `  Llegada estimada: <code>~${summary.expectedArrivalClock}</code>${expectedDayNote}${durationPart}${safePart}`
    );
    lines.push(formatComputedAlertSummaryLine(commute, serviceDate, plan));

    if (summary.legSummaries.length > 0) {
      const joined = summary.legSummaries.map(escapeTelegramHtml).join(" -> ");
      lines.push(`  Tramos: ${joined}`);
    }

    const liveTelemetry = extractPlanLiveTelemetry(plan.breakdown_json);
    const liveLines = formatTelegramLiveTelemetryLines(liveTelemetry, now);
    for (const liveLine of liveLines) {
      lines.push(`  ${escapeTelegramHtml(liveLine)}`);
    }
    return;
  }

  if (plan.mode === "inactive_service" || summary.recommendedLeaveClock === null) {
    lines.push("  Hora de salida recomendada: <code>Sin servicio</code>");
    lines.push(`  Llegada objetivo: <code>${arrivalClock}</code>`);
    lines.push(`  Alerta: <code>${escapeTelegramHtml(formatAlertRuleEs(commute))}</code>`);
    lines.push("  Uno o más tramos no operan en este horario.");
    for (const reason of summary.inactiveReasons) {
      const routeLabel = escapeTelegramHtml(
        reason.routeShortName ?? reason.routeId ?? `Tramo ${String(reason.seq)}`
      );
      lines.push(`  - ${routeLabel}: ${escapeTelegramHtml(reason.message)}`);
    }
    return;
  }

  const dayNote = summary.previousDayOffset < 0 ? " (día anterior)" : "";
  const totalPart =
    summary.totalBudgetedMin !== null
      ? ` | Total: <code>${formatMinutesEs(summary.totalBudgetedMin)} min</code>`
      : "";

  lines.push(
    `  Hora de salida recomendada: <code>${summary.recommendedLeaveClock}</code>${dayNote}`
  );
  lines.push(`  Llegada objetivo: <code>${arrivalClock}</code>${totalPart}`);
  lines.push(formatComputedAlertSummaryLine(commute, serviceDate, plan));

  if (summary.legSummaries.length > 0) {
    const joined = summary.legSummaries.map(escapeTelegramHtml).join(" -> ");
    lines.push(`  Tramos: ${joined}`);
  }

  const liveTelemetry = extractPlanLiveTelemetry(plan.breakdown_json);
  const liveLines = formatTelegramLiveTelemetryLines(liveTelemetry, now);
  for (const liveLine of liveLines) {
    lines.push(`  ${escapeTelegramHtml(liveLine)}`);
  }
}

export function formatForwardEtaModeEs(mode: ForwardEtaMode): string {
  switch (mode) {
    case "calibrated":
      return "Calibrado";
    case "theoretical":
      return "Teórico";
    case "inactive_service":
      return "Sin servicio";
  }
}

/**
 * Parses `/llegada` (and aliases `/eta`, `/arrival`) arguments against the owner's commutes:
 * - `/llegada`: uses current Bogota clock; computes immediately if 1 commute (or 1 enabled commute),
 *   otherwise returns a commute selector.
 * - `/llegada HH:MM`: applies to the single commute (or 1 enabled commute), or returns a selector
 *   bound to that `HH:MM`.
 * - `/llegada <commute_query> [HH:MM]`: matches commute case-insensitively by substring; defaults
 *   to current Bogota clock if `[HH:MM]` is omitted.
 */
export function parseEtaArgs(
  rawArgs: string,
  commutes: readonly CommuteRow[],
  nowDepartureSec: number
): ParseEtaArgsResult {
  if (commutes.length === 0) {
    return { ok: false, reason: "no_commutes" };
  }

  const pickSingleDefault = (): CommuteRow | null => {
    if (commutes.length === 1) {
      return commutes[0]!;
    }
    const enabled = commutes.filter((c) => c.enabled);
    if (enabled.length === 1) {
      return enabled[0]!;
    }
    return null;
  };

  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) {
    const single = pickSingleDefault();
    if (single) {
      return {
        ok: true,
        kind: "compute",
        commute: single,
        departureSec: nowDepartureSec,
        isNow: true
      };
    }
    return {
      ok: true,
      kind: "select",
      commutes,
      departureSec: null,
      isNow: true
    };
  }

  const splitMatch = /^([\s\S]+?)\s+(\S+)$/.exec(trimmed);
  if (!splitMatch) {
    if (trimmed.includes(":")) {
      const parsedSec = parseStrictHHMMToSeconds(trimmed);
      if (parsedSec === null) {
        return { ok: false, reason: "invalid_time", rawTime: trimmed };
      }
      const single = pickSingleDefault();
      if (single) {
        return {
          ok: true,
          kind: "compute",
          commute: single,
          departureSec: parsedSec,
          isNow: false
        };
      }
      return {
        ok: true,
        kind: "select",
        commutes,
        departureSec: parsedSec,
        isNow: false
      };
    }

    const matched = matchCommuteByQuery(trimmed, commutes);
    if (!matched.ok) {
      if (matched.reason === "ambiguous_match") {
        return {
          ok: false,
          reason: "ambiguous_match",
          query: trimmed,
          matches: matched.matches
        };
      }
      return { ok: false, reason: "not_found", query: trimmed };
    }
    return {
      ok: true,
      kind: "compute",
      commute: matched.commute,
      departureSec: nowDepartureSec,
      isNow: true
    };
  }

  const queryPart = (splitMatch[1] ?? "").trim();
  const lastToken = (splitMatch[2] ?? "").trim();

  if (lastToken.includes(":")) {
    const parsedSec = parseStrictHHMMToSeconds(lastToken);
    if (parsedSec === null) {
      return {
        ok: false,
        reason: "invalid_time",
        query: queryPart,
        rawTime: lastToken
      };
    }

    const matched = matchCommuteByQuery(queryPart, commutes);
    if (!matched.ok) {
      if (matched.reason === "ambiguous_match") {
        return {
          ok: false,
          reason: "ambiguous_match",
          query: queryPart,
          matches: matched.matches
        };
      }
      return { ok: false, reason: "not_found", query: queryPart };
    }

    return {
      ok: true,
      kind: "compute",
      commute: matched.commute,
      departureSec: parsedSec,
      isNow: false
    };
  }

  // No time token at the end: treat the entire string as a multi-word commute query.
  const matchedFull = matchCommuteByQuery(trimmed, commutes);
  if (!matchedFull.ok) {
    if (matchedFull.reason === "ambiguous_match") {
      return {
        ok: false,
        reason: "ambiguous_match",
        query: trimmed,
        matches: matchedFull.matches
      };
    }
    return { ok: false, reason: "not_found", query: trimmed };
  }

  return {
    ok: true,
    kind: "compute",
    commute: matchedFull.commute,
    departureSec: nowDepartureSec,
    isNow: true
  };
}

/**
 * Formats the `/ayuda` help menu and quick-action inline keyboard.
 */
export function formatHelpMessage(): FormattedTelegramMessage {
  const lines = [
    "<b>TransMiTracker - Comandos disponibles</b>",
    "",
    "<code>/hoy</code> - Ver hora recomendada de salida de hoy",
    "<code>/llegada [viaje] [HH:MM]</code> - Calcular hora estimada de llegada (ej: <code>/llegada</code> o <code>/llegada 17:30</code>)",
    "<code>/rutas</code> - Ver, pausar o activar tus viajes",
    "<code>/hora &lt;viaje&gt; &lt;HH:MM&gt;</code> - Cambiar hora de llegada o salida (ej: <code>/hora Oficina 09:30</code>)",
    "<code>/notif [viaje] &lt;min|HH:MM|auto&gt;</code> - Ajustar hora o anticipación de la alerta (ej: <code>/notif 20</code> o <code>/notif 07:15</code>)",
    "<code>/ayuda</code> - Mostrar esta guía",
    "",
    "Usa los botones rápidos abajo para consultar o ajustar tus viajes."
  ];

  const replyMarkup: TelegramInlineKeyboardMarkup = {
    inline_keyboard: [
      [
        {
          text: "Plan de hoy",
          callback_data: encodeInteractiveCallbackData({ type: "menu_hoy" })
        },
        {
          text: "Calcular llegada",
          callback_data: encodeInteractiveCallbackData({ type: "menu_llegada" })
        }
      ],
      [
        {
          text: "Mis rutas",
          callback_data: encodeInteractiveCallbackData({ type: "menu_rutas" })
        }
      ]
    ]
  };

  return { text: lines.join("\n"), replyMarkup };
}

/**
 * Formats the `/hoy` summary message for all commutes active on the current Bogota service date.
 */
export function formatTodayPlansMessage(
  input: TodayPlansViewInput
): FormattedTelegramMessage {
  const dayName = formatDayOfWeekEs(input.serviceDay.dayOfWeek);
  const serviceLabel = formatServiceDayLabelEs(input.serviceDay);
  const cicloviaNote = input.serviceDay.defaultCicloviaActive
    ? " | Ciclovía activa (07:00-14:00)"
    : "";

  const lines: string[] = [
    `<b>Plan de hoy</b> (<code>${escapeTelegramHtml(input.serviceDate)}</code>)`,
    `Servicio: <b>${escapeTelegramHtml(dayName)} - ${escapeTelegramHtml(serviceLabel)}</b>${cicloviaNote}`
  ];

  if (input.activeTodayCommutes.length === 0) {
    lines.push("");
    if (input.allCommutes.length === 0) {
      lines.push("No tienes viajes configurados todavía. Crea uno desde la aplicación web.");
    } else if (input.allCommutes.every((c) => !c.enabled)) {
      lines.push("Todos tus viajes están pausados. Usa <code>/rutas</code> para activar alguno.");
    } else {
      lines.push(
        `No tienes viajes programados para hoy (${escapeTelegramHtml(dayName)}, ${escapeTelegramHtml(serviceLabel)}).`
      );
      lines.push("Usa <code>/rutas</code> para revisar los días activos de tus viajes.");
    }
  } else {
    for (const commute of input.activeTodayCommutes) {
      lines.push("");
      appendCommutePlanLines(
        lines,
        input.serviceDate,
        commute,
        input.plansByCommuteId.get(commute.id) ?? null,
        input.skippedCommuteIds.has(commute.id),
        input.now
      );
    }
  }

  const replyMarkup: TelegramInlineKeyboardMarkup = {
    inline_keyboard: [
      [
        {
          text: "Plan de hoy",
          callback_data: encodeInteractiveCallbackData({ type: "menu_hoy" })
        },
        {
          text: "Calcular llegada",
          callback_data: encodeInteractiveCallbackData({ type: "menu_llegada" })
        }
      ],
      [
        {
          text: "Mis rutas",
          callback_data: encodeInteractiveCallbackData({ type: "menu_rutas" })
        }
      ]
    ]
  };

  return { text: lines.join("\n"), replyMarkup };
}

/**
 * Formats the multi-commute selector for `/llegada` when multiple commutes exist.
 */
export function formatEtaSelectorMessage(
  commutes: readonly CommuteRow[],
  departureSec: number | null
): FormattedTelegramMessage {
  const timeLabel =
    departureSec === null ? "ahora" : `a las <code>${formatClockHHMM(departureSec)} COT</code>`;
  const lines: string[] = [
    "<b>Calcular hora estimada de llegada</b>",
    `Salida: ${timeLabel}`,
    "",
    "Selecciona el viaje que quieres estimar:"
  ];

  const rows: TelegramInlineKeyboardButton[][] = [];
  for (const commute of commutes) {
    const statusSuffix = commute.enabled ? "" : " (Pausado)";
    lines.push(`- <b>${escapeTelegramHtml(commute.name)}</b>${statusSuffix}`);
    rows.push([
      {
        text: `${commute.name}${statusSuffix}`,
        callback_data: encodeInteractiveCallbackData({
          type: "commute_eta",
          commuteId: commute.id,
          departureSec
        })
      }
    ]);
  }

  lines.push("");
  lines.push("También puedes usar: <code>/llegada &lt;viaje&gt; [HH:MM]</code>");

  return {
    text: lines.join("\n"),
    replyMarkup: { inline_keyboard: rows }
  };
}

/**
 * Formats a clear Spanish usage hint for `/llegada` parsing errors.
 */
export function formatEtaErrorMessage(
  parsed: Extract<ParseEtaArgsResult, { ok: false }>,
  allCommutes: readonly CommuteRow[]
): FormattedTelegramMessage {
  const lines: string[] = [];

  if (parsed.reason === "no_commutes") {
    lines.push("No tienes viajes configurados todavía. Crea uno desde la aplicación web.");
    return { text: lines.join("\n") };
  }

  if (parsed.reason === "invalid_time") {
    lines.push(
      `Hora inválida: <code>${escapeTelegramHtml(parsed.rawTime ?? "")}</code>. Usa formato 24h <code>HH:MM</code> (ej: <code>07:30</code> o <code>17:45</code>).`
    );
  } else if (parsed.reason === "ambiguous_match") {
    const matchNames = (parsed.matches ?? [])
      .map((c) => `<code>${escapeTelegramHtml(c.name)}</code>`)
      .join(", ");
    lines.push(
      `Varios viajes coinciden con <code>${escapeTelegramHtml(parsed.query ?? "")}</code>: ${matchNames}.`
    );
    lines.push("Escribe un nombre más específico.");
  } else {
    lines.push(
      `No encontré ningún viaje que coincida con <code>${escapeTelegramHtml(parsed.query ?? "")}</code>.`
    );
  }

  if (allCommutes.length > 0) {
    const names = allCommutes.map((c) => `<code>${escapeTelegramHtml(c.name)}</code>`).join(", ");
    lines.push(`Viajes disponibles: ${names}`);
  }
  lines.push("Uso: <code>/llegada</code>, <code>/llegada 17:30</code> o <code>/llegada &lt;viaje&gt; [HH:MM]</code>.");

  return { text: lines.join("\n") };
}

function formatDayOffsetSuffix(dayOffset: number): string {
  return dayOffset > 0 ? ` (+${String(dayOffset)}d)` : "";
}

/**
 * Formats a deterministic `ForwardEtaResult` into a concise Colombian Spanish HTML reply
 * with quick-nudge inline buttons (`+15m`, `+30m`, `Ahora`).
 */
export function formatForwardEtaMessage(
  commute: Pick<CommuteRow, "id" | "name">,
  eta: ForwardEtaResult
): FormattedTelegramMessage {
  const safeName = escapeTelegramHtml(commute.name);
  const depClock = formatClockHHMM(eta.departureClock);
  const serviceLabel = formatServiceDayLabelEs(eta.serviceDay);
  const cicloviaNote = eta.serviceDay.defaultCicloviaActive ? " | Ciclovía" : "";
  const modeLabel = formatForwardEtaModeEs(eta.mode);

  const lines: string[] = [
    `<b>Llegada estimada: ${safeName}</b>`,
    `Salida: <code>${depClock} COT</code> | ${escapeTelegramHtml(serviceLabel)}${cicloviaNote} | [${modeLabel}]`
  ];

  if (eta.mode === "inactive_service" || eta.expectedArrivalClock === null) {
    lines.push("");
    lines.push("<b>Sin servicio activo en este horario.</b>");
    if (eta.inactiveReasons.length === 0) {
      lines.push("Uno o más tramos no operan a la hora seleccionada.");
    } else {
      for (const reason of eta.inactiveReasons) {
        const routeLabel = escapeTelegramHtml(
          reason.routeShortName ?? reason.routeId ?? `Tramo ${String(reason.seq)}`
        );
        lines.push(`- <b>${routeLabel}</b>: ${escapeTelegramHtml(reason.message)}`);
      }
    }
  } else {
    const expectedClock = formatClockHHMM(eta.expectedArrivalClock);
    const bufferedClock = formatClockHHMM(eta.bufferedArrivalClock);
    const safeClock = formatClockHHMM(eta.safeArrivalClock);
    const expectedDayNote = formatDayOffsetSuffix(eta.expectedArrivalDayOffset);
    const bufferedDayNote = formatDayOffsetSuffix(eta.bufferedArrivalDayOffset);
    const safeDayNote = formatDayOffsetSuffix(eta.safeArrivalDayOffset);

    lines.push("");
    lines.push(
      `<b>Llegada estimada:</b> <code>${expectedClock} COT</code>${expectedDayNote} (${formatMinutesEs(eta.totalExpectedMin)} min)`
    );
    lines.push(
      `<b>Con margen confiable:</b> <code>${bufferedClock} COT</code>${bufferedDayNote} (+${formatMinutesEs(eta.rssBufferMin)} min RSS)`
    );
    lines.push(
      `<b>Con colchón completo:</b> <code>${safeClock} COT</code>${safeDayNote} (${formatMinutesEs(eta.totalBudgetMin)} min total)`
    );

    if (eta.legs.length > 0) {
      lines.push("");
      lines.push("<b>Recorrido:</b>");
      for (const leg of eta.legs) {
        const start = formatClockHHMM(leg.startClock);
        const end = formatClockHHMM(leg.endClock);
        const endDayNote = formatDayOffsetSuffix(leg.endDayOffset);
        if (leg.legType === "walk") {
          lines.push(
            `<code>${start} -> ${end}</code>${endDayNote} Caminata (${formatMinutesEs(leg.travelMeanMin)} min)`
          );
        } else if (leg.legType === "transfer") {
          lines.push(
            `<code>${start} -> ${end}</code>${endDayNote} Trasbordo (${formatMinutesEs(leg.travelMeanMin)} min)`
          );
        } else {
          const routeLabel = escapeTelegramHtml(
            leg.routeShortName ?? leg.routeId ?? `Tramo ${String(leg.seq)}`
          );
          if (!leg.operates) {
            lines.push(`<code>${start}</code> ${routeLabel} (sin servicio)`);
          } else {
            lines.push(
              `<code>${start} -> ${end}</code>${endDayNote} ${routeLabel} (${formatMinutesEs(leg.waitMeanMin)}m esp + ${formatMinutesEs(leg.travelMeanMin)}m viaje)`
            );
          }
        }
      }
    }
  }

  const plus15Sec = (eta.departureSec + 15 * 60) % SECONDS_PER_DAY;
  const plus30Sec = (eta.departureSec + 30 * 60) % SECONDS_PER_DAY;

  const replyMarkup: TelegramInlineKeyboardMarkup = {
    inline_keyboard: [
      [
        {
          text: "+15m",
          callback_data: encodeInteractiveCallbackData({
            type: "commute_eta",
            commuteId: commute.id,
            departureSec: plus15Sec
          })
        },
        {
          text: "+30m",
          callback_data: encodeInteractiveCallbackData({
            type: "commute_eta",
            commuteId: commute.id,
            departureSec: plus30Sec
          })
        },
        {
          text: "Ahora",
          callback_data: encodeInteractiveCallbackData({
            type: "commute_eta",
            commuteId: commute.id,
            departureSec: null
          })
        }
      ],
      [
        {
          text: "Plan de hoy",
          callback_data: encodeInteractiveCallbackData({ type: "menu_hoy" })
        },
        {
          text: "Mis rutas",
          callback_data: encodeInteractiveCallbackData({ type: "menu_rutas" })
        }
      ]
    ]
  };

  return { text: lines.join("\n"), replyMarkup };
}

/**
 * Formats a single commute's plan view (used by the `Ver plan` inline button).
 */
export function formatSingleCommutePlanMessage(
  input: SingleCommutePlanViewInput
): FormattedTelegramMessage {
  const dayName = formatDayOfWeekEs(input.serviceDay.dayOfWeek);
  const serviceLabel = formatServiceDayLabelEs(input.serviceDay);
  const cicloviaNote = input.serviceDay.defaultCicloviaActive
    ? " | Ciclovía activa (07:00-14:00)"
    : "";

  const lines: string[] = [
    `<b>Detalle del viaje</b> (<code>${escapeTelegramHtml(input.serviceDate)}</code>)`,
    `Servicio: <b>${escapeTelegramHtml(dayName)} - ${escapeTelegramHtml(serviceLabel)}</b>${cicloviaNote}`,
    ""
  ];

  const isScheduledToday = isCommuteActiveOnDay(
    input.commute.active_days_mask,
    input.serviceDay.dayOfWeek
  );

  const isForwardCommute =
    input.commute.schedule_mode === "forward" && input.commute.target_departure_sec !== null;
  const anchorLine = isForwardCommute
    ? `  Salida programada: <code>${formatClockHHMM(input.commute.target_departure_sec)}</code>`
    : `  Llegada objetivo: <code>${formatClockHHMM(input.commute.target_arrival_sec)}</code>`;

  if (!input.commute.enabled) {
    lines.push(`<b>${escapeTelegramHtml(input.commute.name)}</b> [PAUSADO]`);
    lines.push(anchorLine);
    lines.push(`  Días: <code>${formatActiveDaysMaskEs(input.commute.active_days_mask)}</code>`);
    lines.push(`  Alerta: <code>${escapeTelegramHtml(formatAlertRuleEs(input.commute))}</code>`);
    lines.push("  Este viaje está pausado. Actívalo desde <code>/rutas</code> para recibir alertas.");
  } else if (!isScheduledToday) {
    lines.push(`<b>${escapeTelegramHtml(input.commute.name)}</b> [ACTIVO]`);
    lines.push(anchorLine);
    lines.push(`  Días: <code>${formatActiveDaysMaskEs(input.commute.active_days_mask)}</code>`);
    lines.push(`  Alerta: <code>${escapeTelegramHtml(formatAlertRuleEs(input.commute))}</code>`);
    lines.push(
      `  Este viaje no está programado para hoy (${escapeTelegramHtml(dayName)}, ${escapeTelegramHtml(serviceLabel)}).`
    );
  } else {
    appendCommutePlanLines(
      lines,
      input.serviceDate,
      input.commute,
      input.plan,
      input.skippedToday,
      input.now
    );
  }

  const replyMarkup: TelegramInlineKeyboardMarkup = {
    inline_keyboard: [
      [
        {
          text: input.commute.enabled ? "Pausar" : "Activar",
          callback_data: encodeInteractiveCallbackData({
            type: "commute_toggle",
            commuteId: input.commute.id
          })
        },
        {
          text: "-15m",
          callback_data: encodeInteractiveCallbackData({
            type: "commute_adjust_arrival",
            commuteId: input.commute.id,
            deltaMin: -15
          })
        },
        {
          text: "+15m",
          callback_data: encodeInteractiveCallbackData({
            type: "commute_adjust_arrival",
            commuteId: input.commute.id,
            deltaMin: 15
          })
        }
      ],
      [
        {
          text: "Plan de hoy",
          callback_data: encodeInteractiveCallbackData({ type: "menu_hoy" })
        },
        {
          text: "Mis rutas",
          callback_data: encodeInteractiveCallbackData({ type: "menu_rutas" })
        }
      ]
    ]
  };

  return { text: lines.join("\n"), replyMarkup };
}

/**
 * Formats the `/rutas` commute list and per-commute quick-control inline keyboard.
 */
export function formatCommutesListMessage(
  commutes: readonly CommuteRow[]
): FormattedTelegramMessage {
  if (commutes.length === 0) {
    return {
      text: "<b>Tus viajes</b>\n\nNo tienes viajes configurados todavía. Crea uno desde la aplicación web.",
      replyMarkup: {
        inline_keyboard: [
          [
            {
              text: "Plan de hoy",
              callback_data: encodeInteractiveCallbackData({ type: "menu_hoy" })
            }
          ]
        ]
      }
    };
  }

  const lines: string[] = ["<b>Tus viajes</b>"];
  const keyboardRows: TelegramInlineKeyboardButton[][] = [];
  const multiple = commutes.length > 1;

  commutes.forEach((commute, index) => {
    const num = index + 1;
    const statusLabel = commute.enabled ? "ACTIVO" : "PAUSADO";
    const isForward = commute.schedule_mode === "forward" && commute.target_departure_sec !== null;
    const anchorLabel = isForward ? "Salida" : "Llegada";
    const anchorClock = formatClockHHMM(
      isForward ? commute.target_departure_sec : commute.target_arrival_sec
    );
    const daysLabel = formatActiveDaysMaskEs(commute.active_days_mask);

    lines.push("");
    lines.push(
      `${String(num)}. <b>${escapeTelegramHtml(commute.name)}</b> [${statusLabel}]`
    );
    lines.push(`   ${anchorLabel}: <code>${anchorClock}</code> | Días: <code>${daysLabel}</code>`);
    lines.push(`   Alerta: <code>${escapeTelegramHtml(formatAlertRuleEs(commute))}</code>`);

    const toggleBase = commute.enabled ? "Pausar" : "Activar";
    const toggleLabel = multiple ? `#${String(num)} ${toggleBase}` : toggleBase;

    keyboardRows.push([
      {
        text: toggleLabel,
        callback_data: encodeInteractiveCallbackData({
          type: "commute_toggle",
          commuteId: commute.id
        })
      },
      {
        text: "-15m",
        callback_data: encodeInteractiveCallbackData({
          type: "commute_adjust_arrival",
          commuteId: commute.id,
          deltaMin: -15
        })
      },
      {
        text: "+15m",
        callback_data: encodeInteractiveCallbackData({
          type: "commute_adjust_arrival",
          commuteId: commute.id,
          deltaMin: 15
        })
      },
      {
        text: "Ver plan",
        callback_data: encodeInteractiveCallbackData({
          type: "commute_plan",
          commuteId: commute.id
        })
      }
    ]);
  });

  keyboardRows.push([
    {
      text: "Plan de hoy",
      callback_data: encodeInteractiveCallbackData({ type: "menu_hoy" })
    },
    {
      text: "Alertas",
      callback_data: encodeInteractiveCallbackData({ type: "menu_notif" })
    }
  ]);

  return {
    text: lines.join("\n"),
    replyMarkup: { inline_keyboard: keyboardRows }
  };
}

function appendAvailableCommuteNames(lines: string[], commutes: readonly CommuteRow[]): void {
  if (commutes.length === 0) {
    return;
  }
  lines.push("");
  lines.push("Viajes disponibles:");
  for (const commute of commutes) {
    const isForward = commute.schedule_mode === "forward" && commute.target_departure_sec !== null;
    const clock = formatClockHHMM(
      isForward ? commute.target_departure_sec : commute.target_arrival_sec
    );
    lines.push(`- ${escapeTelegramHtml(commute.name)} (<code>${clock}</code>)`);
  }
}

/**
 * Formats the `/notif` overview listing each commute's alert rule, computed alert clock
 * for today (when scheduled), and compact inline controls (`-5m`, `+5m`, `Auto`).
 */
export function formatNotifOverviewMessage(
  input: NotifOverviewViewInput
): FormattedTelegramMessage {
  if (input.commutes.length === 0) {
    return {
      text: "<b>Alertas programadas</b>\n\nNo tienes viajes configurados todavía. Crea uno desde la aplicación web.",
      replyMarkup: {
        inline_keyboard: [
          [
            {
              text: "Plan de hoy",
              callback_data: encodeInteractiveCallbackData({ type: "menu_hoy" })
            }
          ]
        ]
      }
    };
  }

  const lines: string[] = [
    `<b>Alertas programadas</b> (<code>${escapeTelegramHtml(input.serviceDate)}</code>)`
  ];
  const keyboardRows: TelegramInlineKeyboardButton[][] = [];
  const multiple = input.commutes.length > 1;
  const nowMs = input.now.getTime();
  const dayName = formatDayOfWeekEs(input.serviceDay.dayOfWeek);

  input.commutes.forEach((commute, index) => {
    const num = index + 1;
    const statusLabel = commute.enabled ? "ACTIVO" : "PAUSADO";
    const ruleLabel = formatAlertRuleEs(commute);
    const isScheduledToday = isCommuteActiveOnDay(
      commute.active_days_mask,
      input.serviceDay.dayOfWeek
    );
    const plan = input.plansByCommuteId.get(commute.id) ?? null;

    lines.push("");
    lines.push(
      `${String(num)}. <b>${escapeTelegramHtml(commute.name)}</b> [${statusLabel}]`
    );
    lines.push(`   Regla: <code>${escapeTelegramHtml(ruleLabel)}</code>`);

    if (!commute.enabled) {
      lines.push("   Hoy: Viaje pausado (sin alertas hasta activarlo).");
    } else if (!isScheduledToday) {
      lines.push(`   Hoy: No programado (${escapeTelegramHtml(dayName)}).`);
    } else if (!plan) {
      lines.push("   Hoy: Sin plan calculado todavía.");
    } else if (plan.mode === "inactive_service") {
      lines.push("   Hoy: Sin servicio en uno o más tramos.");
    } else {
      const computed = computeScheduledAlertAt({
        serviceDate: input.serviceDate,
        computedLeaveAt: new Date(plan.computed_leave_at),
        alertLeadMin: commute.alert_lead_min,
        alertFixedSec: commute.alert_fixed_sec
      });
      const leaveClock = extractPlanSummary(plan).recommendedLeaveClock ?? "--:--";
      const dayNote = computed.scheduledAlertDayOffset < 0 ? " (día anterior)" : "";
      const graceCutoffMs =
        computed.scheduledAlertAt.getTime() + DEPARTURE_ALERT_GRACE_MIN * 60_000;
      const pastNote = nowMs > graceCutoffMs ? " (ya pasó hoy)" : "";
      lines.push(
        `   Alerta hoy: <code>${computed.scheduledAlertClock} COT</code>${dayNote}${pastNote} (salida <code>${leaveClock}</code>)`
      );
    }

    const minusLabel = multiple ? `#${String(num)} -5m` : "-5m";
    keyboardRows.push([
      {
        text: minusLabel,
        callback_data: encodeInteractiveCallbackData({
          type: "commute_adjust_alert_lead",
          commuteId: commute.id,
          deltaMin: -5
        })
      },
      {
        text: "+5m",
        callback_data: encodeInteractiveCallbackData({
          type: "commute_adjust_alert_lead",
          commuteId: commute.id,
          deltaMin: 5
        })
      },
      {
        text: "Auto",
        callback_data: encodeInteractiveCallbackData({
          type: "commute_reset_alert_auto",
          commuteId: commute.id
        })
      }
    ]);
  });

  lines.push("");
  if (multiple) {
    lines.push(
      "Uso: <code>/notif &lt;viaje&gt; &lt;min|HH:MM|auto&gt;</code> (ej: <code>/notif Morning 20</code> o <code>/notif Morning 07:15</code>)"
    );
  } else {
    lines.push(
      "Uso: <code>/notif &lt;min|HH:MM|auto&gt;</code> (ej: <code>/notif 20</code>, <code>/notif 07:15</code> o <code>/notif auto</code>)"
    );
  }

  keyboardRows.push([
    {
      text: "Plan de hoy",
      callback_data: encodeInteractiveCallbackData({ type: "menu_hoy" })
    },
    {
      text: "Mis rutas",
      callback_data: encodeInteractiveCallbackData({ type: "menu_rutas" })
    }
  ]);

  return {
    text: lines.join("\n"),
    replyMarkup: { inline_keyboard: keyboardRows }
  };
}

export function formatNotifErrorMessage(
  result: Extract<ParseNotifArgsResult, { ok: false }>,
  allCommutes: readonly CommuteRow[]
): FormattedTelegramMessage {
  const lines: string[] = [];

  switch (result.reason) {
    case "no_commutes":
      lines.push("No tienes viajes configurados todavía. Crea uno desde la aplicación web.");
      return { text: lines.join("\n") };

    case "invalid_time":
      lines.push(
        `Hora inválida: <code>${escapeTelegramHtml(result.rawValue ?? "")}</code>. Usa formato 24h <code>HH:MM</code> (00:00 a 23:59).`
      );
      break;

    case "invalid_minutes":
      lines.push(
        `Anticipación inválida: <code>${escapeTelegramHtml(result.rawValue ?? "")}</code>. Usa un entero entre <code>0</code> y <code>180</code> minutos.`
      );
      break;

    case "missing_query":
      lines.push("Tienes varios viajes. Indica el nombre del viaje y el ajuste de alerta.");
      break;

    case "ambiguous_match":
      lines.push(
        `Coincidencia ambigua para <code>${escapeTelegramHtml(result.query ?? "")}</code>. Especifica un poco más el nombre.`
      );
      if (result.matches && result.matches.length > 0) {
        lines.push("");
        lines.push("Coincidencias:");
        for (const match of result.matches) {
          lines.push(`- ${escapeTelegramHtml(match.name)}`);
        }
      }
      lines.push("");
      lines.push(
        "Uso: <code>/notif &lt;viaje&gt; &lt;min|HH:MM|auto&gt;</code> (ej: <code>/notif Morning 20</code> o <code>/notif Morning 07:15</code>)"
      );
      return { text: lines.join("\n") };

    case "not_found":
      lines.push(
        `No se encontró ningún viaje que coincida con <code>${escapeTelegramHtml(result.query ?? "")}</code>.`
      );
      break;

    case "invalid_format":
      lines.push("Formato inválido para ajustar la alerta.");
      break;
  }

  lines.push("");
  if (allCommutes.length === 1) {
    lines.push(
      "Uso: <code>/notif &lt;min|HH:MM|auto&gt;</code> o <code>/notif &lt;viaje&gt; &lt;min|HH:MM|auto&gt;</code> (ej: <code>/notif 20</code>, <code>/notif 07:15</code>, <code>/notif auto</code>)"
    );
  } else {
    lines.push(
      "Uso: <code>/notif &lt;viaje&gt; &lt;min|HH:MM|auto&gt;</code> (ej: <code>/notif Morning 20</code>, <code>/notif Morning 07:15</code>, <code>/notif Morning auto</code>)"
    );
  }

  appendAvailableCommuteNames(lines, allCommutes);
  return { text: lines.join("\n") };
}

export function formatNotifUpdatedMessage(params: {
  commute: CommuteRow;
  serviceDate: string;
  serviceDay: ServiceDayInfo;
  plan: CommutePlanTodayRow | null;
  now: Date;
}): FormattedTelegramMessage {
  const safeName = escapeTelegramHtml(params.commute.name);
  const ruleLabel = formatAlertRuleEs(params.commute);
  const isScheduledToday = isCommuteActiveOnDay(
    params.commute.active_days_mask,
    params.serviceDay.dayOfWeek
  );

  const lines: string[] = [
    `<b>Alerta actualizada</b> - ${safeName}`,
    `Regla actual: <code>${escapeTelegramHtml(ruleLabel)}</code>`
  ];

  if (!params.commute.enabled) {
    lines.push("Estado: <b>PAUSADO</b> (el cambio quedó guardado).");
  } else if (!isScheduledToday) {
    lines.push(
      `Nota: Este viaje no está programado para hoy (${escapeTelegramHtml(formatDayOfWeekEs(params.serviceDay.dayOfWeek))}). Aplicará en el próximo día activo.`
    );
  } else if (!params.plan) {
    lines.push("Nota: No hay plan calculado hoy. Revisa los tramos de este viaje en la web.");
  } else if (params.plan.mode === "inactive_service") {
    lines.push(
      "Nota: Hoy uno o más tramos no operan en este horario. La regla aplicará desde el próximo día activo."
    );
  } else {
    const computed = computeScheduledAlertAt({
      serviceDate: params.serviceDate,
      computedLeaveAt: new Date(params.plan.computed_leave_at),
      alertLeadMin: params.commute.alert_lead_min,
      alertFixedSec: params.commute.alert_fixed_sec
    });
    const dayNote = computed.scheduledAlertDayOffset < 0 ? " (día anterior)" : "";
    const graceCutoffMs =
      computed.scheduledAlertAt.getTime() + DEPARTURE_ALERT_GRACE_MIN * 60_000;
    const hasPassedToday = params.now.getTime() > graceCutoffMs;

    if (hasPassedToday) {
      lines.push(
        `Alerta para hoy: <code>${computed.scheduledAlertClock} COT</code>${dayNote} (esa hora ya pasó hoy; aplicará desde el próximo día activo).`
      );
    } else {
      lines.push(
        `Próxima alerta hoy: <code>${computed.scheduledAlertClock} COT</code>${dayNote}`
      );
    }
  }

  return {
    text: lines.join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: "-5m",
            callback_data: encodeInteractiveCallbackData({
              type: "commute_adjust_alert_lead",
              commuteId: params.commute.id,
              deltaMin: -5
            })
          },
          {
            text: "+5m",
            callback_data: encodeInteractiveCallbackData({
              type: "commute_adjust_alert_lead",
              commuteId: params.commute.id,
              deltaMin: 5
            })
          },
          {
            text: "Auto",
            callback_data: encodeInteractiveCallbackData({
              type: "commute_reset_alert_auto",
              commuteId: params.commute.id
            })
          }
        ],
        [
          {
            text: "Plan de hoy",
            callback_data: encodeInteractiveCallbackData({ type: "menu_hoy" })
          },
          {
            text: "Mis rutas",
            callback_data: encodeInteractiveCallbackData({ type: "menu_rutas" })
          }
        ]
      ]
    }
  };
}

export function formatArrivalTimeErrorMessage(
  result: Extract<ParseArrivalTimeResult, { ok: false }>,
  allCommutes: readonly CommuteRow[]
): FormattedTelegramMessage {
  const lines: string[] = [];

  switch (result.reason) {
    case "no_commutes":
      lines.push("No tienes viajes configurados todavía. Crea uno desde la aplicación web.");
      return { text: lines.join("\n") };

    case "invalid_time":
      lines.push(
        `Hora inválida: <code>${escapeTelegramHtml(result.rawTime ?? "")}</code>. Usa formato 24h <code>HH:MM</code> (00:00 a 23:59).`
      );
      break;

    case "missing_query":
      lines.push("Tienes varios viajes. Indica el nombre del viaje y la nueva hora.");
      break;

    case "ambiguous_match":
      lines.push(
        `Coincidencia ambigua para <code>${escapeTelegramHtml(result.query ?? "")}</code>. Especifica un poco más el nombre.`
      );
      if (result.matches && result.matches.length > 0) {
        lines.push("");
        lines.push("Coincidencias:");
        for (const match of result.matches) {
          lines.push(`- ${escapeTelegramHtml(match.name)}`);
        }
      }
      lines.push("");
      lines.push("Uso: <code>/hora &lt;viaje&gt; &lt;HH:MM&gt;</code> (ej: <code>/hora Oficina 09:30</code>)");
      return { text: lines.join("\n") };

    case "not_found":
      lines.push(
        `No se encontró ningún viaje que coincida con <code>${escapeTelegramHtml(result.query ?? "")}</code>.`
      );
      break;

    case "invalid_format":
      lines.push("Formato inválido para cambiar la hora objetivo del viaje.");
      break;
  }

  lines.push("");
  if (allCommutes.length === 1) {
    lines.push(
      "Uso: <code>/hora &lt;HH:MM&gt;</code> o <code>/hora &lt;viaje&gt; &lt;HH:MM&gt;</code> (ej: <code>/hora 09:30</code>)"
    );
  } else {
    lines.push(
      "Uso: <code>/hora &lt;viaje&gt; &lt;HH:MM&gt;</code> (ej: <code>/hora Morning 09:30</code>)"
    );
  }

  appendAvailableCommuteNames(lines, allCommutes);
  return { text: lines.join("\n") };
}

export function formatArrivalTimeUpdatedMessage(params: {
  commute: CommuteRow;
  oldArrivalSec: number;
  newArrivalSec: number;
  serviceDay: ServiceDayInfo;
  plan: CommutePlanTodayRow | null;
}): FormattedTelegramMessage {
  const oldClock = formatClockHHMM(params.oldArrivalSec);
  const newClock = formatClockHHMM(params.newArrivalSec);
  const safeName = escapeTelegramHtml(params.commute.name);
  const isForward = params.commute.schedule_mode === "forward";
  const isScheduledToday = isCommuteActiveOnDay(
    params.commute.active_days_mask,
    params.serviceDay.dayOfWeek
  );

  const lines: string[] = isForward
    ? [
        `<b>Hora de salida actualizada</b> - ${safeName}`,
        `Salida programada: <code>${oldClock}</code> -> <code>${newClock}</code>`
      ]
    : [
        `<b>Hora de llegada actualizada</b> - ${safeName}`,
        `Llegada objetivo: <code>${oldClock}</code> -> <code>${newClock}</code>`
      ];

  if (!params.commute.enabled) {
    lines.push("Estado: <b>PAUSADO</b> (el cambio quedó guardado).");
  } else if (!isScheduledToday) {
    lines.push(
      `Nota: Este viaje no está programado para hoy (${escapeTelegramHtml(formatDayOfWeekEs(params.serviceDay.dayOfWeek))}).`
    );
  } else if (params.plan) {
    const summary = extractPlanSummary(params.plan);
    const modeLabel = formatPlanModeEs(params.plan.mode);
    if (isForward || summary.isForward) {
      if (params.plan.mode === "inactive_service" || summary.expectedArrivalClock === null) {
        lines.push(`Llegada estimada: <code>Sin servicio</code> [${modeLabel}]`);
        lines.push("Uno o más tramos no operan en el nuevo horario.");
      } else {
        const expDayNote = formatDayOffsetSuffix(summary.expectedArrivalDayOffset);
        const safeDayNote = formatDayOffsetSuffix(summary.safeArrivalDayOffset);
        const safePart =
          summary.safeArrivalClock !== null
            ? ` | Con colchón: <code>${summary.safeArrivalClock}</code>${safeDayNote}`
            : "";
        lines.push(
          `Llegada estimada: <code>~${summary.expectedArrivalClock}</code>${expDayNote} [${modeLabel}]${safePart}`
        );
      }
    } else if (params.plan.mode === "inactive_service" || summary.recommendedLeaveClock === null) {
      lines.push(`Hora de salida recomendada: <code>Sin servicio</code> [${modeLabel}]`);
      lines.push("Uno o más tramos no operan en el nuevo horario.");
    } else {
      const dayNote = summary.previousDayOffset < 0 ? " (día anterior)" : "";
      const totalPart =
        summary.totalBudgetedMin !== null
          ? ` | Total: <code>${formatMinutesEs(summary.totalBudgetedMin)} min</code>`
          : "";
      lines.push(
        `Hora de salida recomendada: <code>${summary.recommendedLeaveClock}</code>${dayNote} [${modeLabel}]${totalPart}`
      );
    }
  }

  return {
    text: lines.join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: "Plan de hoy",
            callback_data: encodeInteractiveCallbackData({ type: "menu_hoy" })
          },
          {
            text: "Mis rutas",
            callback_data: encodeInteractiveCallbackData({ type: "menu_rutas" })
          }
        ]
      ]
    }
  };
}

/**
 * Registers the bot command menu via `setMyCommands` on startup (best-effort, non-fatal).
 */
export async function registerTelegramBotCommands(
  api: TelegramBotClient,
  logger?: WorkerLogger,
  signal?: AbortSignal
): Promise<boolean> {
  try {
    await api.setMyCommands({
      commands: TELEGRAM_BOT_COMMANDS,
      signal
    });
    logger?.info("telegram-poller", "Registered Telegram bot command menu", {
      commands: TELEGRAM_BOT_COMMANDS.map((c) => c.command)
    });
    return true;
  } catch (err: unknown) {
    if (signal?.aborted) {
      return false;
    }
    logger?.warn("telegram-poller", "Failed to register Telegram bot command menu (non-fatal)", {
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

async function resolveBogotaServiceContext(
  sql: DbSql,
  now: Date,
  userId: string
): Promise<{
  serviceDate: string;
  serviceDay: ServiceDayInfo;
}> {
  const bogota = toBogotaDateParts(now);
  const serviceDate = bogota.isoDate;
  const rawOverrides = await listHolidayOverrides(sql, userId);
  const holidayOverrides: HolidayOverride[] = rawOverrides.map((row) => ({
    holidayDate: row.holiday_date,
    isHoliday: row.is_holiday,
    reason: row.reason,
    cicloviaOverride: row.ciclovia_override
  }));
  const serviceDay = resolveServiceDay(serviceDate, holidayOverrides);
  return { serviceDate, serviceDay };
}

async function triggerEvaluatorRefresh(
  deps: InteractiveCommandDependencies,
  now: Date
): Promise<void> {
  if (deps.refreshEvaluator) {
    await deps.refreshEvaluator(now);
    return;
  }
  await runEvaluatorTick({ sql: deps.sql, logger: deps.logger }, now);
}

async function loadTodayPlansView(
  deps: InteractiveCommandDependencies,
  userId: string,
  now: Date
): Promise<TodayPlansViewInput> {
  const [{ serviceDate, serviceDay }, allCommutes] = await Promise.all([
    resolveBogotaServiceContext(deps.sql, now, userId),
    listAllCommutes(deps.sql, userId)
  ]);

  const activeTodayCommutes = allCommutes.filter(
    (commute) =>
      commute.enabled && isCommuteActiveOnDay(commute.active_days_mask, serviceDay.dayOfWeek)
  );

  if (activeTodayCommutes.length > 0) {
    try {
      await triggerEvaluatorRefresh(deps, now);
    } catch (err: unknown) {
      deps.logger?.warn("telegram-poller", "Evaluator refresh before /hoy failed; using latest persisted plans", {
        serviceDate,
        userId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  const [plans, skippedIds] = await Promise.all([
    listCommutePlansForDate(deps.sql, serviceDate, userId),
    listSkippedCommuteIdsForDate(deps.sql, serviceDate, userId)
  ]);

  const plansByCommuteId = new Map<string, CommutePlanTodayRow>();
  for (const plan of plans) {
    if (!plansByCommuteId.has(plan.commute_id)) {
      plansByCommuteId.set(plan.commute_id, plan);
    }
  }

  return {
    serviceDate,
    serviceDay,
    allCommutes,
    activeTodayCommutes,
    plansByCommuteId,
    skippedCommuteIds: new Set(skippedIds)
  };
}

async function loadNotifOverviewView(
  deps: InteractiveCommandDependencies,
  userId: string,
  now: Date,
  refreshIfActive: boolean
): Promise<NotifOverviewViewInput> {
  const [{ serviceDate, serviceDay }, commutes] = await Promise.all([
    resolveBogotaServiceContext(deps.sql, now, userId),
    listAllCommutes(deps.sql, userId)
  ]);

  const hasActiveToday = commutes.some(
    (commute) =>
      commute.enabled && isCommuteActiveOnDay(commute.active_days_mask, serviceDay.dayOfWeek)
  );

  if (refreshIfActive && hasActiveToday) {
    try {
      await triggerEvaluatorRefresh(deps, now);
    } catch (err: unknown) {
      deps.logger?.warn(
        "telegram-poller",
        "Evaluator refresh before /notif failed; using latest persisted plans",
        {
          serviceDate,
          userId,
          error: err instanceof Error ? err.message : String(err)
        }
      );
    }
  }

  const plans = await listCommutePlansForDate(deps.sql, serviceDate, userId);
  const plansByCommuteId = new Map<string, CommutePlanTodayRow>();
  for (const plan of plans) {
    if (!plansByCommuteId.has(plan.commute_id)) {
      plansByCommuteId.set(plan.commute_id, plan);
    }
  }

  return {
    serviceDate,
    serviceDay,
    commutes,
    plansByCommuteId,
    now
  };
}

async function sendHtmlMessage(
  api: TelegramBotClient,
  chatId: string,
  formatted: FormattedTelegramMessage
): Promise<void> {
  await api.sendMessage({
    chatId,
    text: formatted.text,
    parseMode: "HTML",
    replyMarkup: formatted.replyMarkup
  });
}

async function editOrSendHtmlMessage(
  deps: InteractiveCommandDependencies,
  chatId: string,
  messageId: number | undefined,
  formatted: FormattedTelegramMessage
): Promise<void> {
  if (messageId !== undefined) {
    try {
      await deps.api.editMessageText({
        chatId,
        messageId,
        text: formatted.text,
        parseMode: "HTML",
        replyMarkup: formatted.replyMarkup
      });
      return;
    } catch (err: unknown) {
      const isNotModified =
        err instanceof TelegramApiError &&
        err.statusCode === 400 &&
        err.description.toLowerCase().includes("message is not modified");
      if (isNotModified) {
        return;
      }
      deps.logger?.warn("telegram-poller", "Failed to edit interactive Telegram message; sending fresh message", {
        messageId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  await sendHtmlMessage(deps.api, chatId, formatted);
}

async function computeAndFormatCommuteEta(
  deps: InteractiveCommandDependencies,
  userId: string,
  commuteId: string,
  departureSec: number,
  now: Date
): Promise<
  | { ok: true; message: FormattedTelegramMessage; toast: string }
  | { ok: false; toast: string; message: FormattedTelegramMessage }
> {
  const bogota = toBogotaDateParts(now);
  const serviceDate = bogota.isoDate;
  const rawOverrides = await listHolidayOverrides(deps.sql, userId);
  const holidayOverrides: HolidayOverride[] = rawOverrides.map((row) => ({
    holidayDate: row.holiday_date,
    isHoliday: row.is_holiday,
    reason: row.reason,
    cicloviaOverride: row.ciclovia_override
  }));
  const serviceDay = resolveServiceDay(serviceDate, holidayOverrides);
  const ctx = await loadEvaluationContext(
    deps.sql,
    serviceDay.dayGroup,
    serviceDate,
    true,
    userId
  );

  const entry = ctx.commutes.find((item) => item.commute.id === commuteId);
  if (!entry) {
    return {
      ok: false,
      toast: "Viaje no encontrado.",
      message: {
        text: "No se encontró el viaje seleccionado. Usa <code>/rutas</code> para ver tus viajes."
      }
    };
  }

  const mappedLegs = mapCommuteLegsToSchedulerInput(entry, ctx.routesById);
  if (!mappedLegs.ok) {
    return {
      ok: false,
      toast: "Tramos incompletos en este viaje.",
      message: {
        text: `No se puede calcular la llegada para <b>${escapeTelegramHtml(entry.commute.name)}</b> porque sus tramos están incompletos. Revísalo en la web.`
      }
    };
  }

  const profileMap = buildProfileSnapshotMap(ctx.legProfiles);
  const calibrationMap = buildCalibrationSnapshotMap(ctx.calibrationStates);
  const clampedDepartureSec = Math.max(0, Math.min(SECONDS_PER_DAY - 1, Math.trunc(departureSec)));

  const eta = computeForwardEta(
    {
      departureSec: clampedDepartureSec,
      serviceDate,
      holidayOverrides,
      legs: mappedLegs.legs,
      safetyMarginMin: entry.commute.safety_margin_min,
      zSkew: Number(entry.commute.z_skew)
    },
    profileMap,
    calibrationMap
  );

  const depClock = formatClockHHMM(eta.departureClock);
  const toast =
    eta.mode === "inactive_service" || eta.expectedArrivalClock === null
      ? `${entry.commute.name}: sin servicio a las ${depClock}`
      : `${entry.commute.name}: salida ${depClock} -> llegada ${formatClockHHMM(eta.expectedArrivalClock)}`;

  return {
    ok: true,
    message: formatForwardEtaMessage(entry.commute, eta),
    toast
  };
}

export interface VincularCommandResult {
  linked: boolean;
  channelId: string | null;
}

/**
 * Handles the self-service `/vincular <CODE>` command, allowed even for not-yet-linked
 * chats ONLY when the code matches an active, unexpired, unused hash in
 * `public.telegram_pair_tokens`. Rejects invalid, expired, reused, or cross-user
 * attempts with a generic Colombian Spanish reply without leaking account details.
 */
export async function handleVincularCommand(
  deps: Pick<InteractiveCommandDependencies, "sql" | "api" | "logger">,
  chatInfo: TelegramPairingChatInfo,
  rawCode: string,
  now: Date = new Date()
): Promise<VincularCommandResult> {
  const code = rawCode.trim();
  if (code.length === 0) {
    await deps.api.sendMessage({
      chatId: chatInfo.chatId,
      text: VINCULAR_USAGE_REPLY
    });
    return { linked: false, channelId: null };
  }

  const linked = await consumeTelegramPairToken(deps.sql, code, chatInfo, now);
  if (linked) {
    deps.logger?.info("telegram-poller", "Completed self-service Telegram linking", {
      channelId: linked.id
    });
    await deps.api.sendMessage({
      chatId: chatInfo.chatId,
      text: VINCULAR_SUCCESS_REPLY
    });
    return { linked: true, channelId: linked.id };
  }

  deps.logger?.warn("telegram-poller", "Rejected invalid or expired Telegram /vincular attempt");
  await deps.api.sendMessage({
    chatId: chatInfo.chatId,
    text: VINCULAR_INVALID_REPLY
  });
  return { linked: false, channelId: null };
}

/**
 * Handles a verified user's interactive slash command (`/ayuda`, `/hoy`, `/llegada`, `/rutas`, `/hora`, `/notif`),
 * strictly scoped to `userId` resolved from `public.notification_channels`.
 */
export async function handleVerifiedInteractiveCommand(
  deps: InteractiveCommandDependencies,
  chatId: string,
  userId: string,
  command: Exclude<ParsedTelegramCommand, { kind: "pair" } | { kind: "link" } | { kind: "start" }>,
  now: Date
): Promise<void> {
  switch (command.kind) {
    case "help": {
      await sendHtmlMessage(deps.api, chatId, formatHelpMessage());
      return;
    }

    case "today": {
      const view = await loadTodayPlansView(deps, userId, now);
      await sendHtmlMessage(deps.api, chatId, formatTodayPlansMessage(view));
      return;
    }

    case "commutes": {
      const commutes = await listAllCommutes(deps.sql, userId);
      await sendHtmlMessage(deps.api, chatId, formatCommutesListMessage(commutes));
      return;
    }

    case "arrival_time": {
      const allCommutes = await listAllCommutes(deps.sql, userId);
      const parsed = parseArrivalTimeArgs(command.args, allCommutes);
      if (!parsed.ok) {
        await sendHtmlMessage(
          deps.api,
          chatId,
          formatArrivalTimeErrorMessage(parsed, allCommutes)
        );
        return;
      }

      const isForward = parsed.commute.schedule_mode === "forward";
      const oldSec =
        isForward && parsed.commute.target_departure_sec !== null
          ? parsed.commute.target_departure_sec
          : parsed.commute.target_arrival_sec;
      const updated = isForward
        ? await updateCommuteTargetDepartureSec(
            deps.sql,
            parsed.commute.id,
            parsed.targetArrivalSec,
            userId
          )
        : await updateCommuteTargetArrivalSec(
            deps.sql,
            parsed.commute.id,
            parsed.targetArrivalSec,
            userId
          );
      if (!updated) {
        await sendHtmlMessage(deps.api, chatId, {
          text: "No se encontró el viaje seleccionado. Usa <code>/rutas</code> para ver tus viajes."
        });
        return;
      }

      await triggerEvaluatorRefresh(deps, now);
      const { serviceDate, serviceDay } = await resolveBogotaServiceContext(
        deps.sql,
        now,
        userId
      );
      const plans = await listCommutePlansForDate(deps.sql, serviceDate, userId);
      const updatedPlan = plans.find((plan) => plan.commute_id === updated.id) ?? null;

      const newSec =
        isForward && updated.target_departure_sec !== null
          ? updated.target_departure_sec
          : updated.target_arrival_sec;

      await sendHtmlMessage(
        deps.api,
        chatId,
        formatArrivalTimeUpdatedMessage({
          commute: updated,
          oldArrivalSec: oldSec,
          newArrivalSec: newSec,
          serviceDay,
          plan: updatedPlan
        })
      );
      return;
    }

    case "notif": {
      const allCommutes = await listAllCommutes(deps.sql, userId);
      const parsed = parseNotifArgs(command.args, allCommutes);
      if (!parsed.ok) {
        await sendHtmlMessage(
          deps.api,
          chatId,
          formatNotifErrorMessage(parsed, allCommutes)
        );
        return;
      }

      if (parsed.kind === "list") {
        const view = await loadNotifOverviewView(deps, userId, now, true);
        await sendHtmlMessage(deps.api, chatId, formatNotifOverviewMessage(view));
        return;
      }

      const updateInput =
        parsed.action.mode === "lead"
          ? { alertLeadMin: parsed.action.alertLeadMin, alertFixedSec: null }
          : parsed.action.mode === "fixed"
            ? { alertFixedSec: parsed.action.alertFixedSec }
            : { alertFixedSec: null };

      const updated = await updateCommuteAlertTiming(
        deps.sql,
        parsed.commute.id,
        updateInput,
        userId
      );
      if (!updated) {
        await sendHtmlMessage(deps.api, chatId, {
          text: "No se encontró el viaje seleccionado. Usa <code>/rutas</code> para ver tus viajes."
        });
        return;
      }

      await triggerEvaluatorRefresh(deps, now);
      const { serviceDate, serviceDay } = await resolveBogotaServiceContext(
        deps.sql,
        now,
        userId
      );
      const plans = await listCommutePlansForDate(deps.sql, serviceDate, userId);
      const updatedPlan = plans.find((plan) => plan.commute_id === updated.id) ?? null;

      await sendHtmlMessage(
        deps.api,
        chatId,
        formatNotifUpdatedMessage({
          commute: updated,
          serviceDate,
          serviceDay,
          plan: updatedPlan,
          now
        })
      );
      return;
    }

    case "eta": {
      const allCommutes = await listAllCommutes(deps.sql, userId);
      const nowDepartureSec = toBogotaDateParts(now).secondsOfDay;
      const parsed = parseEtaArgs(command.args, allCommutes, nowDepartureSec);
      if (!parsed.ok) {
        await sendHtmlMessage(deps.api, chatId, formatEtaErrorMessage(parsed, allCommutes));
        return;
      }

      if (parsed.kind === "select") {
        await sendHtmlMessage(
          deps.api,
          chatId,
          formatEtaSelectorMessage(parsed.commutes, parsed.departureSec)
        );
        return;
      }

      const computed = await computeAndFormatCommuteEta(
        deps,
        userId,
        parsed.commute.id,
        parsed.departureSec,
        now
      );
      await sendHtmlMessage(deps.api, chatId, computed.message);
      return;
    }

    case "unknown": {
      await sendHtmlMessage(deps.api, chatId, {
        text: "Comando no reconocido. Usa <code>/ayuda</code> para ver los comandos disponibles."
      });
      return;
    }
  }
}

async function safeAnswerCallback(
  deps: InteractiveCommandDependencies,
  callbackQueryId: string,
  text: string
): Promise<void> {
  try {
    await deps.api.answerCallbackQuery({
      callbackQueryId,
      text
    });
  } catch (err: unknown) {
    deps.logger?.warn("telegram-poller", "Failed to answer interactive Telegram callback_query", {
      callbackQueryId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Handles a verified user's interactive inline callback (`menu:*` and `cm:*`),
 * strictly enforcing `userId` ownership on every commute read and mutation.
 */
export async function handleVerifiedInteractiveCallback(
  deps: InteractiveCommandDependencies,
  callbackQuery: TelegramCallbackQuery,
  chatId: string,
  userId: string,
  action: InteractiveCallbackAction,
  now: Date
): Promise<void> {
  const messageId = callbackQuery.message?.message_id;

  switch (action.type) {
    case "menu_hoy": {
      const view = await loadTodayPlansView(deps, userId, now);
      await safeAnswerCallback(deps, callbackQuery.id, "Plan de hoy actualizado.");
      await sendHtmlMessage(deps.api, chatId, formatTodayPlansMessage(view));
      return;
    }

    case "menu_rutas": {
      const commutes = await listAllCommutes(deps.sql, userId);
      await safeAnswerCallback(deps, callbackQuery.id, "Lista de viajes actualizada.");
      await sendHtmlMessage(deps.api, chatId, formatCommutesListMessage(commutes));
      return;
    }

    case "menu_notif": {
      const view = await loadNotifOverviewView(deps, userId, now, true);
      await safeAnswerCallback(deps, callbackQuery.id, "Alertas actualizadas.");
      await sendHtmlMessage(deps.api, chatId, formatNotifOverviewMessage(view));
      return;
    }

    case "menu_llegada": {
      const allCommutes = await listAllCommutes(deps.sql, userId);
      const nowDepartureSec = toBogotaDateParts(now).secondsOfDay;
      const parsed = parseEtaArgs("", allCommutes, nowDepartureSec);
      if (!parsed.ok) {
        await safeAnswerCallback(deps, callbackQuery.id, "No hay viajes configurados.");
        await sendHtmlMessage(deps.api, chatId, formatEtaErrorMessage(parsed, allCommutes));
        return;
      }
      if (parsed.kind === "select") {
        await safeAnswerCallback(deps, callbackQuery.id, "Selecciona un viaje.");
        await sendHtmlMessage(
          deps.api,
          chatId,
          formatEtaSelectorMessage(parsed.commutes, null)
        );
        return;
      }
      const computed = await computeAndFormatCommuteEta(
        deps,
        userId,
        parsed.commute.id,
        parsed.departureSec,
        now
      );
      await safeAnswerCallback(deps, callbackQuery.id, computed.toast);
      await sendHtmlMessage(deps.api, chatId, computed.message);
      return;
    }

    case "commute_eta": {
      const departureSec =
        action.departureSec === null ? toBogotaDateParts(now).secondsOfDay : action.departureSec;
      const computed = await computeAndFormatCommuteEta(
        deps,
        userId,
        action.commuteId,
        departureSec,
        now
      );
      await safeAnswerCallback(deps, callbackQuery.id, computed.toast);
      await editOrSendHtmlMessage(deps, chatId, messageId, computed.message);
      return;
    }

    case "commute_toggle": {
      const updated = await toggleCommuteEnabled(deps.sql, action.commuteId, userId);
      if (!updated) {
        await safeAnswerCallback(deps, callbackQuery.id, "Viaje no encontrado.");
        return;
      }

      if (!updated.enabled) {
        const bogotaDate = toBogotaDateParts(now).isoDate;
        await deletePendingOutboxForCommuteDate(deps.sql, updated.id, bogotaDate, userId);
      }
      await triggerEvaluatorRefresh(deps, now);
      const statusText = updated.enabled ? "ACTIVO" : "PAUSADO";
      await safeAnswerCallback(deps, callbackQuery.id, `${updated.name}: ${statusText}.`);

      const allCommutes = await listAllCommutes(deps.sql, userId);
      await editOrSendHtmlMessage(
        deps,
        chatId,
        messageId,
        formatCommutesListMessage(allCommutes)
      );
      return;
    }

    case "commute_adjust_arrival": {
      const existing = await getCommuteById(deps.sql, action.commuteId, userId);
      if (!existing) {
        await safeAnswerCallback(deps, callbackQuery.id, "Viaje no encontrado.");
        return;
      }

      const isForward =
        existing.schedule_mode === "forward" && existing.target_departure_sec !== null;
      const baseSec = isForward ? existing.target_departure_sec! : existing.target_arrival_sec;
      const nextSec = Math.max(
        0,
        Math.min(MAX_ARRIVAL_MINUTE_SEC, baseSec + action.deltaMin * 60)
      );
      const updated = isForward
        ? await updateCommuteTargetDepartureSec(deps.sql, existing.id, nextSec, userId)
        : await updateCommuteTargetArrivalSec(deps.sql, existing.id, nextSec, userId);
      if (!updated) {
        await safeAnswerCallback(deps, callbackQuery.id, "Viaje no encontrado.");
        return;
      }

      await triggerEvaluatorRefresh(deps, now);
      const { serviceDate } = await resolveBogotaServiceContext(deps.sql, now, userId);
      const plans = await listCommutePlansForDate(deps.sql, serviceDate, userId);
      const updatedPlan = plans.find((plan) => plan.commute_id === updated.id) ?? null;

      const newClock = formatClockHHMM(
        isForward && updated.target_departure_sec !== null
          ? updated.target_departure_sec
          : updated.target_arrival_sec
      );
      let toast = isForward
        ? `${updated.name}: salida ${newClock}`
        : `${updated.name}: llegada ${newClock}`;
      if (updated.enabled && updatedPlan && updatedPlan.mode !== "inactive_service") {
        const summary = extractPlanSummary(updatedPlan);
        if (isForward && summary.expectedArrivalClock) {
          toast = `${updated.name}: salida ${newClock} | llegada ~${summary.expectedArrivalClock}`;
        } else if (!isForward && summary.recommendedLeaveClock) {
          toast = `${updated.name}: llegada ${newClock} | salida ${summary.recommendedLeaveClock}`;
        }
      }
      await safeAnswerCallback(deps, callbackQuery.id, toast);

      const allCommutes = await listAllCommutes(deps.sql, userId);
      await editOrSendHtmlMessage(
        deps,
        chatId,
        messageId,
        formatCommutesListMessage(allCommutes)
      );
      return;
    }

    case "commute_plan": {
      const commute = await getCommuteById(deps.sql, action.commuteId, userId);
      if (!commute) {
        await safeAnswerCallback(deps, callbackQuery.id, "Viaje no encontrado.");
        return;
      }

      const { serviceDate, serviceDay } = await resolveBogotaServiceContext(
        deps.sql,
        now,
        userId
      );
      const isScheduledToday =
        commute.enabled && isCommuteActiveOnDay(commute.active_days_mask, serviceDay.dayOfWeek);

      if (isScheduledToday) {
        try {
          await triggerEvaluatorRefresh(deps, now);
        } catch (err: unknown) {
          deps.logger?.warn("telegram-poller", "Evaluator refresh before cm:plan failed", {
            commuteId: commute.id,
            userId,
            serviceDate,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }

      const [plans, skippedIds] = await Promise.all([
        listCommutePlansForDate(deps.sql, serviceDate, userId),
        listSkippedCommuteIdsForDate(deps.sql, serviceDate, userId)
      ]);
      const plan = plans.find((row) => row.commute_id === commute.id) ?? null;

      await safeAnswerCallback(deps, callbackQuery.id, `Plan de ${commute.name}.`);
      await sendHtmlMessage(
        deps.api,
        chatId,
        formatSingleCommutePlanMessage({
          serviceDate,
          serviceDay,
          commute,
          plan,
          skippedToday: skippedIds.includes(commute.id)
        })
      );
      return;
    }

    case "commute_adjust_alert_lead": {
      const existing = await getCommuteById(deps.sql, action.commuteId, userId);
      if (!existing) {
        await safeAnswerCallback(deps, callbackQuery.id, "Viaje no encontrado.");
        return;
      }

      const updateInput =
        existing.alert_fixed_sec !== null
          ? {
              alertFixedSec: Math.max(
                0,
                Math.min(MAX_ARRIVAL_MINUTE_SEC, existing.alert_fixed_sec + action.deltaMin * 60)
              )
            }
          : {
              alertLeadMin: Math.max(
                MIN_ALERT_LEAD_MIN,
                Math.min(MAX_ALERT_LEAD_MIN, existing.alert_lead_min + action.deltaMin)
              ),
              alertFixedSec: null
            };

      const updated = await updateCommuteAlertTiming(
        deps.sql,
        existing.id,
        updateInput,
        userId
      );
      if (!updated) {
        await safeAnswerCallback(deps, callbackQuery.id, "Viaje no encontrado.");
        return;
      }

      await triggerEvaluatorRefresh(deps, now);
      const view = await loadNotifOverviewView(deps, userId, now, false);
      const updatedPlan = view.plansByCommuteId.get(updated.id) ?? null;

      let toast = `${updated.name}: ${formatAlertRuleEs(updated)}`;
      if (updated.enabled && updatedPlan && updatedPlan.mode !== "inactive_service") {
        const computed = computeScheduledAlertAt({
          serviceDate: view.serviceDate,
          computedLeaveAt: new Date(updatedPlan.computed_leave_at),
          alertLeadMin: updated.alert_lead_min,
          alertFixedSec: updated.alert_fixed_sec
        });
        toast = `${updated.name}: ${formatAlertRuleEs(updated)} (${computed.scheduledAlertClock} COT)`;
      }
      await safeAnswerCallback(deps, callbackQuery.id, toast);
      await editOrSendHtmlMessage(deps, chatId, messageId, formatNotifOverviewMessage(view));
      return;
    }

    case "commute_reset_alert_auto": {
      const existing = await getCommuteById(deps.sql, action.commuteId, userId);
      if (!existing) {
        await safeAnswerCallback(deps, callbackQuery.id, "Viaje no encontrado.");
        return;
      }

      const updated = await updateCommuteAlertTiming(
        deps.sql,
        existing.id,
        {
          alertFixedSec: null
        },
        userId
      );
      if (!updated) {
        await safeAnswerCallback(deps, callbackQuery.id, "Viaje no encontrado.");
        return;
      }

      await triggerEvaluatorRefresh(deps, now);
      const view = await loadNotifOverviewView(deps, userId, now, false);
      const updatedPlan = view.plansByCommuteId.get(updated.id) ?? null;

      let toast = `${updated.name}: Automático (${formatAlertRuleEs(updated)})`;
      if (updated.enabled && updatedPlan && updatedPlan.mode !== "inactive_service") {
        const computed = computeScheduledAlertAt({
          serviceDate: view.serviceDate,
          computedLeaveAt: new Date(updatedPlan.computed_leave_at),
          alertLeadMin: updated.alert_lead_min,
          alertFixedSec: updated.alert_fixed_sec
        });
        toast = `${updated.name}: Auto ${updated.alert_lead_min}m (${computed.scheduledAlertClock} COT)`;
      }
      await safeAnswerCallback(deps, callbackQuery.id, toast);
      await editOrSendHtmlMessage(deps, chatId, messageId, formatNotifOverviewMessage(view));
      return;
    }
  }
}
