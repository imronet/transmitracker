import type {
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup
} from "./api.js";

export const MAX_CALLBACK_DATA_BYTES = 64;

const CANONICAL_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMPACT_UUID_HEX_PATTERN = /^[0-9a-f]{32}$/i;
const POSITIVE_SEQ_PATTERN = /^[1-9][0-9]{0,2}$/;
const SIGNED_DELTA_MIN_PATTERN = /^[+-]?[1-9][0-9]{0,2}$/;
const COMPACT_HHMM_PATTERN = /^([01]\d|2[0-3])([0-5]\d)$/;

export type CallbackAction =
  | { type: "departed"; planId: string }
  | { type: "skipped"; planId: string }
  | { type: "arrived"; planId: string }
  | { type: "boarded"; planId: string; seq: number }
  | { type: "alighted"; planId: string; seq: number };

export type InteractiveCallbackAction =
  | { type: "menu_hoy" }
  | { type: "menu_rutas" }
  | { type: "menu_notif" }
  | { type: "menu_llegada" }
  | { type: "commute_toggle"; commuteId: string }
  | { type: "commute_adjust_arrival"; commuteId: string; deltaMin: number }
  | { type: "commute_plan"; commuteId: string }
  | { type: "commute_adjust_alert_lead"; commuteId: string; deltaMin: number }
  | { type: "commute_reset_alert_auto"; commuteId: string }
  | { type: "commute_eta"; commuteId: string; departureSec: number | null };

export interface TransitLegButtonDescriptor {
  seq: number;
  label: string;
}

/**
 * Enforces Telegram's hard 64-byte UTF-8 ceiling for `callback_data`.
 */
export function assertValidCallbackDataLength(data: string): string {
  const byteLength = Buffer.byteLength(data, "utf8");
  if (byteLength === 0 || byteLength > MAX_CALLBACK_DATA_BYTES) {
    throw new RangeError(
      `Telegram callback_data must be 1..${String(MAX_CALLBACK_DATA_BYTES)} UTF-8 bytes, got ${String(byteLength)} bytes.`
    );
  }
  return data;
}

function uuidToCompactHex(uuid: string): string {
  const trimmed = uuid.trim();
  if (!CANONICAL_UUID_PATTERN.test(trimmed)) {
    throw new RangeError(`Invalid canonical UUID for callback encoding: "${uuid}"`);
  }
  return trimmed.replace(/-/g, "").toLowerCase();
}

function compactHexToUuid(hex: string): string {
  const lower = hex.toLowerCase();
  return [
    lower.slice(0, 8),
    lower.slice(8, 12),
    lower.slice(12, 16),
    lower.slice(16, 20),
    lower.slice(20, 32)
  ].join("-");
}

function parseUuidOrCompactHex(raw: string): string | null {
  const trimmed = raw.trim();
  if (CANONICAL_UUID_PATTERN.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  if (COMPACT_UUID_HEX_PATTERN.test(trimmed)) {
    return compactHexToUuid(trimmed);
  }
  return null;
}

function validateDeltaMinutes(deltaMin: number): number {
  if (!Number.isInteger(deltaMin) || deltaMin === 0 || deltaMin < -180 || deltaMin > 180) {
    throw new RangeError(
      `Arrival adjustment deltaMin must be a non-zero integer in -180..180, received: ${String(deltaMin)}`
    );
  }
  return deltaMin;
}

function validateLegSeq(seq: number): number {
  if (!Number.isInteger(seq) || seq < 1 || seq > 999) {
    throw new RangeError(`Transit leg seq must be an integer 1..999, received: ${String(seq)}`);
  }
  return seq;
}

/**
 * Encodes a check-in callback action into the compact Telegram wire format
 * (strictly validated <= 64 UTF-8 bytes):
 * - `t:<planHex>:dep`      (38 bytes) -> Left Home
 * - `t:<planHex>:skp`      (38 bytes) -> Skip Today
 * - `t:<planHex>:arr`      (38 bytes) -> Arrived
 * - `t:<planHex>:b:<seq>`  (39-41 bytes) -> Boarded transit leg <seq>
 * - `t:<planHex>:a:<seq>`  (39-41 bytes) -> Alighted transit leg <seq>
 */
export function encodeCallbackData(action: CallbackAction): string {
  const planHex = uuidToCompactHex(action.planId);
  let encoded: string;

  switch (action.type) {
    case "departed":
      encoded = `t:${planHex}:dep`;
      break;
    case "skipped":
      encoded = `t:${planHex}:skp`;
      break;
    case "arrived":
      encoded = `t:${planHex}:arr`;
      break;
    case "boarded":
      encoded = `t:${planHex}:b:${String(validateLegSeq(action.seq))}`;
      break;
    case "alighted":
      encoded = `t:${planHex}:a:${String(validateLegSeq(action.seq))}`;
      break;
  }

  return assertValidCallbackDataLength(encoded);
}

/**
 * Decodes a compact Telegram `callback_data` string back into a canonical UUID
 * and strongly typed `CallbackAction`, or returns `null` if malformed.
 */
export function decodeCallbackData(raw: string): CallbackAction | null {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_CALLBACK_DATA_BYTES) {
    return null;
  }

  const parts = raw.split(":");
  if (parts[0] !== "t") {
    return null;
  }

  const planHex = parts[1];
  if (!planHex || !COMPACT_UUID_HEX_PATTERN.test(planHex)) {
    return null;
  }
  const planId = compactHexToUuid(planHex);

  if (parts.length === 3) {
    const code = parts[2];
    if (code === "dep") {
      return { type: "departed", planId };
    }
    if (code === "skp") {
      return { type: "skipped", planId };
    }
    if (code === "arr") {
      return { type: "arrived", planId };
    }
    return null;
  }

  if (parts.length === 4) {
    const code = parts[2];
    const seqRaw = parts[3];
    if (!seqRaw || !POSITIVE_SEQ_PATTERN.test(seqRaw)) {
      return null;
    }
    const seq = Number(seqRaw);
    if (code === "b") {
      return { type: "boarded", planId, seq };
    }
    if (code === "a") {
      return { type: "alighted", planId, seq };
    }
    return null;
  }

  return null;
}

