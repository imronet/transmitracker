import assert from "node:assert/strict";
import test from "node:test";

import {
  buildLegTelemetryKey,
  deriveCommuteLiveTelemetry,
  formatFreshnessAge,
  isTelemetryRowFresh,
  parseActiveAlertHeaders
} from "../dist/lib/gtfsrt.js";

function makeSchedule(overrides = {}) {
  return {
    mode: "calibrated_schedule",
    serviceDate: "2026-03-11",
    dayGroup: "weekday",
    cicloviaActive: false,
    targetArrivalSec: 9 * 3600,
    recommendedLeaveSec: 8 * 3600,
    recommendedLeaveClock: "08:00",
    previousDayOffset: 0,
    totalMeanMin: 45,
    rssSigmaMin: 5,
    reliabilityBufferMin: 7,
    safetyMarginMin: 5,
    totalBudgetedMin: 57,
    zSkew: 1.4,
    inactiveReasons: [],
    legs: [
      {
        legId: "leg-1",
        seq: 1,
        legType: "transit",
        operates: true,
        routeId: "R-GG536",
        routeShortName: "GG536",
        system: "sitp_zonal",
        originStopId: "S-100",
        destStopId: "S-200",
        waitMeanMin: 8,
        waitSigmaMin: 2,
        travelMeanMin: 30,
        travelSigmaMin: 3,
        totalLegMeanMin: 38,
        waitRegime: "headway",
        selectedDepartureSec: null,
        effectiveHeadwayMin: 12,
        baseTravelMin: 28,
        biasMin: 2,
        usedCalibrationBias: true,
        usedCalibrationSigma: true,
        cicloviaApplied: false,
        cicloviaSurchargeMin: 0,
        requiredStartSec: 8 * 3600,
        requiredArrivalSec: 8 * 3600 + 38 * 60
      }
    ],
    ...overrides
  };
}

function makeTelemetryRow(overrides = {}) {
  return {
    route_id: "R-GG536",
    direction_id: 0,
    origin_stop_id: "S-100",
    status: "live",
    feed_timestamp: "2026-03-11T12:44:15.000Z",
    polled_at: "2026-03-11T12:44:30.000Z",
    active_vehicle_count: 3,
    upstream_vehicle_count: 2,
    nearest_upstream_stop_id: "S-097",
    nearest_upstream_stop_name: "Calle 85",
    nearest_upstream_stops_away: 3,
    median_delay_sec: 0,
    upstream_median_delay_sec: 0,
    live_delay_adjustment_sec: 0,
    active_alerts: [],
    ...overrides
  };
}

test("deriveCommuteLiveTelemetry returns emerald active state for fresh on-time telemetry inside window", () => {
  const now = new Date("2026-03-11T12:45:00.000Z"); // 07:45 COT (15 min before 08:00 leave)
  const view = deriveCommuteLiveTelemetry({
    schedule: makeSchedule(),
    isScheduledToday: true,
    now,
    nowSecOfDay: 7 * 3600 + 45 * 60,
    telemetryRows: [makeTelemetryRow()]
  });

  assert.equal(view.state, "active");
  assert.equal(view.status, "live");
  assert.equal(view.tone, "emerald");
  assert.equal(view.ageSec, 45);
  assert.equal(view.delayMin, 0);
  assert.equal(view.activeVehicleCount, 3);
  assert.equal(view.upstreamVehicleCount, 2);
  assert.equal(view.nearestUpstreamStopsAway, 3);
  assert.deepEqual(view.alerts, []);
  assert.equal(view.extraAlertsCount, 0);
  assert.ok(view.legTelemetryByKey[buildLegTelemetryKey("R-GG536", "S-100")]);
  assert.equal(formatFreshnessAge(45, "es"), "hace 45s");
  assert.equal(formatFreshnessAge(45, "en"), "45s ago");
  assert.equal(formatFreshnessAge(125, "es"), "hace 2m");
  assert.equal(formatFreshnessAge(125, "en"), "2m ago");
});

