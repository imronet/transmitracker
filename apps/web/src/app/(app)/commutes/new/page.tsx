import type { Metadata } from "next";
import Link from "next/link";
import { CommuteBuilderForm } from "@/components/commute-builder-form";
import { requireAuthorizedOwner } from "@/lib/auth";

export const metadata: Metadata = {
  title: "New Commute"
};

export const dynamic = "force-dynamic";

export default async function NewCommutePage() {
  await requireAuthorizedOwner();

  return (
    <div className="space-y-6">
      <div className="border-b border-line pb-5">
        <Link
          href="/commutes"
          className="font-mono text-[11px] uppercase tracking-[0.16em] text-faint transition hover:text-ink"
        >
          &lt;- Back to Commutes
        </Link>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight text-ink-strong">
          New Commute
        </h1>
        <p className="mt-1 text-xs text-muted">
          Configure a door-to-door schedule using synced Bogota GTFS routes and ordered stop
          patterns.
        </p>
      </div>

      <CommuteBuilderForm mode="create" />
    </div>
  );
}
