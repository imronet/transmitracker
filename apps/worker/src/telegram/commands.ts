import {
  formatSecondsToClock,
  resolveServiceDay,
  toBogotaDateParts,
  type HolidayOverride,
  type InactiveLegReason,
  type ScheduleResult,
  type ServiceDayInfo
} from "@transmitracker/core";
import {
  getCommuteById,
  listAllCommutes,
  listCommutePlansForDate,
  listHolidayOverrides,
  listSkippedCommuteIdsForDate,
  toggleCommuteEnabled,
  updateCommuteTargetArrivalSec,
  type CommutePlanTodayRow,
  type CommuteRow,
  type DbSql,
  type PlanMode
} from "@transmitracker/db";
import { isCommuteActiveOnDay, runEvaluatorTick } from "../evaluator.js";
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

export const TELEGRAM_BOT_COMMANDS: readonly TelegramBotCommand[] = [
  { command: "hoy", description: "Ver hora recomendada de salida de hoy" },
  { command: "rutas", description: "Ver, pausar o activar tus viajes" },
  {
    command: "hora",
    description: "Cambiar hora objetivo de llegada (ej: /hora Morning 09:30)"
  },
  { command: "ayuda", description: "Mostrar comandos disponibles" }
] as const;

export const UNAUTHORIZED_CHAT_REPLY =
  "Acceso no autorizado. Este chat no está vinculado a TransMiTracker. Vincula tu cuenta con /pair <CÓDIGO> o /start <CÓDIGO>.";

const COMMAND_PATTERN = /^\/([a-zA-Z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/;
const STRICT_HHMM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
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
  | { kind: "start"; code: string }
  | { kind: "help" }
  | { kind: "today" }
  | { kind: "commutes" }
  | { kind: "arrival_time"; args: string }
  | { kind: "unknown"; command: string };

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
}

export interface SingleCommutePlanViewInput {
  serviceDate: string;
  serviceDay: ServiceDayInfo;
  commute: CommuteRow;
  plan: CommutePlanTodayRow | null;
  skippedToday: boolean;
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

  const normalizedQuery = normalizeSearchToken(query);
  if (normalizedQuery.length === 0) {
    return { ok: false, reason: "invalid_format" };
  }

  const exactMatches = commutes.filter(
    (commute) => normalizeSearchToken(commute.name) === normalizedQuery
  );
  if (exactMatches.length === 1) {
    return {
      ok: true,
      commute: exactMatches[0]!,
      timeClock: timeToken,
      targetArrivalSec
    };
  }

  const substringMatches = commutes.filter((commute) =>
    normalizeSearchToken(commute.name).includes(normalizedQuery)
  );
  if (substringMatches.length === 1) {
    return {
      ok: true,
      commute: substringMatches[0]!,
      timeClock: timeToken,
      targetArrivalSec
    };
  }
  if (substringMatches.length > 1) {
    return {
      ok: false,
      reason: "ambiguous_match",
      query,
      matches: substringMatches
    };
  }

  return {
    ok: false,
    reason: "not_found",
    query
  };
}

interface ParsedPlanSummary {
  recommendedLeaveClock: string | null;
  previousDayOffset: number;
  totalBudgetedMin: number | null;
  legSummaries: string[];
  inactiveReasons: InactiveLegReason[];
}

function extractPlanSummary(plan: CommutePlanTodayRow): ParsedPlanSummary {
  const raw = plan.breakdown_json as Partial<ScheduleResult> & Record<string, unknown>;
  const leaveClock =
    typeof raw.recommendedLeaveClock === "string" && raw.recommendedLeaveClock.length >= 5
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

  const totalBudgetedMin =
    typeof raw.totalBudgetedMin === "number" && Number.isFinite(raw.totalBudgetedMin)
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
    recommendedLeaveClock: leaveClock,
    previousDayOffset,
    totalBudgetedMin,
    legSummaries,
    inactiveReasons
  };
}

