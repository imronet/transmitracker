import Link from "next/link";
import { FeedbackKind, FeedbackMetadata, FeedbackStatus } from "@/lib/feedback";
import type { Translator } from "@/lib/i18n";
import { formatBogotaTimestamp } from "@/lib/status";
import type { createSupabaseServerClient } from "@/lib/supabase/server";
import { FeedbackActions } from "./feedback-actions";

interface FeedbackRow {
  id: string;
  kind: FeedbackKind;
  title: string;
  description: string;
  status: FeedbackStatus;
  metadata: unknown;
  created_at: string;
}

interface InboxProps {
  supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>;
  params: Record<string, string | string[] | undefined>;
  t: Translator;
}

const pageSize = 20;
const filterClass = "mt-1 block min-h-11 w-full rounded-md border border-line bg-surface px-3 text-sm text-ink";

export async function FeedbackInbox({ supabase, params, t }: InboxProps) {
  const kind = FeedbackKind.safeParse(params.kind).data;
  const status = FeedbackStatus.safeParse(params.status).data;
  const page = typeof params.page === "string" && /^[1-9]\d{0,4}$/.test(params.page)
    ? Number(params.page) : 1;

  const query = supabase.from("feedback_reports")
    .select("id, kind, title, description, status, metadata, created_at")
    .order("created_at", { ascending: false })
    .order("id");
  if (kind) query.eq("kind", kind);
  if (status) query.eq("status", status);

  // PostgREST ranges are inclusive. Fetch one extra row to detect the next page.
  const { data, error } = await query.range((page - 1) * pageSize, page * pageSize)
    .returns<FeedbackRow[]>();
  const reports = data ?? [];
  function pageUrl(number: number) {
    const filter = new URLSearchParams({ page: String(number) });
    if (kind) filter.set("kind", kind);
    if (status) filter.set("status", status);
    return `/admin?${filter}#feedback`;
  }

  return (
    <section id="feedback" aria-labelledby="feedback-heading" className="scroll-mt-36 space-y-4 border-t border-line pt-6">
      <h2 id="feedback-heading" className="text-base font-semibold tracking-tight text-ink-strong">
        {t("feedback.inbox")}
      </h2>
      <form action="/admin#feedback" method="get" className="flex flex-wrap items-end gap-3 text-xs text-muted">
        <label>
          {t("admin.colStatus")}
          <select key={status} name="status" defaultValue={status ?? ""} className={filterClass}>
            <option value="">{t("common.all")}</option>
            {FeedbackStatus.options.map((value) => (
              <option key={value} value={value}>{t(`feedback.${value}`)}</option>
            ))}
          </select>
        </label>
        <label>
          {t("feedback.kind")}
          <select key={kind} name="kind" defaultValue={kind ?? ""} className={filterClass}>
            <option value="">{t("common.all")}</option>
            {FeedbackKind.options.map((value) => (
              <option key={value} value={value}>{t(`feedback.${value}`)}</option>
            ))}
          </select>
        </label>
        <button className="min-h-11 rounded-md bg-cta-bg px-4 text-sm text-cta-ink hover:bg-cta-hover">
          {t("feedback.filter")}
        </button>
      </form>
      {error ? (
        <p role="alert" className="text-sm text-crimson-ink">{t("feedback.loadError")}</p>
      ) : reports.length === 0 ? (
        <p className="text-sm text-muted">{t("feedback.empty")}</p>
      ) : (
        <div className="cards-card divide-y divide-line">
          {reports.slice(0, pageSize).map((report) => {
            const meta = FeedbackMetadata.safeParse(report.metadata).data;
            return (
              <article key={report.id} className="space-y-2 p-4 [overflow-wrap:anywhere]">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
                  <span className="rounded border border-line bg-subtle px-2 py-1">{t(`feedback.${report.kind}`)}</span>
                  <span className="font-medium text-ink">{t(`feedback.${report.status}`)}</span>
                  <time dateTime={report.created_at} className="ml-auto font-mono">{formatBogotaTimestamp(report.created_at)}</time>
                </div>
                <h3 className="text-sm font-semibold text-ink-strong">{report.title}</h3>
                <p className="whitespace-pre-wrap text-sm">{report.description}</p>
                {meta && (
                  <p className="font-mono text-xs text-muted">
                    {meta.pathname} · v{meta.version} · {meta.viewport} · {meta.locale.toUpperCase()} · {t(`shell.theme${meta.theme === "dark" ? "Dark" : "Light"}`)}
                  </p>
                )}
                <FeedbackActions id={report.id} status={report.status} />
              </article>
            );
          })}
        </div>
      )}
      <div className="flex gap-4 text-sm underline underline-offset-4">
        {page > 1 && <Link href={pageUrl(page - 1)}>{t("feedback.previous")}</Link>}
        {reports.length > pageSize && <Link href={pageUrl(page + 1)}>{t("feedback.next")}</Link>}
      </div>
    </section>
  );
}
