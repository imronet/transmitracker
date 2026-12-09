import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildRouteSearchOrFilter,
  clockToSeconds,
  CommutePayloadSchema,
  daysToMask,
  formatActiveDaysSummary,
  maskToDays,
  rankCatalogRoutes,
  resolveCommuteAnchorSec,
  sanitizeCatalogQuery,
  secondsToClock,
  validateTransitLegStopOrder
} from "../dist/lib/commutes.js";

describe("@transmitracker/web US-010 commute builder helpers and validation", () => {
  it("converts weekday arrays and worker bitmasks accurately (Sun=1 .. Sat=64, Mon-Fri=62)", () => {
    assert.equal(daysToMask([0]), 1);
    assert.equal(daysToMask([6]), 64);
    assert.equal(daysToMask([1, 2, 3, 4, 5]), 62);
    assert.equal(daysToMask([1, 2, 3, 4, 5, 6]), 126);
    assert.equal(daysToMask([0, 1, 2, 3, 4, 5, 6]), 127);

    assert.deepEqual(maskToDays(1), [0]);
    assert.deepEqual(maskToDays(64), [6]);
    assert.deepEqual(maskToDays(62), [1, 2, 3, 4, 5]);
    assert.deepEqual(maskToDays(126), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(maskToDays(127), [0, 1, 2, 3, 4, 5, 6]);

    assert.equal(formatActiveDaysSummary(62), "Mon-Fri");
    assert.equal(formatActiveDaysSummary(126), "Mon-Sat");
    assert.equal(formatActiveDaysSummary(127), "Daily");
    assert.equal(formatActiveDaysSummary(daysToMask([0, 2, 4])), "Sun, Tue, Thu");

    assert.throws(() => daysToMask([-1]), RangeError);
    assert.throws(() => daysToMask([7]), RangeError);
    assert.throws(() => maskToDays(-1), RangeError);
    assert.throws(() => maskToDays(128), RangeError);
  });

  it("converts local HH:MM clock strings to/from seconds and enforces 0..86399 bounds", () => {
    assert.equal(clockToSeconds("00:00"), 0);
    assert.equal(clockToSeconds("09:00"), 32400);
    assert.equal(clockToSeconds("23:59"), 86340);
    assert.equal(clockToSeconds("23:59:59"), 86399);

    assert.equal(secondsToClock(0), "00:00");
    assert.equal(secondsToClock(32400), "09:00");
    assert.equal(secondsToClock(86340), "23:59");
    assert.equal(secondsToClock(86399), "23:59");

    assert.throws(() => clockToSeconds("24:00"), RangeError);
    assert.throws(() => clockToSeconds("09:60"), RangeError);
    assert.throws(() => clockToSeconds("9:00"), RangeError);
    assert.throws(() => secondsToClock(-1), RangeError);
    assert.throws(() => secondsToClock(86400), RangeError);
    assert.throws(() => secondsToClock(32400.5), RangeError);
  });

  it("validates multi-leg commutes and rejects invalid leg/field payloads with Zod", () => {
    const valid = CommutePayloadSchema.safeParse({
      name: "  Morning Office  ",
      targetArrivalSec: 32400,
      activeDaysMask: 62,
      safetyMarginMin: 6,
      zSkew: 1.5,
      enabled: true,
      legs: [
        {
          legType: "walk",
          defaultMinutes: 6,
          // Non-transit fields must be normalized to null
          routeId: "SHOULD-CLEAR",
          originStopId: "S1",
          destStopId: "S2",
          cvHPrior: 0.3
        },
        {
          id: "11111111-1111-4111-8111-111111111111",
          legType: "transit",
          defaultMinutes: 27.5,
          routeId: "R-B11",
          originStopId: "S-ORIGIN",
          destStopId: "S-DEST",
          cvHPrior: 0.35,
          initialBiasMin: 2.5,
          cicloviaSurchargeMin: 4
        },
        {
          legType: "transfer",
          defaultMinutes: 4
        }
      ]
    });

    assert.equal(valid.success, true);
    if (valid.success) {
      assert.equal(valid.data.name, "Morning Office");
      assert.equal(valid.data.legs[0]?.routeId, null);
      assert.equal(valid.data.legs[0]?.originStopId, null);
      assert.equal(valid.data.legs[0]?.destStopId, null);
      assert.equal(valid.data.legs[0]?.cvHPrior, null);
      assert.equal(valid.data.legs[1]?.id, "11111111-1111-4111-8111-111111111111");
      assert.equal(valid.data.legs[1]?.cvHPrior, 0.35);
      assert.equal(valid.data.legs[1]?.initialBiasMin, 2.5);
      assert.equal(valid.data.legs[1]?.cicloviaSurchargeMin, 4);
    }

    // Reject empty legs
    const emptyLegs = CommutePayloadSchema.safeParse({
      name: "Empty",
      targetArrivalSec: 32400,
      activeDaysMask: 62,
      legs: []
    });
    assert.equal(emptyLegs.success, false);

    // Reject transit leg missing routeId/stops
    const missingTransitRefs = CommutePayloadSchema.safeParse({
      name: "Missing Route",
      targetArrivalSec: 32400,
      activeDaysMask: 62,
      legs: [{ legType: "transit", defaultMinutes: 20 }]
    });
    assert.equal(missingTransitRefs.success, false);

    // Reject transit leg where originStopId === destStopId
    const sameStops = CommutePayloadSchema.safeParse({
      name: "Same Stop",
      targetArrivalSec: 32400,
      activeDaysMask: 62,
      legs: [
        {
          legType: "transit",
          defaultMinutes: 15,
          routeId: "R-B11",
          originStopId: "S1",
          destStopId: "S1"
        }
      ]
    });
    assert.equal(sameStops.success, false);

    // Reject out-of-range zSkew and safetyMarginMin
    const badZSkew = CommutePayloadSchema.safeParse({
      name: "Bad zSkew",
      targetArrivalSec: 32400,
      activeDaysMask: 62,
      zSkew: 3.5,
      legs: [{ legType: "walk", defaultMinutes: 5 }]
    });
    assert.equal(badZSkew.success, false);

    const badMargin = CommutePayloadSchema.safeParse({
      name: "Bad Margin",
      targetArrivalSec: 32400,
      activeDaysMask: 62,
      safetyMarginMin: 61,
      legs: [{ legType: "walk", defaultMinutes: 5 }]
    });
    assert.equal(badMargin.success, false);

    const zeroDays = CommutePayloadSchema.safeParse({
      name: "Zero Days",
      targetArrivalSec: 32400,
      activeDaysMask: 0,
      legs: [{ legType: "walk", defaultMinutes: 5 }]
    });
    assert.equal(zeroDays.success, false);

    const badAdvanced = CommutePayloadSchema.safeParse({
      name: "Bad Advanced",
      targetArrivalSec: 32400,
      activeDaysMask: 62,
      legs: [
        {
          legType: "transit",
          defaultMinutes: 20,
          routeId: "R-1",
          originStopId: "S1",
          destStopId: "S2",
          cvHPrior: 2.0
        }
      ]
    });
    assert.equal(badAdvanced.success, false);
  });

  it("sanitizes PostgREST queries, matches normalized rider_codes (H635 -> HK635), and preserves multiple C25 routes", () => {
    // Injection attempt with PostgREST control syntax
    const sanitized = sanitizeCatalogQuery("H635,id.eq.1),rider_codes.cs.{*};%'\"\\");
    assert.equal(sanitized.includes(","), false);
    assert.equal(sanitized.includes("("), false);
    assert.equal(sanitized.includes(")"), false);
    assert.equal(sanitized.includes("{"), false);
    assert.equal(sanitized.includes("}"), false);
    assert.equal(sanitized.includes("*"), false);
    assert.equal(sanitized.includes(";"), false);

    const filterH635 = buildRouteSearchOrFilter("h635");
    assert.ok(filterH635);
    assert.ok(filterH635.includes("rider_codes.cs.{H635}"));
    assert.ok(filterH635.includes("short_name.ilike.*h635*"));
    assert.ok(filterH635.includes("short_name.ilike.*H*635*"));

    assert.equal(buildRouteSearchOrFilter("   ,()  "), null);

    const sampleCatalog = [
      {
        routeId: "R-HK635",
        shortName: "HK635",
        longName: "Usme - Fontibon",
        riderCodes: ["HK635", "H635", "K635"],
        system: "zonal_urbano",
        directionLabel: null
      },
      {
        routeId: "R-LONG-H635",
        shortName: "A900",
        longName: "Feeder near H635 corridor",
        riderCodes: ["A900"],
        system: "zonal_urbano",
        directionLabel: null
      },
      {
        routeId: "R-B110",
        shortName: "B110",
        longName: "Suba - Centro",
        riderCodes: ["B110"],
        system: "zonal_urbano",
        directionLabel: null
      },
      {
        routeId: "R-B11",
        shortName: "B11",
        longName: "Portal Norte - Portal Sur",
        riderCodes: ["B11"],
        system: "troncal",
        directionLabel: null
      },
      {
        routeId: "R-C25-TRONCAL",
        shortName: "C25",
        longName: "Portal Suba - Portal 20 de Julio",
        riderCodes: ["C25"],
        system: "troncal",
        directionLabel: null
      },
      {
        routeId: "R-C25-ZONAL",
        shortName: "C25",
        longName: "Suba Compartir - Calle 80",
        riderCodes: ["C25"],
        system: "zonal_urbano",
        directionLabel: null
      }
    ];

    // Searching H635 ranks HK635 (exact rider_codes match) first
    const rankedH635 = rankCatalogRoutes(sampleCatalog, "H635");
    assert.equal(rankedH635[0]?.routeId, "R-HK635");

    // Searching B11 ranks exact short_name B11 ahead of prefix B110
    const rankedB11 = rankCatalogRoutes(sampleCatalog, "b11");
    assert.equal(rankedB11[0]?.routeId, "R-B11");
    assert.equal(rankedB11[1]?.routeId, "R-B110");

    // Searching C25 preserves both distinct route_id rows (troncal first)
    const rankedC25 = rankCatalogRoutes(
      sampleCatalog.filter((r) => r.shortName === "C25"),
      "C25"
    );
    assert.deepEqual(
      rankedC25.map((r) => r.routeId),
      ["R-C25-TRONCAL", "R-C25-ZONAL"]
    );
  });

  it("validates transit leg origin -> destination stop order against synced route patterns", () => {
    const patterns = [
      { directionId: 0, stopIds: ["S1", "S2", "S3", "S4"] },
      { directionId: 1, stopIds: ["S4", "S3", "S2", "S1"] }
    ];

    const forward = validateTransitLegStopOrder("S1", "S3", patterns);
    assert.equal(forward.valid, true);
    if (forward.valid) {
      assert.equal(forward.matchedDirectionId, 0);
      assert.equal(forward.originIndex, 0);
      assert.equal(forward.destIndex, 2);
    }

    const reverseDir = validateTransitLegStopOrder("S4", "S2", patterns);
    assert.equal(reverseDir.valid, true);
    if (reverseDir.valid) {
      assert.equal(reverseDir.matchedDirectionId, 1);
    }

    // One-way pattern rejects reversed stop order
    const oneWayOnly = [{ directionId: 0, stopIds: ["S1", "S2", "S3"] }];
    const reversed = validateTransitLegStopOrder("S3", "S1", oneWayOnly);
    assert.equal(reversed.valid, false);
    if (!reversed.valid) {
      assert.match(reversed.reason, /precedes origin/i);
    }

    // Rejects missing stops or empty patterns
    assert.equal(validateTransitLegStopOrder("S1", "S99", oneWayOnly).valid, false);
    assert.equal(validateTransitLegStopOrder("S1", "S1", oneWayOnly).valid, false);
    assert.equal(validateTransitLegStopOrder("S1", "S2", []).valid, false);
  });

  it("US-026: validates forward and backward scheduleMode payloads and resolves anchor clock cleanly", () => {
    // Native forward commute without synthetic targetArrivalSec passes cleanly
    const validForward = CommutePayloadSchema.safeParse({
      name: "Night Shift Home",
      scheduleMode: "forward",
      targetDepartureSec: 3600,
      activeDaysMask: 127,
      safetyMarginMin: 5,
      zSkew: 1.4,
      enabled: true,
      legs: [{ legType: "walk", defaultMinutes: 10 }]
    });
    assert.equal(validForward.success, true);
    if (validForward.success) {
      assert.equal(validForward.data.scheduleMode, "forward");
      assert.equal(validForward.data.targetDepartureSec, 3600);
      assert.equal(validForward.data.targetArrivalSec, null);
    }

    // Forward mode without targetDepartureSec is rejected
    const missingForwardDep = CommutePayloadSchema.safeParse({
      name: "Missing Dep",
      scheduleMode: "forward",
      targetArrivalSec: 32400,
      activeDaysMask: 62,
      legs: [{ legType: "walk", defaultMinutes: 5 }]
    });
    assert.equal(missingForwardDep.success, false);

    // Backward mode without targetArrivalSec is rejected
    const missingBackwardArr = CommutePayloadSchema.safeParse({
      name: "Missing Arr",
      scheduleMode: "backward",
      targetDepartureSec: 28800,
      activeDaysMask: 62,
      legs: [{ legType: "walk", defaultMinutes: 5 }]
    });
    assert.equal(missingBackwardArr.success, false);

    // Backward mode clears any stale targetDepartureSec to null
    const backwardClearsDep = CommutePayloadSchema.safeParse({
      name: "Morning Office",
      scheduleMode: "backward",
      targetArrivalSec: 32400,
      targetDepartureSec: 28800,
      activeDaysMask: 62,
      legs: [{ legType: "walk", defaultMinutes: 5 }]
    });
    assert.equal(backwardClearsDep.success, true);
    if (backwardClearsDep.success) {
      assert.equal(backwardClearsDep.data.targetDepartureSec, null);
    }

    // Anchor clock resolution
    assert.equal(
      resolveCommuteAnchorSec({
        schedule_mode: "forward",
        target_arrival_sec: 32400,
        target_departure_sec: 3600
      }),
      3600
    );
    assert.equal(
      resolveCommuteAnchorSec({
        schedule_mode: "backward",
        target_arrival_sec: 32400,
        target_departure_sec: null
      }),
      32400
    );
  });
});
