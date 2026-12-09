"use server";

import { revalidatePath } from "next/cache";
import { AccessRequestSubmissionSchema } from "@/lib/access-portal";
import { getAuthorizedUserState } from "@/lib/auth";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export type SubmitAccessRequestResult =
  | { ok: true }
  | { ok: false; error: string };

/**
 * Submits a Closed Beta access request for the currently authenticated Google user
 * under RLS (`auth.uid() = user_id`), using zero service-role keys.
 */
export async function submitAccessRequestAction(input: {
  displayName: string;
  note: string;
}): Promise<SubmitAccessRequestResult> {
  const auth = await getAuthorizedUserState();
  if (auth.status === "unauthenticated") {
    return { ok: false, error: "Authentication required." };
  }
  if (auth.status === "authorized") {
    return { ok: true };
  }
  if (auth.reason === "suspended") {
    return { ok: false, error: "Suspended accounts cannot submit new access requests." };
  }

  const email = auth.user.email?.trim().toLowerCase() ?? "";
  if (!email) {
    return { ok: false, error: "Your Google account did not provide an email address." };
  }

  const parsed = AccessRequestSubmissionSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Please review your request details."
    };
  }

  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.from("access_requests").insert({
    user_id: auth.user.id,
    email,
    display_name: parsed.data.displayName,
    note: parsed.data.note,
    status: "pending"
  });

  if (error) {
    if (error.code === "23505") {
      revalidatePath("/request-access");
      return { ok: true };
    }
    return {
      ok: false,
      error: "Unable to submit your access request right now. Please try again."
    };
  }

  revalidatePath("/request-access");
  return { ok: true };
}
