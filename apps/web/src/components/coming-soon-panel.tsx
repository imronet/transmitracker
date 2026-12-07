import Link from "next/link";

interface ComingSoonPanelProps {
  section: string;
  storyId: string;
  summary: string;
  plannedItems: readonly string[];
}

export function ComingSoonPanel({
  section,
  storyId,
  summary,
  plannedItems
}: ComingSoonPanelProps) {
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#262626] pb-4">
        <div>
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-[#71717A]">
            Sprint 3 / {storyId}
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-[#F5F5F5]">
            {section}
          </h1>
        </div>
        <span className="rounded-md border border-amber-900/70 bg-amber-950/30 px-2.5 py-1 font-mono text-[11px] uppercase tracking-wider text-amber-300">
          Coming in {storyId}
        </span>
      </div>

      <section className="rounded-xl border border-[#262626] bg-[#111111] p-6">
        <p className="text-sm leading-relaxed text-[#A1A1AA]">{summary}</p>

        <ul className="mt-5 space-y-2 border-t border-[#262626] pt-4 text-xs text-[#EDE9DD]">
          {plannedItems.map((item) => (
            <li key={item} className="flex items-start gap-2.5">
              <span
                aria-hidden="true"
                className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[#52525B]"
              />
              <span>{item}</span>
            </li>
          ))}
        </ul>

        <div className="mt-6">
          <Link
            href="/"
            className="inline-flex items-center gap-2 rounded-lg border border-[#262626] bg-[#141414] px-3.5 py-2 font-mono text-xs text-[#EDE9DD] transition hover:border-[#3F3F46] hover:bg-[#1C1C1C]"
          >
            Back to Overview
          </Link>
        </div>
      </section>
    </div>
  );
}
