"use server";

import { revalidatePath } from "next/cache";
import { requireAuthorizedUserApi, requireOwnerApi } from "@/lib/auth";
import { FeedbackSubmission, FeedbackUpdate, previousStatus } from "@/lib/feedback";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export async function submitFeedback(input: unknown) {
  const auth = await requireAuthorizedUserApi();
  if (!auth.ok) return "unauthorized";

  const parsed = FeedbackSubmission.safeParse(input);
  if (!parsed.success) return "invalid";

  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.from("feedback_reports").insert(parsed.data);
  if (error) return "failed";

  revalidatePath("/admin");
  return "sent";
}

export async function updateFeedbackStatus(input: unknown) {
  const auth = await requireOwnerApi();
  if (!auth.ok) return false;

  const parsed = FeedbackUpdate.safeParse(input);
  if (!parsed.success) return false;

  const { id, status } = parsed.data;
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("feedback_reports")
    .update({ status })
    .eq("id", id)
    .eq("status", previousStatus[status])
    .select("id")
    .maybeSingle();

  if (error || !data) return false;
  revalidatePath("/admin");
  return true;
}
