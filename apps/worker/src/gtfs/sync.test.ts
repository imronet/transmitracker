import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import {
  getMissingTransitLegTargets,
  getWorkerHeartbeat,
  type DbSql
} from "@transmitracker/db";
import { runEvaluatorTick } from "../evaluator.js";
import { createLogger } from "../logger.js";
import { createWorkerTestDb, DEFAULT_TEST_OWNER_ID } from "../testDbHelper.js";
import { DEFAULT_MANIFEST_URL, validateZipFile } from "./downloader.js";
import {
  DEFAULT_GTFS_CACHE_DIR,
  GTFS_SYNC_WORKER_NAME,
  SnapshotAttemptedLegTracker,
  backfillMissingLegProfiles,
  createAsyncMutex,
  findMissingServiceDays,
  resolveGtfsCacheDir,
  resolveGtfsZipPath,
  runGtfsSync
} from "./sync.js";
import { buildTestZipBuffer } from "./zipTestHelper.js";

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

// The calendar is deliberately identical across feeds. Only actual trips
// reveal that weekday service disappeared on one or both routes.
function serviceFeed(stage: "full" | "holiday" | "reduced" | "restored"): Buffer {
  const routes = ["route_id,route_short_name,route_type", "A,B11,3"];
  const trips = ["route_id,service_id,trip_id,trip_headsign,direction_id"];
  const times = ["trip_id,arrival_time,departure_time,stop_id,stop_sequence"];
  const frequencies = ["trip_id,start_time,end_time,headway_secs"];
  function trip(route: string, service: number, minutes: number, via = false) {
    const id = `${route}-${service}`;
    trips.push(`${route},${service},${id},${stage},0`);
    times.push(`${id},07:00:00,07:00:00,S1,1`);
    if (via) times.push(`${id},07:05:00,07:05:00,M,2`);
    times.push(`${id},07:${minutes}:00,07:${minutes}:00,S2,3`);
    const end = service === 1 && stage === "full" ? "09:00:00" : "08:00:00";
    frequencies.push(`${id},07:00:00,${end},600`);
  }
  if (stage !== "holiday") {
    routes.push("W,C25,3");
    trip("W", 1, stage === "restored" ? 12 : 15);
  }
  if (stage === "full" || stage === "restored") {
    trip("A", 1, stage === "full" ? 20 : 14, stage === "full");
    trip("A", 2, 18);
  }
  trip("A", 3, stage === "full" ? 25 : 16);

  return buildTestZipBuffer([
    { name: "routes.txt", content: routes.join("\n") },
    { name: "stops.txt", content: [
      "stop_id,stop_name,stop_lat,stop_lon",
      "S1,Origin,4.60,-74.10", "M,Middle,4.61,-74.11", "S2,End,4.62,-74.12"
    ].join("\n") },
    { name: "calendar.txt", content: [
      "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
      "1,1,1,1,1,1,0,0,20260101,20261231",
      "2,0,0,0,0,0,1,0,20260101,20261231",
      "3,0,0,0,0,0,0,1,20260101,20261231"
    ].join("\n") },
    { name: "trips.txt", content: trips.join("\n") },
    { name: "frequencies.txt", content: frequencies.join("\n") },
    { name: "stop_times.txt", content: times.join("\n") }
  ]);
}

