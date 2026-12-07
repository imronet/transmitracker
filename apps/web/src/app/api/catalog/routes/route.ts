import { NextResponse, type NextRequest } from "next/server";
import { requireAuthorizedOwnerApi } from "@/lib/auth";
import {
  buildRouteSearchOrFilter,
  rankCatalogRoutes,
  sanitizeCatalogQuery,
  TransitSystemSchema,
  type CatalogRouteItem,
  type TransitSystem
} from "@/lib/commutes";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

interface TrackedRouteRowRecord {
  route_id: string;
  short_name: string;
  long_name: string | null;
  rider_codes: string[] | null;
  system: TransitSystem;
  direction_label: string | null;
}

const MAX_RETURNED_ROUTES = 25;
const CANDIDATE_FETCH_LIMIT = 100;

export async function GET(request: NextRequest) {
  const auth = await requireAuthorizedOwnerApi();
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.error },
      { status: auth.status, headers: { "Cache-Control": "private, no-store" } }
    );
  }

  const rawQuery = request.nextUrl.searchParams.get("q") ?? "";
  const rawSystem = request.nextUrl.searchParams.get("system")?.trim() ?? "";

  let systemFilter: TransitSystem | null = null;
  if (rawSystem.length > 0) {
    const parsedSystem = TransitSystemSchema.safeParse(rawSystem);
    if (!parsedSystem.success) {
      return NextResponse.json(
        { error: "Invalid transit system filter." },
        { status: 400, headers: { "Cache-Control": "private, no-store" } }
      );
    }
    systemFilter = parsedSystem.data;
  }

  const sanitizedQuery = sanitizeCatalogQuery(rawQuery);
  const orFilter = buildRouteSearchOrFilter(sanitizedQuery);

  const supabase = await createSupabaseServerClient();
  let query = supabase
    .from("tracked_routes")
    .select("route_id, short_name, long_name, rider_codes, system, direction_label");

  if (systemFilter) {
    query = query.eq("system", systemFilter);
  }

  if (orFilter) {
    query = query.or(orFilter);
  }

  const { data, error } = await query
    .order("short_name", { ascending: true })
    .order("route_id", { ascending: true })
    .limit(orFilter ? CANDIDATE_FETCH_LIMIT : MAX_RETURNED_ROUTES);

  if (error) {
    return NextResponse.json(
      { error: "Failed to search tracked routes." },
      { status: 500, headers: { "Cache-Control": "private, no-store" } }
    );
  }

  const rows = (data ?? []) as TrackedRouteRowRecord[];
  const mapped: CatalogRouteItem[] = rows.map((row) => ({
    routeId: row.route_id,
    shortName: row.short_name,
    longName: row.long_name,
    riderCodes: Array.isArray(row.rider_codes) ? row.rider_codes : [],
    system: row.system,
    directionLabel: row.direction_label
  }));

  const ranked = rankCatalogRoutes(mapped, sanitizedQuery, MAX_RETURNED_ROUTES);

  return NextResponse.json(
    {
      query: sanitizedQuery,
      routes: ranked
    },
    { status: 200, headers: { "Cache-Control": "private, no-store" } }
  );
}
