"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { deleteCommuteAction, toggleCommuteEnabledAction } from "@/app/actions/commutes";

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
          className="rounded-md border border-[#262626] bg-[#0A0A0A] px-2.5 py-1.5 font-mono text-[11px] text-[#EDE9DD] transition hover:border-[#3F3F46] hover:bg-[#141414] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {enabled ? "Pause" : "Enable"}
        </button>

        <Link
          href={`/commutes/${commuteId}/simulator`}
          className="rounded-md border border-emerald-900/70 bg-emerald-950/30 px-2.5 py-1.5 font-mono text-[11px] font-medium text-emerald-300 transition hover:border-emerald-700/80 hover:bg-emerald-950/60"
        >
          Simulate What-If
        </Link>

        <Link
          href={`/commutes/${commuteId}/edit`}
          className="rounded-md border border-[#262626] bg-[#0A0A0A] px-2.5 py-1.5 font-mono text-[11px] text-[#EDE9DD] transition hover:border-[#3F3F46] hover:bg-[#141414]"
        >
          Edit
        </Link>

        {confirmingDelete ? (
          <div className="inline-flex items-center gap-1.5 rounded-md border border-rose-900/80 bg-rose-950/40 px-2 py-1">
            <span className="font-mono text-[10px] text-rose-200">
              Delete &quot;{commuteName}&quot;?
            </span>
            <button
              type="button"
              onClick={handleConfirmDelete}
              disabled={isPending}
              className="rounded border border-rose-700/80 bg-rose-900/70 px-2 py-0.5 font-mono text-[10px] font-medium text-rose-100 transition hover:bg-rose-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isPending ? "Deleting..." : "Confirm"}
            </button>
            <button
              type="button"
              onClick={() => setConfirmingDelete(false)}
              disabled={isPending}
              className="rounded border border-[#262626] bg-[#0A0A0A] px-2 py-0.5 font-mono text-[10px] text-[#A1A1AA] transition hover:text-[#F5F5F5]"
            >
              Cancel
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
            className="rounded-md border border-[#262626] bg-[#0A0A0A] px-2.5 py-1.5 font-mono text-[11px] text-rose-300/90 transition hover:border-rose-900/80 hover:bg-rose-950/40 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Delete
          </button>
        )}
      </div>

      {error ? (
        <p
          role="alert"
          className="rounded-md border border-rose-900/80 bg-rose-950/40 px-2.5 py-1.5 text-xs text-rose-200"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
