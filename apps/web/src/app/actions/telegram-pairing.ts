"use server";

import { revalidatePath } from "next/cache";
import { requireAuthorizedUserApi } from "@/lib/auth";
import {
  createTelegramPairingPayload,
  DEFAULT_PAIRING_TTL_MINUTES,
  formatPairingDisplayCode
} from "@/lib/pairing";
import { formatBogotaTimestamp } from "@/lib/status";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export type GeneratePairingResult =
  | {
      ok: true;
      pairingCode: string;
      displayCode: string;
      command: string;
      expiresAtIso: string;
      expiresAtBogota: string;
      ttlMinutes: number;
    }
  | {
      ok: false;
      error: string;
    };

export type UnlinkTelegramResult =
  | { ok: true }
  | { ok: false; error: string };

/**
 * Generates a one-time self-service Telegram linking code (6 chars, 10-minute TTL)
 * and persists ONLY its SHA-256 hash into `public.telegram_pair_tokens` under the
 * user's RLS session (zero service-role key).
 */
export async function generateTelegramPairingCodeAction(): Promise<GeneratePairingResult> {
  const auth = await requireAuthorizedUserApi();
  if (!auth.ok) {
    return {
      ok: false,
      error: auth.error
    };
  }

  const payload = createTelegramPairingPayload(DEFAULT_PAIRING_TTL_MINUTES);
  const supabase = await createSupabaseServerClient();

  // Clear any previous unexpired tokens for this user so only the latest code is active
  await supabase
    .from("telegram_pair_tokens")
    .delete()
    .eq("user_id", auth.user.id);

  const { error } = await supabase.from("telegram_pair_tokens").insert({
    token_hash: payload.pairingCodeHash,
    user_id: auth.user.id,
    expires_at: payload.expiresAtIso
  });

  if (error) {
    return {
      ok: false,
      error: "Failed to create Telegram linking code. Verify database migration 0010 and RLS permissions."
    };
  }

  revalidatePath("/");
  revalidatePath("/commutes");

  return {
    ok: true,
    pairingCode: payload.pairingCode,
    displayCode: formatPairingDisplayCode(payload.pairingCode),
    command: payload.command,
    expiresAtIso: payload.expiresAtIso,
    expiresAtBogota: formatBogotaTimestamp(payload.expiresAtIso),
    ttlMinutes: DEFAULT_PAIRING_TTL_MINUTES
  };
}

/**
 * Cleanly unlinks the authenticated user's verified Telegram channel(s) and clears
 * any pending linking tokens under the user's RLS session.
 */
export async function unlinkTelegramChannelAction(): Promise<UnlinkTelegramResult> {
  const auth = await requireAuthorizedUserApi();
  if (!auth.ok) {
    return { ok: false, error: auth.error };
  }

  const supabase = await createSupabaseServerClient();
  const { error } = await supabase
    .from("notification_channels")
    .update({
      active: false,
      verified: false,
      pairing_code_hash: null,
      pairing_expires_at: null,
      updated_at: new Date().toISOString()
    })
    .eq("user_id", auth.user.id)
    .eq("type", "telegram");

  if (error) {
    return {
      ok: false,
      error: "Failed to unlink Telegram chat. Please try again."
    };
  }

  await supabase
    .from("telegram_pair_tokens")
    .delete()
    .eq("user_id", auth.user.id);

  revalidatePath("/");
  revalidatePath("/commutes");

  return { ok: true };
}
