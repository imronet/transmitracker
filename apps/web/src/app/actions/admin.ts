"use server";

import { revalidatePath } from "next/cache";
import {
  AdminReviewRequestSchema,
  AdminUpdateUserSchema,
  canUpdateAuthorizedUserStatus
} from "@/lib/access-portal";
import { requireOwnerApi } from "@/lib/auth";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export type AdminActionResult =
  | { ok: true }
  | { ok: false; error: string };

/**
 * Owner-only Server Action invoking `public.review_access_request` atomically
 * under RLS (zero service-role key).
 */
export async function reviewAccessRequestAction(input: {
  requestId: string;
  decision: "approved" | "rejected";
  maxCommutes: number;
}): Promise<AdminActionResult> {
  const auth = await requireOwnerApi();
  if (!auth.ok) {
    return { ok: false, error: auth.error };
  }

  const parsed = AdminReviewRequestSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid access request review input."
    };
  }

  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.rpc("review_access_request", {
    p_request_id: parsed.data.requestId,
    p_decision: parsed.data.decision,
    p_max_commutes: parsed.data.maxCommutes
  });

  if (error) {
    return {
      ok: false,
      error: error.message || "Failed to review access request."
    };
  }

  revalidatePath("/admin");
  revalidatePath("/request-access");
  return { ok: true };
}

/**
 * Owner-only Server Action to update a user's `status` (`active`/`suspended`)
 * and `max_commutes` quota in `public.authorized_users` under RLS.
 * Strictly prevents an owner from suspending their own account.
 */
export async function updateAuthorizedUserAction(input: {
  userId: string;
  status: "active" | "suspended";
  maxCommutes: number;
}): Promise<AdminActionResult> {
  const auth = await requireOwnerApi();
  if (!auth.ok) {
    return { ok: false, error: auth.error };
  }

  const parsed = AdminUpdateUserSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid user update input."
    };
  }

  if (!canUpdateAuthorizedUserStatus(auth.user.id, parsed.data.userId, parsed.data.status)) {
    return {
      ok: false,
      error: "Owners cannot suspend their own account."
    };
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("authorized_users")
    .update({
      status: parsed.data.status,
      max_commutes: parsed.data.maxCommutes,
      updated_at: new Date().toISOString()
    })
    .eq("user_id", parsed.data.userId)
    .select("user_id")
    .maybeSingle();

  if (error || !data?.user_id) {
    return {
      ok: false,
      error: error?.message || "Failed to update authorized user."
    };
  }

  revalidatePath("/admin");
  revalidatePath("/commutes");
  return { ok: true };
}
