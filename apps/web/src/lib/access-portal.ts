import { z } from "zod";

export type AccessRequestStatus = "pending" | "approved" | "rejected";

export type AccessPortalViewState =
  | "suspended"
  | "rpc_error"
  | "form"
  | "pending"
  | "rejected";

export interface ResolveAccessPortalInput {
  authReason: "not_authorized" | "suspended" | "rpc_error";
  requestStatus: AccessRequestStatus | null;
}

export const ACCESS_REQUEST_NOTE_MAX_LENGTH = 280;
export const ACCESS_REQUEST_NAME_MAX_LENGTH = 120;
export const MIN_USER_QUOTA = 1;
export const MAX_USER_QUOTA = 50;
export const DEFAULT_USER_QUOTA = 5;

export const AccessRequestSubmissionSchema = z.object({
  displayName: z
    .string()
    .trim()
    .min(1, "Display name is required.")
    .max(ACCESS_REQUEST_NAME_MAX_LENGTH, `Display name must be at most ${ACCESS_REQUEST_NAME_MAX_LENGTH} characters.`),
  note: z
    .string()
    .trim()
    .max(ACCESS_REQUEST_NOTE_MAX_LENGTH, `Note must be at most ${ACCESS_REQUEST_NOTE_MAX_LENGTH} characters.`)
    .default("")
});

export const AdminReviewRequestSchema = z.object({
  requestId: z.string().uuid("Invalid access request ID."),
  decision: z.enum(["approved", "rejected"]),
  maxCommutes: z
    .number()
    .int("Quota must be a whole number.")
    .min(MIN_USER_QUOTA, `Quota must be at least ${MIN_USER_QUOTA}.`)
    .max(MAX_USER_QUOTA, `Quota must be at most ${MAX_USER_QUOTA}.`)
    .default(DEFAULT_USER_QUOTA)
});

export const AdminUpdateUserSchema = z.object({
  userId: z.string().uuid("Invalid user ID."),
  status: z.enum(["active", "suspended"]),
  maxCommutes: z
    .number()
    .int("Quota must be a whole number.")
    .min(MIN_USER_QUOTA, `Quota must be at least ${MIN_USER_QUOTA}.`)
    .max(MAX_USER_QUOTA, `Quota must be at most ${MAX_USER_QUOTA}.`)
});

export interface CommuteQuotaStatus {
  used: number;
  max: number;
  remaining: number;
  reached: boolean;
}

/**
 * Resolves which UI state `/request-access` should render for a signed-in
 * user who is not currently active in `public.authorized_users`.
 */
export function resolveAccessPortalViewState(
  input: ResolveAccessPortalInput
): AccessPortalViewState {
  if (input.authReason === "suspended") {
    return "suspended";
  }
  if (input.authReason === "rpc_error") {
    return "rpc_error";
  }
  if (input.requestStatus === "pending") {
    return "pending";
  }
  if (input.requestStatus === "rejected") {
    return "rejected";
  }
  return "form";
}

/**
 * Guards against an owner accidentally suspending their own account.
 */
export function canUpdateAuthorizedUserStatus(
  actorUserId: string,
  targetUserId: string,
  nextStatus: "active" | "suspended"
): boolean {
  if (actorUserId === targetUserId && nextStatus === "suspended") {
    return false;
  }
  return true;
}

/**
 * Computes deterministic commute quota status for UI badges and form gating.
 */
export function evaluateCommuteQuota(
  currentCount: number,
  maxCommutes: number
): CommuteQuotaStatus {
  const safeMax = Number.isInteger(maxCommutes) && maxCommutes >= 1 ? maxCommutes : DEFAULT_USER_QUOTA;
  const safeUsed = Number.isFinite(currentCount) && currentCount > 0 ? Math.trunc(currentCount) : 0;
  const remaining = Math.max(0, safeMax - safeUsed);
  return {
    used: safeUsed,
    max: safeMax,
    remaining,
    reached: safeUsed >= safeMax
  };
}
