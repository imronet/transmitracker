"use client";

import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  TRANSIT_SYSTEMS,
  TRANSIT_SYSTEM_LABELS,
  type CatalogRouteItem,
  type PatternStopItem,
  type RoutePatternItem,
  type TransitSystem
} from "@/lib/commutes";

export interface TransitLegDraftState {
  routeId: string | null;
  route: CatalogRouteItem | null;
  patterns: RoutePatternItem[];
  selectedDirectionId: 0 | 1 | null;
  originStopId: string | null;
  destStopId: string | null;
  defaultMinutes: string;
  cvHPrior: string;
  initialBiasMin: string;
  cicloviaSurchargeMin: string;
}

interface TransitLegEditorProps {
  legIndex: number;
  draft: TransitLegDraftState;
  error?: string | undefined;
  disabled: boolean;
  onChange: (patch: Partial<TransitLegDraftState>) => void;
}

function systemBadgeClasses(system: TransitSystem): string {
  switch (system) {
    case "troncal":
      return "border-rose-900/80 bg-rose-950/40 text-rose-300";
    case "dual":
      return "border-fuchsia-900/80 bg-fuchsia-950/40 text-fuchsia-300";
    case "transmicable":
      return "border-cyan-900/80 bg-cyan-950/40 text-cyan-300";
    case "alimentador":
      return "border-emerald-900/80 bg-emerald-950/40 text-emerald-300";
    default:
      return "border-sky-900/80 bg-sky-950/40 text-sky-300";
  }
}

function findMatchingDirectionId(
  patterns: readonly RoutePatternItem[],
  originStopId: string | null,
  destStopId: string | null
): 0 | 1 | null {
  if (patterns.length === 0) {
    return null;
  }

  if (originStopId && destStopId) {
    for (const pattern of patterns) {
      const originIdx = pattern.stops.findIndex((s) => s.stopId === originStopId);
      let destIdx = -1;
      for (let i = pattern.stops.length - 1; i >= 0; i -= 1) {
        if (pattern.stops[i]?.stopId === destStopId) {
          destIdx = i;
          break;
        }
      }
      if (originIdx !== -1 && destIdx !== -1 && originIdx < destIdx) {
        return pattern.directionId;
      }
    }
  }

  if (originStopId) {
    const withOrigin = patterns.find((p) => p.stops.some((s) => s.stopId === originStopId));
    if (withOrigin) {
      return withOrigin.directionId;
    }
  }

  return patterns[0]?.directionId ?? null;
}

function filterStopsByQuery(stops: readonly PatternStopItem[], query: string): PatternStopItem[] {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) {
    return stops.slice();
  }
  return stops.filter((stop) => {
    const seqText = String(stop.stopSequence);
    const codeText = (stop.stopCode ?? "").toLowerCase();
    const nameText = stop.stopName.toLowerCase();
    return (
      nameText.includes(normalized) ||
      codeText.includes(normalized) ||
      seqText === normalized ||
      `#${seqText}` === normalized
    );
  });
}

