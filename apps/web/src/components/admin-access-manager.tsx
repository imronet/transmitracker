"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import {
  reviewAccessRequestAction,
  updateAuthorizedUserAction
} from "@/app/actions/admin";
import {
  DEFAULT_USER_QUOTA,
  MAX_USER_QUOTA,
  MIN_USER_QUOTA,
  type AccessRequestStatus
} from "@/lib/access-portal";
import { useLocale } from "@/lib/i18n/locale-context";

export interface AdminAccessRequestItem {
  id: string;
  userId: string;
  email: string;
  displayName: string;
  note: string;
  status: AccessRequestStatus;
  createdAtLabel: string;
  reviewedAtLabel: string | null;
}

export interface AdminAuthorizedUserItem {
  userId: string;
  email: string;
  role: "owner" | "member";
  status: "active" | "suspended";
  maxCommutes: number;
  commuteCount: number;
  isCurrentOwner: boolean;
}

interface AdminAccessManagerProps {
  requests: readonly AdminAccessRequestItem[];
  users: readonly AdminAuthorizedUserItem[];
}

function requestStatusBadge(status: AccessRequestStatus): string {
  switch (status) {
    case "pending":
      return "border-amber-border bg-amber-bg text-amber-ink";
    case "approved":
      return "border-emerald-border bg-emerald-bg text-emerald-ink";
    case "rejected":
      return "border-crimson-border bg-crimson-bg text-crimson-ink";
  }
}

