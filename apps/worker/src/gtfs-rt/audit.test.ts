import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import GtfsRealtimeBindings from "gtfs-realtime-bindings";
import {
  computeFeedChurn,
  decodeGtfsRtPayload,
  extractGtfsRtFeedsFromManifest,
  runGtfsRtAudit,
  type GtfsRtHttpMetadata
} from "./audit.js";
import { loadStaticGtfsIndex } from "./catalog-index.js";
import { parseCliArgs } from "./cli.js";
import {
  formatAuditReportJson,
  formatAuditReportMarkdown,
  saveAuditReportFiles
} from "./report.js";

const { transit_realtime } = GtfsRealtimeBindings;

// Minimal CRC-32 implementation for building deterministic stored-method ZIP fixtures in memory.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredZipBuffer(files: Record<string, string>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.from(content, "utf8");
    const crc = crc32(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0, 6); // flags
    localHeader.writeUInt16LE(0, 8); // compression method: store
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central dir header signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0, 8); // flags
    centralHeader.writeUInt16LE(0, 10); // compression method: store
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function encodeFeedMessage(payload: GtfsRealtimeBindings.transit_realtime.IFeedMessage): Uint8Array {
  const msg = transit_realtime.FeedMessage.create(payload);
  return transit_realtime.FeedMessage.encode(msg).finish();
}

function makeHttpMeta(url: string, sha256: string, bytesReceived: number): GtfsRtHttpMetadata {
  return {
    url,
    status: 200,
    contentLength: bytesReceived,
    bytesReceived,
    lastModified: "Tue, 07 Apr 2026 12:00:00 GMT",
    etag: `"etag-${sha256.slice(0, 8)}"`,
    cacheControl: "max-age=15",
    latencyMs: 42,
    sha256,
    error: null
  };
}

test("extractGtfsRtFeedsFromManifest discovers all 3 .pb feeds from TransMilenio files[] schema", () => {
  const manifestUrl = "https://gtfs.transmilenio.gov.co/manifest.json";
  const manifest = {
    files: [
      {
        file_name: "GTFS.zip",
        size_bytes: 115000000,
        available: true,
        url: "https://gtfs.transmilenio.gov.co/GTFS.zip"
      },
      {
        file_name: "positions.pb",
        size_bytes: 512000,
        last_modified: "2026-04-07T12:00:00Z",
        available: true,
        url: "https://gtfs.transmilenio.gov.co/positions.pb"
      },
      {
        file_name: "tripupdates.pb",
        size_bytes: 256000,
        last_modified: "2026-04-07T12:00:05Z",
        available: true,
        url: "https://gtfs.transmilenio.gov.co/tripupdates.pb"
      },
      {
        file_name: "alerts.pb",
        size_bytes: 4096,
        last_modified: "2026-04-07T11:55:00Z",
        available: true,
        url: "https://gtfs.transmilenio.gov.co/alerts.pb"
      }
    ]
  };

  const feeds = extractGtfsRtFeedsFromManifest(manifest, manifestUrl);
  assert.equal(feeds.positions.discoveredInManifest, true);
  assert.equal(feeds.positions.manifestSizeBytes, 512000);
  assert.equal(feeds.tripupdates.discoveredInManifest, true);
  assert.equal(feeds.alerts.discoveredInManifest, true);
  assert.equal(feeds.alerts.url, "https://gtfs.transmilenio.gov.co/alerts.pb");
});

