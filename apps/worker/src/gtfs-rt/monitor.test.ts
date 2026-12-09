import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import GtfsRealtimeBindings from "gtfs-realtime-bindings";
import type { PGlite } from "@electric-sql/pglite";
import type { DbSql } from "@transmitracker/db";
import { createWorkerTestDb, DEFAULT_TEST_OWNER_ID } from "../testDbHelper.js";
import {
  GTFSRT_MONITOR_WORKER_NAME,
  computeBoundedLiveDelayAdjustmentSec,
  evaluateGtfsRtTargetsFromPayloads,
  isAlertActiveAt,
  isInsidePreDepartureWindow,
  resolveCanonicalPatternForLeg,
  runGtfsRtMonitorTick,
  type GtfsRtMonitorTarget,
  type RawFeedFetchResult
} from "./monitor.js";

const { transit_realtime } = GtfsRealtimeBindings;

function encodeFeed(payload: GtfsRealtimeBindings.transit_realtime.IFeedMessage): Uint8Array {
  const msg = transit_realtime.FeedMessage.create(payload);
  return transit_realtime.FeedMessage.encode(msg).finish();
}

function okRaw(bytes: Uint8Array): RawFeedFetchResult {
  return { ok: true, bytes, status: 200, error: null };
}

function errRaw(error: string, status: number | null = 500): RawFeedFetchResult {
  return { ok: false, bytes: null, status, error };
}

function makeTarget(overrides?: Partial<GtfsRtMonitorTarget>): GtfsRtMonitorTarget {
  return {
    routeId: "R-B11",
    directionId: 0,
    originStopId: "S3",
    destStopIds: new Set(["S5"]),
    stopIds: ["S1", "S2", "S3", "S4", "S5"],
    originStopIndex: 2,
    ...overrides
  };
}

