"use client";

import { Fragment } from "react";
import { TRANSIT_SYSTEM_LABELS, type LegType, type TransitSystem } from "@/lib/commutes";
import { useLocale } from "@/lib/i18n/locale-context";

export interface CommuteLegStripItem {
  id: string;
  seq: number;
  legType: LegType;
  durationMin?: number | null;
  routeShortName?: string | null;
  system?: TransitSystem | null;
  originName?: string | null;
  destName?: string | null;
}

interface CommuteLegStripProps {
  legs: readonly CommuteLegStripItem[];
  emptyLabel?: string;
}

function formatDurationMin(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "--";
  }
  const rounded = Number.isInteger(value) ? String(value) : value.toFixed(1);
  return `${rounded} min`;
}

function resolveSystemStyle(system: TransitSystem | null | undefined): {
  tag: string;
  border: string;
  accentBar: string;
  badge: string;
} {
  if (system === "troncal") {
    return {
      tag: TRANSIT_SYSTEM_LABELS.troncal,
      border: "border-crimson-border/80 bg-surface",
      accentBar: "bg-crimson",
      badge: "border-crimson-border bg-crimson-bg text-crimson-ink"
    };
  }
  if (system === "alimentador") {
    return {
      tag: TRANSIT_SYSTEM_LABELS.alimentador,
      border: "border-emerald-border/80 bg-surface",
      accentBar: "bg-emerald-signal",
      badge: "border-emerald-border bg-emerald-bg text-emerald-ink"
    };
  }
  if (system === "dual") {
    return {
      tag: TRANSIT_SYSTEM_LABELS.dual,
      border: "border-dual-border/80 bg-surface",
      accentBar: "bg-dual-ink",
      badge: "border-dual-border bg-dual-bg text-dual-ink"
    };
  }
  if (system === "transmicable") {
    return {
      tag: TRANSIT_SYSTEM_LABELS.transmicable,
      border: "border-cable-border/80 bg-surface",
      accentBar: "bg-cable-ink",
      badge: "border-cable-border bg-cable-bg text-cable-ink"
    };
  }
  // Default Zonal / SITP
  return {
    tag: system ? TRANSIT_SYSTEM_LABELS[system] : "SITP",
    border: "border-emerald-border/70 bg-surface",
    accentBar: "bg-emerald-signal",
    badge: "border-emerald-border bg-emerald-bg text-emerald-ink"
  };
}

function LegConnector() {
  return (
    <div
      aria-hidden="true"
      className="hidden shrink-0 items-center justify-center px-0.5 text-faint md:flex"
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 14 14"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="opacity-70"
      >
        <path
          d="M2.5 7H11.5M11.5 7L8 3.5M11.5 7L8 10.5"
          stroke="currentColor"
          strokeWidth="1.25"
          strokeLinecap="square"
        />
      </svg>
    </div>
  );
}

export function CommuteLegStrip({ legs, emptyLabel }: CommuteLegStripProps) {
  const { t } = useLocale();

  if (legs.length === 0) {
    return (
      <div className="rounded-lg border border-line-subtle bg-subtle px-3.5 py-2.5 text-xs text-muted">
        {emptyLabel ?? t("commutes.noLegs")}
      </div>
    );
  }

  return (
    <div
      role="list"
      aria-label={t("commutes.legChain", { count: legs.length })}
      className="flex w-full flex-col gap-2 md:flex-row md:items-stretch md:gap-1"
    >
      {legs.map((leg, index) => {
        const isLast = index === legs.length - 1;

        if (leg.legType === "walk") {
          return (
            <Fragment key={leg.id}>
              <div
                role="listitem"
                className="flex items-center justify-between gap-2 rounded-lg border border-line bg-subtle px-3 py-2 md:w-28 md:shrink-0 md:flex-col md:items-start md:justify-center md:gap-1"
              >
                <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
                  {t("common.walkBadge")}
                </span>
                <span className="font-mono text-sm font-semibold tabular-nums text-ink-strong">
                  {formatDurationMin(leg.durationMin)}
                </span>
              </div>
              {!isLast ? <LegConnector /> : null}
            </Fragment>
          );
        }

        if (leg.legType === "transfer") {
          return (
            <Fragment key={leg.id}>
              <div
                role="listitem"
                className="flex items-center justify-between gap-2 rounded-lg border border-amber-border/75 bg-amber-bg/35 px-3 py-2 md:w-28 md:shrink-0 md:flex-col md:items-start md:justify-center md:gap-1"
              >
                <span className="font-mono text-[10px] uppercase tracking-wider text-amber-ink">
                  {t("common.transferBadge")}
                </span>
                <span className="font-mono text-sm font-semibold tabular-nums text-ink-strong">
                  {formatDurationMin(leg.durationMin)}
                </span>
              </div>
              {!isLast ? <LegConnector /> : null}
            </Fragment>
          );
        }

        const style = resolveSystemStyle(leg.system);
        const routeCode = leg.routeShortName ?? "?";
        const originText = leg.originName ?? "?";
        const destText = leg.destName ?? "?";
        const corridorTooltip = `${routeCode}: ${originText} -> ${destText}`;

        return (
          <Fragment key={leg.id}>
            <div
              role="listitem"
              title={corridorTooltip}
              className={`relative flex min-w-0 flex-1 flex-col justify-between overflow-hidden rounded-lg border px-3 py-2 pl-3.5 ${style.border}`}
            >
              <span
                aria-hidden="true"
                className={`absolute inset-y-0 left-0 w-1 ${style.accentBar}`}
              />
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-mono text-xs font-bold tracking-tight text-ink-strong">
                  {routeCode}
                </span>
                <span
                  className={`rounded border px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider ${style.badge}`}
                >
                  {style.tag}
                </span>
              </div>
              <div className="mt-1.5 space-y-0.5 text-[11px] leading-tight">
                <p className="truncate font-medium text-ink" title={originText}>
                  {originText}
                </p>
                <p className="truncate text-muted" title={destText}>
                  <span aria-hidden="true" className="mr-1 font-mono text-[10px] text-faint">
                    -&gt;
                  </span>
                  {destText}
                </p>
              </div>
            </div>
            {!isLast ? <LegConnector /> : null}
          </Fragment>
        );
      })}
    </div>
  );
}