describe("BUG-003 service-day coverage", () => {
  const a = { routeId: "A", originStopId: "S1", destStopId: "S2" };
  const w = { ...a, routeId: "W" };

  it("treats zero observations and 24 inactive hours alike, but one operating hour refreshes only that leg and day", () => {
    const inactive = Array.from({ length: 24 }, (_, hourBucket) => ({
      ...a, dayGroup: "weekday" as const, hourBucket, operates: false,
      schedHeadwayMin: null, schedRuntimeMin: null, firstDepSec: null, lastDepSec: null
    }));
    const missing = findMissingServiceDays([a], []);
    assert.equal(missing.length, 3);
    assert.deepEqual(findMissingServiceDays([a], inactive), missing);
    const other = { ...a, destStopId: "M" };
    const operating = { ...inactive[23]!, operates: true, schedRuntimeMin: 12 };
    assert.deepEqual(findMissingServiceDays([a, other], [...inactive.slice(0, 23), operating]), [
      { ...a, dayGroup: "saturday" }, { ...a, dayGroup: "sunday_holiday" },
      { ...other, dayGroup: "weekday" }, { ...other, dayGroup: "saturday" },
      { ...other, dayGroup: "sunday_holiday" }
    ]);
  });

  it("preserves Monday plans through partial feeds and replaces obsolete hours on recovery", async (t) => {
    const { db, sql } = await createWorkerTestDb();
    t.after(() => db.close());
    const dir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-coverage-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const zipPath = path.join(dir, "GTFS.zip");
    const log: string[] = [];
    const sync = (stage: Parameters<typeof serviceFeed>[0], date: string) => runGtfsSync({
      sql, zipPath, batchSize: 5,
      extraTargets: stage === "full" ? [a, w] : [],
      now: () => new Date(`${date}T13:00:00Z`),
      logger: createLogger({ write: (line) => log.push(line) }),
      downloadOptions: {
        fetchFn: async (input) => String(input) === DEFAULT_MANIFEST_URL
          ? Response.json({ static_url: "https://example.test/GTFS.zip", version_date: date })
          : new Response(new Uint8Array(serviceFeed(stage)))
      }
    });
    const plans = async () => {
      const result = await runEvaluatorTick({ sql }, new Date("2026-12-14T10:00:00Z"));
      assert.equal(result.plansUpsertedCount, 2);
      return (await db.query<{ mode: string; seconds: number }>(`
        SELECT c.schedule_mode AS mode,
               coalesce(p.breakdown_json->>'recommendedLeaveSec',
                        p.breakdown_json->>'expectedArrivalSec')::int AS seconds
        FROM public.commute_plans_today p JOIN public.commutes c ON c.id = p.commute_id
        WHERE p.service_date = '2026-12-14' AND p.mode <> 'inactive_service'
        ORDER BY c.schedule_mode
      `)).rows;
    };
    const profiles = async (snapshotId: string) => (await db.query<{
      route_id: string; day_group: string; hour_bucket: number; minutes: number
    }>(`
      SELECT route_id, day_group, hour_bucket, sched_runtime_min::int AS minutes
      FROM public.route_leg_profiles WHERE snapshot_id = $1 AND operates
      ORDER BY route_id, day_group, hour_bucket
    `, [snapshotId])).rows;
    const patterns = async () => (await db.query(`
      SELECT route_id, stop_ids, headsign FROM public.tracked_route_patterns ORDER BY route_id
    `)).rows;

    const full = await sync("full", "2026-12-11");
    await db.query(`
      WITH commutes AS (
        INSERT INTO public.commutes (user_id, name, schedule_mode, target_arrival_sec,
                                     target_departure_sec, active_days_mask)
        VALUES ($1, 'A', 'backward', 28200, NULL, 62), ($1, 'W', 'forward', 28800, 25800, 62)
        RETURNING id, name, user_id
      )
      INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id,
                                      origin_stop_id, dest_stop_id, default_minutes)
      SELECT user_id, id, 1, 'transit', name, 'S1', 'S2', 20 FROM commutes
    `, [DEFAULT_TEST_OWNER_ID]);
    await db.exec(`
      INSERT INTO public.leg_calibration_state (leg_id, user_id, day_group, hour_bucket, n_valid)
      SELECT id, user_id, 'weekday', 7, 3 FROM public.commute_legs;
      INSERT INTO public.leg_observations (leg_id, user_id, day_group, hour_bucket,
                                         raw_minutes, sched_minutes, status)
      SELECT id, user_id, 'weekday', 7, 20, 20, 'accepted' FROM public.commute_legs;
    `);
    const history = async () => (await db.query(`
      SELECT l.id, s.n_valid, o.id AS observation FROM public.commute_legs l
      JOIN public.leg_calibration_state s ON s.leg_id = l.id
      JOIN public.leg_observations o ON o.leg_id = l.id ORDER BY l.id
    `)).rows;
    const originalHistory = await history();
    const originalPlans = await plans();
    assert.deepEqual(originalPlans.map((p) => p.mode), ["backward", "forward"]);
    assert.ok(originalPlans.every((p) => p.seconds > 0));
    const originalPatterns = await patterns();
    const original = await profiles(full.snapshotId);
    assert.equal(original.length, 6);

    const holiday = await sync("holiday", "2026-12-12");
    assert.deepEqual(holiday.parseStats?.tripsByDayGroup, { weekday: 0, saturday: 0, sunday_holiday: 1 });
    assert.deepEqual(await profiles(holiday.snapshotId), original.map((row) =>
      row.day_group === "sunday_holiday" ? { ...row, minutes: 16 } : row
    ));
    assert.deepEqual(await patterns(), originalPatterns);
    assert.deepEqual(await plans(), originalPlans);
    assert.deepEqual(await getMissingTransitLegTargets(sql, holiday.snapshotId), []);
    assert.equal((await backfillMissingLegProfiles({ sql, zipPath })).status, "no_missing_targets");
    const meta = (await getWorkerHeartbeat(sql, GTFS_SYNC_WORKER_NAME))!.meta_json;
    assert.equal(meta.routes_carried_forward, 1);
    assert.equal(meta.patterns_carried_forward, 2);
    assert.deepEqual(meta.operating_hours_carried_forward, { weekday: 4, saturday: 1, sunday_holiday: 0 });
    assert.deepEqual(meta.operating_hours_refreshed, { weekday: 0, saturday: 0, sunday_holiday: 1 });
    assert.equal(log.filter((line) => line.includes("operating_hours_carried_forward")).length, 2);

    // Other routes operating on weekdays do not invalidate A's carry-forward.
    const reduced = await sync("reduced", "2026-12-13");
    assert.equal(reduced.parseStats?.tripsByDayGroup.weekday, 1);
    assert.deepEqual((await patterns())[0], originalPatterns[0]);
    assert.deepEqual(await plans(), originalPlans);

    const restored = await sync("restored", "2026-12-14");
    assert.deepEqual((await profiles(restored.snapshotId)).filter((r) => r.day_group === "weekday"), [
      { route_id: "A", day_group: "weekday", hour_bucket: 7, minutes: 14 },
      { route_id: "W", day_group: "weekday", hour_bucket: 7, minutes: 12 }
    ]);
    assert.deepEqual((await patterns())[0], { route_id: "A", stop_ids: ["S1", "S2"], headsign: "restored" });
    assert.deepEqual((await db.query(`
      SELECT 1 FROM public.route_leg_profiles WHERE day_group = 'weekday' AND hour_bucket <> 7
    `)).rows, []);
    assert.notDeepEqual(await plans(), originalPlans);
    assert.deepEqual(await history(), originalHistory);
  });
});

