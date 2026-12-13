"use client";

import { useState, useTransition } from "react";
import { updateFeedbackStatus } from "@/app/actions/feedback";
import { FeedbackUpdate, previousStatus, type FeedbackStatus } from "@/lib/feedback";
import { useLocale } from "@/lib/i18n/locale-context";

export function FeedbackActions({ id, status }: { id: string; status: FeedbackStatus }) {
  const { t } = useLocale();
  const [pending, startTransition] = useTransition();
  const [failed, setFailed] = useState(false);
  const targets = FeedbackUpdate.shape.status.options.filter((next) => previousStatus[next] === status);
  if (!targets.length) return null;

  return (
    <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
      {targets.map((next) => (
        <button
          key={next}
          type="button"
          disabled={pending}
          className="min-h-11 rounded-md border border-line px-3 font-medium hover:bg-elevated disabled:opacity-60"
          onClick={() => startTransition(async () => {
            setFailed(false);
            try {
              const updated = await updateFeedbackStatus({ id, status: next });
              setFailed(!updated);
            } catch {
              setFailed(true);
            }
          })}
        >
          {t(`feedback.action.${next}`)}
        </button>
      ))}
      {pending && <span role="status">{t("common.saving")}</span>}
      {failed && <span role="alert" className="text-crimson-ink">{t("feedback.updateError")}</span>}
    </div>
  );
}
