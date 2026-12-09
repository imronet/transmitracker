import assert from "node:assert/strict";
import test from "node:test";
import { resolveServiceDay } from "@transmitracker/core";
import type { CommutePlanTodayRow, CommuteRow } from "@transmitracker/db";
import type {
  NotificationAlertPayload,
  PlanLiveTelemetrySummary
} from "../evaluator.js";
import { formatDepartureAlertMessage } from "./adapter.js";
import { formatTodayPlansMessage } from "./commands.js";
import { formatTelegramLiveTelemetryLines } from "./live-telemetry.js";

function makeLiveSummary(
  overrides: Partial<PlanLiveTelemetrySummary> = {}
): PlanLiveTelemetrySummary {
  return {
    status: "live",
    feedTimestamp: "2026-03-11T12:44:15.000Z",
    polledAt: "2026-03-11T12:44:30.000Z",
    totalLiveDelayAdjustmentSec: 360,
    approachingVehicleCount: 2,
    activeVehicleCount: 4,
    activeAlertsCount: 1,
    activeAlertHeaders: [
      "Desvío temporal en Av. Caracas",
      "Cierre estación Calle 72",
      "Tercera alerta que debe omitirse"
    ],
    legs: [
      {
        seq: 1,
        routeId: "R-GG536",
        routeShortName: "GG536",
        directionId: 0,
        originStopId: "S-100",
        status: "live",
        liveDelayAdjustmentSec: 360,
        activeVehicleCount: 4,
        upstreamVehicleCount: 2,
        nearestUpstreamStopId: "S-097",
        nearestUpstreamStopName: "Calle 85",
        nearestUpstreamStopsAway: 3,
        medianDelaySec: 360,
        upstreamMedianDelaySec: 360,
        activeAlertsCount: 1
      }
    ],
    ...overrides
  };
}

function makeAlertPayload(
  liveTelemetry?: PlanLiveTelemetrySummary
): NotificationAlertPayload {
  return {
    planId: "plan-1",
    commuteId: "commute-1",
    commuteName: "Oficina",
    serviceDate: "2026-03-11",
    stage: "t10",
    mode: liveTelemetry ? "live_adjusted" : "calibrated_schedule",
    targetArrivalSec: 9 * 3600,
    recommendedLeaveSec: 8 * 3600,
    recommendedLeaveClock: "08:00",
    totalBudgetedMin: 57,
    transitLegs: [
      {
        legId: "leg-1",
        seq: 1,
        label: "GG536",
        routeId: "R-GG536",
        routeShortName: "GG536"
      }
    ],
    breakdown: {
      totalMeanMin: 45,
      rssSigmaMin: 5,
      reliabilityBufferMin: 7,
      safetyMarginMin: 5,
      legs: [
        {
          seq: 1,
          legType: "transit",
          operates: true,
          routeId: "R-GG536",
          routeShortName: "GG536",
          originStopId: "S-100",
          destStopId: "S-200",
          travelMeanMin: 35,
          waitMeanMin: 10,
          totalLegMeanMin: 45,
          waitRegime: "headway"
        }
      ]
    },
    inactiveReasons: [],
    ...(liveTelemetry ? { liveTelemetry } : {})
  };
}

test("formatDepartureAlertMessage appends crisp Spanish live telemetry and caps alerts at 2", () => {
  const now = new Date("2026-03-11T12:45:00.000Z");
  const text = formatDepartureAlertMessage(makeAlertPayload(makeLiveSummary()), now);

  assert.match(
    text,
    /Telemetría viva \(GTFS-RT\): \+6 min retraso en GG536 \(2 buses en camino\)/
  );
  assert.match(text, /Desvío activo: Desvío temporal en Av\. Caracas/);
  assert.match(text, /Desvío activo: Cierre estación Calle 72/);
  assert.equal(text.includes("Tercera alerta que debe omitirse"), false);
  assert.equal(/\p{Extended_Pictographic}/u.test(text), false);
});

