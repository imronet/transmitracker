import { cache } from "react";
import { redirect } from "next/navigation";
import type { User } from "@supabase/supabase-js";
import { createSupabaseServerClient } from "./supabase/server";

export type OwnerAuthState =
  | { status: "unauthenticated" }
  | { status: "unauthorized"; user: User; reason: "not_authorized" | "rpc_error" }
  | { status: "authorized"; user: User };

/**
 * Verifies both authentication (via supabase.auth.getUser(), never getSession())
 * and single-owner authorization (via public.is_current_user_authorized() RPC).
 * Cached per request with React.cache() to deduplicate layout and page checks.
 */
export const getOwnerAuthState = cache(async (): Promise<OwnerAuthState> => {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
    error: userError
  } = await supabase.auth.getUser();

  if (userError || !user) {
    return { status: "unauthenticated" };
  }

  const { data: authorized, error: rpcError } = await supabase.rpc(
    "is_current_user_authorized"
  );

  if (rpcError) {
    return { status: "unauthorized", user, reason: "rpc_error" };
  }

  if (authorized !== true) {
    return { status: "unauthorized", user, reason: "not_authorized" };
  }

  return { status: "authorized", user };
});

/**
 * Enforces single-owner access for authenticated app routes.
 * Redirects unauthenticated visitors to /login and unauthorized users to /unauthorized.
 */
export async function requireAuthorizedOwner(): Promise<{ user: User }> {
  const state = await getOwnerAuthState();
  if (state.status === "unauthenticated") {
    redirect("/login");
  }
  if (state.status === "unauthorized") {
    redirect("/unauthorized");
  }
  return { user: state.user };
}

export type OwnerApiAuthResult =
  | { ok: true; user: User }
  | { ok: false; status: 401 | 403; error: string };

/**
 * Single-owner authorization helper for JSON Route Handlers and Server Actions
 * that must return 401/403 status codes or structured errors instead of HTML redirects.
 */
export async function requireAuthorizedOwnerApi(): Promise<OwnerApiAuthResult> {
  const state = await getOwnerAuthState();
  if (state.status === "unauthenticated") {
    return { ok: false, status: 401, error: "Authentication required." };
  }
  if (state.status === "unauthorized") {
    return {
      ok: false,
      status: 403,
      error: "Forbidden: only the active authorized owner can access this resource."
    };
  }
  return { ok: true, user: state.user };
}
