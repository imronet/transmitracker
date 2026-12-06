import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import type { DbSql } from "@transmitracker/db";
import { DEFAULT_MANIFEST_URL } from "./downloader.js";
import { GTFS_SYNC_WORKER_NAME, runGtfsSync } from "./sync.js";
import { buildTestZipBuffer } from "./zipTestHelper.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(CURRENT_DIR, "../../../../supabase/migrations");

const SUPABASE_TEST_HARNESS_SQL = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN BYPASSRLS;

  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public
    GRANT USAGE, SELECT ON SEQUENCES TO anon, authenticated, service_role;

  CREATE SCHEMA auth;
  GRANT USAGE ON SCHEMA auth TO PUBLIC;

  CREATE OR REPLACE FUNCTION auth.jwt()
  RETURNS jsonb
  LANGUAGE sql
  STABLE
  AS $$
    SELECT COALESCE(
      NULLIF(current_setting('request.jwt.claims', true), '')::jsonb,
      '{}'::jsonb
    );
  $$;

  CREATE OR REPLACE FUNCTION auth.uid()
  RETURNS uuid
  LANGUAGE sql
  STABLE
  AS $$
    SELECT NULLIF(auth.jwt() ->> 'sub', '')::uuid;
  $$;
`;

function createPgliteSqlAdapter(db: PGlite): DbSql {
  const wrapRunner = (runner: { query: PGlite["query"] }): DbSql => {
    const fn = async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<unknown[]> => {
      let text = strings[0] ?? "";
      for (let i = 0; i < values.length; i += 1) {
        text += `$${i + 1}${strings[i + 1] ?? ""}`;
      }
      const res = await runner.query(text, values);
      return res.rows;
    };
    (fn as unknown as { begin?: unknown }).begin = async <T>(
      cb: (txSql: DbSql) => Promise<T>
    ): Promise<T> => db.transaction(async (tx) => cb(wrapRunner(tx)));
    return fn as unknown as DbSql;
  };

  return wrapRunner(db);
}

function buildSyntheticFeedZip(extraHeadsignSuffix: string): Buffer {
  return buildTestZipBuffer([
    {
      name: "routes.txt",
      content: [
        "route_id,route_short_name,route_long_name,route_desc,route_type,route_color",
        `R-B11,B11,"Portal Sur - Terminal ${extraHeadsignSuffix}",Troncal,3,E30613`,
        `R-HK635,HK635,"Usme - Fontibon ${extraHeadsignSuffix}",Zonal Urbano,3,005DA9`
      ].join("\n")
    },
    {
      name: "stops.txt",
      content: [
        "stop_id,stop_code,stop_name,stop_lat,stop_lon,parent_station",
        "S1,1001,Portal Sur,4.5975,-74.1695,",
        "S2,1002,Calle 72,4.6584,-74.0628,"
      ].join("\n")
    },
    {
      name: "calendar.txt",
      content: [
        "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
        "SVC-WK,1,1,1,1,1,0,0,20260101,20261231"
      ].join("\n")
    },
    {
      name: "trips.txt",
      content: [
        "route_id,service_id,trip_id,trip_headsign,direction_id",
        `R-B11,SVC-WK,T-B11-1,Terminal ${extraHeadsignSuffix},0`,
        `R-B11,SVC-WK,T-B11-2,Terminal ${extraHeadsignSuffix},0`,
        `R-HK635,SVC-WK,T-HK-1,Fontibon ${extraHeadsignSuffix},0`,
        `R-HK635,SVC-WK,T-HK-2,Fontibon ${extraHeadsignSuffix},0`
      ].join("\n")
    },
    {
      name: "stop_times.txt",
      content: [
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
        "T-B11-1,07:00:00,07:00:00,S1,1",
        "T-B11-1,07:20:00,07:20:00,S2,2",
        "T-B11-2,07:08:00,07:08:00,S1,1",
        "T-B11-2,07:28:00,07:28:00,S2,2",
        "T-HK-1,08:00:00,08:00:00,S1,1",
        "T-HK-1,08:30:00,08:30:00,S2,2",
        "T-HK-2,08:15:00,08:15:00,S1,1",
        "T-HK-2,08:45:00,08:45:00,S2,2"
      ].join("\n")
    }
  ]);
}

describe("GTFS end-to-end streaming sync orchestrator on PGlite (US-006)", () => {
  let db: PGlite;
  let sql: DbSql;
  let tmpDir: string;

  before(async () => {
    db = new PGlite();
    await db.exec(SUPABASE_TEST_HARNESS_SQL);
    for (const fileName of [
      "0001_initial_schema.sql",
      "0002_rls_and_outbox_functions.sql",
      "0003_route_patterns.sql"
    ]) {
      const migrationSql = await readFile(path.join(MIGRATIONS_DIR, fileName), "utf8");
      await db.exec(migrationSql);
    }
    sql = createPgliteSqlAdapter(db);
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-sync-e2e-"));
  });

  after(async () => {
    await db.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("syncs catalog, skips idempotently when SHA-256 is unchanged, recomputes on force, and activates new snapshot on feed change", async () => {
    const zipPath = path.join(tmpDir, "GTFS.zip");
    const feedV1 = buildSyntheticFeedZip("V1");
    const feedV2 = buildSyntheticFeedZip("V2");
    let activeFeed = feedV1;
    let activeVersionDate = "2026-12-06";
    let fetchCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      fetchCalls += 1;
      const url = String(input);
      if (url === DEFAULT_MANIFEST_URL) {
        return new Response(
          JSON.stringify({
            static_url: `https://gtfs.transmilenio.gov.co/GTFS_${activeVersionDate.replace(/-/g, "")}.zip`,
            version_date: activeVersionDate
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(activeFeed));
          controller.close();
        }
      });
      return new Response(stream, { status: 200 });
    };

    // Run 1: Cold start with extraTarget on R-B11
    const run1 = await runGtfsSync({
      sql,
      zipPath,
      extraTargets: [{ routeId: "R-B11", originStopId: "S1", destStopId: "S2" }],
      now: () => new Date("2026-12-06T13:00:00Z"),
      downloadOptions: { fetchFn: mockFetch, sleepFn: async () => undefined }
    });

    assert.equal(run1.skippedDownload, false);
    assert.equal(run1.skippedCatalogSync, false);
    assert.equal(run1.versionDate, "2026-12-06");
    assert.equal(run1.routesUpserted, 2);
    assert.equal(run1.stopsUpserted, 2);
    assert.equal(run1.routePatternsUpserted, 2);
    // R-B11: 1 active weekday bucket + 24 inactive saturday + 24 inactive sunday_holiday = 49
    assert.equal(run1.legProfilesUpserted, 49);
    assert.equal(fetchCalls, 2); // manifest + zip

    const hb1 = await db.query<{ worker_name: string; gtfs_version: string }>(
      "SELECT worker_name, gtfs_version FROM public.worker_heartbeats WHERE worker_name = $1",
      [GTFS_SYNC_WORKER_NAME]
    );
    assert.equal(hb1.rows[0]?.gtfs_version, "2026-12-06");

    // Run 2: Same Bogota day & identical local ZIP SHA-256 -> skips both download and DB catalog upsert
    fetchCalls = 0;
    const run2 = await runGtfsSync({
      sql,
      zipPath,
      now: () => new Date("2026-12-06T16:00:00Z"),
      downloadOptions: { fetchFn: mockFetch, sleepFn: async () => undefined }
    });

    assert.equal(run2.skippedDownload, true);
    assert.equal(run2.skippedCatalogSync, true);
    assert.equal(run2.sourceKind, "local_cache");
    assert.equal(run2.snapshotId, run1.snapshotId);
    assert.equal(fetchCalls, 0);

    // Run 3: Next Bogota day, server still serves byte-identical V1 ZIP -> downloads to check, skips catalog sync
    fetchCalls = 0;
    activeVersionDate = "2026-12-07";
    const run3 = await runGtfsSync({
      sql,
      zipPath,
      now: () => new Date("2026-12-07T13:00:00Z"),
      downloadOptions: { fetchFn: mockFetch, sleepFn: async () => undefined }
    });

    assert.equal(run3.skippedDownload, false);
    assert.equal(run3.skippedCatalogSync, true);
    assert.equal(run3.sha256, run1.sha256);
    assert.equal(run3.snapshotId, run1.snapshotId);
    assert.equal(fetchCalls, 2);

    const snapCountAfterSkip = await db.query<{ cnt: string }>(
      "SELECT count(*)::text AS cnt FROM public.gtfs_snapshots"
    );
    assert.equal(snapCountAfterSkip.rows[0]?.cnt, "1");

    // Run 4: User adds a commute leg on R-HK635 -> forceRecomputeProfiles recomputes from DB targets
    const commuteRes = await db.query<{ id: string }>(
      `INSERT INTO public.commutes (name, target_arrival_sec, active_days_mask)
       VALUES ('Zonal Morning', 32400, 31)
       RETURNING id`
    );
    await db.query(
      `INSERT INTO public.commute_legs (commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES ($1, 1, 'transit', 'R-HK635', 'S1', 'S2', 30)`,
      [commuteRes.rows[0]?.id]
    );

    fetchCalls = 0;
    activeVersionDate = "2026-12-06";
    const run4 = await runGtfsSync({
      sql,
      zipPath,
      forceRecomputeProfiles: true,
      now: () => new Date("2026-12-06T18:00:00Z"),
      downloadOptions: { fetchFn: mockFetch, sleepFn: async () => undefined }
    });

    assert.equal(run4.skippedDownload, true);
    assert.equal(run4.skippedCatalogSync, false);
    assert.equal(run4.targetsCount, 1);
    assert.equal(fetchCalls, 0);

    const hkProfile = await db.query<{ sched_headway_min: string; sched_runtime_min: string }>(
      `SELECT sched_headway_min::text, sched_runtime_min::text
       FROM public.route_leg_profiles
       WHERE route_id = 'R-HK635' AND day_group = 'weekday' AND hour_bucket = 8`
    );
    assert.equal(hkProfile.rows[0]?.sched_headway_min, "15.00");
    assert.equal(hkProfile.rows[0]?.sched_runtime_min, "30.00");

    // Run 5: Next day with new feed V2 (new SHA-256) -> downloads, parses, flips active snapshot
    activeFeed = feedV2;
    activeVersionDate = "2026-12-08";
    fetchCalls = 0;
    const run5 = await runGtfsSync({
      sql,
      zipPath,
      now: () => new Date("2026-12-08T13:00:00Z"),
      downloadOptions: { fetchFn: mockFetch, sleepFn: async () => undefined }
    });

    assert.equal(run5.skippedDownload, false);
    assert.equal(run5.skippedCatalogSync, false);
    assert.notEqual(run5.sha256, run1.sha256);
    assert.equal(run5.versionDate, "2026-12-08");
    assert.equal(fetchCalls, 2);

    const activeSnaps = await db.query<{ id: string; version_date: string }>(
      "SELECT id, version_date::text FROM public.gtfs_snapshots WHERE is_active = true"
    );
    assert.equal(activeSnaps.rows.length, 1);
    assert.equal(activeSnaps.rows[0]?.id, run5.snapshotId);
    assert.equal(activeSnaps.rows[0]?.version_date, "2026-12-08");

    const updatedPattern = await db.query<{ headsign: string }>(
      "SELECT headsign FROM public.tracked_route_patterns WHERE route_id = 'R-B11' AND direction_id = 0"
    );
    assert.equal(updatedPattern.rows[0]?.headsign, "Terminal V2");
  });
});