test("decodeGtfsRtPayload decodes positions, tripupdates, and alerts with staleness and Bogota bounds", () => {
  const sampledAt = new Date("2026-04-07T12:05:00Z"); // 07:05:00 COT
  const sampledEpoch = Math.floor(sampledAt.getTime() / 1000);

  // 1. Positions: 1 valid Bogota coordinate, 1 out-of-bounds coordinate
  const posBytes = encodeFeedMessage({
    header: {
      gtfsRealtimeVersion: "2.0",
      incrementality: transit_realtime.FeedHeader.Incrementality.FULL_DATASET,
      timestamp: sampledEpoch - 45
    },
    entity: [
      {
        id: "v1",
        vehicle: {
          vehicle: { id: "BUS-001", label: "Z1001" },
          trip: { routeId: "R_GG536", tripId: "T_1" },
          stopId: "S_100",
          position: { latitude: 4.6512, longitude: -74.0621 },
          timestamp: sampledEpoch - 30
        }
      },
      {
        id: "v2",
        vehicle: {
          vehicle: { id: "BUS-002" },
          trip: { routeId: "R_B11" },
          position: { latitude: 0.0, longitude: 0.0 },
          timestamp: sampledEpoch - 90
        }
      }
    ]
  });

  const posSample = decodeGtfsRtPayload({
    kind: "positions",
    bytes: posBytes,
    sampleIndex: 1,
    sampledAt,
    http: makeHttpMeta("https://example.test/positions.pb", "aaa", posBytes.byteLength),
    catalog: null
  });

  assert.equal(posSample.decodeError, null);
  assert.equal(posSample.header?.stalenessSec, 45);
  assert.equal(posSample.positionsMetrics?.totalVehicles, 2);
  assert.equal(posSample.positionsMetrics?.validBogotaCoordCount, 1);
  assert.equal(posSample.positionsMetrics?.validBogotaCoordPct, 50);
  assert.equal(posSample.positionsMetrics?.withRouteIdPct, 100);
  assert.equal(posSample.positionsMetrics?.withTripIdPct, 50);
  assert.equal(posSample.positionsMetrics?.withStopIdPct, 50);
  assert.equal(posSample.positionsMetrics?.vehicleMinStalenessSec, 30);
  assert.equal(posSample.positionsMetrics?.vehicleMaxStalenessSec, 90);

  // 2. TripUpdates: delays + absolute times
  const tuBytes = encodeFeedMessage({
    header: {
      gtfsRealtimeVersion: "2.0",
      timestamp: sampledEpoch - 10
    },
    entity: [
      {
        id: "tu1",
        tripUpdate: {
          trip: { routeId: "R_GG536", tripId: "T_1" },
          vehicle: { id: "BUS-001" },
          stopTimeUpdate: [
            {
              stopSequence: 1,
              stopId: "S_100",
              arrival: { delay: 60, time: sampledEpoch + 120 }
            },
            {
              stopSequence: 2,
              stopId: "S_200",
              departure: { delay: 180 }
            }
          ]
        }
      }
    ]
  });

  const tuSample = decodeGtfsRtPayload({
    kind: "tripupdates",
    bytes: tuBytes,
    sampleIndex: 1,
    sampledAt,
    http: makeHttpMeta("https://example.test/tripupdates.pb", "bbb", tuBytes.byteLength),
    catalog: null
  });

  assert.equal(tuSample.tripUpdatesMetrics?.totalTripUpdates, 1);
  assert.equal(tuSample.tripUpdatesMetrics?.totalStopTimeUpdates, 2);
  assert.equal(tuSample.tripUpdatesMetrics?.withDelayPct, 100);
  assert.equal(tuSample.tripUpdatesMetrics?.withAbsoluteTimePct, 50);
  assert.equal(tuSample.tripUpdatesMetrics?.delayMinSec, 60);
  assert.equal(tuSample.tripUpdatesMetrics?.delayMedianSec, 120);
  assert.equal(tuSample.tripUpdatesMetrics?.delayMaxSec, 180);

  // 3. Alerts
  const alertBytes = encodeFeedMessage({
    header: {
      gtfsRealtimeVersion: "2.0",
      timestamp: sampledEpoch - 120
    },
    entity: [
      {
        id: "a1",
        alert: {
          activePeriod: [{ start: sampledEpoch - 600, end: sampledEpoch + 3600 }],
          cause: transit_realtime.Alert.Cause.ACCIDENT,
          effect: transit_realtime.Alert.Effect.SIGNIFICANT_DELAYS,
          informedEntity: [{ routeId: "R_B11" }, { stopId: "S_100" }],
          headerText: {
            translation: [{ language: "es", text: "Desvio temporal en troncal Norte" }]
          }
        }
      }
    ]
  });

  const alertSample = decodeGtfsRtPayload({
    kind: "alerts",
    bytes: alertBytes,
    sampleIndex: 1,
    sampledAt,
    http: makeHttpMeta("https://example.test/alerts.pb", "ccc", alertBytes.byteLength),
    catalog: null
  });

  assert.equal(alertSample.alertsMetrics?.totalAlerts, 1);
  assert.equal(alertSample.alertsMetrics?.totalActivePeriods, 1);
  assert.equal(alertSample.alertsMetrics?.causes.ACCIDENT, 1);
  assert.equal(alertSample.alertsMetrics?.effects.SIGNIFICANT_DELAYS, 1);
  assert.equal(alertSample.alertsMetrics?.informedRouteCount, 1);
  assert.equal(alertSample.alertsMetrics?.informedStopCount, 1);
  assert.deepEqual(alertSample.alertsMetrics?.sampleHeaderTexts, [
    "Desvio temporal en troncal Norte"
  ]);
});

