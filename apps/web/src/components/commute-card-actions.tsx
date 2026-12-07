"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { deleteCommuteAction, toggleCommuteEnabledAction } from "@/app/actions/commutes";
import { useLocale } from "@/lib/i18n/locale-context";

interface CommuteCardActionsProps {
  commuteId: string;
  commuteName: string;
  enabled: boolean;
}

export function CommuteCardActions({
  commuteId,
  commuteName,
  enabled
}: CommuteCardActionsProps) {
  const router = useRouter();
  const { t } = useLocale();
  const [isPending, startTransition] = useTransition();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function handleToggleEnabled() {
    setError(null);
    setConfirmingDelete(false);
    startTransition(async () => {
      const result = await toggleCommuteEnabledAction(commuteId, !enabled);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  function handleConfirmDelete() {
    setError(null);
    startTransition(async () => {
      const result = await deleteCommuteAction(commuteId);
      if (!result.ok) {
        setError(result.error);
        setConfirmingDelete(false);
        return;
      }
      router.refresh();
    });
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={handleToggleEnabled}
          disabled={isPending}
          className="rounded-md border border-line bg-subtle px-2.5 py-1.5 font-mono text-[11px] text-ink transition hover:border-line-strong hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-50"
        >
          {enabled ? t("common.pause") : t("common.enable")}
        </button>

        <Link
          href={`/commutes/${commuteId}/simulator`}
          className="rounded-md border border-emerald-border bg-emerald-bg px-2.5 py-1.5 font-mono text-[11px] font-medium text-emerald-ink transition hover:border-emerald-border hover:bg-emerald-bg"
        >
          {t("common.simulateWhatIf")}
        </Link>

        <Link
          href={`/commutes/${commuteId}/simulator?mode=forward&now=1`}
          className="rounded-md border border-line bg-subtle px-2.5 py-1.5 font-mono text-[11px] font-medium text-ink transition hover:border-line-strong hover:bg-elevated"
        >
          {t("common.estimateArrival")}
        </Link>

        <Link
          href={`/commutes/${commuteId}/edit`}
          className="rounded-md border border-line bg-subtle px-2.5 py-1.5 font-mono text-[11px] text-ink transition hover:border-line-strong hover:bg-elevated"
        >
          {t("common.edit")}
        </Link>

        {confirmingDelete ? (
          <div className="inline-flex items-center gap-1.5 rounded-md border border-crimson-border bg-crimson-bg px-2 py-1">
            <span className="font-mono text-[10px] text-crimson-ink">
              {t("commutes.deleteConfirm", { name: commuteName })}
            </span>
            <button
              type="button"
              onClick={handleConfirmDelete}
              disabled={isPending}
              className="rounded border border-crimson-border bg-crimson px-2 py-0.5 font-mono text-[10px] font-medium text-white transition hover:bg-crimson disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isPending ? t("common.deleting") : t("common.confirm")}
            </button>
            <button
              type="button"
              onClick={() => setConfirmingDelete(false)}
              disabled={isPending}
              className="rounded border border-line bg-subtle px-2 py-0.5 font-mono text-[10px] text-muted transition hover:text-ink-strong"
            >
              {t("common.cancel")}
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => {
              setError(null);
              setConfirmingDelete(true);
            }}
            disabled={isPending}
            className="rounded-md border border-line bg-subtle px-2.5 py-1.5 font-mono text-[11px] text-crimson-ink transition hover:border-crimson-border hover:bg-crimson-bg disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("common.delete")}
          </button>
        )}
      </div>

      {error ? (
        <p
          role="alert"
          className="rounded-md border border-crimson-border bg-crimson-bg px-2.5 py-1.5 text-xs text-crimson-ink"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
