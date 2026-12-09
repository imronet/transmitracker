import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import {
  CommuteBuilderForm,
  type InitialCommuteData,
  type InitialCommuteLegData
} from "@/components/commute-builder-form";
import { requireAuthorizedUser } from "@/lib/auth";
import type {
  CatalogRouteItem,
  CommuteScheduleMode,
  LegType,
  PatternStopItem,
  RoutePatternItem,
  TransitSystem
} from "@/lib/commutes";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { createTranslator } from "@/lib/i18n";
import { getServerLocale } from "@/lib/i18n/server";

export const metadata: Metadata = {
  title: "Edit Commute"
};

export const dynamic = "force-dynamic";

const UuidParamSchema = z.string().uuid();

interface CommuteRowRecord {
  id: string;
  name: string;
  schedule_mode: CommuteScheduleMode;
  target_arrival_sec: number;
  target_departure_sec: number | null;
  active_days_mask: number;
  safety_margin_min: number;
  z_skew: number | string;
  enabled: boolean;
}

interface CommuteLegRowRecord {
  id: string;
  seq: number;
  leg_type: LegType;
  route_id: string | null;
  origin_stop_id: string | null;
  dest_stop_id: string | null;
  default_minutes: number | string;
  cv_h_prior: number | string | null;
  initial_bias_min: number | string | null;
  ciclovia_surcharge_min: number | string | null;
}

interface TrackedRouteRecord {
  route_id: string;
  short_name: string;
  long_name: string | null;
  rider_codes: string[] | null;
  system: TransitSystem;
  direction_label: string | null;
}

interface TrackedRoutePatternRecord {
  route_id: string;
  direction_id: 0 | 1;
  headsign: string | null;
  stop_ids: string[] | null;
}

interface TrackedStopRecord {
  stop_id: string;
  code: string | null;
  name: string;
  parent_station: string | null;
}

function resolveMatchedDirectionId(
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
  return patterns[0]?.directionId ?? null;
}