function formatDepartureSecToken(departureSec: number | null): string {
  if (departureSec === null) {
    return "now";
  }
  if (!Number.isInteger(departureSec) || departureSec < 0 || departureSec >= 86_400) {
    throw new RangeError(
      `Forward ETA departureSec must be an integer in 0..86399 or null, received: ${String(departureSec)}`
    );
  }
  const totalMinutes = Math.floor(departureSec / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${String(hours).padStart(2, "0")}${String(minutes).padStart(2, "0")}`;
}

/**
 * Encodes an interactive bot menu or commute-control callback action into a
 * compact Telegram wire payload (strictly validated <= 64 UTF-8 bytes):
 * - `menu:hoy`                        (8 bytes)
 * - `menu:rutas`                      (10 bytes)
 * - `menu:notif`                      (10 bytes)
 * - `menu:llegada`                    (12 bytes)
 * - `cm:tgl:<commuteHex>`             (39 bytes)
 * - `cm:adj:<commuteHex>:<deltaMin>`  (42-44 bytes)
 * - `cm:plan:<commuteHex>`            (40 bytes)
 * - `cm:nadj:<commuteHex>:<deltaMin>` (42-45 bytes)
 * - `cm:nauto:<commuteHex>`           (41 bytes)
 * - `cm:eta:<commuteHex>:now`         (43 bytes)
 * - `cm:eta:<commuteHex>:<HHMM>`      (44 bytes)
 */
export function encodeInteractiveCallbackData(action: InteractiveCallbackAction): string {
  let encoded: string;

  switch (action.type) {
    case "menu_hoy":
      encoded = "menu:hoy";
      break;
    case "menu_rutas":
      encoded = "menu:rutas";
      break;
    case "menu_notif":
      encoded = "menu:notif";
      break;
    case "menu_llegada":
      encoded = "menu:llegada";
      break;
    case "commute_toggle":
      encoded = `cm:tgl:${uuidToCompactHex(action.commuteId)}`;
      break;
    case "commute_adjust_arrival": {
      const delta = validateDeltaMinutes(action.deltaMin);
      const signed = delta > 0 ? `+${String(delta)}` : String(delta);
      encoded = `cm:adj:${uuidToCompactHex(action.commuteId)}:${signed}`;
      break;
    }
    case "commute_plan":
      encoded = `cm:plan:${uuidToCompactHex(action.commuteId)}`;
      break;
    case "commute_adjust_alert_lead": {
      const delta = validateDeltaMinutes(action.deltaMin);
      const signed = delta > 0 ? `+${String(delta)}` : String(delta);
      encoded = `cm:nadj:${uuidToCompactHex(action.commuteId)}:${signed}`;
      break;
    }
    case "commute_reset_alert_auto":
      encoded = `cm:nauto:${uuidToCompactHex(action.commuteId)}`;
      break;
    case "commute_eta": {
      const timeToken = formatDepartureSecToken(action.departureSec);
      encoded = `cm:eta:${uuidToCompactHex(action.commuteId)}:${timeToken}`;
      break;
    }
  }

  return assertValidCallbackDataLength(encoded);
}

/**
 * Decodes an interactive bot menu or commute-control `callback_data` string
 * (accepting both 32-char compact hex and canonical UUID forms), or returns `null`.
 */
export function decodeInteractiveCallbackData(raw: string): InteractiveCallbackAction | null {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_CALLBACK_DATA_BYTES) {
    return null;
  }

  if (raw === "menu:hoy") {
    return { type: "menu_hoy" };
  }
  if (raw === "menu:rutas") {
    return { type: "menu_rutas" };
  }
  if (raw === "menu:notif") {
    return { type: "menu_notif" };
  }
  if (raw === "menu:llegada") {
    return { type: "menu_llegada" };
  }

  const parts = raw.split(":");
  if (parts[0] !== "cm") {
    return null;
  }

  const subcommand = parts[1];
  const rawId = parts[2];
  if (!subcommand || !rawId) {
    return null;
  }
  const commuteId = parseUuidOrCompactHex(rawId);
  if (!commuteId) {
    return null;
  }

  if (parts.length === 3) {
    if (subcommand === "tgl") {
      return { type: "commute_toggle", commuteId };
    }
    if (subcommand === "plan") {
      return { type: "commute_plan", commuteId };
    }
    if (subcommand === "nauto") {
      return { type: "commute_reset_alert_auto", commuteId };
    }
    return null;
  }

  if (parts.length === 4 && subcommand === "eta") {
    const timeToken = parts[3];
    if (!timeToken) {
      return null;
    }
    if (timeToken === "now") {
      return { type: "commute_eta", commuteId, departureSec: null };
    }
    const hhmmMatch = COMPACT_HHMM_PATTERN.exec(timeToken);
    if (!hhmmMatch) {
      return null;
    }
    const hours = Number(hhmmMatch[1]);
    const minutes = Number(hhmmMatch[2]);
    return {
      type: "commute_eta",
      commuteId,
      departureSec: hours * 3600 + minutes * 60
    };
  }

  if (parts.length === 4 && (subcommand === "adj" || subcommand === "nadj")) {
    const deltaRaw = parts[3];
    if (!deltaRaw || !SIGNED_DELTA_MIN_PATTERN.test(deltaRaw)) {
      return null;
    }
    const deltaMin = Number(deltaRaw);
    if (!Number.isInteger(deltaMin) || deltaMin === 0 || deltaMin < -180 || deltaMin > 180) {
      return null;
    }
    if (subcommand === "adj") {
      return { type: "commute_adjust_arrival", commuteId, deltaMin };
    }
    return { type: "commute_adjust_alert_lead", commuteId, deltaMin };
  }

  return null;
}

/**
 * Maps a decoded `CallbackAction` to its persisted `public.trip_checkins.event_key`.
 */
export function callbackActionToEventKey(action: CallbackAction): string {
  switch (action.type) {
    case "departed":
      return "departed";
    case "skipped":
      return "skipped";
    case "arrived":
      return "arrived";
    case "boarded":
      return `boarded:${String(action.seq)}`;
    case "alighted":
      return `alighted:${String(action.seq)}`;
  }
}

/**
 * Computes the next progressive inline keyboard for a commute plan based on
 * already-recorded `trip_checkins.event_key` values:
 * - Initial state (no `'departed'`): `[ Left Home ] | [ Skip Today ]`
 * - After `'departed'` (before any transit leg boarded): `[ Boarded <label> ] | [ Skip Today ]`
 * - After `'boarded:<seq>'`: `[ Off <label> ]`
 * - After `'alighted:<seq>'`: `[ Boarded <nextLabel> ]` if more transit legs remain, else `[ Arrived ]`
 * - After `'arrived'` or `'skipped'`: empty keyboard (`inline_keyboard: []`)
 */
export function buildNextInlineKeyboard(
  planId: string,
  transitLegs: readonly TransitLegButtonDescriptor[],
  recordedEventKeys: ReadonlySet<string> | readonly string[]
): TelegramInlineKeyboardMarkup {
  const recorded =
    recordedEventKeys instanceof Set
      ? recordedEventKeys
      : new Set<string>(recordedEventKeys);

  if (recorded.has("arrived") || recorded.has("skipped")) {
    return { inline_keyboard: [] };
  }

  const orderedLegs = [...transitLegs].sort((a, b) => a.seq - b.seq);

  if (!recorded.has("departed")) {
    const row: TelegramInlineKeyboardButton[] = [
      {
        text: "Left Home",
        callback_data: encodeCallbackData({ type: "departed", planId })
      },
      {
        text: "Skip Today",
        callback_data: encodeCallbackData({ type: "skipped", planId })
      }
    ];
    return { inline_keyboard: [row] };
  }

  let anyTransitCompleted = false;
  for (const leg of orderedLegs) {
    const boardedKey = `boarded:${String(leg.seq)}`;
    const alightedKey = `alighted:${String(leg.seq)}`;
    const label = leg.label.trim().length > 0 ? leg.label.trim() : `Leg ${String(leg.seq)}`;

    if (recorded.has(alightedKey)) {
      anyTransitCompleted = true;
      continue;
    }

    if (recorded.has(boardedKey)) {
      return {
        inline_keyboard: [
          [
            {
              text: `Off ${label}`,
              callback_data: encodeCallbackData({
                type: "alighted",
                planId,
                seq: leg.seq
              })
            }
          ]
        ]
      };
    }

    const row: TelegramInlineKeyboardButton[] = [
      {
        text: `Boarded ${label}`,
        callback_data: encodeCallbackData({
          type: "boarded",
          planId,
          seq: leg.seq
        })
      }
    ];
    if (!anyTransitCompleted) {
      row.push({
        text: "Skip Today",
        callback_data: encodeCallbackData({ type: "skipped", planId })
      });
    }
    return { inline_keyboard: [row] };
  }

  return {
    inline_keyboard: [
      [
        {
          text: "Arrived",
          callback_data: encodeCallbackData({ type: "arrived", planId })
        }
      ]
    ]
  };
}
