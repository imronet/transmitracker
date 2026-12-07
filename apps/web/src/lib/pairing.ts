import { createHash, randomBytes } from "node:crypto";

export const DEFAULT_PAIRING_TTL_MINUTES = 15;
export const PAIRING_CODE_LENGTH = 8;

// Identical 32-character unambiguous uppercase alphabet used by packages/db (excludes 0/O and 1/I).
// Because 256 is an exact multiple of 32, (byte & 31) is strictly uniform.
const PAIRING_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export interface TelegramPairingPayload {
  pairingCode: string;
  pairingCodeHash: string;
  expiresAtIso: string;
  command: string;
}

/**
 * Computes the SHA-256 hex digest of a normalized (trimmed uppercase) pairing code.
 * Matches packages/db hashPairingCode() byte-for-byte.
 */
export function hashPairingCode(code: string): string {
  const normalized = code.trim().toUpperCase();
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

/**
 * Generates a cryptographically random 8-character uppercase pairing code.
 */
export function generatePairingCode(length: number = PAIRING_CODE_LENGTH): string {
  if (!Number.isInteger(length) || length <= 0) {
    throw new RangeError(`Pairing code length must be a positive integer, received: ${String(length)}`);
  }

  const bytes = randomBytes(length);
  let output = "";
  for (let i = 0; i < length; i += 1) {
    const byte = bytes[i] ?? 0;
    output += PAIRING_ALPHABET[byte & 31] ?? "A";
  }
  return output;
}

/**
 * Formats the Telegram bot pairing command for a raw pairing code.
 */
export function formatPairingCommand(code: string): string {
  return `/pair ${code.trim().toUpperCase()}`;
}

/**
 * Formats an 8-character pairing code into a visually scannable 4+4 group (e.g. "ABCD EFGH").
 */
export function formatPairingDisplayCode(code: string): string {
  const normalized = code.trim().toUpperCase();
  if (normalized.length === 8) {
    return `${normalized.slice(0, 4)} ${normalized.slice(4)}`;
  }
  return normalized;
}

/**
 * Builds a complete one-time Telegram pairing payload ready to insert into
 * public.notification_channels under the owner's RLS session.
 */
export function createTelegramPairingPayload(
  ttlMinutes: number = DEFAULT_PAIRING_TTL_MINUTES,
  now: Date = new Date()
): TelegramPairingPayload {
  if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0) {
    throw new RangeError(`ttlMinutes must be a positive finite number, received: ${String(ttlMinutes)}`);
  }

  const pairingCode = generatePairingCode(PAIRING_CODE_LENGTH);
  const pairingCodeHash = hashPairingCode(pairingCode);
  const expiresAtIso = new Date(now.getTime() + ttlMinutes * 60_000).toISOString();
  const command = formatPairingCommand(pairingCode);

  return {
    pairingCode,
    pairingCodeHash,
    expiresAtIso,
    command
  };
}
