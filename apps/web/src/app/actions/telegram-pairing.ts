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
      channelId: string;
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

/**
 * Generates a one-time Telegram pairing code (8 chars, 15-minute TTL) and persists
 * ONLY its SHA-256 hash into public.notification_channels under the user's RLS session.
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

  const { data, error } = await supabase
    .from("notification_channels")
    .insert({
      user_id: auth.user.id,
      type: "telegram",
      destination_json: {},
      pairing_code_hash: payload.pairingCodeHash,
      pairing_expires_at: payload.expiresAtIso,
      verified: false,
      active: true
    })
    .select("id")
    .single();

  if (error || !data?.id) {
    return {
      ok: false,
      error: "Failed to persist pairing request. Check database RLS permissions."
    };
  }

  revalidatePath("/");

  return {
    ok: true,
    channelId: String(data.id),
    pairingCode: payload.pairingCode,
    displayCode: formatPairingDisplayCode(payload.pairingCode),
    command: payload.command,
    expiresAtIso: payload.expiresAtIso,
    expiresAtBogota: formatBogotaTimestamp(payload.expiresAtIso),
    ttlMinutes: DEFAULT_PAIRING_TTL_MINUTES
  };
}
