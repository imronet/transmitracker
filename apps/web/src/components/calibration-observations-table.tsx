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
        classes: "border-emerald-900/80 bg-emerald-950/40 text-emerald-300"
      };
    case "clamped":
      return {
        label: "CLAMPED",
        classes: "border-amber-900/80 bg-amber-950/40 text-amber-300"
      };
    case "rejected_outlier":
      return {
        label: "REJECTED",
        classes: "border-rose-900/80 bg-rose-950/40 text-rose-300"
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
                  ? "border-[#3F3F46] bg-[#EDE9DD] font-semibold text-[#000000]"
                  : "border-[#262626] bg-[#0A0A0A] text-[#A1A1AA] hover:border-[#3F3F46] hover:text-[#F5F5F5]"
              }`}
            >
              {tab.label} ({tab.count})
            </button>
          );
        })}
      </div>

      {rows.length === 0 ? (
        <div className="rounded-lg border border-[#262626] bg-[#0A0A0A] p-4 text-xs leading-relaxed text-[#A1A1AA]">
          No travel-time observations recorded yet. When you tap{" "}
          <span className="font-mono text-[#EDE9DD]">Boarded</span> and{" "}
          <span className="font-mono text-[#EDE9DD]">Alighted</span> on Telegram departure alerts,
          the Plane 3 worker runs the 4-step EWMA/MAD calibrator and logs each observation here
          automatically.
        </div>
      ) : visibleRows.length === 0 ? (
        <div className="rounded-lg border border-[#262626] bg-[#0A0A0A] p-4 text-xs text-[#A1A1AA]">
          No recent observations match the selected filter.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[#262626] font-mono text-[10px] uppercase tracking-wider text-[#71717A]">
                <th className="py-2.5 pr-4">Recorded (COT)</th>
                <th className="py-2.5 pr-4">Commute &amp; Leg</th>
                <th className="py-2.5 pr-4">Bucket</th>
                <th className="py-2.5 pr-4 text-right">Observed</th>
                <th className="py-2.5 pr-4 text-right">Scheduled</th>
                <th className="py-2.5 pr-4 text-right">Residual</th>
                <th className="py-2.5 text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1C1C1C]">
              {visibleRows.map((row) => {
                const pill = statusPill(row.status);
                const residualClass =
                  row.residualMin > 0.05
                    ? "text-amber-300"
                    : row.residualMin < -0.05
                      ? "text-emerald-300"
                      : "text-[#A1A1AA]";

                return (
                  <tr key={row.id} className="transition hover:bg-[#141414]/60">
                    <td className="whitespace-nowrap py-2.5 pr-4 font-mono text-[11px] tabular-nums text-[#A1A1AA]">
                      {row.recordedAtLabel}
                    </td>
                    <td className="py-2.5 pr-4">
                      <p className="font-medium text-[#F5F5F5]">{row.commuteName}</p>
                      <p className="mt-0.5 font-mono text-[11px] text-[#A1A1AA]">
                        {row.legLabel}
                      </p>
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4 font-mono text-[11px] tabular-nums text-[#A1A1AA]">
                      {row.dayGroupLabel} @ {row.hourBucketLabel}
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4 text-right font-mono font-medium tabular-nums text-[#F5F5F5]">
                      {formatMinutesDecimal(row.rawMinutes)}
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4 text-right font-mono tabular-nums text-[#A1A1AA]">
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
