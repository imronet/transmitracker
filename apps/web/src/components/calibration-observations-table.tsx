"use client";

import { useMemo, useState } from "react";
import type { ObservationStatus } from "@transmitracker/core";
import { formatMinutesDecimal, formatSignedMinutes } from "@/lib/plans";

export interface CalibrationObservationRowView {
  id: string;
  recordedAtLabel: string;
  commuteName: string;
  legLabel: string;
  dayGroupLabel: string;
  hourBucketLabel: string;
  rawMinutes: number;
  schedMinutes: number;
  residualMin: number;
  status: ObservationStatus;
}

interface CalibrationObservationsTableProps {
  rows: readonly CalibrationObservationRowView[];
}

type StatusFilter = "all" | ObservationStatus;

function statusPill(status: ObservationStatus): { label: string; classes: string } {
  switch (status) {
    case "accepted":
      return {
        label: "ACCEPTED",
        classes: "border-emerald-border bg-emerald-bg text-emerald-ink"
      };
    case "clamped":
      return {
        label: "CLAMPED",
        classes: "border-amber-border bg-amber-bg text-amber-ink"
      };
    case "rejected_outlier":
      return {
        label: "REJECTED",
        classes: "border-crimson-border bg-crimson-bg text-crimson-ink"
      };
  }
}

export function CalibrationObservationsTable({ rows }: CalibrationObservationsTableProps) {
  const [filter, setFilter] = useState<StatusFilter>("all");

  const counts = useMemo(() => {
    let accepted = 0;
    let clamped = 0;
    let rejected = 0;
    for (const row of rows) {
      if (row.status === "accepted") {
        accepted += 1;
      } else if (row.status === "clamped") {
        clamped += 1;
      } else {
        rejected += 1;
      }
    }
    return {
      all: rows.length,
      accepted,
      clamped,
      rejected_outlier: rejected
    };
  }, [rows]);

  const visibleRows = useMemo(() => {
    if (filter === "all") {
      return rows;
    }
    return rows.filter((row) => row.status === filter);
  }, [rows, filter]);

  const filterTabs: readonly { key: StatusFilter; label: string; count: number }[] = [
    { key: "all", label: "All", count: counts.all },
    { key: "accepted", label: "Accepted", count: counts.accepted },
    { key: "clamped", label: "Clamped", count: counts.clamped },
    { key: "rejected_outlier", label: "Rejected", count: counts.rejected_outlier }
  ];

  return (
    <div className="space-y-4">
      {/* Filter Pills */}
      <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums">
        {filterTabs.map((tab) => {
          const active = filter === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => setFilter(tab.key)}
              className={`rounded-md border px-2.5 py-1 transition ${
                active
                  ? "border-line-strong bg-cta-bg font-semibold text-cta-ink"
                  : "border-line bg-subtle text-muted hover:border-line-strong hover:text-ink-strong"
              }`}
            >
              {tab.label} ({tab.count})
            </button>
          );
        })}
      </div>

      {rows.length === 0 ? (
        <div className="rounded-lg border border-line bg-subtle p-4 text-xs leading-relaxed text-muted">
          No travel-time observations recorded yet. When you tap{" "}
          <span className="font-mono text-ink">Boarded</span> and{" "}
          <span className="font-mono text-ink">Alighted</span> on Telegram departure alerts,
          the Plane 3 worker runs the 4-step EWMA/MAD calibrator and logs each observation here
          automatically.
        </div>
      ) : visibleRows.length === 0 ? (
        <div className="rounded-lg border border-line bg-subtle p-4 text-xs text-muted">
          No recent observations match the selected filter.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-line font-mono text-[10px] uppercase tracking-wider text-faint">
                <th className="py-2.5 pr-4">Recorded (COT)</th>
                <th className="py-2.5 pr-4">Commute &amp; Leg</th>
                <th className="py-2.5 pr-4">Bucket</th>
                <th className="py-2.5 pr-4 text-right">Observed</th>
                <th className="py-2.5 pr-4 text-right">Scheduled</th>
                <th className="py-2.5 pr-4 text-right">Residual</th>
                <th className="py-2.5 text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-subtle">
              {visibleRows.map((row) => {
                const pill = statusPill(row.status);
                const residualClass =
                  row.residualMin > 0.05
                    ? "text-amber-ink"
                    : row.residualMin < -0.05
                      ? "text-emerald-ink"
                      : "text-muted";

                return (
                  <tr key={row.id} className="transition hover:bg-elevated/60">
                    <td className="whitespace-nowrap py-2.5 pr-4 font-mono text-[11px] tabular-nums text-muted">
                      {row.recordedAtLabel}
                    </td>
                    <td className="py-2.5 pr-4">
                      <p className="font-medium text-ink-strong">{row.commuteName}</p>
                      <p className="mt-0.5 font-mono text-[11px] text-muted">
                        {row.legLabel}
                      </p>
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4 font-mono text-[11px] tabular-nums text-muted">
                      {row.dayGroupLabel} @ {row.hourBucketLabel}
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4 text-right font-mono font-medium tabular-nums text-ink-strong">
                      {formatMinutesDecimal(row.rawMinutes)}
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4 text-right font-mono tabular-nums text-muted">
                      {formatMinutesDecimal(row.schedMinutes)}
                    </td>
                    <td
                      className={`whitespace-nowrap py-2.5 pr-4 text-right font-mono font-medium tabular-nums ${residualClass}`}
                    >
                      {formatSignedMinutes(row.residualMin)}
                    </td>
                    <td className="whitespace-nowrap py-2.5 text-right">
                      <span
                        className={`inline-flex rounded border px-1.5 py-0.5 font-mono text-[10px] tracking-wider ${pill.classes}`}
                      >
                        {pill.label}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