export default async function EditCommutePage({
  params
}: {
  params: Promise<{ id: string }>;
}) {
  await requireAuthorizedUser();
  const locale = await getServerLocale();
  const t = createTranslator(locale);

  const { id } = await params;
  const parsedId = UuidParamSchema.safeParse(id);
  if (!parsedId.success) {
    notFound();
  }

  const supabase = await createSupabaseServerClient();

  const [commuteRes, legsRes] = await Promise.all([
    supabase
      .from("commutes")
      .select(
        "id, name, schedule_mode, target_arrival_sec, target_departure_sec, active_days_mask, safety_margin_min, z_skew, enabled"
      )
      .eq("id", parsedId.data)
      .maybeSingle<CommuteRowRecord>(),
    supabase
      .from("commute_legs")
      .select(
        "id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes, cv_h_prior, initial_bias_min, ciclovia_surcharge_min"
      )
      .eq("commute_id", parsedId.data)
      .order("seq", { ascending: true })
  ]);

  if (!commuteRes.data) {
    notFound();
  }

  const commute = commuteRes.data;
  const legRows = (legsRes.data ?? []) as CommuteLegRowRecord[];

  const referencedRouteIds = Array.from(
    new Set(
      legRows
        .map((leg) => leg.route_id)
        .filter((routeId): routeId is string => typeof routeId === "string" && routeId.length > 0)
    )
  );

  const [routesRes, patternsRes] = await Promise.all([
    referencedRouteIds.length > 0
      ? supabase
          .from("tracked_routes")
          .select("route_id, short_name, long_name, rider_codes, system, direction_label")
          .in("route_id", referencedRouteIds)
      : Promise.resolve({ data: [] as TrackedRouteRecord[] }),
    referencedRouteIds.length > 0
      ? supabase
          .from("tracked_route_patterns")
          .select("route_id, direction_id, headsign, stop_ids")
          .in("route_id", referencedRouteIds)
          .order("direction_id", { ascending: true })
      : Promise.resolve({ data: [] as TrackedRoutePatternRecord[] })
  ]);

  const routeRecords = (routesRes.data ?? []) as TrackedRouteRecord[];
  const patternRecords = (patternsRes.data ?? []) as TrackedRoutePatternRecord[];

  const uniqueStopIds = new Set<string>();
  for (const pattern of patternRecords) {
    if (Array.isArray(pattern.stop_ids)) {
      for (const stopId of pattern.stop_ids) {
        if (stopId) {
          uniqueStopIds.add(stopId);
        }
      }
    }
  }
  for (const leg of legRows) {
    if (leg.origin_stop_id) {
      uniqueStopIds.add(leg.origin_stop_id);
    }
    if (leg.dest_stop_id) {
      uniqueStopIds.add(leg.dest_stop_id);
    }
  }

  const stopIdList = Array.from(uniqueStopIds);
  const stopsById = new Map<string, TrackedStopRecord>();

  if (stopIdList.length > 0) {
    const CHUNK_SIZE = 100;
    const chunks: string[][] = [];
    for (let i = 0; i < stopIdList.length; i += CHUNK_SIZE) {
      chunks.push(stopIdList.slice(i, i + CHUNK_SIZE));
    }

    const stopChunkResults = await Promise.all(
      chunks.map((chunk) =>
        supabase
          .from("tracked_stops")
          .select("stop_id, code, name, parent_station")
          .in("stop_id", chunk)
      )
    );

    for (const res of stopChunkResults) {
      for (const stop of (res.data ?? []) as TrackedStopRecord[]) {
        stopsById.set(stop.stop_id, stop);
      }
    }
  }

  const routesById = new Map<string, CatalogRouteItem>(
    routeRecords.map((r) => [
      r.route_id,
      {
        routeId: r.route_id,
        shortName: r.short_name,
        longName: r.long_name,
        riderCodes: Array.isArray(r.rider_codes) ? r.rider_codes : [],
        system: r.system,
        directionLabel: r.direction_label
      }
    ])
  );

  const patternsByRouteId = new Map<string, RoutePatternItem[]>();
  for (const pattern of patternRecords) {
    const rawStopIds = Array.isArray(pattern.stop_ids) ? pattern.stop_ids : [];
    const stops: PatternStopItem[] = rawStopIds.map((stopId, idx) => {
      const stop = stopsById.get(stopId);
      return {
        stopId,
        stopCode: stop?.code ?? null,
        stopName: stop?.name ?? stopId,
        parentStation: stop?.parent_station ?? null,
        stopSequence: idx + 1
      };
    });

    const list = patternsByRouteId.get(pattern.route_id) ?? [];
    list.push({
      routeId: pattern.route_id,
      directionId: pattern.direction_id,
      headsign: pattern.headsign,
      stops
    });
    patternsByRouteId.set(pattern.route_id, list);
  }

  const initialLegs: InitialCommuteLegData[] = legRows.map((leg) => {
    const route = leg.route_id ? routesById.get(leg.route_id) ?? null : null;
    const patterns = leg.route_id ? patternsByRouteId.get(leg.route_id) ?? [] : [];
    const selectedDirectionId =
      leg.leg_type === "transit"
        ? resolveMatchedDirectionId(patterns, leg.origin_stop_id, leg.dest_stop_id)
        : null;

    return {
      id: leg.id,
      legType: leg.leg_type,
      defaultMinutes: Number(leg.default_minutes),
      routeId: leg.route_id,
      originStopId: leg.origin_stop_id,
      destStopId: leg.dest_stop_id,
      cvHPrior: leg.cv_h_prior !== null ? Number(leg.cv_h_prior) : null,
      initialBiasMin: leg.initial_bias_min !== null ? Number(leg.initial_bias_min) : null,
      cicloviaSurchargeMin:
        leg.ciclovia_surcharge_min !== null ? Number(leg.ciclovia_surcharge_min) : null,
      route,
      patterns,
      selectedDirectionId
    };
  });

  const initialData: InitialCommuteData = {
    id: commute.id,
    name: commute.name,
    scheduleMode: commute.schedule_mode === "forward" ? "forward" : "backward",
    targetArrivalSec: commute.target_arrival_sec,
    targetDepartureSec: commute.target_departure_sec ?? null,
    activeDaysMask: commute.active_days_mask,
    safetyMarginMin: commute.safety_margin_min,
    zSkew: Number(commute.z_skew),
    enabled: commute.enabled,
    legs: initialLegs
  };

  return (
    <div className="space-y-6">
      <div className="border-b border-line pb-5">
        <Link
          href="/commutes"
          className="font-mono text-[11px] uppercase tracking-[0.16em] text-faint transition hover:text-ink"
        >
          {t("common.backToCommutes")}
        </Link>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight text-ink-strong">
          {t("commuteEdit.title")}
        </h1>
        <p className="mt-1 text-xs text-muted">
          {t("commuteEdit.subtitle")}
        </p>
      </div>

      <CommuteBuilderForm mode="edit" initialData={initialData} />
    </div>
  );
}