export function AdminAccessManager({ requests, users }: AdminAccessManagerProps) {
  const router = useRouter();
  const { t } = useLocale();
  const [isPending, startTransition] = useTransition();
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const [requestQuotas, setRequestQuotas] = useState<Record<string, number>>(() => {
    const initial: Record<string, number> = {};
    for (const req of requests) {
      initial[req.id] = DEFAULT_USER_QUOTA;
    }
    return initial;
  });

  const [userQuotas, setUserQuotas] = useState<Record<string, number>>(() => {
    const initial: Record<string, number> = {};
    for (const u of users) {
      initial[u.userId] = u.maxCommutes;
    }
    return initial;
  });

  const pendingCount = requests.filter((r) => r.status === "pending").length;
  const activeUsersCount = users.filter((u) => u.status === "active").length;

  function clampQuota(raw: string): number {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) {
      return DEFAULT_USER_QUOTA;
    }
    return Math.min(MAX_USER_QUOTA, Math.max(MIN_USER_QUOTA, parsed));
  }

  function handleReview(requestId: string, decision: "approved" | "rejected") {
    const quota = requestQuotas[requestId] ?? DEFAULT_USER_QUOTA;
    setFeedback(null);
    setActiveKey(`req:${requestId}`);
    startTransition(async () => {
      const res = await reviewAccessRequestAction({
        requestId,
        decision,
        maxCommutes: quota
      });
      setActiveKey(null);
      if (!res.ok) {
        setFeedback({ kind: "error", text: res.error });
        return;
      }
      setFeedback({
        kind: "ok",
        text:
          decision === "approved"
            ? t("admin.actionSuccessApproved")
            : t("admin.actionSuccessRejected")
      });
      router.refresh();
    });
  }

  function handleUpdateUser(
    user: AdminAuthorizedUserItem,
    nextStatus: "active" | "suspended",
    nextQuota: number
  ) {
    setFeedback(null);
    setActiveKey(`usr:${user.userId}`);
    startTransition(async () => {
      const res = await updateAuthorizedUserAction({
        userId: user.userId,
        status: nextStatus,
        maxCommutes: nextQuota
      });
      setActiveKey(null);
      if (!res.ok) {
        setFeedback({ kind: "error", text: res.error });
        return;
      }
      setFeedback({ kind: "ok", text: t("admin.actionSuccessUpdated") });
      router.refresh();
    });
  }

  return (
    <div className="space-y-5">
      {feedback ? (
        <p
          role={feedback.kind === "error" ? "alert" : "status"}
          className={`rounded-lg border px-3.5 py-2.5 text-xs ${
            feedback.kind === "error"
              ? "border-crimson-border bg-crimson-bg text-crimson-ink"
              : "border-emerald-border bg-emerald-bg text-emerald-ink"
          }`}
        >
          {feedback.text}
        </p>
      ) : null}

      {/* Access Requests Card */}
      <div className="rounded-xl border border-line bg-surface p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold tracking-tight text-ink-strong">
            {t("admin.requestsTitle")}
          </h3>
          <span
            className={`rounded-md border px-2 py-0.5 font-mono text-[11px] tabular-nums ${
              pendingCount > 0
                ? "border-amber-border bg-amber-bg text-amber-ink"
                : "border-line bg-subtle text-muted"
            }`}
          >
            {t("admin.pendingCount", { count: pendingCount })}
          </span>
        </div>

        {requests.length === 0 ? (
          <p className="mt-4 rounded-lg border border-line bg-subtle px-3.5 py-3 text-xs text-muted">
            {t("admin.requestsEmpty")}
          </p>
        ) : (
          <div className="mt-4 space-y-3">
            {requests.map((req) => {
              const busy = isPending && activeKey === `req:${req.id}`;
              const quotaValue = requestQuotas[req.id] ?? DEFAULT_USER_QUOTA;
              const statusLabel =
                req.status === "pending"
                  ? t("admin.statusPending")
                  : req.status === "approved"
                    ? t("admin.statusApproved")
                    : t("admin.statusRejected");

              return (
                <div
                  key={req.id}
                  className="flex flex-col gap-3 rounded-lg border border-line bg-subtle p-4 lg:flex-row lg:items-center lg:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-ink-strong">
                        {req.displayName || req.email}
                      </span>
                      <span
                        className={`rounded-md border px-2 py-0.5 font-mono text-[10px] tracking-wider ${requestStatusBadge(req.status)}`}
                      >
                        {statusLabel}
                      </span>
                    </div>
                    <p className="break-all font-mono text-xs text-muted">{req.email}</p>
                    {req.note ? (
                      <p className="text-xs leading-relaxed text-ink">{req.note}</p>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-3 font-mono text-[10px] tabular-nums text-faint">
                      <span>{req.createdAtLabel}</span>
                      {req.reviewedAtLabel ? (
                        <span>{t("admin.reviewedAt", { time: req.reviewedAtLabel })}</span>
                      ) : null}
                    </div>
                  </div>

                  {req.status !== "approved" ? (
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <label className="flex items-center gap-1.5 font-mono text-[11px] text-muted">
                        <span>{t("admin.quotaLabel")}</span>
                        <input
                          type="number"
                          min={MIN_USER_QUOTA}
                          max={MAX_USER_QUOTA}
                          value={quotaValue}
                          onChange={(e) =>
                            setRequestQuotas((prev) => ({
                              ...prev,
                              [req.id]: clampQuota(e.target.value)
                            }))
                          }
                          disabled={busy}
                          className="w-16 rounded-md border border-line bg-surface px-2 py-1 text-center font-mono text-xs tabular-nums text-ink-strong"
                        />
                      </label>

                      <button
                        type="button"
                        onClick={() => handleReview(req.id, "approved")}
                        disabled={busy}
                        className="rounded-md border border-emerald-border bg-emerald-bg px-3 py-1.5 font-mono text-[11px] font-medium text-emerald-ink transition hover:opacity-90 disabled:opacity-60"
                      >
                        {t("admin.approve")}
                      </button>

                      {req.status === "pending" ? (
                        <button
                          type="button"
                          onClick={() => handleReview(req.id, "rejected")}
                          disabled={busy}
                          className="rounded-md border border-crimson-border bg-crimson-bg px-3 py-1.5 font-mono text-[11px] font-medium text-crimson-ink transition hover:opacity-90 disabled:opacity-60"
                        >
                          {t("admin.reject")}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Authorized Beta Users Table */}
      <div className="rounded-xl border border-line bg-surface p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold tracking-tight text-ink-strong">
            {t("admin.usersTitle")}
          </h3>
          <span className="font-mono text-xs tabular-nums text-muted">
            {t("admin.usersCount", { active: activeUsersCount, total: users.length })}
          </span>
        </div>

        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-line font-mono text-[10px] uppercase tracking-wider text-faint">
                <th className="pb-2.5 pr-3">{t("admin.colUser")}</th>
                <th className="pb-2.5 pr-3">{t("admin.colRole")}</th>
                <th className="pb-2.5 pr-3">{t("admin.colStatus")}</th>
                <th className="pb-2.5 pr-3">{t("admin.colQuota")}</th>
                <th className="pb-2.5 text-right">{t("admin.colActions")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-subtle">
              {users.map((u) => {
                const busy = isPending && activeKey === `usr:${u.userId}`;
                const editedQuota = userQuotas[u.userId] ?? u.maxCommutes;
                const quotaChanged = editedQuota !== u.maxCommutes;

                return (
                  <tr key={u.userId} className="align-middle">
                    <td className="py-3 pr-3 font-mono text-xs text-ink-strong">
                      <span className="break-all">{u.email}</span>
                    </td>
                    <td className="py-3 pr-3">
                      <span
                        className={`rounded border px-2 py-0.5 font-mono text-[10px] tracking-wider ${
                          u.role === "owner"
                            ? "border-amber-border bg-amber-bg text-amber-ink"
                            : "border-line bg-subtle text-muted"
                        }`}
                      >
                        {u.role === "owner" ? t("admin.roleOwner") : t("admin.roleMember")}
                      </span>
                    </td>
                    <td className="py-3 pr-3">
                      <span
                        className={`rounded border px-2 py-0.5 font-mono text-[10px] tracking-wider ${
                          u.status === "active"
                            ? "border-emerald-border bg-emerald-bg text-emerald-ink"
                            : "border-crimson-border bg-crimson-bg text-crimson-ink"
                        }`}
                      >
                        {u.status === "active" ? t("admin.userActive") : t("admin.userSuspended")}
                      </span>
                    </td>
                    <td className="py-3 pr-3">
                      <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
                        <span className="text-muted">{u.commuteCount} /</span>
                        <input
                          type="number"
                          aria-label={`${t("admin.quotaLabel")} ${u.email}`}
                          min={MIN_USER_QUOTA}
                          max={MAX_USER_QUOTA}
                          value={editedQuota}
                          onChange={(e) =>
                            setUserQuotas((prev) => ({
                              ...prev,
                              [u.userId]: clampQuota(e.target.value)
                            }))
                          }
                          disabled={busy}
                          className="w-16 rounded border border-line bg-subtle px-2 py-1 text-center font-mono text-xs text-ink-strong"
                        />
                        {quotaChanged ? (
                          <button
                            type="button"
                            onClick={() => handleUpdateUser(u, u.status, editedQuota)}
                            disabled={busy}
                            className="rounded border border-line-strong bg-elevated px-2 py-1 font-mono text-[10px] text-ink-strong transition hover:bg-surface disabled:opacity-60"
                          >
                            {t("admin.saveQuota")}
                          </button>
                        ) : null}
                      </div>
                    </td>
                    <td className="py-3 text-right">
                      {u.isCurrentOwner ? (
                        <span className="font-mono text-[11px] text-faint">
                          {t("admin.selfProtected")}
                        </span>
                      ) : u.status === "active" ? (
                        <button
                          type="button"
                          onClick={() => handleUpdateUser(u, "suspended", editedQuota)}
                          disabled={busy}
                          className="rounded-md border border-crimson-border bg-crimson-bg px-2.5 py-1 font-mono text-[11px] text-crimson-ink transition hover:opacity-90 disabled:opacity-60"
                        >
                          {t("admin.suspend")}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleUpdateUser(u, "active", editedQuota)}
                          disabled={busy}
                          className="rounded-md border border-emerald-border bg-emerald-bg px-2.5 py-1 font-mono text-[11px] text-emerald-ink transition hover:opacity-90 disabled:opacity-60"
                        >
                          {t("admin.reactivate")}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
