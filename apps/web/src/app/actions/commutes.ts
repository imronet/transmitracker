"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireAuthorizedUserApi } from "@/lib/auth";
import {
  CommutePayloadSchema,
  validateTransitLegStopOrder,
  type CommutePayloadInput,
  type RoutePatternStopSequence
} from "@/lib/commutes";
import { createSupabaseServerClient } from "@/lib/supabase/server";

const UuidSchema = z.string().uuid("Invalid commute ID.");

export type SaveCommuteActionResult =
  | {
      ok: true;
      commuteId: string;
    }
  | {
      ok: false;
      error: string;
      fieldErrors?: Record<string, string>;
      legErrors?: Record<number, string>;
    };

export type MutateCommuteActionResult =
  | { ok: true }
  | { ok: false; error: string };

interface RoutePatternRowRecord {
  route_id: string;
  direction_id: number;
  stop_ids: string[] | null;
}

/**
 * Validates and atomically creates or updates a multi-leg commute via
 * `public.save_commute_with_legs` under the owner's RLS session.
 */
export async function saveCommuteAction(
  input: CommutePayloadInput
): Promise<SaveCommuteActionResult> {
  const auth = await requireAuthorizedUserApi();
  if (!auth.ok) {
    return {
      ok: false,
      error: auth.error
    };
  }

  const parsed = CommutePayloadSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    const legErrors: Record<number, string> = {};

    for (const issue of parsed.error.issues) {
      if (issue.path[0] === "legs" && typeof issue.path[1] === "number") {
        const legIdx = issue.path[1];
        if (legErrors[legIdx] === undefined) {
          legErrors[legIdx] = issue.message;
        }
      } else {
        const key = issue.path.join(".") || "form";
        if (fieldErrors[key] === undefined) {
          fieldErrors[key] = issue.message;
        }
      }
    }

    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Please fix the highlighted validation errors.",
      fieldErrors,
      legErrors
    };
  }

  const commute = parsed.data;
  const supabase = await createSupabaseServerClient();

  // Verify every transit leg's origin -> destination stop order against synced GTFS patterns.
  const transitLegs = commute.legs
    .map((leg, index) => ({ leg, index }))
    .filter((entry) => entry.leg.legType === "transit");

  if (transitLegs.length > 0) {
    const uniqueRouteIds = Array.from(
      new Set(
        transitLegs
          .map((entry) => entry.leg.routeId)
          .filter((id): id is string => typeof id === "string" && id.length > 0)
      )
    );

    const { data: patternsData, error: patternsError } = await supabase
      .from("tracked_route_patterns")
      .select("route_id, direction_id, stop_ids")
      .in("route_id", uniqueRouteIds);

    if (patternsError) {
      return {
        ok: false,
        error: "Unable to verify transit stop order against synced GTFS patterns."
      };
    }

    const patternsByRoute = new Map<string, RoutePatternStopSequence[]>();
    for (const row of (patternsData ?? []) as RoutePatternRowRecord[]) {
      const list = patternsByRoute.get(row.route_id) ?? [];
      list.push({
        directionId: row.direction_id,
        stopIds: Array.isArray(row.stop_ids) ? row.stop_ids : []
      });
      patternsByRoute.set(row.route_id, list);
    }

    const legErrors: Record<number, string> = {};
    for (const { leg, index } of transitLegs) {
      if (!leg.routeId || !leg.originStopId || !leg.destStopId) {
        legErrors[index] = "Transit leg requires a route, origin stop, and destination stop.";
        continue;
      }
      const routePatterns = patternsByRoute.get(leg.routeId) ?? [];
      const check = validateTransitLegStopOrder(leg.originStopId, leg.destStopId, routePatterns);
      if (!check.valid) {
        legErrors[index] = check.reason;
      }
    }

    if (Object.keys(legErrors).length > 0) {
      const firstError = Object.values(legErrors)[0] ?? "Invalid transit leg stop sequence.";
      return {
        ok: false,
        error: firstError,
        legErrors
      };
    }
  }

  const rpcCommutePayload = {
    name: commute.name,
    ...(commute.targetArrivalSec !== null
      ? { target_arrival_sec: commute.targetArrivalSec }
      : {}),
    active_days_mask: commute.activeDaysMask,
    safety_margin_min: commute.safetyMarginMin,
    z_skew: commute.zSkew,
    enabled: commute.enabled
  };

  const rpcLegsPayload = commute.legs.map((leg) => ({
    ...(leg.id ? { id: leg.id } : {}),
    leg_type: leg.legType,
    default_minutes: leg.defaultMinutes,
    route_id: leg.routeId,
    origin_stop_id: leg.originStopId,
    dest_stop_id: leg.destStopId,
    cv_h_prior: leg.cvHPrior,
    initial_bias_min: leg.initialBiasMin,
    ciclovia_surcharge_min: leg.cicloviaSurchargeMin
  }));

  const { data: savedCommuteId, error: rpcError } = await supabase.rpc("save_commute_with_legs", {
    p_commute_id: commute.id ?? null,
    p_commute: rpcCommutePayload,
    p_legs: rpcLegsPayload,
    p_schedule_mode: commute.scheduleMode,
    p_target_departure_sec:
      commute.scheduleMode === "forward" ? commute.targetDepartureSec : null
  });

  if (rpcError || !savedCommuteId) {
    return {
      ok: false,
      error: rpcError?.message
        ? `Failed to save commute: ${rpcError.message}`
        : "Failed to save commute. Verify database migration 0011 and RLS permissions."
    };
  }

  revalidatePath("/commutes");
  revalidatePath("/");

  return {
    ok: true,
    commuteId: String(savedCommuteId)
  };
}

/**
 * Toggles `public.commutes.enabled` under the owner's RLS session.
 */
export async function toggleCommuteEnabledAction(
  commuteId: string,
  enabled: boolean
): Promise<MutateCommuteActionResult> {
  const auth = await requireAuthorizedUserApi();
  if (!auth.ok) {
    return { ok: false, error: auth.error };
  }

  const parsedId = UuidSchema.safeParse(commuteId);
  if (!parsedId.success) {
    return { ok: false, error: "Invalid commute ID." };
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("commutes")
    .update({
      enabled: Boolean(enabled),
      updated_at: new Date().toISOString()
    })
    .eq("id", parsedId.data)
    .select("id")
    .maybeSingle();

  if (error || !data?.id) {
    return {
      ok: false,
      error: "Failed to update commute status."
    };
  }

  revalidatePath("/commutes");
  revalidatePath("/");

  return { ok: true };
}

/**
 * Deletes a commute (and cascades its legs) under the owner's RLS session.
 */
export async function deleteCommuteAction(
  commuteId: string
): Promise<MutateCommuteActionResult> {
  const auth = await requireAuthorizedUserApi();
  if (!auth.ok) {
    return { ok: false, error: auth.error };
  }

  const parsedId = UuidSchema.safeParse(commuteId);
  if (!parsedId.success) {
    return { ok: false, error: "Invalid commute ID." };
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("commutes")
    .delete()
    .eq("id", parsedId.data)
    .select("id")
    .maybeSingle();

  if (error || !data?.id) {
    return {
      ok: false,
      error: "Failed to delete commute."
    };
  }

  revalidatePath("/commutes");
  revalidatePath("/");

  return { ok: true };
}