test("computeFeedChurn distinguishes LIVE_UPDATING from STATIC_OR_FROZEN", () => {
  const t1 = new Date("2026-04-07T12:00:00Z");
  const t2 = new Date("2026-04-07T12:01:00Z");
  const e1 = Math.floor(t1.getTime() / 1000);
  const e2 = Math.floor(t2.getTime() / 1000);

  const bytes1 = encodeFeedMessage({
    header: { gtfsRealtimeVersion: "2.0", timestamp: e1 - 5 },
    entity: [
      {
        id: "v1",
        vehicle: {
          vehicle: { id: "BUS-1" },
          trip: { routeId: "R_B11", tripId: "T_1" },
          position: { latitude: 4.65, longitude: -74.06 },
          timestamp: e1 - 5
        }
      }
    ]
  });

  const bytes2Moved = encodeFeedMessage({
    header: { gtfsRealtimeVersion: "2.0", timestamp: e2 - 5 },
    entity: [
      {
        id: "v1",
        vehicle: {
          vehicle: { id: "BUS-1" },
          trip: { routeId: "R_B11", tripId: "T_1" },
          position: { latitude: 4.66, longitude: -74.05 },
          timestamp: e2 - 5
        }
      }
    ]
  });

  const s1 = decodeGtfsRtPayload({
    kind: "positions",
    bytes: bytes1,
    sampleIndex: 1,
    sampledAt: t1,
    http: makeHttpMeta("https://example.test/positions.pb", "hash1", bytes1.byteLength),
    catalog: null
  });
  const s2Live = decodeGtfsRtPayload({
    kind: "positions",
    bytes: bytes2Moved,
    sampleIndex: 2,
    sampledAt: t2,
    http: makeHttpMeta("https://example.test/positions.pb", "hash2", bytes2Moved.byteLength),
    catalog: null
  });
  const s2Frozen = decodeGtfsRtPayload({
    kind: "positions",
    bytes: bytes1,
    sampleIndex: 2,
    sampledAt: t2,
    http: makeHttpMeta("https://example.test/positions.pb", "hash1", bytes1.byteLength),
    catalog: null
  });

  const liveChurn = computeFeedChurn("positions", [s1, s2Live]);
  assert.equal(liveChurn.verdict, "LIVE_UPDATING");
  assert.equal(liveChurn.bytesChangedCount, 1);
  assert.equal(liveChurn.headerTimestampAdvancedCount, 1);
  assert.equal(liveChurn.transitions[0]?.vehiclesMovedOrUpdated, 1);

  const frozenChurn = computeFeedChurn("positions", [s1, s2Frozen]);
  assert.equal(frozenChurn.verdict, "STATIC_OR_FROZEN");
  assert.equal(frozenChurn.bytesChangedCount, 0);
  assert.equal(frozenChurn.headerTimestampAdvancedCount, 0);
  assert.equal(frozenChurn.transitions[0]?.vehiclesMovedOrUpdated, 0);
});

