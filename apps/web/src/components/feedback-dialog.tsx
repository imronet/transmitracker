"use client";

import { CardsModal, CardsToastRegion, useCardsToast } from "@cards/react";
import { useId, useState, type FormEvent, type RefObject } from "react";
import { submitFeedback } from "@/app/actions/feedback";
import { feedbackPathname, FeedbackSubmission } from "@/lib/feedback";
import type { TranslationKey } from "@/lib/i18n";
import { useLocale } from "@/lib/i18n/locale-context";
import { parseTheme } from "@/lib/theme";
import { WEB_VERSION } from "@/lib/version";

interface FeedbackDialogProps {
  open: boolean;
  onClose: () => void;
  backgroundRoot: RefObject<HTMLElement | null>;
  triggerRef: RefObject<HTMLButtonElement | null>;
  pathname: string;
}

const fieldClass = "mt-1 block min-h-11 w-full rounded-md border border-line bg-surface px-3 py-2 text-base text-ink focus:border-line-strong sm:text-sm";

export function FeedbackDialog({ open, onClose, backgroundRoot, triggerRef, pathname }: FeedbackDialogProps) {
  const { t, locale } = useLocale();
  const formId = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<TranslationKey | null>(null);
  const toast = useCardsToast({ maxVisible: 1, defaultDurationMs: 5000 });

  function close() {
    setError(null);
    onClose();
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const report = FeedbackSubmission.safeParse({
      kind: fields.get("kind"),
      title: fields.get("title"),
      description: fields.get("description"),
      metadata: {
        pathname: feedbackPathname(pathname),
        version: WEB_VERSION,
        viewport: `${window.innerWidth}x${window.innerHeight}`,
        locale,
        theme: parseTheme(document.documentElement.dataset.cardsTheme)
      }
    });
    if (!report.success) {
      const field = report.error.issues[0]?.path[0];
      if (field === "title" || field === "description") {
        setError(field === "title" ? "feedback.invalidTitle" : "feedback.invalidDescription");
        form.querySelector<HTMLElement>(`[name="${field}"]`)?.focus();
      } else {
        setError("feedback.invalid");
      }
      return;
    }

    function showFailure(key: TranslationKey) {
      // Escape can dismiss the dialog while the server is processing a report.
      if (form.isConnected) {
        setError(key);
      } else {
        onClose();
        toast.push({ variant: "danger", message: t(key) });
      }
    }

    setPending(true);
    setError(null);
    try {
      const result = await submitFeedback(report.data);
      if (result === "sent") {
        onClose();
        toast.push({ variant: "success", message: t("feedback.sent") });
      } else if (result === "unauthorized") {
        showFailure("feedback.unauthorized");
      } else {
        showFailure(result === "invalid" ? "feedback.invalid" : "feedback.failed");
      }
    } catch {
      showFailure("feedback.failed");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <CardsModal
        open={open}
        title={t("feedback.trigger")}
        backgroundRoot={backgroundRoot}
        triggerRef={triggerRef}
        onClose={close}
        closeOnBackdrop={false}
        leadingFooter={error ? (
          <p role="alert" id={`${formId}-error`} className="text-sm text-crimson-ink">{t(error)}</p>
        ) : undefined}
        footer={
          <>
            <button type="button" onClick={close} className="min-h-11 px-3 text-sm text-muted hover:text-ink">
              {pending ? t("feedback.close") : t("common.cancel")}
            </button>
            <button type="submit" form={formId} disabled={pending} aria-live="polite" className="min-h-11 rounded-md bg-cta-bg px-4 text-sm font-medium text-cta-ink hover:bg-cta-hover disabled:opacity-60">
              {pending ? t("feedback.sending") : t("feedback.send")}
            </button>
          </>
        }
      >
        <form
          id={formId}
          ref={(form) => {
            // CardsModal 1.2.2 has no closeLabel prop. Localize its built-in button before focus.
            const button = form?.closest(".cards-modal")?.querySelector<HTMLButtonElement>(".cards-modal__close");
            button?.setAttribute("aria-label", t("feedback.close"));
          }}
          onSubmit={send}
          onChange={() => setError(null)}
          noValidate
          aria-busy={pending}
          className="space-y-4 text-sm"
        >
          <label className="block">
            {t("feedback.kind")}
            <select className={fieldClass} name="kind" disabled={pending}>
              <option value="bug">{t("feedback.bug")}</option>
              <option value="feature">{t("feedback.feature")}</option>
            </select>
          </label>
          <label className="block">
            {t("feedback.title")}
            <input className={fieldClass} name="title" required minLength={3} maxLength={120}
              aria-describedby={error === "feedback.invalidTitle" ? `${formId}-error` : undefined}
              aria-invalid={error === "feedback.invalidTitle"} disabled={pending} />
          </label>
          <label className="block">
            {t("feedback.description")}
            <textarea className={fieldClass} name="description" rows={5} required minLength={10} maxLength={2000}
              aria-describedby={error === "feedback.invalidDescription" ? `${formId}-error` : undefined}
              aria-invalid={error === "feedback.invalidDescription"} disabled={pending} />
          </label>
          <p className="text-xs leading-relaxed text-muted">{t("feedback.privacy")}</p>
        </form>
      </CardsModal>
      <CardsToastRegion
        toasts={toast.toasts}
        onDismiss={toast.dismiss}
        onPause={toast.pause}
        onResume={toast.resume}
        ariaLabel={t("feedback.trigger")}
        dismissLabel={t("feedback.close")}
        className="max-md:bottom-[calc(4rem+env(safe-area-inset-bottom))]"
      />
    </>
  );
}