describe("GTFS-RT Pre-Departure Live Monitor (US-017)", () => {
  it("enforces pre-departure window boundaries [-45m, +15m] and canonical pattern resolution", () => {
    const leaveAt = new Date("2026-07-14T12:30:00.000Z"); // 07:30 COT

    // -46 min: outside
    assert.equal(
      isInsidePreDepartureWindow(new Date(leaveAt.getTime() - 46 * 60_000), leaveAt),
      false
    );
    // -45 min exact: inside
    assert.equal(
      isInsidePreDepartureWindow(new Date(leaveAt.getTime() - 45 * 60_000), leaveAt),
      true
    );
    // 0 min: inside
    assert.equal(isInsidePreDepartureWindow(leaveAt, leaveAt), true);
    // +15 min exact: inside
    assert.equal(
      isInsidePreDepartureWindow(new Date(leaveAt.getTime() + 15 * 60_000), leaveAt),
      true
    );
    // +16 min: outside
    assert.equal(
      isInsidePreDepartureWindow(new Date(leaveAt.getTime() + 16 * 60_000), leaveAt),
      false
    );

    // Direction 0 vs Direction 1 pattern disambiguation
    const patterns = [
      {
        route_id: "R-B11",
        direction_id: 0 as const,
        headsign: "Portal Norte",
        stop_ids: ["S1", "S2", "S3", "S4", "S5"],
        updated_at: new Date()
      },
      {
        route_id: "R-B11",
        direction_id: 1 as const,
        headsign: "Portal Sur",
        stop_ids: ["S5", "S4", "S3", "S2", "S1"],
        updated_at: new Date()
      }
    ];

    const dir0 = resolveCanonicalPatternForLeg(patterns, "S2", "S5");
    assert.equal(dir0.directionId, 0);
    assert.equal(dir0.originStopIndex, 1);

    const dir1 = resolveCanonicalPatternForLeg(patterns, "S4", "S1");
    assert.equal(dir1.directionId, 1);
    assert.equal(dir1.originStopIndex, 1);

    const fallback = resolveCanonicalPatternForLeg([], "S2", "S5");
    assert.equal(fallback.directionId, 0);
    assert.equal(fallback.originStopIndex, null);
    assert.deepEqual(fallback.stopIds, []);
  });

  it("enforces bounded live delay adjustment rules (deadband < 120s, floor 0, cap +1200s, stale -> 0)", () => {
    assert.equal(
      computeBoundedLiveDelayAdjustmentSec({
        isFresh: false,
        upstreamMedianDelaySec: 600,
        medianDelaySec: 600
      }),
      0
    );
    assert.equal(
      computeBoundedLiveDelayAdjustmentSec({
        isFresh: true,
        upstreamMedianDelaySec: -300,
        medianDelaySec: -300
      }),
      0
    );
    assert.equal(
      computeBoundedLiveDelayAdjustmentSec({
        isFresh: true,
        upstreamMedianDelaySec: 119,
        medianDelaySec: 400
      }),
      0
    );
    assert.equal(
      computeBoundedLiveDelayAdjustmentSec({
        isFresh: true,
        upstreamMedianDelaySec: 120,
        medianDelaySec: 500
      }),
      120
    );
    assert.equal(
      computeBoundedLiveDelayAdjustmentSec({
        isFresh: true,
        upstreamMedianDelaySec: 2500,
        medianDelaySec: 1800
      }),
      1200
    );
    // Falls back to route median when upstream median is null
    assert.equal(
      computeBoundedLiveDelayAdjustmentSec({
        isFresh: true,
        upstreamMedianDelaySec: null,
        medianDelaySec: 420
      }),
      420
    );
  });

  it("filters ghost stopTimeUpdates=0, extreme outliers (-7807s/+16075s), stale vehicles, and computes upstream median & nearest stop", () => {
    const now = new Date("2026-07-14T12:30:00.000Z");
    const nowSec = Math.floor(now.getTime() / 1000);

    const positionsBytes = encodeFeed({
      header: { gtfsRealtimeVersion: "2.0", timestamp: nowSec - 20 },
      entity: [
        // Upstream at S1 (2 stops away from S3)
        {
          id: "v1",
          vehicle: {
            vehicle: { id: "BUS-1" },
            trip: { routeId: "R-B11", tripId: "UNMATCHED-RT-TRIP-1" },
            stopId: "S1",
            timestamp: nowSec - 25
          }
        },
        // Upstream at S2 (1 stop away from S3) -> nearest upstream
        {
          id: "v2",
          vehicle: {
            vehicle: { id: "BUS-2" },
            trip: { routeId: "R-B11", tripId: "UNMATCHED-RT-TRIP-2" },
            stopId: "S2",
            timestamp: nowSec - 15
          }
        },
        // Downstream at S4 (active on route, NOT upstream)
        {
          id: "v3",
          vehicle: {
            vehicle: { id: "BUS-3" },
            trip: { routeId: "R-B11", tripId: "UNMATCHED-RT-TRIP-3" },
            stopId: "S4",
            timestamp: nowSec - 10
          }
        },
        // Stale vehicle (> 300s old) -> must be ignored
        {
          id: "v4-stale",
          vehicle: {
            vehicle: { id: "BUS-STALE" },
            trip: { routeId: "R-B11" },
            stopId: "S3",
            timestamp: nowSec - 400
          }
        },
        // Opposite explicit direction (directionId = 1) -> ignored for direction 0 target
        {
          id: "v5-opp",
          vehicle: {
            vehicle: { id: "BUS-OPP" },
            trip: { routeId: "R-B11", directionId: 1 },
            stopId: "S3",
            timestamp: nowSec - 10
          }
        },
        // Different route -> filtered out in memory
        {
          id: "v6-other",
          vehicle: {
            vehicle: { id: "BUS-OTHER" },
            trip: { routeId: "R-OTHER" },
            stopId: "S3",
            timestamp: nowSec - 10
          }
        }
      ]
    });

    const tripUpdatesBytes = encodeFeed({
      header: { gtfsRealtimeVersion: "2.0", timestamp: nowSec - 30 },
      entity: [
        // Ghost record with stopTimeUpdate = [] -> MUST be ignored
        {
          id: "tu-ghost",
          tripUpdate: {
            trip: { routeId: "R-B11", tripId: "GHOST-1" },
            stopTimeUpdate: []
          }
        },
        // Extreme SPIKE-001 outliers (-7807s and +16075s) -> MUST be ignored
        {
          id: "tu-outliers",
          tripUpdate: {
            trip: { routeId: "R-B11", tripId: "OUTLIER-1" },
            stopTimeUpdate: [
              { stopId: "S2", arrival: { delay: -7807 } },
              { stopId: "S3", arrival: { delay: 16075 } }
            ]
          }
        },
        // Valid upstream trip 1: delay 180s at S2
        {
          id: "tu-up-1",
          tripUpdate: {
            trip: { routeId: "R-B11", tripId: "RT-A" },
            vehicle: { id: "BUS-1" },
            stopTimeUpdate: [{ stopId: "S2", arrival: { delay: 180 } }]
          }
        },
        // Valid upstream trip 2: delay 240s at S3 (origin stop)
        {
          id: "tu-up-2",
          tripUpdate: {
            trip: { routeId: "R-B11", tripId: "RT-B" },
            vehicle: { id: "BUS-2" },
            stopTimeUpdate: [{ stopId: "S3", arrival: { delay: 240 } }]
          }
        },
        // Valid upstream trip 3: large valid delay 3000s (median of [180, 240, 3000] = 240, NOT mean 1140!)
        {
          id: "tu-up-3",
          tripUpdate: {
            trip: { routeId: "R-B11", tripId: "RT-C" },
            stopTimeUpdate: [{ stopId: "S1", arrival: { delay: 3000 } }]
          }
        },
        // Valid downstream trip 4: delay 900s at S4 (contributes to route median, NOT upstream)
        {
          id: "tu-down-1",
          tripUpdate: {
            trip: { routeId: "R-B11", tripId: "RT-D" },
            vehicle: { id: "BUS-3" },
            stopTimeUpdate: [{ stopId: "S4", arrival: { delay: 900 } }]
          }
        }
      ]
    });

    const alertsBytes = encodeFeed({
      header: { gtfsRealtimeVersion: "2.0", timestamp: nowSec - 40 },
      entity: []
    });

    const result = evaluateGtfsRtTargetsFromPayloads({
      targets: [makeTarget()],
      stopNamesById: {
        S1: "Portal Sur",
        S2: "Venecia",
        S3: "Alqueria",
        S4: "NQS Calle 30",
        S5: "Calle 72"
      },
      positionsRaw: okRaw(positionsBytes),
      tripUpdatesRaw: okRaw(tripUpdatesBytes),
      alertsRaw: okRaw(alertsBytes),
      now
    });

    assert.equal(result.gtfsRtLive, true);
    assert.equal(result.rows.length, 1);
    const row = result.rows[0]!;
    assert.equal(row.status, "live");
    assert.equal(row.activeVehicleCount, 3);
    assert.equal(row.upstreamVehicleCount, 2);
    assert.equal(row.nearestUpstreamStopId, "S2");
    assert.equal(row.nearestUpstreamStopName, "Venecia");
    assert.equal(row.nearestUpstreamStopsAway, 1);
    // Upstream delays: [180, 240, 3000] -> median = 240 (NOT mean 1140)
    assert.equal(row.upstreamMedianDelaySec, 240);
    // Route delays: [180, 240, 900, 3000] -> median = (240 + 900) / 2 = 570
    assert.equal(row.medianDelaySec, 570);
    // Prefers upstream median (240s >= 120s deadband, <= 1200s cap)
    assert.equal(row.liveDelayAdjustmentSec, 240);
  });

  it("marks stale feeds (> 300s old) with zero delay adjustment and detects no_vehicles when fresh", () => {
    const now = new Date("2026-07-14T12:30:00.000Z");
    const nowSec = Math.floor(now.getTime() / 1000);

    // Case 1: Stale feeds (301s old)
    const stalePos = encodeFeed({
      header: { gtfsRealtimeVersion: "2.0", timestamp: nowSec - 301 },
      entity: [
        {
          id: "v1",
          vehicle: {
            trip: { routeId: "R-B11" },
            stopId: "S2",
            timestamp: nowSec - 301
          }
        }
      ]
    });
    const staleTu = encodeFeed({
      header: { gtfsRealtimeVersion: "2.0", timestamp: nowSec - 350 },
      entity: [
        {
          id: "tu1",
          tripUpdate: {
            trip: { routeId: "R-B11" },
            stopTimeUpdate: [{ stopId: "S3", arrival: { delay: 600 } }]
          }
        }
      ]
    });
    const staleAlerts = encodeFeed({
      header: { gtfsRealtimeVersion: "2.0", timestamp: nowSec - 400 },
      entity: []
    });

    const staleEval = evaluateGtfsRtTargetsFromPayloads({
      targets: [makeTarget()],
      stopNamesById: {},
      positionsRaw: okRaw(stalePos),
      tripUpdatesRaw: okRaw(staleTu),
      alertsRaw: okRaw(staleAlerts),
      now
    });
    assert.equal(staleEval.gtfsRtLive, false);
    assert.equal(staleEval.rows[0]!.status, "stale");
    assert.equal(staleEval.rows[0]!.liveDelayAdjustmentSec, 0);
    assert.equal(staleEval.rows[0]!.activeVehicleCount, 0);

    // Case 2: Fresh feeds but zero vehicles on R-B11 -> no_vehicles
    const freshEmptyPos = encodeFeed({
      header: { gtfsRealtimeVersion: "2.0", timestamp: nowSec - 15 },
      entity: [
        {
          id: "v-other",
          vehicle: {
            trip: { routeId: "R-OTHER" },
            stopId: "S1",
            timestamp: nowSec - 15
          }
        }
      ]
    });
    const freshEmptyTu = encodeFeed({
      header: { gtfsRealtimeVersion: "2.0", timestamp: nowSec - 15 },
      entity: []
    });

    const noVehEval = evaluateGtfsRtTargetsFromPayloads({
      targets: [makeTarget()],
      stopNamesById: {},
      positionsRaw: okRaw(freshEmptyPos),
      tripUpdatesRaw: okRaw(freshEmptyTu),
      alertsRaw: okRaw(freshEmptyTu),
      now
    });
    assert.equal(noVehEval.gtfsRtLive, true);
    assert.equal(noVehEval.rows[0]!.status, "no_vehicles");
    assert.equal(noVehEval.rows[0]!.activeVehicleCount, 0);
    assert.equal(noVehEval.rows[0]!.liveDelayAdjustmentSec, 0);
  });

  it("matches active alerts by route_id and stop_id with activePeriod filtering, deduplication, and max-5 cap", () => {
    const now = new Date("2026-07-14T12:30:00.000Z");
    const nowSec = Math.floor(now.getTime() / 1000);

    // Direct activePeriod helper checks
    assert.equal(isAlertActiveAt([], nowSec), true);
    assert.equal(isAlertActiveAt([{ start: nowSec - 60, end: nowSec + 60 }], nowSec), true);
    assert.equal(isAlertActiveAt([{ start: nowSec - 120, end: nowSec - 10 }], nowSec), false);
    assert.equal(isAlertActiveAt([{ start: nowSec + 10, end: nowSec + 120 }], nowSec), false);
    assert.equal(isAlertActiveAt([{ start: nowSec - 60 }], nowSec), true);

    const freshPos = encodeFeed({
      header: { gtfsRealtimeVersion: "2.0", timestamp: nowSec - 10 },
      entity: [
        {
          id: "v1",
          vehicle: { trip: { routeId: "R-B11" }, stopId: "S2", timestamp: nowSec - 10 }
        }
      ]
    });
    const freshTu = encodeFeed({
      header: { gtfsRealtimeVersion: "2.0", timestamp: nowSec - 10 },
      entity: []
    });
    const alertsBytes = encodeFeed({
      header: { gtfsRealtimeVersion: "2.0", timestamp: nowSec - 10 },
      entity: [
        // Expired alert -> excluded
        {
          id: "al-expired",
          alert: {
            activePeriod: [{ start: nowSec - 3600, end: nowSec - 60 }],
            informedEntity: [{ routeId: "R-B11" }],
            effect: transit_realtime.Alert.Effect.DETOUR,
            headerText: { translation: [{ language: "es", text: "Alerta vencida" }] }
          }
        },
        // Future alert -> excluded
        {
          id: "al-future",
          alert: {
            activePeriod: [{ start: nowSec + 600, end: nowSec + 3600 }],
            informedEntity: [{ routeId: "R-B11" }],
            effect: transit_realtime.Alert.Effect.DETOUR,
            headerText: { translation: [{ language: "es", text: "Alerta futura" }] }
          }
        },
        // Unrelated route/stop -> excluded
        {
          id: "al-unrelated",
          alert: {
            activePeriod: [{ start: nowSec - 60, end: nowSec + 600 }],
            informedEntity: [{ routeId: "R-OTHER", stopId: "S99" }],
            effect: transit_realtime.Alert.Effect.DETOUR,
            headerText: { translation: [{ language: "es", text: "Otra ruta" }] }
          }
        },
        // Active alert 1 matched by route
        {
          id: "al-1",
          alert: {
            activePeriod: [{ start: nowSec - 60, end: nowSec + 600 }],
            informedEntity: [{ routeId: "R-B11" }],
            effect: transit_realtime.Alert.Effect.DETOUR,
            headerText: { translation: [{ language: "es", text: "Desvio Calle 72" }] },
            descriptionText: { translation: [{ language: "es", text: "Obras viales activas." }] }
          }
        },
        // Duplicate header matched by stop -> deduplicated & upgrades matchedBy to route_and_stop
        {
          id: "al-1-dup",
          alert: {
            activePeriod: [{ start: nowSec - 60 }],
            informedEntity: [{ stopId: "S3" }],
            effect: transit_realtime.Alert.Effect.DETOUR,
            headerText: { translation: [{ language: "es", text: "desvio calle 72" }] }
          }
        },
        // Active alert 2 matched by destination stop S5
        {
          id: "al-2",
          alert: {
            activePeriod: [],
            informedEntity: [{ stopId: "S5" }],
            effect: transit_realtime.Alert.Effect.SIGNIFICANT_DELAYS,
            headerText: { translation: [{ language: "es", text: "Congestion en Calle 72" }] }
          }
        },
        // Active alerts 3..6 to test max 5 cap
        {
          id: "al-3",
          alert: {
            informedEntity: [{ routeId: "R-B11" }],
            effect: transit_realtime.Alert.Effect.DETOUR,
            headerText: { translation: [{ language: "es", text: "Desvio 3" }] }
          }
        },
        {
          id: "al-4",
          alert: {
            informedEntity: [{ routeId: "R-B11" }],
            effect: transit_realtime.Alert.Effect.DETOUR,
            headerText: { translation: [{ language: "es", text: "Desvio 4" }] }
          }
        },
        {
          id: "al-5",
          alert: {
            informedEntity: [{ routeId: "R-B11" }],
            effect: transit_realtime.Alert.Effect.DETOUR,
            headerText: { translation: [{ language: "es", text: "Desvio 5" }] }
          }
        },
        {
          id: "al-6-overflow",
          alert: {
            informedEntity: [{ routeId: "R-B11" }],
            effect: transit_realtime.Alert.Effect.DETOUR,
            headerText: { translation: [{ language: "es", text: "Desvio 6 excedente" }] }
          }
        }
      ]
    });

    const evalRes = evaluateGtfsRtTargetsFromPayloads({
      targets: [makeTarget()],
      stopNamesById: {},
      positionsRaw: okRaw(freshPos),
      tripUpdatesRaw: okRaw(freshTu),
      alertsRaw: okRaw(alertsBytes),
      now
    });

    const alerts = evalRes.rows[0]!.activeAlerts;
    assert.equal(alerts.length, 5);
    assert.equal(alerts[0]!.header, "Desvio Calle 72");
    assert.equal(alerts[0]!.description, "Obras viales activas.");
    assert.equal(alerts[0]!.effect, "DETOUR");
    assert.equal(alerts[0]!.matchedBy, "route_and_stop");
    assert.equal(alerts[1]!.header, "Congestion en Calle 72");
    assert.equal(alerts[1]!.matchedBy, "stop");
    assert.equal(alerts[4]!.header, "Desvio 5");
  });

  it("handles HTTP 500, timeout, and corrupt protobuf payloads fail-safely as unavailable", () => {
    const now = new Date("2026-07-14T12:30:00.000Z");

    const httpFail = evaluateGtfsRtTargetsFromPayloads({
      targets: [makeTarget()],
      stopNamesById: {},
      positionsRaw: errRaw("HTTP 500", 500),
      tripUpdatesRaw: errRaw("Request timed out", null),
      alertsRaw: errRaw("HTTP 503", 503),
      now
    });

    assert.equal(httpFail.gtfsRtLive, false);
    assert.equal(httpFail.rows[0]!.status, "unavailable");
    assert.equal(httpFail.rows[0]!.liveDelayAdjustmentSec, 0);
    assert.deepEqual(httpFail.rows[0]!.activeAlerts, []);

    const corruptPb = evaluateGtfsRtTargetsFromPayloads({
      targets: [makeTarget()],
      stopNamesById: {},
      positionsRaw: okRaw(new Uint8Array([0xff, 0xff, 0xff, 0x00, 0x01])),
      tripUpdatesRaw: okRaw(new Uint8Array([0xfe, 0xfe, 0xfe])),
      alertsRaw: okRaw(new Uint8Array([0xfd, 0xfd])),
      now
    });
    assert.equal(corruptPb.gtfsRtLive, false);
    assert.equal(corruptPb.rows[0]!.status, "unavailable");
    assert.equal(corruptPb.rows[0]!.liveDelayAdjustmentSec, 0);
  });

  describe("PGlite end-to-end window-gated polling loop", () => {
    let db: PGlite;
    let sql: DbSql;

    before(async () => {
      const setup = await createWorkerTestDb();
      db = setup.db;
      sql = setup.sql;

      await db.query(
        `INSERT INTO public.tracked_routes (route_id, short_name, rider_codes, system)
         VALUES ('R-B11', 'B11', ARRAY['B11'], 'troncal')`
      );
      await db.query(
        `INSERT INTO public.tracked_stops (stop_id, code, name, lat, lon)
         VALUES
           ('S1', '1001', 'Portal Sur', 4.5975, -74.1695),
           ('S2', '1002', 'Venecia', 4.6020, -74.1500),
           ('S3', '1003', 'Alqueria', 4.6100, -74.1300),
           ('S4', '1004', 'Calle 72', 4.6584, -74.0628)`
      );
      await db.query(
        `INSERT INTO public.tracked_route_patterns (route_id, direction_id, headsign, stop_ids)
         VALUES ('R-B11', 0, 'Portal Norte', ARRAY['S1', 'S2', 'S3', 'S4'])`
      );
      for (const hour of [6, 7, 8]) {
        await db.query(
          `INSERT INTO public.route_leg_profiles (
             route_id, origin_stop_id, dest_stop_id, day_group, hour_bucket,
             sched_headway_min, sched_runtime_min, first_dep_sec, last_dep_sec, operates
           )
           VALUES ('R-B11', 'S3', 'S4', 'weekday', $1, 6.00, 20.00, 14400, 82800, true)`,
          [hour]
        );
      }
      // Commute arriving 08:00 COT (28800s) -> deterministic leave ~07:15 COT (12:15Z)
      const commuteRes = await db.query<{ id: string }>(
        `INSERT INTO public.commutes (user_id, name, target_arrival_sec, active_days_mask, safety_margin_min, z_skew, enabled)
         VALUES ($1::uuid, 'Office B11', 28800, 62, 5, 1.40, true)
         RETURNING id`,
        [DEFAULT_TEST_OWNER_ID]
      );
      const commuteId = commuteRes.rows[0]!.id;
      await db.query(
        `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
         VALUES
           ($2::uuid, $1, 1, 'walk', NULL, NULL, NULL, 5.0),
           ($2::uuid, $1, 2, 'transit', 'R-B11', 'S3', 'S4', 20.0)`,
        [commuteId, DEFAULT_TEST_OWNER_ID]
      );
    });

    after(async () => {
      await db.close();
    });

    it("emits zero HTTP requests outside pre-departure window and fetches/upserts telemetry inside window", async () => {
      let fetchCount = 0;
      const countingFetch = (async (input: string | URL | Request): Promise<Response> => {
        fetchCount += 1;
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const tsSec = Math.floor(new Date("2026-07-14T12:00:00.000Z").getTime() / 1000);
        if (url.includes("positions.pb")) {
          const bytes = encodeFeed({
            header: { gtfsRealtimeVersion: "2.0", timestamp: tsSec - 15 },
            entity: [
              {
                id: "v1",
                vehicle: {
                  vehicle: { id: "BUS-77" },
                  trip: { routeId: "R-B11" },
                  stopId: "S2",
                  timestamp: tsSec - 15
                }
              }
            ]
          });
          return new Response(Buffer.from(bytes), { status: 200 });
        }
        if (url.includes("tripupdates.pb")) {
          const bytes = encodeFeed({
            header: { gtfsRealtimeVersion: "2.0", timestamp: tsSec - 20 },
            entity: [
              {
                id: "tu1",
                tripUpdate: {
                  trip: { routeId: "R-B11" },
                  vehicle: { id: "BUS-77" },
                  stopTimeUpdate: [{ stopId: "S3", arrival: { delay: 360 } }]
                }
              }
            ]
          });
          return new Response(Buffer.from(bytes), { status: 200 });
        }
        const bytes = encodeFeed({
          header: { gtfsRealtimeVersion: "2.0", timestamp: tsSec - 20 },
          entity: [
            {
              id: "al1",
              alert: {
                activePeriod: [{ start: tsSec - 60, end: tsSec + 600 }],
                informedEntity: [{ routeId: "R-B11" }],
                effect: transit_realtime.Alert.Effect.DETOUR,
                headerText: { translation: [{ language: "es", text: "Desvio temporal NQS" }] }
              }
            }
          ]
        });
        return new Response(Buffer.from(bytes), { status: 200 });
      }) as typeof fetch;

      // 1. Outside pre-departure window (05:00 COT = 10:00Z, > 2 hours before ~07:15 leave)
      const idleSummary = await runGtfsRtMonitorTick(
        { sql, fetchFn: countingFetch },
        new Date("2026-07-14T10:00:00.000Z")
      );
      assert.equal(idleSummary.mode, "idle");
      assert.equal(idleSummary.httpFetchesCount, 0);
      assert.equal(fetchCount, 0);
      assert.equal(idleSummary.gtfsRtLive, false);

      const idleHb = await db.query<{ gtfs_rt_live: boolean; meta_json: Record<string, unknown> }>(
        `SELECT gtfs_rt_live, meta_json FROM public.worker_heartbeats WHERE worker_name = $1`,
        [GTFSRT_MONITOR_WORKER_NAME]
      );
      assert.equal(idleHb.rows.length, 1);
      assert.equal(idleHb.rows[0]!.gtfs_rt_live, false);
      assert.equal(idleHb.rows[0]!.meta_json.mode, "idle");
      assert.equal(idleHb.rows[0]!.meta_json.http_fetches, 0);

      // 2. Inside pre-departure window (07:00 COT = 12:00Z, ~15 min before ~07:15 leave)
      const activeSummary = await runGtfsRtMonitorTick(
        { sql, fetchFn: countingFetch },
        new Date("2026-07-14T12:00:00.000Z")
      );
      assert.equal(activeSummary.mode, "polling");
      assert.equal(activeSummary.activeWindowCommutesCount, 1);
      assert.equal(activeSummary.activeTargetsCount, 1);
      assert.equal(activeSummary.httpFetchesCount, 3);
      assert.equal(fetchCount, 3);
      assert.equal(activeSummary.liveCount, 1);
      assert.equal(activeSummary.gtfsRtLive, true);

      const telemetryRes = await db.query<{
        status: string;
        active_vehicle_count: number;
        upstream_vehicle_count: number;
        nearest_upstream_stop_id: string | null;
        nearest_upstream_stop_name: string | null;
        nearest_upstream_stops_away: number | null;
        upstream_median_delay_sec: number | null;
        live_delay_adjustment_sec: number;
        active_alerts: Array<{ header: string; matchedBy: string }>;
      }>(
        `SELECT * FROM public.gtfsrt_leg_telemetry
         WHERE route_id = 'R-B11' AND direction_id = 0 AND origin_stop_id = 'S3'`
      );
      assert.equal(telemetryRes.rows.length, 1);
      const row = telemetryRes.rows[0]!;
      assert.equal(row.status, "live");
      assert.equal(row.active_vehicle_count, 1);
      assert.equal(row.upstream_vehicle_count, 1);
      assert.equal(row.nearest_upstream_stop_id, "S2");
      assert.equal(row.nearest_upstream_stop_name, "Venecia");
      assert.equal(row.nearest_upstream_stops_away, 1);
      assert.equal(row.upstream_median_delay_sec, 360);
      assert.equal(row.live_delay_adjustment_sec, 360);
      assert.equal(row.active_alerts.length, 1);
      assert.equal(row.active_alerts[0]!.header, "Desvio temporal NQS");

      // 3. Fail-safe HTTP 500 inside window: never throws, marks unavailable with 0 adjustment
      const failingFetch = (async () =>
        new Response("Internal Server Error", { status: 500 })) as typeof fetch;
      const failSummary = await runGtfsRtMonitorTick(
        { sql, fetchFn: failingFetch },
        new Date("2026-07-14T12:01:00.000Z")
      );
      assert.equal(failSummary.mode, "polling");
      assert.equal(failSummary.unavailableCount, 1);
      assert.equal(failSummary.gtfsRtLive, false);

      const afterFail = await db.query<{ status: string; live_delay_adjustment_sec: number }>(
        `SELECT status, live_delay_adjustment_sec FROM public.gtfsrt_leg_telemetry
         WHERE route_id = 'R-B11' AND direction_id = 0 AND origin_stop_id = 'S3'`
      );
      assert.equal(afterFail.rows[0]!.status, "unavailable");
      assert.equal(afterFail.rows[0]!.live_delay_adjustment_sec, 0);
    });

    it("US-026: anchors pre-departure polling window on target_departure_sec for forward commutes", async () => {
      // Disable existing backward commute and insert a forward commute anchored at 08:15 COT (29700s),
      // while leaving target_arrival_sec at 20:00 COT (72000s) so only target_departure_sec can trigger polling.
      await db.query("UPDATE public.commutes SET enabled = false");

      const fwRes = await db.query<{ id: string }>(
        `INSERT INTO public.commutes (
           user_id, name, schedule_mode, target_arrival_sec, target_departure_sec,
           active_days_mask, safety_margin_min, z_skew, enabled
         )
         VALUES ($1::uuid, 'Forward Window Test', 'forward', 72000, 29700, 62, 5, 1.40, true)
         RETURNING id`,
        [DEFAULT_TEST_OWNER_ID]
      );
      const fwId = fwRes.rows[0]!.id;
      await db.query(
        `INSERT INTO public.commute_legs (user_id, commute_id, seq, leg_type, route_id, origin_stop_id, dest_stop_id, default_minutes)
         VALUES ($1::uuid, $2::uuid, 1, 'transit', 'R-B11', 'S3', 'S4', 18.0)`,
        [DEFAULT_TEST_OWNER_ID, fwId]
      );

      let fetchCount = 0;
      const countingFetch = (async (input: string | URL | Request): Promise<Response> => {
        fetchCount += 1;
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const tsSec = Math.floor(new Date("2026-07-14T12:50:00.000Z").getTime() / 1000);
        if (url.includes("positions.pb")) {
          return new Response(
            Buffer.from(
              encodeFeed({
                header: { gtfsRealtimeVersion: "2.0", timestamp: tsSec - 10 },
                entity: [
                  {
                    id: "vf1",
                    vehicle: {
                      vehicle: { id: "BUS-FW1" },
                      trip: { routeId: "R-B11" },
                      stopId: "S2",
                      timestamp: tsSec - 10
                    }
                  }
                ]
              })
            ),
            { status: 200 }
          );
        }
        return new Response(
          Buffer.from(
            encodeFeed({
              header: { gtfsRealtimeVersion: "2.0", timestamp: tsSec - 10 },
              entity: []
            })
          ),
          { status: 200 }
        );
      }) as typeof fetch;

      // 07:00 COT (12:00Z) is 75 min before 08:15 COT -> strictly outside [-45m, +15m] -> idle, 0 fetches
      const outside = await runGtfsRtMonitorTick(
        { sql, fetchFn: countingFetch },
        new Date("2026-07-14T12:00:00.000Z")
      );
      assert.equal(outside.mode, "idle");
      assert.equal(outside.httpFetchesCount, 0);
      assert.equal(fetchCount, 0);

      // 07:50 COT (12:50Z) is 25 min before 08:15 COT -> inside [-45m, +15m] -> polling!
      const inside = await runGtfsRtMonitorTick(
        { sql, fetchFn: countingFetch },
        new Date("2026-07-14T12:50:00.000Z")
      );
      assert.equal(inside.mode, "polling");
      assert.equal(inside.activeWindowCommutesCount, 1);
      assert.equal(inside.httpFetchesCount, 3);
      assert.equal(fetchCount, 3);
    });
  });
});
