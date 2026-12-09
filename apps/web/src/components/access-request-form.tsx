"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { submitAccessRequestAction } from "@/app/actions/access-requests";
import {
  ACCESS_REQUEST_NAME_MAX_LENGTH,
  ACCESS_REQUEST_NOTE_MAX_LENGTH
} from "@/lib/access-portal";
import { useLocale } from "@/lib/i18n/locale-context";

interface AccessRequestFormProps {
  defaultDisplayName: string;
}

export function AccessRequestForm({ defaultDisplayName }: AccessRequestFormProps) {
  const router = useRouter();
  const { t } = useLocale();
  const [displayName, setDisplayName] = useState(defaultDisplayName);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    startTransition(async () => {
      const result = await submitAccessRequestAction({
        displayName,
        note
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  return (
    <form onSubmit={handleSubmit} className="mt-5 space-y-4">
      <div>
        <label
          htmlFor="access-display-name"
          className="block font-mono text-[11px] uppercase tracking-wider text-muted"
        >
          {t("accessRequest.displayNameLabel")}
        </label>
        <input
          id="access-display-name"
          name="displayName"
          type="text"
          required
          maxLength={ACCESS_REQUEST_NAME_MAX_LENGTH}
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          placeholder={t("accessRequest.displayNamePlaceholder")}
          disabled={isPending}
          className="mt-1.5 w-full rounded-lg border border-line bg-subtle px-3 py-2 text-sm text-ink-strong placeholder:text-faint focus:border-line-strong focus:outline-none disabled:opacity-60"
        />
      </div>

      <div>
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="access-note"
            className="block font-mono text-[11px] uppercase tracking-wider text-muted"
          >
            {t("accessRequest.noteLabel")}
          </label>
          <span className="font-mono text-[10px] tabular-nums text-faint">
            {t("accessRequest.noteCounter", { count: note.length })}
          </span>
        </div>
        <textarea
          id="access-note"
          name="note"
          rows={3}
          maxLength={ACCESS_REQUEST_NOTE_MAX_LENGTH}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder={t("accessRequest.notePlaceholder")}
          disabled={isPending}
          className="mt-1.5 w-full resize-none rounded-lg border border-line bg-subtle px-3 py-2 text-sm text-ink-strong placeholder:text-faint focus:border-line-strong focus:outline-none disabled:opacity-60"
        />
      </div>

      {error ? (
        <p
          role="alert"
          className="rounded-lg border border-crimson-border bg-crimson-bg px-3 py-2 text-xs text-crimson-ink"
        >
          {error}
        </p>
      ) : null}

      <button
        type="submit"
        disabled={isPending || displayName.trim().length === 0}
        className="w-full rounded-lg border border-line-strong bg-cta-bg px-4 py-2.5 text-sm font-semibold text-cta-ink transition hover:bg-cta-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-signal disabled:cursor-not-allowed disabled:opacity-60"
      >
        {isPending ? t("accessRequest.submitting") : t("accessRequest.submit")}
      </button>
    </form>
  );
}