export const TransitLegEditor = memo(function TransitLegEditor({
  legIndex,
  draft,
  error,
  disabled,
  onChange
}: TransitLegEditorProps) {
  const [searchOpen, setSearchOpen] = useState(!draft.routeId);
  const [searchQuery, setSearchQuery] = useState("");
  const [systemFilter, setSystemFilter] = useState<TransitSystem | "">("");
  const [searchResults, setSearchResults] = useState<CatalogRouteItem[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [patternsLoading, setPatternsLoading] = useState(false);
  const [patternsError, setPatternsError] = useState<string | null>(null);

  const [originFilter, setOriginFilter] = useState("");
  const [destFilter, setDestFilter] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(
    Boolean(draft.cvHPrior || draft.initialBiasMin || draft.cicloviaSurchargeMin)
  );

  const latestRouteIdRef = useRef<string | null>(draft.routeId);
  latestRouteIdRef.current = draft.routeId;

  // Debounced live route search against /api/catalog/routes
  useEffect(() => {
    if (!searchOpen) {
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setSearchLoading(true);
      setSearchError(null);
      try {
        const params = new URLSearchParams();
        if (searchQuery.trim().length > 0) {
          params.set("q", searchQuery.trim());
        }
        if (systemFilter) {
          params.set("system", systemFilter);
        }

        const response = await fetch(`/api/catalog/routes?${params.toString()}`, {
          method: "GET",
          signal: controller.signal,
          headers: { Accept: "application/json" }
        });

        if (!response.ok) {
          const payload = (await response.json().catch(() => null)) as { error?: string } | null;
          setSearchError(payload?.error ?? `Route search failed (${response.status}).`);
          setSearchResults([]);
          return;
        }

        const payload = (await response.json()) as { routes?: CatalogRouteItem[] };
        setSearchResults(Array.isArray(payload.routes) ? payload.routes : []);
      } catch (err) {
        if ((err as { name?: string })?.name === "AbortError") {
          return;
        }
        setSearchError("Unable to reach catalog search API.");
        setSearchResults([]);
      } finally {
        if (!controller.signal.aborted) {
          setSearchLoading(false);
        }
      }
    }, 220);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [searchOpen, searchQuery, systemFilter]);

  async function loadRoutePatterns(route: CatalogRouteItem) {
    setPatternsLoading(true);
    setPatternsError(null);

    try {
      const response = await fetch(
        `/api/catalog/routes/${encodeURIComponent(route.routeId)}/patterns`,
        {
          method: "GET",
          headers: { Accept: "application/json" }
        }
      );

      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as { error?: string } | null;
        if (latestRouteIdRef.current === route.routeId) {
          setPatternsError(payload?.error ?? `Failed to load route patterns (${response.status}).`);
        }
        return;
      }

      const payload = (await response.json()) as {
        route?: CatalogRouteItem;
        patterns?: RoutePatternItem[];
      };

      if (latestRouteIdRef.current !== route.routeId) {
        return;
      }

      const loadedPatterns = Array.isArray(payload.patterns) ? payload.patterns : [];
      const nextDirection = findMatchingDirectionId(loadedPatterns, null, null);
      onChange({
        route: payload.route ?? route,
        patterns: loadedPatterns,
        selectedDirectionId: nextDirection
      });
    } catch {
      if (latestRouteIdRef.current === route.routeId) {
        setPatternsError("Unable to fetch stop patterns for the selected route.");
      }
    } finally {
      if (latestRouteIdRef.current === route.routeId) {
        setPatternsLoading(false);
      }
    }
  }

  function handleSelectRoute(route: CatalogRouteItem) {
    setSearchOpen(false);
    setOriginFilter("");
    setDestFilter("");
    setPatternsError(null);

    onChange({
      routeId: route.routeId,
      route,
      patterns: [],
      selectedDirectionId: null,
      originStopId: null,
      destStopId: null
    });

    void loadRoutePatterns(route);
  }

  const activePattern = useMemo(() => {
    if (draft.patterns.length === 0) {
      return null;
    }
    if (draft.selectedDirectionId !== null) {
      const found = draft.patterns.find((p) => p.directionId === draft.selectedDirectionId);
      if (found) {
        return found;
      }
    }
    return draft.patterns[0] ?? null;
  }, [draft.patterns, draft.selectedDirectionId]);

  const orderedStops = activePattern?.stops ?? [];

  // Origin stops exclude the final stop (since a destination must follow origin)
  const selectableOriginStops = useMemo(() => {
    if (orderedStops.length <= 1) {
      return orderedStops;
    }
    return orderedStops.slice(0, orderedStops.length - 1);
  }, [orderedStops]);

  const selectedOriginStop = useMemo(() => {
    if (!draft.originStopId) {
      return null;
    }
    return orderedStops.find((s) => s.stopId === draft.originStopId) ?? null;
  }, [orderedStops, draft.originStopId]);

  const downstreamDestStops = useMemo(() => {
    if (!selectedOriginStop) {
      return [] as PatternStopItem[];
    }
    return orderedStops.filter((s) => s.stopSequence > selectedOriginStop.stopSequence);
  }, [orderedStops, selectedOriginStop]);

  const selectedDestStop = useMemo(() => {
    if (!draft.destStopId) {
      return null;
    }
    return downstreamDestStops.find((s) => s.stopId === draft.destStopId) ?? null;
  }, [downstreamDestStops, draft.destStopId]);

  const filteredOriginStops = useMemo(
    () => filterStopsByQuery(selectableOriginStops, originFilter),
    [selectableOriginStops, originFilter]
  );

  const filteredDestStops = useMemo(
    () => filterStopsByQuery(downstreamDestStops, destFilter),
    [downstreamDestStops, destFilter]
  );

  function handleSelectDirection(directionId: 0 | 1) {
    if (draft.selectedDirectionId === directionId) {
      return;
    }
    const nextPattern = draft.patterns.find((p) => p.directionId === directionId);
    const nextStops = nextPattern?.stops ?? [];
    const nextOriginIdx = draft.originStopId
      ? nextStops.findIndex((s) => s.stopId === draft.originStopId)
      : -1;
    let nextDestIdx = -1;
    if (draft.destStopId) {
      for (let i = nextStops.length - 1; i >= 0; i -= 1) {
        if (nextStops[i]?.stopId === draft.destStopId) {
          nextDestIdx = i;
          break;
        }
      }
    }

    const keepOrigin = nextOriginIdx !== -1 && nextOriginIdx < nextStops.length - 1;
    const keepDest = keepOrigin && nextDestIdx !== -1 && nextDestIdx > nextOriginIdx;

    setOriginFilter("");
    setDestFilter("");
    onChange({
      selectedDirectionId: directionId,
      originStopId: keepOrigin ? draft.originStopId : null,
      destStopId: keepDest ? draft.destStopId : null
    });
  }

  function handleSelectOrigin(stop: PatternStopItem) {
    // Auto-clear destination if origin moves to or past the currently selected destination
    let nextDestStopId = draft.destStopId;
    if (nextDestStopId) {
      const stillDownstream = orderedStops.some(
        (candidate) =>
          candidate.stopId === nextDestStopId && candidate.stopSequence > stop.stopSequence
      );
      if (!stillDownstream) {
        nextDestStopId = null;
      }
    }

    onChange({
      originStopId: stop.stopId,
      destStopId: nextDestStopId
    });
  }

  function handleSelectDest(stop: PatternStopItem) {
    onChange({
      destStopId: stop.stopId
    });
  }

  return (
    <div className="space-y-4">
      {/* Step 1: Route Search / Selected Route */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label
            htmlFor={`leg-${legIndex}-route-search`}
            className="font-mono text-[11px] uppercase tracking-wider text-[#A1A1AA]"
          >
            1. Route
          </label>
          {draft.route ? (
            <button
              type="button"
              disabled={disabled}
              onClick={() => setSearchOpen((prev) => !prev)}
              className="font-mono text-[11px] text-[#EDE9DD] underline decoration-[#52525B] underline-offset-4 transition hover:text-[#F5F5F5]"
            >
              {searchOpen ? "Close search" : "Change route"}
            </button>
          ) : null}
        </div>

        {draft.route ? (
          <div className="rounded-lg border border-emerald-900/60 bg-[#0A0A0A] px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-sm font-semibold text-[#F5F5F5]">
                {draft.route.shortName}
              </span>
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] tracking-wider ${systemBadgeClasses(draft.route.system)}`}
              >
                {TRANSIT_SYSTEM_LABELS[draft.route.system]}
              </span>
              {draft.route.riderCodes.length > 0 ? (
                <span className="font-mono text-[11px] text-[#A1A1AA]">
                  Codes: {draft.route.riderCodes.join(", ")}
                </span>
              ) : null}
              <span className="ml-auto font-mono text-[10px] text-[#71717A]">
                ID {draft.route.routeId}
              </span>
            </div>
            {draft.route.longName ? (
              <p className="mt-1 text-xs text-[#A1A1AA]">{draft.route.longName}</p>
            ) : null}
          </div>
        ) : null}

        {searchOpen ? (
          <div className="space-y-2.5 rounded-lg border border-[#262626] bg-[#0A0A0A] p-3">
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id={`leg-${legIndex}-route-search`}
                type="text"
                value={searchQuery}
                disabled={disabled}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search route code or name (e.g. H635, B11, C25, Portal Norte)..."
                className="w-full rounded-md border border-[#262626] bg-[#000000] px-3 py-2 text-xs text-[#F5F5F5] placeholder-[#71717A] focus:border-emerald-600 focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                disabled={disabled}
                onClick={() => setSystemFilter("")}
                className={`rounded border px-2 py-0.5 font-mono text-[10px] transition ${
                  systemFilter === ""
                    ? "border-[#EDE9DD] bg-[#EDE9DD] text-[#000000]"
                    : "border-[#262626] bg-[#111111] text-[#A1A1AA] hover:border-[#3F3F46]"
                }`}
              >
                ALL
              </button>
              {TRANSIT_SYSTEMS.map((sys) => (
                <button
                  key={sys}
                  type="button"
                  disabled={disabled}
                  onClick={() => setSystemFilter(sys)}
                  className={`rounded border px-2 py-0.5 font-mono text-[10px] transition ${
                    systemFilter === sys
                      ? "border-[#EDE9DD] bg-[#EDE9DD] text-[#000000]"
                      : "border-[#262626] bg-[#111111] text-[#A1A1AA] hover:border-[#3F3F46]"
                  }`}
                >
                  {TRANSIT_SYSTEM_LABELS[sys]}
                </button>
              ))}
            </div>

            {searchError ? (
              <p role="alert" className="text-xs text-rose-300">
                {searchError}
              </p>
            ) : null}

            <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
              {searchLoading ? (
                <p className="py-3 text-center font-mono text-[11px] text-[#71717A]">
                  Searching synced GTFS catalog...
                </p>
              ) : searchResults.length === 0 ? (
                <p className="py-3 text-center text-xs text-[#71717A]">
                  No matching routes found. Try a rider code (e.g. H635) or route name.
                </p>
              ) : (
                searchResults.map((route) => {
                  const isSelected = draft.routeId === route.routeId;
                  return (
                    <button
                      key={route.routeId}
                      type="button"
                      disabled={disabled}
                      onClick={() => handleSelectRoute(route)}
                      className={`w-full rounded-md border px-3 py-2 text-left transition ${
                        isSelected
                          ? "border-emerald-700/80 bg-emerald-950/30"
                          : "border-[#1F1F1F] bg-[#111111] hover:border-[#3F3F46] hover:bg-[#161616]"
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-semibold text-[#F5F5F5]">
                          {route.shortName}
                        </span>
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] tracking-wider ${systemBadgeClasses(route.system)}`}
                        >
                          {TRANSIT_SYSTEM_LABELS[route.system]}
                        </span>
                        {route.riderCodes.length > 0 ? (
                          <span className="font-mono text-[10px] text-[#A1A1AA]">
                            [{route.riderCodes.join(", ")}]
                          </span>
                        ) : null}
                        <span className="ml-auto font-mono text-[10px] text-[#71717A]">
                          {route.routeId}
                        </span>
                      </div>
                      {route.longName ? (
                        <p className="mt-1 truncate text-xs text-[#A1A1AA]">{route.longName}</p>
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        ) : null}
      </div>

      {/* Step 2: Direction Selector */}
      {draft.routeId ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[11px] uppercase tracking-wider text-[#A1A1AA]">
              2. Direction Pattern
            </span>
            {patternsLoading ? (
              <span className="font-mono text-[11px] text-[#71717A]">Loading stops...</span>
            ) : null}
          </div>

          {patternsError ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-rose-900/80 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
              <span>{patternsError}</span>
              {draft.route ? (
                <button
                  type="button"
                  onClick={() => void loadRoutePatterns(draft.route!)}
                  className="shrink-0 rounded border border-rose-700/80 px-2 py-0.5 font-mono text-[10px] text-rose-100 hover:bg-rose-900/50"
                >
                  Retry
                </button>
              ) : null}
            </div>
          ) : null}

          {!patternsLoading && draft.patterns.length === 0 && !patternsError ? (
            <p className="rounded-md border border-amber-900/80 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
              No synced stop patterns found for this route yet.
            </p>
          ) : null}

          {draft.patterns.length > 0 ? (
            <div className="grid gap-2 sm:grid-cols-2">
              {draft.patterns.map((pattern) => {
                const isActive = activePattern?.directionId === pattern.directionId;
                return (
                  <button
                    key={pattern.directionId}
                    type="button"
                    disabled={disabled}
                    onClick={() => handleSelectDirection(pattern.directionId)}
                    className={`rounded-lg border px-3 py-2 text-left transition ${
                      isActive
                        ? "border-emerald-700/80 bg-emerald-950/30 text-[#F5F5F5]"
                        : "border-[#262626] bg-[#0A0A0A] text-[#A1A1AA] hover:border-[#3F3F46] hover:text-[#EDE9DD]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-xs font-medium">
                        Dir {pattern.directionId}
                      </span>
                      <span className="font-mono text-[10px] tabular-nums text-[#71717A]">
                        {pattern.stops.length} stops
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-xs text-[#A1A1AA]">
                      {pattern.headsign || "Standard sequence"}
                    </p>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Step 3 & 4: Origin & Destination Stop Selectors */}
      {activePattern && orderedStops.length > 0 ? (
        <div className="grid gap-3 lg:grid-cols-2">
          {/* Origin Stop */}
          <div className="space-y-2 rounded-lg border border-[#262626] bg-[#0A0A0A] p-3">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor={`leg-${legIndex}-origin-filter`}
                className="font-mono text-[11px] uppercase tracking-wider text-[#A1A1AA]"
              >
                3. Origin Stop
              </label>
              <span className="font-mono text-[10px] tabular-nums text-[#71717A]">
                {selectableOriginStops.length} stops
              </span>
            </div>

            {selectedOriginStop ? (
              <div className="rounded border border-emerald-900/70 bg-emerald-950/25 px-2.5 py-1.5 text-xs">
                <span className="font-mono text-[11px] tabular-nums text-emerald-300">
                  #{String(selectedOriginStop.stopSequence).padStart(2, "0")}
                </span>{" "}
                <span className="font-medium text-[#F5F5F5]">{selectedOriginStop.stopName}</span>
                {selectedOriginStop.stopCode ? (
                  <span className="ml-1.5 font-mono text-[10px] text-[#A1A1AA]">
                    ({selectedOriginStop.stopCode})
                  </span>
                ) : null}
              </div>
            ) : (
              <p className="font-mono text-[11px] text-[#71717A]">Select boarding stop below</p>
            )}

            <input
              id={`leg-${legIndex}-origin-filter`}
              type="text"
              value={originFilter}
              disabled={disabled}
              onChange={(e) => setOriginFilter(e.target.value)}
              placeholder="Filter origin stop..."
              className="w-full rounded-md border border-[#262626] bg-[#000000] px-2.5 py-1.5 text-xs text-[#F5F5F5] placeholder-[#71717A] focus:border-emerald-600 focus:outline-none"
            />

            <div className="max-h-48 space-y-1 overflow-y-auto pr-1">
              {filteredOriginStops.length === 0 ? (
                <p className="py-2 text-center text-xs text-[#71717A]">No stops match filter.</p>
              ) : (
                filteredOriginStops.map((stop) => {
                  const selected = draft.originStopId === stop.stopId;
                  return (
                    <button
                      key={`${stop.stopSequence}-${stop.stopId}`}
                      type="button"
                      disabled={disabled}
                      onClick={() => handleSelectOrigin(stop)}
                      className={`flex w-full items-center gap-2 rounded border px-2.5 py-1.5 text-left text-xs transition ${
                        selected
                          ? "border-emerald-700/80 bg-emerald-950/40 text-[#F5F5F5]"
                          : "border-transparent bg-[#111111] text-[#EDE9DD] hover:border-[#3F3F46]"
                      }`}
                    >
                      <span className="w-7 shrink-0 font-mono text-[10px] tabular-nums text-[#71717A]">
                        #{String(stop.stopSequence).padStart(2, "0")}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{stop.stopName}</span>
                      {stop.stopCode ? (
                        <span className="shrink-0 font-mono text-[10px] text-[#71717A]">
                          {stop.stopCode}
                        </span>
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Destination Stop (strictly downstream of origin) */}
          <div className="space-y-2 rounded-lg border border-[#262626] bg-[#0A0A0A] p-3">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor={`leg-${legIndex}-dest-filter`}
                className="font-mono text-[11px] uppercase tracking-wider text-[#A1A1AA]"
              >
                4. Destination Stop
              </label>
              <span className="font-mono text-[10px] tabular-nums text-[#71717A]">
                {selectedOriginStop
                  ? `${downstreamDestStops.length} downstream`
                  : "Pick origin first"}
              </span>
            </div>

            {selectedDestStop ? (
              <div className="rounded border border-emerald-900/70 bg-emerald-950/25 px-2.5 py-1.5 text-xs">
                <span className="font-mono text-[11px] tabular-nums text-emerald-300">
                  #{String(selectedDestStop.stopSequence).padStart(2, "0")}
                </span>{" "}
                <span className="font-medium text-[#F5F5F5]">{selectedDestStop.stopName}</span>
                {selectedDestStop.stopCode ? (
                  <span className="ml-1.5 font-mono text-[10px] text-[#A1A1AA]">
                    ({selectedDestStop.stopCode})
                  </span>
                ) : null}
              </div>
            ) : (
              <p className="font-mono text-[11px] text-[#71717A]">
                {selectedOriginStop
                  ? "Select alighting stop strictly after origin"
                  : "Waiting for origin stop"}
              </p>
            )}

            <input
              id={`leg-${legIndex}-dest-filter`}
              type="text"
              value={destFilter}
              disabled={disabled || !selectedOriginStop}
              onChange={(e) => setDestFilter(e.target.value)}
              placeholder={
                selectedOriginStop ? "Filter destination stop..." : "Select origin stop first"
              }
              className="w-full rounded-md border border-[#262626] bg-[#000000] px-2.5 py-1.5 text-xs text-[#F5F5F5] placeholder-[#71717A] focus:border-emerald-600 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
            />

            <div className="max-h-48 space-y-1 overflow-y-auto pr-1">
              {!selectedOriginStop ? (
                <p className="py-2 text-center text-xs text-[#71717A]">
                  Select an origin stop to list valid downstream destinations.
                </p>
              ) : filteredDestStops.length === 0 ? (
                <p className="py-2 text-center text-xs text-[#71717A]">
                  No downstream stops match filter.
                </p>
              ) : (
                filteredDestStops.map((stop) => {
                  const selected = draft.destStopId === stop.stopId;
                  return (
                    <button
                      key={`${stop.stopSequence}-${stop.stopId}`}
                      type="button"
                      disabled={disabled}
                      onClick={() => handleSelectDest(stop)}
                      className={`flex w-full items-center gap-2 rounded border px-2.5 py-1.5 text-left text-xs transition ${
                        selected
                          ? "border-emerald-700/80 bg-emerald-950/40 text-[#F5F5F5]"
                          : "border-transparent bg-[#111111] text-[#EDE9DD] hover:border-[#3F3F46]"
                      }`}
                    >
                      <span className="w-7 shrink-0 font-mono text-[10px] tabular-nums text-[#71717A]">
                        #{String(stop.stopSequence).padStart(2, "0")}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{stop.stopName}</span>
                      {stop.stopCode ? (
                        <span className="shrink-0 font-mono text-[10px] text-[#71717A]">
                          {stop.stopCode}
                        </span>
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* Step 5: Fallback Duration & Collapsible Advanced Parameters */}
      <div className="grid gap-3 border-t border-[#1F1F1F] pt-3 sm:grid-cols-2">
        <div>
          <label
            htmlFor={`leg-${legIndex}-default-min`}
            className="block font-mono text-[11px] uppercase tracking-wider text-[#A1A1AA]"
          >
            Fallback Duration (min)
          </label>
          <input
            id={`leg-${legIndex}-default-min`}
            type="number"
            min={0.5}
            max={180}
            step={0.5}
            required
            disabled={disabled}
            value={draft.defaultMinutes}
            onChange={(e) => onChange({ defaultMinutes: e.target.value })}
            className="mt-1.5 w-full rounded-md border border-[#262626] bg-[#0A0A0A] px-3 py-2 font-mono text-xs tabular-nums text-[#F5F5F5] focus:border-emerald-600 focus:outline-none"
          />
          <p className="mt-1 text-[11px] text-[#71717A]">
            Used before GTFS leg profiles sync or when schedule runtime is unavailable.
          </p>
        </div>

        <div className="flex items-end">
          <button
            type="button"
            disabled={disabled}
            onClick={() => setShowAdvanced((prev) => !prev)}
            className="rounded-md border border-[#262626] bg-[#0A0A0A] px-3 py-2 font-mono text-[11px] text-[#A1A1AA] transition hover:border-[#3F3F46] hover:text-[#F5F5F5]"
          >
            {showAdvanced ? "Hide advanced parameters" : "Advanced parameters"}
          </button>
        </div>
      </div>

      {showAdvanced ? (
        <div className="grid gap-3 rounded-lg border border-[#262626] bg-[#0A0A0A] p-3 sm:grid-cols-3">
          <div>
            <label
              htmlFor={`leg-${legIndex}-cv-h`}
              className="block font-mono text-[10px] uppercase tracking-wider text-[#A1A1AA]"
            >
              cv_h_prior (0.05..1.5)
            </label>
            <input
              id={`leg-${legIndex}-cv-h`}
              type="number"
              min={0.05}
              max={1.5}
              step={0.05}
              disabled={disabled}
              placeholder="System default"
              value={draft.cvHPrior}
              onChange={(e) => onChange({ cvHPrior: e.target.value })}
              className="mt-1 w-full rounded-md border border-[#262626] bg-[#000000] px-2.5 py-1.5 font-mono text-xs tabular-nums text-[#F5F5F5] placeholder-[#52525B] focus:border-emerald-600 focus:outline-none"
            />
          </div>

          <div>
            <label
              htmlFor={`leg-${legIndex}-initial-bias`}
              className="block font-mono text-[10px] uppercase tracking-wider text-[#A1A1AA]"
            >
              initial_bias_min (-30..60)
            </label>
            <input
              id={`leg-${legIndex}-initial-bias`}
              type="number"
              min={-30}
              max={60}
              step={0.5}
              disabled={disabled}
              placeholder="0"
              value={draft.initialBiasMin}
              onChange={(e) => onChange({ initialBiasMin: e.target.value })}
              className="mt-1 w-full rounded-md border border-[#262626] bg-[#000000] px-2.5 py-1.5 font-mono text-xs tabular-nums text-[#F5F5F5] placeholder-[#52525B] focus:border-emerald-600 focus:outline-none"
            />
          </div>

          <div>
            <label
              htmlFor={`leg-${legIndex}-ciclovia`}
              className="block font-mono text-[10px] uppercase tracking-wider text-[#A1A1AA]"
            >
              ciclovia_surcharge_min (0..60)
            </label>
            <input
              id={`leg-${legIndex}-ciclovia`}
              type="number"
              min={0}
              max={60}
              step={0.5}
              disabled={disabled}
              placeholder="0"
              value={draft.cicloviaSurchargeMin}
              onChange={(e) => onChange({ cicloviaSurchargeMin: e.target.value })}
              className="mt-1 w-full rounded-md border border-[#262626] bg-[#000000] px-2.5 py-1.5 font-mono text-xs tabular-nums text-[#F5F5F5] placeholder-[#52525B] focus:border-emerald-600 focus:outline-none"
            />
          </div>
        </div>
      ) : null}

      {error ? (
        <p
          role="alert"
          className="rounded-md border border-rose-900/80 bg-rose-950/40 px-3 py-2 text-xs text-rose-200"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
});