test("deriveCommuteLiveTelemetry uses amber for moderate delay and crimson for heavy delay or detours", () => {
  const now = new Date("2026-03-11T12:45:00.000Z");

  const moderate = deriveCommuteLiveTelemetry({
    schedule: makeSchedule(),
    isScheduledToday: true,
    now,
    nowSecOfDay: 7 * 3600 + 45 * 60,
    telemetryRows: [makeTelemetryRow({ live_delay_adjustment_sec: 360 })]
  });
  assert.equal(moderate.state, "active");
  assert.equal(moderate.tone, "amber");
  assert.equal(moderate.delayMin, 6);

  const withAlerts = deriveCommuteLiveTelemetry({
    schedule: makeSchedule(),
    isScheduledToday: true,
    now,
    nowSecOfDay: 7 * 3600 + 45 * 60,
    telemetryRows: [
      makeTelemetryRow({
        active_alerts: [
          { id: "1", header: "Desvío por obras Av. Caracas", description: null, effect: "DETOUR", matchedBy: "route" },
          { id: "2", header: "Desvío por obras Av. Caracas", description: null, effect: "DETOUR", matchedBy: "stop" },
          { id: "3", header: "Cierre temporal estación Calle 72", description: null, effect: "NO_SERVICE", matchedBy: "stop" },
          { id: "4", header: "Retraso por congestión NQS", description: null, effect: "SIGNIFICANT_DELAYS", matchedBy: "route" }
        ]
      })
    ]
  });
  assert.equal(withAlerts.state, "active");
  assert.equal(withAlerts.tone, "crimson");
  assert.deepEqual(withAlerts.alerts, [
    "Desvío por obras Av. Caracas",
    "Cierre temporal estación Calle 72"
  ]);
  assert.equal(withAlerts.extraAlertsCount, 1);
});

test("deriveCommuteLiveTelemetry surfaces crimson warning when status is no_vehicles", () => {
  const now = new Date("2026-03-11T12:45:00.000Z");
  const view = deriveCommuteLiveTelemetry({
    schedule: makeSchedule(),
    isScheduledToday: true,
    now,
    nowSecOfDay: 7 * 3600 + 45 * 60,
    telemetryRows: [
      makeTelemetryRow({
        status: "no_vehicles",
        active_vehicle_count: 0,
        upstream_vehicle_count: 0,
        nearest_upstream_stops_away: null
      })
    ]
  });

  assert.equal(view.state, "active");
  assert.equal(view.status, "no_vehicles");
  assert.equal(view.tone, "crimson");
  assert.deepEqual(view.noVehiclesRoutes, ["GG536"]);
});

test("deriveCommuteLiveTelemetry suppresses stale rows and handles outside-window cleanly", () => {
  const now = new Date("2026-03-11T12:45:00.000Z");

  // Stale row (> 5 minutes old)
  const staleCheck = isTelemetryRowFresh(
    makeTelemetryRow({
      feed_timestamp: "2026-03-11T12:38:00.000Z",
      polled_at: "2026-03-11T12:39:00.000Z"
    }),
    now
  );
  assert.equal(staleCheck.fresh, false);

  const staleView = deriveCommuteLiveTelemetry({
    schedule: makeSchedule(),
    isScheduledToday: true,
    now,
    nowSecOfDay: 7 * 3600 + 45 * 60,
    telemetryRows: [
      makeTelemetryRow({
        feed_timestamp: "2026-03-11T12:38:00.000Z",
        polled_at: "2026-03-11T12:39:00.000Z"
      })
    ]
  });
  assert.equal(staleView.state, "hidden");

  // Before pre-departure window (06:00 COT vs 08:00 leave) -> waiting_window
  const beforeWindow = deriveCommuteLiveTelemetry({
    schedule: makeSchedule(),
    isScheduledToday: true,
    now,
    nowSecOfDay: 6 * 3600,
    telemetryRows: [makeTelemetryRow()]
  });
  assert.equal(beforeWindow.state, "waiting_window");

  // After pre-departure window (08:30 COT vs 08:00 leave) -> hidden
  const afterWindow = deriveCommuteLiveTelemetry({
    schedule: makeSchedule(),
    isScheduledToday: true,
    now,
    nowSecOfDay: 8 * 3600 + 30 * 60,
    telemetryRows: [makeTelemetryRow()]
  });
  assert.equal(afterWindow.state, "hidden");
});

test("parseActiveAlertHeaders safely parses JSON-encoded arrays and deduplicates", () => {
  const encoded = JSON.stringify([
    { header: "  Desvío   temporal  " },
    { header: "Desvío temporal" },
    { header: "" },
    { header: "Novedad en portal" }
  ]);
  assert.deepEqual(parseActiveAlertHeaders(encoded), [
    "Desvío temporal",
    "Novedad en portal"
  ]);
  assert.deepEqual(parseActiveAlertHeaders(null), []);
});