describe("GTFS end-to-end streaming sync orchestrator on PGlite (US-006)", () => {
  let db: PGlite;
  let sql: DbSql;
  let tmpDir: string;

  before(async () => {
    const setup = await createWorkerTestDb();
    db = setup.db;
    sql = setup.sql;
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
      `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask)
       VALUES ($1::uuid, 'Zonal Morning', 32400, 31)
       RETURNING id`,
      [DEFAULT_TEST_OWNER_ID]
    );
    await db.query(
      `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
       VALUES ($2::uuid, $1, 1, 'transit', 'R-HK635', 'S1', 'S2', 30)`,
      [commuteRes.rows[0]?.id, DEFAULT_TEST_OWNER_ID]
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

  it("BUG-001: automatically purges a corrupt cached ZIP on disk and re-downloads cleanly", async () => {
    const zipPath = path.join(tmpDir, "GTFS_corrupt_test.zip");
    const validFeed = buildSyntheticFeedZip("RECOVERED");

    // Seed a truncated/corrupt cached ZIP at zipPath (starts with PK\x03\x04 but missing EOCD)
    const truncatedBytes = validFeed.subarray(0, 48);
    await writeFile(zipPath, truncatedBytes);

    let fetchCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      fetchCalls += 1;
      const url = String(input);
      if (url === DEFAULT_MANIFEST_URL) {
        return new Response(
          JSON.stringify({
            files: [
              {
                file_name: "GTFS.zip",
                size_bytes: validFeed.length,
                available: true,
                url: "https://gtfs.transmilenio.gov.co/GTFS.zip"
              }
            ],
            generated_at: "2026-12-09T03:00:00-05:00"
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(validFeed));
          controller.close();
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/zip" }
      });
    };

    const result = await runGtfsSync({
      sql,
      zipPath,
      now: () => new Date("2026-12-09T13:00:00Z"),
      downloadOptions: { fetchFn: mockFetch, sleepFn: async () => undefined }
    });

    assert.equal(result.skippedDownload, false);
    assert.equal(result.skippedCatalogSync, false);
    assert.equal(result.versionDate, "2026-12-09");
    assert.equal(fetchCalls, 2); // manifest + re-downloaded zip

    const validated = await validateZipFile(zipPath);
    assert.equal(validated.sizeBytes, validFeed.length);
    assert.deepEqual(await readFile(zipPath), validFeed);
  });

  it("US-012: detects missing enabled transit legs, backfills from cached ZIP on unchanged SHA-256 without re-download, and memoizes zero-trip legs per snapshot", async () => {
    const setup = await createWorkerTestDb();
    const localTmpDir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-us012-"));
    try {
      const zipPath = path.join(localTmpDir, "GTFS.zip");

      // Feed V1: R-B11 and R-HK635 operate S1->S2 on weekday; R-GHOST has 0 trips in stop_times
      const feedV1 = buildTestZipBuffer([
        {
          name: "routes.txt",
          content: [
            "route_id,route_short_name,route_long_name,route_desc,route_type,route_color",
            'R-B11,B11,"Portal Sur - Terminal",Troncal,3,E30613',
            'R-HK635,HK635,"Usme - Fontibon",Zonal Urbano,3,005DA9',
            'R-GHOST,GG536,"Unmatched Route",Zonal Urbano,3,005DA9'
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
            "R-B11,SVC-WK,T-B11-1,Terminal,0",
            "R-B11,SVC-WK,T-B11-2,Terminal,0",
            "R-HK635,SVC-WK,T-HK-1,Fontibon,0",
            "R-HK635,SVC-WK,T-HK-2,Fontibon,0"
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

      // Feed V2: R-GHOST now operates S1->S2 in the new snapshot!
      const feedV2 = buildTestZipBuffer([
        {
          name: "routes.txt",
          content: [
            "route_id,route_short_name,route_long_name,route_desc,route_type,route_color",
            'R-B11,B11,"Portal Sur - Terminal",Troncal,3,E30613',
            'R-HK635,HK635,"Usme - Fontibon",Zonal Urbano,3,005DA9',
            'R-GHOST,GG536,"Now Active Route",Zonal Urbano,3,005DA9'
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
            "R-B11,SVC-WK,T-B11-1,Terminal,0",
            "R-B11,SVC-WK,T-B11-2,Terminal,0",
            "R-HK635,SVC-WK,T-HK-1,Fontibon,0",
            "R-HK635,SVC-WK,T-HK-2,Fontibon,0",
            "R-GHOST,SVC-WK,T-GG-1,Bosa,0",
            "R-GHOST,SVC-WK,T-GG-2,Bosa,0"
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
            "T-HK-2,08:45:00,08:45:00,S2,2",
            "T-GG-1,06:00:00,06:00:00,S1,1",
            "T-GG-1,06:25:00,06:25:00,S2,2",
            "T-GG-2,06:10:00,06:10:00,S1,1",
            "T-GG-2,06:35:00,06:35:00,S2,2"
          ].join("\n")
        }
      ]);

      let activeFeed = feedV1;
      let activeDate = "2026-12-07";
      let fetchCalls = 0;

      const mockFetch: typeof fetch = async (input) => {
        fetchCalls += 1;
        const url = String(input);
        if (url === DEFAULT_MANIFEST_URL) {
          return new Response(
            JSON.stringify({
              static_url: `https://gtfs.transmilenio.gov.co/GTFS_${activeDate.replace(/-/g, "")}.zip`,
              version_date: activeDate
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

      const mutex = createAsyncMutex();
      const tracker = new SnapshotAttemptedLegTracker();

      // 1. Initial sync populates tracked_routes, tracked_stops, and profiles ONLY for R-B11
      const initialSync = await runGtfsSync({
        sql: setup.sql,
        zipPath,
        extraTargets: [{ routeId: "R-B11", originStopId: "S1", destStopId: "S2" }],
        now: () => new Date("2026-12-07T12:00:00Z"),
        downloadOptions: { fetchFn: mockFetch, sleepFn: async () => undefined },
        mutex,
        attemptedLegTracker: tracker
      });
      assert.equal(initialSync.skippedCatalogSync, false);
      assert.equal(fetchCalls, 2);

      // 2. User creates:
      //    - Enabled commute with walk + R-B11 (already has profiles) + R-HK635 (missing!)
      //    - Disabled commute with R-GHOST (should be ignored by missing-profile detection!)
      const enabledCommute = await setup.db.query<{ id: string }>(
        `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, enabled)
         VALUES ($1::uuid, 'Morning Work', 32400, 62, true)
         RETURNING id`,
        [DEFAULT_TEST_OWNER_ID]
      );
      const disabledCommute = await setup.db.query<{ id: string }>(
        `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, enabled)
         VALUES ($1::uuid, 'Disabled Commute', 32400, 62, false)
         RETURNING id`,
        [DEFAULT_TEST_OWNER_ID]
      );
      await setup.db.query(
        `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
         VALUES
           ($3::uuid, $1, 1, 'walk', NULL, NULL, NULL, 5),
           ($3::uuid, $1, 2, 'transit', 'R-B11', 'S1', 'S2', 20),
           ($3::uuid, $1, 3, 'transit', 'R-HK635', 'S1', 'S2', 30),
           ($3::uuid, $2, 1, 'transit', 'R-GHOST', 'S1', 'S2', 25)`,
        [enabledCommute.rows[0]?.id, disabledCommute.rows[0]?.id, DEFAULT_TEST_OWNER_ID]
      );

      // Verify missing-profile detection returns strictly R-HK635 (ignores R-B11, walk, and disabled R-GHOST)
      const missingBefore = await getMissingTransitLegTargets(setup.sql, initialSync.snapshotId);
      assert.deepEqual(missingBefore, [
        { routeId: "R-HK635", originStopId: "S1", destStopId: "S2" }
      ]);

      // 3. Re-run gtfs-sync on the same day (unchanged SHA-256) -> skips download and full catalog sync,
      //    but automatically backfills R-HK635 from the local cached ZIP!
      fetchCalls = 0;
      const syncWithUnchangedSha = await runGtfsSync({
        sql: setup.sql,
        zipPath,
        now: () => new Date("2026-12-07T15:00:00Z"),
        downloadOptions: { fetchFn: mockFetch, sleepFn: async () => undefined },
        mutex,
        attemptedLegTracker: tracker
      });

      assert.equal(fetchCalls, 0);
      assert.equal(syncWithUnchangedSha.skippedDownload, true);
      assert.equal(syncWithUnchangedSha.skippedCatalogSync, true);
      assert.equal(syncWithUnchangedSha.snapshotId, initialSync.snapshotId);
      assert.equal(syncWithUnchangedSha.backfilledMissingTargetsCount, 1);
      assert.equal(syncWithUnchangedSha.legProfilesUpserted, 49);

      // Verify no duplicate snapshot row was created and R-HK635 profile is present
      const snapCount = await setup.db.query<{ cnt: string }>(
        "SELECT count(*)::text AS cnt FROM public.gtfs_snapshots"
      );
      assert.equal(snapCount.rows[0]?.cnt, "1");
      assert.deepEqual(
        await getMissingTransitLegTargets(setup.sql, initialSync.snapshotId),
        []
      );

      // 4. Enable the R-GHOST commute (0 matching trips in Feed V1) ->
      //    first on-demand backfill scans cached ZIP once with 0 downloads, upserts 0 rows,
      //    and memoizes the tuple for snapshot V1.
      await setup.db.query("UPDATE public.commutes SET enabled = true WHERE id = $1", [
        disabledCommute.rows[0]?.id
      ]);

      fetchCalls = 0;
      const firstGhostBackfill = await backfillMissingLegProfiles({
        sql: setup.sql,
        zipPath,
        tracker,
        mutex,
        now: () => new Date("2026-12-07T16:00:00Z"),
        downloadOptions: { fetchFn: mockFetch, sleepFn: async () => undefined }
      });

      assert.equal(firstGhostBackfill.status, "backfilled");
      assert.equal(firstGhostBackfill.legsRequested, 1);
      assert.equal(firstGhostBackfill.legsMatched, 0);
      assert.equal(firstGhostBackfill.profilesUpserted, 0);
      assert.equal(firstGhostBackfill.redownloadedZip, false);
      assert.equal(fetchCalls, 0);
      assert.equal(
        tracker.hasAttempted(initialSync.snapshotId, {
          routeId: "R-GHOST",
          originStopId: "S1",
          destStopId: "S2"
        }),
        true
      );

      // Second tick on the same snapshot: skipped immediately as "all_attempted" without touching ZIP
      // Prove the ZIP isn't even opened by deleting it temporarily!
      await rm(zipPath, { force: true });
      const secondGhostBackfill = await backfillMissingLegProfiles({
        sql: setup.sql,
        zipPath,
        tracker,
        mutex,
        now: () => new Date("2026-12-07T16:01:00Z"),
        downloadOptions: { fetchFn: mockFetch, sleepFn: async () => undefined }
      });

      assert.equal(secondGhostBackfill.status, "all_attempted");
      assert.equal(secondGhostBackfill.legsRequested, 0);
      assert.equal(secondGhostBackfill.extractStats, null);
      assert.equal(fetchCalls, 0);

      // 5. Activate a new snapshot (Feed V2 where R-GHOST now operates) ->
      //    tracker resets automatically when snapshotId changes!
      activeFeed = feedV2;
      activeDate = "2026-12-08";
      await writeFile(zipPath, feedV2);

      await setup.db.query(
        "UPDATE public.gtfs_snapshots SET is_active = false WHERE is_active = true"
      );
      const newSnapRes = await setup.db.query<{ id: string }>(
        `INSERT INTO public.gtfs_snapshots (version_date, source_url, sha256, is_active)
         VALUES ('2026-12-08', 'https://gtfs.transmilenio.gov.co/GTFS_20261208.zip', 'v2-sha', true)
         RETURNING id`
      );
      const snapshotV2Id = newSnapRes.rows[0]?.id;
      assert.ok(snapshotV2Id);
      assert.notEqual(snapshotV2Id, initialSync.snapshotId);

      // Tracker should automatically reset for snapshotV2Id and extract R-GHOST from cached feedV2!
      const v2Backfill = await backfillMissingLegProfiles({
        sql: setup.sql,
        zipPath,
        tracker,
        mutex,
        now: () => new Date("2026-12-08T10:00:00Z"),
        downloadOptions: { fetchFn: mockFetch, sleepFn: async () => undefined }
      });

      assert.equal(v2Backfill.status, "backfilled");
      assert.equal(v2Backfill.snapshotId, snapshotV2Id);
      assert.equal(v2Backfill.legsRequested, 3); // R-B11, R-HK635, R-GHOST all missing on snapshot V2
      assert.equal(v2Backfill.legsMatched, 3);
      assert.equal(v2Backfill.redownloadedZip, false);
      assert.equal(fetchCalls, 0);
      assert.equal(tracker.getActiveSnapshotId(), snapshotV2Id);

      const ghostProfile = await setup.db.query<{
        sched_headway_min: string;
        sched_runtime_min: string;
      }>(
        `SELECT sched_headway_min::text, sched_runtime_min::text
         FROM public.route_leg_profiles
         WHERE route_id = 'R-GHOST'
           AND origin_stop_id = 'S1'
           AND dest_stop_id = 'S2'
           AND day_group = 'weekday'
           AND hour_bucket = 6
           AND snapshot_id = $1`,
        [snapshotV2Id]
      );
      assert.equal(ghostProfile.rows[0]?.sched_headway_min, "10.00");
      assert.equal(ghostProfile.rows[0]?.sched_runtime_min, "25.00");

      // Subsequent backfill tick returns no_missing_targets immediately
      const noopBackfill = await backfillMissingLegProfiles({
        sql: setup.sql,
        zipPath,
        tracker,
        mutex
      });
      assert.equal(noopBackfill.status, "no_missing_targets");
    } finally {
      await setup.db.close();
      await rm(localTmpDir, { recursive: true, force: true });
    }
  });

  it("US-012: serializes concurrent GTFS jobs via AsyncMutex and resolves cache paths consistently across env vars", async () => {
    const mutex = createAsyncMutex();
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];

    await Promise.all([
      mutex.runExclusive(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push("first-start");
        await new Promise((resolve) => setTimeout(resolve, 25));
        order.push("first-end");
        inFlight -= 1;
      }),
      mutex.runExclusive(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push("second-start");
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push("second-end");
        inFlight -= 1;
      })
    ]);

    assert.equal(maxInFlight, 1);
    assert.deepEqual(order, ["first-start", "first-end", "second-start", "second-end"]);
    assert.equal(mutex.isLocked(), false);

    // Cache directory & zip path resolution hierarchy
    assert.equal(resolveGtfsCacheDir({}), DEFAULT_GTFS_CACHE_DIR);
    assert.equal(
      resolveGtfsCacheDir({ GTFS_DATA_DIR: "/var/data/gtfs" }),
      "/var/data/gtfs"
    );
    assert.equal(
      resolveGtfsCacheDir({
        GTFS_DATA_DIR: "/var/data/gtfs",
        GTFS_CACHE_DIR: "/var/cache/gtfs"
      }),
      "/var/cache/gtfs"
    );
    assert.equal(
      resolveGtfsZipPath({}),
      path.join(DEFAULT_GTFS_CACHE_DIR, "GTFS.zip")
    );
    assert.equal(
      resolveGtfsZipPath({ GTFS_CACHE_DIR: "/var/cache/gtfs" }),
      path.join("/var/cache/gtfs", "GTFS.zip")
    );
    assert.equal(
      resolveGtfsZipPath({
        GTFS_CACHE_DIR: "/var/cache/gtfs",
        GTFS_CACHE_PATH: "/custom/explicit.zip"
      }),
      "/custom/explicit.zip"
    );
  });

  it("BUG-002: gtfs-sync persists full 8-stop canonical sequence over early short-turn trip and builds full & sub-corridor leg profiles", async () => {
    const setup = await createWorkerTestDb();
    const localTmpDir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-bug002-sync-"));
    try {
      const zipPath = path.join(localTmpDir, "GTFS.zip");

      const multiPatternFeed = buildTestZipBuffer([
        {
          name: "routes.txt",
          content: [
            "route_id,route_short_name,route_long_name,route_desc,route_type,route_color",
            '11853,4,"Portal Sur",Troncal,3,E30613'
          ].join("\n")
        },
        {
          name: "stops.txt",
          content: [
            "stop_id,stop_code,stop_name,stop_lat,stop_lon,parent_station",
            "S1,61215,Heroes,4.6682,-74.0603,",
            "S2,61220,Calle 72,4.6584,-74.0628,",
            "S3,61558,Campin-UAN,4.6458,-74.0785,",
            "S4,61578,Paloquemao,4.6169,-74.0897,",
            "S5,73814,Ricaurte,4.6130,-74.0928,",
            "S6,61765,Santa Isabel,4.6024,-74.1038,",
            "S7,61740,Madelena,4.5961,-74.1548,",
            "S8,62011,Portal Sur,4.5962,-74.1695,"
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
            "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id",
            "11853,SVC-WK,TD2830141.1.11853,Portal Sur,,11853",
            "11853,SVC-WK,TD2830010.1.11853,Portal Sur,,11853",
            "11853,SVC-WK,TD2830011.1.11853,Portal Sur,,11853"
          ].join("\n")
        },
        {
          name: "stop_times.txt",
          content: [
            "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
            // Trip A (short-turn, appears first): 4 stops Ricaurte -> Portal Sur
            "TD2830141.1.11853,06:00:00,06:00:00,S5,1",
            "TD2830141.1.11853,06:05:00,06:05:00,S6,2",
            "TD2830141.1.11853,06:10:00,06:10:00,S7,3",
            "TD2830141.1.11853,06:15:00,06:15:00,S8,4",
            // Trip B (full service): 8 stops Heroes -> ... -> Ricaurte -> Portal Sur
            "TD2830010.1.11853,06:00:00,06:00:00,S1,1",
            "TD2830010.1.11853,06:03:00,06:03:00,S2,2",
            "TD2830010.1.11853,06:06:00,06:06:00,S3,3",
            "TD2830010.1.11853,06:08:00,06:08:00,S4,4",
            "TD2830010.1.11853,06:10:00,06:10:00,S5,5",
            "TD2830010.1.11853,06:15:00,06:15:00,S6,6",
            "TD2830010.1.11853,06:20:00,06:20:00,S7,7",
            "TD2830010.1.11853,06:25:00,06:25:00,S8,8",
            // Trip C (full service): 8 stops Heroes -> ... -> Ricaurte -> Portal Sur
            "TD2830011.1.11853,06:12:00,06:12:00,S1,1",
            "TD2830011.1.11853,06:15:00,06:15:00,S2,2",
            "TD2830011.1.11853,06:18:00,06:18:00,S3,3",
            "TD2830011.1.11853,06:20:00,06:20:00,S4,4",
            "TD2830011.1.11853,06:22:00,06:22:00,S5,5",
            "TD2830011.1.11853,06:27:00,06:27:00,S6,6",
            "TD2830011.1.11853,06:32:00,06:32:00,S7,7",
            "TD2830011.1.11853,06:37:00,06:37:00,S8,8"
          ].join("\n")
        }
      ]);

      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url === DEFAULT_MANIFEST_URL) {
          return new Response(
            JSON.stringify({
              static_url: "https://gtfs.transmilenio.gov.co/GTFS_20261208.zip",
              version_date: "2026-12-08"
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(multiPatternFeed));
            controller.close();
          }
        });
        return new Response(stream, { status: 200 });
      };

      const result = await runGtfsSync({
        sql: setup.sql,
        zipPath,
        extraTargets: [
          { routeId: "11853", originStopId: "S1", destStopId: "S8" },
          { routeId: "11853", originStopId: "S5", destStopId: "S8" }
        ],
        now: () => new Date("2026-12-08T13:00:00Z"),
        downloadOptions: { fetchFn: mockFetch, sleepFn: async () => undefined },
        mutex: createAsyncMutex()
      });

      assert.equal(result.skippedCatalogSync, false);
      assert.equal(result.routePatternsUpserted, 1);

      const patternRows = await setup.db.query<{
        route_id: string;
        direction_id: number;
        headsign: string | null;
        stop_ids: string[];
      }>(
        `SELECT route_id, direction_id, headsign, stop_ids
         FROM public.tracked_route_patterns
         WHERE route_id = '11853' AND direction_id = 0`
      );
      assert.equal(patternRows.rows.length, 1);
      assert.equal(patternRows.rows[0]?.headsign, "Portal Sur");
      assert.deepEqual(patternRows.rows[0]?.stop_ids, [
        "S1",
        "S2",
        "S3",
        "S4",
        "S5",
        "S6",
        "S7",
        "S8"
      ]);

      const fullProfileRows = await setup.db.query<{
        sched_headway_min: string;
        sched_runtime_min: string;
        first_dep_sec: number;
        last_dep_sec: number;
      }>(
        `SELECT sched_headway_min::text, sched_runtime_min::text, first_dep_sec, last_dep_sec
         FROM public.route_leg_profiles
         WHERE route_id = '11853'
           AND origin_stop_id = 'S1'
           AND dest_stop_id = 'S8'
           AND day_group = 'weekday'
           AND hour_bucket = 6`
      );
      assert.equal(fullProfileRows.rows[0]?.sched_headway_min, "12.00");
      assert.equal(fullProfileRows.rows[0]?.sched_runtime_min, "25.00");
      assert.equal(fullProfileRows.rows[0]?.first_dep_sec, 21600);
      assert.equal(fullProfileRows.rows[0]?.last_dep_sec, 22320);

      const subProfileRows = await setup.db.query<{
        sched_headway_min: string;
        sched_runtime_min: string;
        first_dep_sec: number;
        last_dep_sec: number;
      }>(
        `SELECT sched_headway_min::text, sched_runtime_min::text, first_dep_sec, last_dep_sec
         FROM public.route_leg_profiles
         WHERE route_id = '11853'
           AND origin_stop_id = 'S5'
           AND dest_stop_id = 'S8'
           AND day_group = 'weekday'
           AND hour_bucket = 6`
      );
      assert.equal(subProfileRows.rows[0]?.sched_headway_min, "11.00");
      assert.equal(subProfileRows.rows[0]?.sched_runtime_min, "15.00");
      assert.equal(subProfileRows.rows[0]?.first_dep_sec, 21600);
      assert.equal(subProfileRows.rows[0]?.last_dep_sec, 22920);
    } finally {
      await setup.db.close();
      await rm(localTmpDir, { recursive: true, force: true });
    }
  });
});