test("end-to-end audit cross-references static GTFS ZIP, filters --routes GG536,B11, and writes UTF-8 zero-emoji reports", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gtfsrt-audit-test-"));
  try {
    const zipPath = path.join(tmpDir, "GTFS.zip");
    const zipBuf = buildStoredZipBuffer({
      "routes.txt": [
        "route_id,route_short_name,route_long_name",
        "ROUTE_101,GG536,Bosa - Portal Sur",
        "ROUTE_202,B11,Portal Norte - Universidades",
        "ROUTE_303,HK635,Usme - Fontibon"
      ].join("\n"),
      "stops.txt": [
        "stop_id,stop_code,stop_name",
        "STOP_1,001A01,Portal Sur",
        "STOP_2,002B02,Calle 100"
      ].join("\n"),
      "trips.txt": [
        "route_id,service_id,trip_id",
        "ROUTE_101,SVC1,TRIP_101_A",
        "ROUTE_202,SVC1,TRIP_202_A"
      ].join("\n")
    });
    await writeFile(zipPath, zipBuf);

    // Verify catalog index directly
    const index = await loadStaticGtfsIndex(zipPath);
    assert.equal(index.stats.routesIndexed, 3);
    assert.equal(index.stats.stopsIndexed, 2);
    assert.equal(index.stats.tripsIndexed, 2);
    assert.ok(index.codeToRouteIds.get("H635")?.has("ROUTE_303"));

    const nowEpoch = Math.floor(new Date("2026-04-07T12:10:00Z").getTime() / 1000);
    const posBytes = encodeFeedMessage({
      header: { gtfsRealtimeVersion: "2.0", timestamp: nowEpoch - 15 },
      entity: [
        {
          id: "v-gg536",
          vehicle: {
            vehicle: { id: "VEH-536" },
            trip: { routeId: "ROUTE_101", tripId: "TRIP_101_A" },
            stopId: "STOP_1",
            position: { latitude: 4.598, longitude: -74.169 },
            timestamp: nowEpoch - 12
          }
        },
        {
          id: "v-unmatched",
          vehicle: {
            vehicle: { id: "VEH-999" },
            trip: { routeId: "UNKNOWN_ROUTE", tripId: "UNKNOWN_TRIP" },
            stopId: "UNKNOWN_STOP",
            position: { latitude: 4.65, longitude: -74.08 },
            timestamp: nowEpoch - 20
          }
        }
      ]
    });

    const tuBytes = encodeFeedMessage({
      header: { gtfsRealtimeVersion: "2.0", timestamp: nowEpoch - 10 },
      entity: [
        {
          id: "tu-b11",
          tripUpdate: {
            trip: { routeId: "ROUTE_202", tripId: "TRIP_202_A" },
            stopTimeUpdate: [
              {
                stopSequence: 1,
                stopId: "STOP_2",
                arrival: { delay: 90, time: nowEpoch + 300 }
              }
            ]
          }
        }
      ]
    });

    const alertBytes = encodeFeedMessage({
      header: { gtfsRealtimeVersion: "2.0", timestamp: nowEpoch - 5 },
      entity: []
    });

    const manifestJson = JSON.stringify({
      files: [
        { file_name: "positions.pb", url: "https://gtfs.test/positions.pb", size_bytes: posBytes.byteLength },
        { file_name: "tripupdates.pb", url: "https://gtfs.test/tripupdates.pb", size_bytes: tuBytes.byteLength },
        { file_name: "alerts.pb", url: "https://gtfs.test/alerts.pb", size_bytes: alertBytes.byteLength }
      ]
    });

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("manifest.json")) {
        return new Response(manifestJson, {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      if (url.endsWith("positions.pb")) {
        return new Response(Buffer.from(posBytes), { status: 200 });
      }
      if (url.endsWith("tripupdates.pb")) {
        return new Response(Buffer.from(tuBytes), { status: 200 });
      }
      if (url.endsWith("alerts.pb")) {
        return new Response(Buffer.from(alertBytes), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const report = await runGtfsRtAudit({
      manifestUrl: "https://gtfs.test/manifest.json",
      samples: 1,
      intervalSec: 0,
      gtfsZipPath: zipPath,
      routes: ["GG536", "B11"],
      fetchFn: fakeFetch,
      sleepFn: async () => undefined,
      now: () => new Date("2026-04-07T12:10:00Z")
    });

    assert.ok(report.staticCrossReference);
    // Observed routes: ROUTE_101, UNKNOWN_ROUTE, ROUTE_202 => 2/3 matched
    assert.equal(report.staticCrossReference.routes.totalObserved, 3);
    assert.equal(report.staticCrossReference.routes.matchedCount, 2);
    assert.deepEqual(report.staticCrossReference.routes.unmatchedSamples, ["UNKNOWN_ROUTE"]);
    assert.deepEqual(report.staticCrossReference.trips.unmatchedSamples, ["UNKNOWN_TRIP"]);
    assert.deepEqual(report.staticCrossReference.stops.unmatchedSamples, ["UNKNOWN_STOP"]);

    // Route filters
    assert.equal(report.routeFilters.length, 2);
    const gg536 = report.routeFilters[0]!;
    assert.equal(gg536.requestedToken, "GG536");
    assert.equal(gg536.liveVehicles.length, 1);
    assert.equal(gg536.liveVehicles[0]?.vehicleId, "VEH-536");

    const b11 = report.routeFilters[1]!;
    assert.equal(b11.requestedToken, "B11");
    assert.equal(b11.liveTripUpdates.length, 1);
    assert.equal(b11.liveTripUpdates[0]?.sampleStopTimeUpdates[0]?.stopName, "Calle 100");

    // Formatting & saving reports
    const md = formatAuditReportMarkdown(report);
    const json = formatAuditReportJson(report);
    const parsedJson = JSON.parse(json) as { sampleCount: number; routeFilters: unknown[] };
    assert.equal(parsedJson.sampleCount, 1);
    assert.equal(parsedJson.routeFilters.length, 2);
    assert.ok(md.includes("## 3. Static GTFS Catalog Cross-Reference"));
    assert.ok(md.includes("### Route Filter: GG536"));
    assert.ok(md.includes("Calle 100"));

    // Zero emojis check
    const emojiRe = /\p{Extended_Pictographic}/u;
    assert.equal(emojiRe.test(md), false);
    assert.equal(emojiRe.test(json), false);

    const outDir = path.join(tmpDir, "out");
    const saved = await saveAuditReportFiles(report, outDir, new Date("2026-04-07T12:10:00Z"));
    const savedMd = await readFile(saved.markdownPath, "utf8");
    assert.equal(savedMd, md);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("parseCliArgs parses flags and pnpm -- separator cleanly", () => {
  const parsed = parseCliArgs([
    "--",
    "--samples",
    "4",
    "--interval-sec",
    "30",
    "--routes",
    "GG536,B11",
    "--out",
    "tmp/custom-audit"
  ]);
  assert.equal(parsed.help, false);
  assert.equal(parsed.samples, 4);
  assert.equal(parsed.intervalSec, 30);
  assert.deepEqual(parsed.routes, ["GG536", "B11"]);
  assert.equal(parsed.save, true);
  assert.equal(parsed.outDir, "tmp/custom-audit");
});
