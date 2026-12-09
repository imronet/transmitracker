"use server";

import { revalidatePath } from "next/cache";
import { requireAuthorizedUserApi } from "@/lib/auth";
import {
  HolidayOverrideDateSchema,
  HolidayOverridePayloadSchema,
  type HolidayOverridePayloadInput,
  type HolidayOverrideRecord
} from "@/lib/holidays";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export type UpsertHolidayOverrideResult =
  | {
      ok: true;
      record: HolidayOverrideRecord;
    }
  | {
      ok: false;
      error: string;
      fieldErrors?: Record<string, string>;
    };

export type DeleteHolidayOverrideResult =
  | { ok: true; holidayDate: string }
  | { ok: false; error: string };

/**
 * Creates or updates a `public.holiday_overrides` row under per-user RLS.
 * When editing an existing row whose date changed, removes the previous date
 * after upserting the new date so no duplicate override remains.
 */
export async function upsertHolidayOverrideAction(
  input: HolidayOverridePayloadInput
): Promise<UpsertHolidayOverrideResult> {
  const auth = await requireAuthorizedUserApi();
  if (!auth.ok) {
    return { ok: false, error: auth.error };
  }

  const parsed = HolidayOverridePayloadSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path.join(".") || "form";
      if (fieldErrors[key] === undefined) {
        fieldErrors[key] = issue.message;
      }
    }
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Please fix the highlighted validation errors.",
      fieldErrors
    };
  }

  const data = parsed.data;
  const supabase = await createSupabaseServerClient();

  const payload = {
    user_id: auth.user.id,
    holiday_date: data.holidayDate,
    is_holiday: data.isHoliday,
    reason: data.reason,
    ciclovia_override: data.cicloviaOverride
  };

  const { data: savedRow, error: upsertError } = await supabase
    .from("holiday_overrides")
    .upsert(payload, { onConflict: "user_id,holiday_date" })
    .select("holiday_date, is_holiday, reason, ciclovia_override")
    .maybeSingle<HolidayOverrideRecord>();

  if (upsertError || !savedRow) {
    return {
      ok: false,
      error: upsertError?.message
        ? `Failed to save holiday override: ${upsertError.message}`
        : "Failed to save holiday override."
    };
  }

  if (data.originalHolidayDate && data.originalHolidayDate !== data.holidayDate) {
    const { error: cleanupError } = await supabase
      .from("holiday_overrides")
      .delete()
      .eq("user_id", auth.user.id)
      .eq("holiday_date", data.originalHolidayDate);

    if (cleanupError) {
      return {
        ok: false,
        error: `Saved ${data.holidayDate}, but failed to remove old override date ${data.originalHolidayDate}.`
      };
    }
  }

  revalidatePath("/holidays");
  revalidatePath("/");

  return {
    ok: true,
    record: savedRow
  };
}

/**
 * Deletes a `public.holiday_overrides` row by `holiday_date` under per-user RLS.
 */
export async function deleteHolidayOverrideAction(
  holidayDate: string
): Promise<DeleteHolidayOverrideResult> {
  const auth = await requireAuthorizedUserApi();
  if (!auth.ok) {
    return { ok: false, error: auth.error };
  }

  const parsedDate = HolidayOverrideDateSchema.safeParse(holidayDate);
  if (!parsedDate.success) {
    return {
      ok: false,
      error: parsedDate.error.issues[0]?.message ?? "Invalid holiday override date."
    };
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("holiday_overrides")
    .delete()
    .eq("user_id", auth.user.id)
    .eq("holiday_date", parsedDate.data)
    .select("holiday_date")
    .maybeSingle<{ holiday_date: string }>();

  if (error || !data?.holiday_date) {
    return {
      ok: false,
      error: error?.message
        ? `Failed to delete holiday override: ${error.message}`
        : "Holiday override not found or could not be deleted."
    };
  }

  revalidatePath("/holidays");
  revalidatePath("/");

  return {
    ok: true,
    holidayDate: data.holiday_date
  };
}
