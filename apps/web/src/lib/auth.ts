import { cache } from "react";
import { redirect } from "next/navigation";
import type { User } from "@supabase/supabase-js";
import { createSupabaseServerClient } from "./supabase/server";

export type AuthorizedUserRole = "owner" | "member";
export type AuthorizedUserStatus = "active" | "suspended";

export interface AuthorizedUserContext {
  user: User;
  role: AuthorizedUserRole;
  isOwner: boolean;
  maxCommutes: number;
}

export type UserAuthState =
  | { status: "unauthenticated" }
  | {
      status: "unauthorized";
      user: User;
      reason: "not_authorized" | "suspended" | "rpc_error";
    }
  | ({ status: "authorized" } & AuthorizedUserContext);

export type OwnerAuthState = UserAuthState;

interface AuthorizedUserRecord {
  user_id: string;
  email: string;
  role: string;
  status: string;
  max_commutes: number;
}

function normalizeAuthorizedRecord(
  user: User,
  row: AuthorizedUserRecord
): UserAuthState {
  if (row.status !== "active") {
    return { status: "unauthorized", user, reason: "suspended" };
  }
  const role: AuthorizedUserRole = row.role === "owner" ? "owner" : "member";
  const maxCommutes =
    typeof row.max_commutes === "number" && Number.isInteger(row.max_commutes) && row.max_commutes > 0
      ? row.max_commutes
      : 5;

  return {
    status: "authorized",
    user,
    role,
    isOwner: role === "owner",
    maxCommutes
  };
}

/**
 * Verifies both authentication (via supabase.auth.getUser(), never getSession())
 * and multi-tenant authorization against `public.authorized_users` under RLS
 * (with automatic first-login bootstrap binding for legacy owners).
 * Cached per request with React.cache() to deduplicate layout and page checks.
 */
export const getAuthorizedUserState = cache(async (): Promise<UserAuthState> => {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
    error: userError
  } = await supabase.auth.getUser();

  if (userError || !user) {
    return { status: "unauthenticated" };
  }

  const { data: profileRow, error: selectError } = await supabase
    .from("authorized_users")
    .select("user_id, email, role, status, max_commutes")
    .eq("user_id", user.id)
    .maybeSingle<AuthorizedUserRecord>();

  if (profileRow) {
    return normalizeAuthorizedRecord(user, profileRow);
  }

  // Fallback for legacy single-owner first login bootstrap (auto-binds auth.uid()
  // into public.authorized_users without exposing app_private or service_role).
  const { data: boundRows, error: bindError } = await supabase.rpc(
    "ensure_authorized_user_binding"
  );

  if (bindError) {
    if (selectError) {
      return { status: "unauthorized", user, reason: "rpc_error" };
    }
    return { status: "unauthorized", user, reason: "rpc_error" };
  }

  const boundList = Array.isArray(boundRows)
    ? (boundRows as AuthorizedUserRecord[])
    : boundRows
      ? [boundRows as AuthorizedUserRecord]
      : [];
  const boundRow = boundList[0] ?? null;

  if (boundRow) {
    return normalizeAuthorizedRecord(user, boundRow);
  }

  if (selectError) {
    return { status: "unauthorized", user, reason: "rpc_error" };
  }

  return { status: "unauthorized", user, reason: "not_authorized" };
});

/**
 * Backward-compatible alias for `getAuthorizedUserState`.
 */
export const getOwnerAuthState = getAuthorizedUserState;

/**
 * Enforces active authorized user access (`owner` or `member`) for authenticated app routes.
 * Redirects unauthenticated visitors to `/login` and unauthorized/suspended users to `/request-access`.
 */
export async function requireAuthorizedUser(): Promise<AuthorizedUserContext> {
  const state = await getAuthorizedUserState();
  if (state.status === "unauthenticated") {
    redirect("/login");
  }
  if (state.status === "unauthorized") {
    redirect("/request-access");
  }
  return {
    user: state.user,
    role: state.role,
    isOwner: state.isOwner,
    maxCommutes: state.maxCommutes
  };
}

/**
 * Enforces active owner-only access for owner/ops routes.
 * Redirects unauthenticated visitors to `/login`, unauthorized users to `/request-access`,
 * and non-owner members to `/`.
 */
export async function requireOwner(): Promise<AuthorizedUserContext> {
  const ctx = await requireAuthorizedUser();
  if (!ctx.isOwner) {
    redirect("/");
  }
  return ctx;
}

export type AuthorizedUserApiResult =
  | ({ ok: true } & AuthorizedUserContext)
  | { ok: false; status: 401 | 403; error: string };

export type OwnerApiAuthResult = AuthorizedUserApiResult;

/**
 * Multi-tenant authorization helper for JSON Route Handlers and Server Actions
 * that must return 401/403 status codes or structured errors instead of HTML redirects.
 */
export async function requireAuthorizedUserApi(): Promise<AuthorizedUserApiResult> {
  const state = await getAuthorizedUserState();
  if (state.status === "unauthenticated") {
    return { ok: false, status: 401, error: "Authentication required." };
  }
  if (state.status === "unauthorized") {
    return {
      ok: false,
      status: 403,
      error: "Forbidden: an active authorized account is required to access this resource."
    };
  }
  return {
    ok: true,
    user: state.user,
    role: state.role,
    isOwner: state.isOwner,
    maxCommutes: state.maxCommutes
  };
}

/**
 * Owner-only authorization helper for ops/admin JSON Route Handlers and Server Actions.
 */
export async function requireOwnerApi(): Promise<AuthorizedUserApiResult> {
  const result = await requireAuthorizedUserApi();
  if (!result.ok) {
    return result;
  }
  if (!result.isOwner) {
    return {
      ok: false,
      status: 403,
      error: "Forbidden: only an active owner account can access this resource."
    };
  }
  return result;
}

/**
 * Backward-compatible alias for `requireAuthorizedUser`.
 */
export const requireAuthorizedOwner = requireAuthorizedUser;

/**
 * Backward-compatible alias for `requireAuthorizedUserApi`.
 */
export const requireAuthorizedOwnerApi = requireAuthorizedUserApi;