function appendCommutePlanLines(
  lines: string[],
  commute: CommuteRow,
  plan: CommutePlanTodayRow | null,
  skippedToday: boolean
): void {
  const safeName = escapeTelegramHtml(commute.name);
  const arrivalClock = formatClockHHMM(commute.target_arrival_sec);
  const skippedSuffix = skippedToday ? " (Omitido hoy)" : "";

  if (!plan) {
    lines.push(`<b>${safeName}</b> [Sin plan]${skippedSuffix}`);
    lines.push(`  Llegada objetivo: <code>${arrivalClock}</code>`);
    lines.push("  No hay plan calculado hoy. Revisa los tramos de este viaje en la web.");
    return;
  }

  const modeLabel = formatPlanModeEs(plan.mode);
  const summary = extractPlanSummary(plan);

  lines.push(`<b>${safeName}</b> [${modeLabel}]${skippedSuffix}`);

  if (plan.mode === "inactive_service" || summary.recommendedLeaveClock === null) {
    lines.push("  Hora de salida recomendada: <code>Sin servicio</code>");
    lines.push(`  Llegada objetivo: <code>${arrivalClock}</code>`);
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

  if (summary.legSummaries.length > 0) {
    const joined = summary.legSummaries.map(escapeTelegramHtml).join(" -> ");
    lines.push(`  Tramos: ${joined}`);
  }
}

/**
 * Formats the `/ayuda` help menu and quick-action inline keyboard.
 */
export function formatHelpMessage(): FormattedTelegramMessage {
  const lines = [
    "<b>TransMiTracker - Comandos disponibles</b>",
    "",
    "<code>/hoy</code> - Ver hora recomendada de salida de hoy",
    "<code>/rutas</code> - Ver, pausar o activar tus viajes",
    "<code>/hora &lt;viaje&gt; &lt;HH:MM&gt;</code> - Cambiar hora objetivo de llegada (ej: <code>/hora Oficina 09:30</code>)",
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
        commute,
        input.plansByCommuteId.get(commute.id) ?? null,
        input.skippedCommuteIds.has(commute.id)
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

  if (!input.commute.enabled) {
    lines.push(`<b>${escapeTelegramHtml(input.commute.name)}</b> [PAUSADO]`);
    lines.push(`  Llegada objetivo: <code>${formatClockHHMM(input.commute.target_arrival_sec)}</code>`);
    lines.push(`  Días: <code>${formatActiveDaysMaskEs(input.commute.active_days_mask)}</code>`);
    lines.push("  Este viaje está pausado. Actívalo desde <code>/rutas</code> para recibir alertas.");
  } else if (!isScheduledToday) {
    lines.push(`<b>${escapeTelegramHtml(input.commute.name)}</b> [ACTIVO]`);
    lines.push(`  Llegada objetivo: <code>${formatClockHHMM(input.commute.target_arrival_sec)}</code>`);
    lines.push(`  Días: <code>${formatActiveDaysMaskEs(input.commute.active_days_mask)}</code>`);
    lines.push(
      `  Este viaje no está programado para hoy (${escapeTelegramHtml(dayName)}, ${escapeTelegramHtml(serviceLabel)}).`
    );
  } else {
    appendCommutePlanLines(lines, input.commute, input.plan, input.skippedToday);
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
    const arrivalClock = formatClockHHMM(commute.target_arrival_sec);
    const daysLabel = formatActiveDaysMaskEs(commute.active_days_mask);

    lines.push("");
    lines.push(
      `${String(num)}. <b>${escapeTelegramHtml(commute.name)}</b> [${statusLabel}]`
    );
    lines.push(`   Llegada: <code>${arrivalClock}</code> | Días: <code>${daysLabel}</code>`);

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
    lines.push(`- ${escapeTelegramHtml(commute.name)} (<code>${formatClockHHMM(commute.target_arrival_sec)}</code>)`);
  }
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
      lines.push("Formato inválido para cambiar la hora objetivo de llegada.");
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
  const isScheduledToday = isCommuteActiveOnDay(
    params.commute.active_days_mask,
    params.serviceDay.dayOfWeek
  );

  const lines: string[] = [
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
    if (params.plan.mode === "inactive_service" || summary.recommendedLeaveClock === null) {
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

async function resolveBogotaServiceContext(sql: DbSql, now: Date): Promise<{
  serviceDate: string;
  serviceDay: ServiceDayInfo;
}> {
  const bogota = toBogotaDateParts(now);
  const serviceDate = bogota.isoDate;
  const rawOverrides = await listHolidayOverrides(sql);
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
  now: Date
): Promise<TodayPlansViewInput> {
  const [{ serviceDate, serviceDay }, allCommutes] = await Promise.all([
    resolveBogotaServiceContext(deps.sql, now),
    listAllCommutes(deps.sql)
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
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  const [plans, skippedIds] = await Promise.all([
    listCommutePlansForDate(deps.sql, serviceDate),
    listSkippedCommuteIdsForDate(deps.sql, serviceDate)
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

/**
 * Handles a verified owner's interactive slash command (`/ayuda`, `/hoy`, `/rutas`, `/hora`, etc.).
 */
export async function handleVerifiedInteractiveCommand(
  deps: InteractiveCommandDependencies,
  chatId: string,
  command: Exclude<ParsedTelegramCommand, { kind: "pair" } | { kind: "start" }>,
  now: Date
): Promise<void> {
  switch (command.kind) {
    case "help": {
      await sendHtmlMessage(deps.api, chatId, formatHelpMessage());
      return;
    }

    case "today": {
      const view = await loadTodayPlansView(deps, now);
      await sendHtmlMessage(deps.api, chatId, formatTodayPlansMessage(view));
      return;
    }

    case "commutes": {
      const commutes = await listAllCommutes(deps.sql);
      await sendHtmlMessage(deps.api, chatId, formatCommutesListMessage(commutes));
      return;
    }

    case "arrival_time": {
      const allCommutes = await listAllCommutes(deps.sql);
      const parsed = parseArrivalTimeArgs(command.args, allCommutes);
      if (!parsed.ok) {
        await sendHtmlMessage(
          deps.api,
          chatId,
          formatArrivalTimeErrorMessage(parsed, allCommutes)
        );
        return;
      }

      const oldArrivalSec = parsed.commute.target_arrival_sec;
      const updated = await updateCommuteTargetArrivalSec(
        deps.sql,
        parsed.commute.id,
        parsed.targetArrivalSec
      );
      if (!updated) {
        await sendHtmlMessage(deps.api, chatId, {
          text: "No se encontró el viaje seleccionado. Usa <code>/rutas</code> para ver tus viajes."
        });
        return;
      }

      await triggerEvaluatorRefresh(deps, now);
      const { serviceDate, serviceDay } = await resolveBogotaServiceContext(deps.sql, now);
      const plans = await listCommutePlansForDate(deps.sql, serviceDate);
      const updatedPlan = plans.find((plan) => plan.commute_id === updated.id) ?? null;

      await sendHtmlMessage(
        deps.api,
        chatId,
        formatArrivalTimeUpdatedMessage({
          commute: updated,
          oldArrivalSec,
          newArrivalSec: updated.target_arrival_sec,
          serviceDay,
          plan: updatedPlan
        })
      );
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
 * Handles a verified owner's interactive inline callback (`menu:*` and `cm:*`).
 */
export async function handleVerifiedInteractiveCallback(
  deps: InteractiveCommandDependencies,
  callbackQuery: TelegramCallbackQuery,
  chatId: string,
  action: InteractiveCallbackAction,
  now: Date
): Promise<void> {
  const messageId = callbackQuery.message?.message_id;

  switch (action.type) {
    case "menu_hoy": {
      const view = await loadTodayPlansView(deps, now);
      await safeAnswerCallback(deps, callbackQuery.id, "Plan de hoy actualizado.");
      await sendHtmlMessage(deps.api, chatId, formatTodayPlansMessage(view));
      return;
    }

    case "menu_rutas": {
      const commutes = await listAllCommutes(deps.sql);
      await safeAnswerCallback(deps, callbackQuery.id, "Lista de viajes actualizada.");
      await sendHtmlMessage(deps.api, chatId, formatCommutesListMessage(commutes));
      return;
    }

    case "commute_toggle": {
      const updated = await toggleCommuteEnabled(deps.sql, action.commuteId);
      if (!updated) {
        await safeAnswerCallback(deps, callbackQuery.id, "Viaje no encontrado.");
        return;
      }

      await triggerEvaluatorRefresh(deps, now);
      const statusText = updated.enabled ? "ACTIVO" : "PAUSADO";
      await safeAnswerCallback(deps, callbackQuery.id, `${updated.name}: ${statusText}.`);

      const allCommutes = await listAllCommutes(deps.sql);
      await editOrSendHtmlMessage(
        deps,
        chatId,
        messageId,
        formatCommutesListMessage(allCommutes)
      );
      return;
    }

    case "commute_adjust_arrival": {
      const existing = await getCommuteById(deps.sql, action.commuteId);
      if (!existing) {
        await safeAnswerCallback(deps, callbackQuery.id, "Viaje no encontrado.");
        return;
      }

      const nextArrivalSec = Math.max(
        0,
        Math.min(MAX_ARRIVAL_MINUTE_SEC, existing.target_arrival_sec + action.deltaMin * 60)
      );
      const updated = await updateCommuteTargetArrivalSec(
        deps.sql,
        existing.id,
        nextArrivalSec
      );
      if (!updated) {
        await safeAnswerCallback(deps, callbackQuery.id, "Viaje no encontrado.");
        return;
      }

      await triggerEvaluatorRefresh(deps, now);
      const { serviceDate } = await resolveBogotaServiceContext(deps.sql, now);
      const plans = await listCommutePlansForDate(deps.sql, serviceDate);
      const updatedPlan = plans.find((plan) => plan.commute_id === updated.id) ?? null;

      const newClock = formatClockHHMM(updated.target_arrival_sec);
      let toast = `${updated.name}: llegada ${newClock}`;
      if (updated.enabled && updatedPlan && updatedPlan.mode !== "inactive_service") {
        const leaveClock = extractPlanSummary(updatedPlan).recommendedLeaveClock;
        if (leaveClock) {
          toast = `${updated.name}: llegada ${newClock} | salida ${leaveClock}`;
        }
      }
      await safeAnswerCallback(deps, callbackQuery.id, toast);

      const allCommutes = await listAllCommutes(deps.sql);
      await editOrSendHtmlMessage(
        deps,
        chatId,
        messageId,
        formatCommutesListMessage(allCommutes)
      );
      return;
    }

    case "commute_plan": {
      const commute = await getCommuteById(deps.sql, action.commuteId);
      if (!commute) {
        await safeAnswerCallback(deps, callbackQuery.id, "Viaje no encontrado.");
        return;
      }

      const { serviceDate, serviceDay } = await resolveBogotaServiceContext(deps.sql, now);
      const isScheduledToday =
        commute.enabled && isCommuteActiveOnDay(commute.active_days_mask, serviceDay.dayOfWeek);

      if (isScheduledToday) {
        try {
          await triggerEvaluatorRefresh(deps, now);
        } catch (err: unknown) {
          deps.logger?.warn("telegram-poller", "Evaluator refresh before cm:plan failed", {
            commuteId: commute.id,
            serviceDate,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }

      const [plans, skippedIds] = await Promise.all([
        listCommutePlansForDate(deps.sql, serviceDate),
        listSkippedCommuteIdsForDate(deps.sql, serviceDate)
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
  }
}
