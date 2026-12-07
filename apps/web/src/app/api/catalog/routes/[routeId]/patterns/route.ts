import { NextResponse, type NextRequest } from "next/server";
import { requireAuthorizedOwnerApi } from "@/lib/auth";
import type {
  CatalogRouteItem,
  PatternStopItem,
  RoutePatternItem,
  TransitSystem
} from "@/lib/commutes";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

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

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ routeId: string }> }
) {
  const auth = await requireAuthorizedOwnerApi();
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.error },
      { status: auth.status, headers: { "Cache-Control": "private, no-store" } }
    );
  }

  const { routeId: rawRouteId } = await context.params;
  const routeId = decodeURIComponent(rawRouteId ?? "").trim();

  if (routeId.length === 0 || routeId.length > 128) {
    return NextResponse.json(
      { error: "Invalid route ID." },
      { status: 400, headers: { "Cache-Control": "private, no-store" } }
    );
  }

  const supabase = await createSupabaseServerClient();

  const [routeRes, patternsRes] = await Promise.all([
    supabase
      .from("tracked_routes")
      .select("route_id, short_name, long_name, rider_codes, system, direction_label")
      .eq("route_id", routeId)
      .maybeSingle<TrackedRouteRecord>(),
    supabase
      .from("tracked_route_patterns")
      .select("route_id, direction_id, headsign, stop_ids")
      .eq("route_id", routeId)
      .order("direction_id", { ascending: true })
  ]);

  if (routeRes.error || patternsRes.error) {
    return NextResponse.json(
      { error: "Failed to load route patterns." },
      { status: 500, headers: { "Cache-Control": "private, no-store" } }
    );
  }

  if (!routeRes.data) {
    return NextResponse.json(
      { error: "Route not found in synced GTFS catalog." },
      { status: 404, headers: { "Cache-Control": "private, no-store" } }
    );
  }

  const patternRows = (patternsRes.data ?? []) as TrackedRoutePatternRecord[];
  const uniqueStopIds = new Set<string>();
  for (const pattern of patternRows) {
    if (Array.isArray(pattern.stop_ids)) {
      for (const stopId of pattern.stop_ids) {
        if (stopId) {
          uniqueStopIds.add(stopId);
        }
      }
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

    const chunkResults = await Promise.all(
      chunks.map((chunk) =>
        supabase
          .from("tracked_stops")
          .select("stop_id, code, name, parent_station")
          .in("stop_id", chunk)
      )
    );

    for (const res of chunkResults) {
      if (res.error) {
        return NextResponse.json(
          { error: "Failed to resolve pattern stops." },
          { status: 500, headers: { "Cache-Control": "private, no-store" } }
        );
      }
      for (const stop of (res.data ?? []) as TrackedStopRecord[]) {
        stopsById.set(stop.stop_id, stop);
      }
    }
  }

  const route: CatalogRouteItem = {
    routeId: routeRes.data.route_id,
    shortName: routeRes.data.short_name,
    longName: routeRes.data.long_name,
    riderCodes: Array.isArray(routeRes.data.rider_codes) ? routeRes.data.rider_codes : [],
    system: routeRes.data.system,
    directionLabel: routeRes.data.direction_label
  };

  const patterns: RoutePatternItem[] = patternRows.map((pattern) => {
    const rawStopIds = Array.isArray(pattern.stop_ids) ? pattern.stop_ids : [];
    const stops: PatternStopItem[] = rawStopIds.map((stopId, index) => {
      const stop = stopsById.get(stopId);
      return {
        stopId,
        stopCode: stop?.code ?? null,
        stopName: stop?.name ?? stopId,
        parentStation: stop?.parent_station ?? null,
        stopSequence: index + 1
      };
    });

    return {
      routeId: pattern.route_id,
      directionId: pattern.direction_id,
      headsign: pattern.headsign,
      stops
    };
  });

  return NextResponse.json(
    {
      route,
      patterns
    },
    { status: 200, headers: { "Cache-Control": "private, no-store" } }
  );
}