test("formatTelegramLiveTelemetryLines handles on-time, no_vehicles, and stale omission", () => {
  const now = new Date("2026-03-11T12:45:00.000Z");

  const onTime = formatTelegramLiveTelemetryLines(
    makeLiveSummary({
      totalLiveDelayAdjustmentSec: 0,
      approachingVehicleCount: 0,
      activeVehicleCount: 3,
      activeAlertHeaders: [],
      legs: [
        {
          seq: 1,
          routeId: "R-GG536",
          routeShortName: "GG536",
          directionId: 0,
          originStopId: "S-100",
          status: "live",
          liveDelayAdjustmentSec: 0,
          activeVehicleCount: 3,
          upstreamVehicleCount: 0,
          nearestUpstreamStopId: null,
          nearestUpstreamStopName: null,
          nearestUpstreamStopsAway: null,
          medianDelaySec: 0,
          upstreamMedianDelaySec: null,
          activeAlertsCount: 0
        }
      ]
    }),
    now
  );
  assert.deepEqual(onTime, ["Telemetría viva (GTFS-RT): En horario (3 buses activos)"]);

  const noVehicles = formatTelegramLiveTelemetryLines(
    makeLiveSummary({
      status: "no_vehicles",
      totalLiveDelayAdjustmentSec: 0,
      approachingVehicleCount: 0,
      activeVehicleCount: 0,
      activeAlertHeaders: [],
      legs: [
        {
          seq: 1,
          routeId: "R-GG536",
          routeShortName: "GG536",
          directionId: 0,
          originStopId: "S-100",
          status: "no_vehicles",
          liveDelayAdjustmentSec: 0,
          activeVehicleCount: 0,
          upstreamVehicleCount: 0,
          nearestUpstreamStopId: null,
          nearestUpstreamStopName: null,
          nearestUpstreamStopsAway: null,
          medianDelaySec: null,
          upstreamMedianDelaySec: null,
          activeAlertsCount: 0
        }
      ]
    }),
    now
  );
  assert.deepEqual(noVehicles, ["Aviso: sin buses activos detectados en GG536."]);

  const stale = formatTelegramLiveTelemetryLines(
    makeLiveSummary({
      feedTimestamp: "2026-03-11T12:35:00.000Z",
      polledAt: "2026-03-11T12:36:00.000Z"
    }),
    now
  );
  assert.deepEqual(stale, []);
});

test("formatTodayPlansMessage (/hoy) includes fresh live telemetry and omits it when stale", () => {
  const now = new Date("2026-03-11T12:45:00.000Z");
  const serviceDate = "2026-03-11";
  const serviceDay = resolveServiceDay(serviceDate);

  const commute: CommuteRow = {
    id: "commute-1",
    user_id: "11111111-1111-4111-8111-111111111111",
    name: "Oficina",
    schedule_mode: "backward",
    target_arrival_sec: 9 * 3600,
    target_departure_sec: null,
    active_days_mask: 62,
    safety_margin_min: 5,
    z_skew: "1.4",
    alert_lead_min: 30,
    alert_fixed_sec: null,
    enabled: true,
    created_at: new Date("2026-03-01T00:00:00.000Z"),
    updated_at: new Date("2026-03-01T00:00:00.000Z")
  };

  const makePlan = (liveTelemetry?: PlanLiveTelemetrySummary): CommutePlanTodayRow => ({
    id: "plan-1",
    user_id: "11111111-1111-4111-8111-111111111111",
    commute_id: "commute-1",
    service_date: serviceDate,
    mode: "live_adjusted",
    computed_leave_at: new Date("2026-03-11T13:00:00.000Z"),
    breakdown_json: {
      recommendedLeaveClock: "08:00",
      previousDayOffset: 0,
      totalBudgetedMin: 57,
      legs: [],
      inactiveReasons: [],
      ...(liveTelemetry ? { liveTelemetry } : {})
    },
    updated_at: new Date("2026-03-11T12:44:30.000Z")
  });

  const freshMsg = formatTodayPlansMessage({
    serviceDate,
    serviceDay,
    allCommutes: [commute],
    activeTodayCommutes: [commute],
    plansByCommuteId: new Map([["commute-1", makePlan(makeLiveSummary())]]),
    skippedCommuteIds: new Set(),
    now
  });
  assert.match(
    freshMsg.text,
    /Telemetría viva \(GTFS-RT\): \+6 min retraso en GG536 \(2 buses en camino\)/
  );
  assert.match(freshMsg.text, /Desvío activo: Desvío temporal en Av\. Caracas/);

  const staleMsg = formatTodayPlansMessage({
    serviceDate,
    serviceDay,
    allCommutes: [commute],
    activeTodayCommutes: [commute],
    plansByCommuteId: new Map([
      [
        "commute-1",
        makePlan(
          makeLiveSummary({
            feedTimestamp: "2026-03-11T12:30:00.000Z",
            polledAt: "2026-03-11T12:31:00.000Z"
          })
        )
      ]
    ]),
    skippedCommuteIds: new Set(),
    now
  });
  assert.equal(staleMsg.text.includes("Telemetría viva"), false);
  assert.equal(staleMsg.text.includes("Desvío activo"), false);
});
