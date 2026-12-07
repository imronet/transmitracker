import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ForwardEtaInputSchema,
  ForwardEtaResultSchema,
  SYSTEM_PRIORS,
  ScheduleResultSchema,
  SchedulerInputSchema,
  buildProfileKey,
  computeBackwardSchedule,
  computeForwardEta,
  computeOsunaNewellWait,
  formatClockWithDayOffset,
  type ForwardEtaInput,
  type LegProfileSnapshot,
  type ProfileLookupKey,
  type SchedulerInput,
  type TransitSystem
} from "./index.js";

function assertClose(actual: number, expected: number, tolerance: number, label: string): void {
  const diff = Math.abs(actual - expected);
  assert.ok(
    diff <= tolerance,
    `${label}: expected ${String(expected)} +/- ${String(tolerance)}, got ${String(actual)} (diff=${String(diff)})`
  );
}

describe("Multi-leg deterministic backward scheduler (Osuna-Newell + RSS)", () => {
  it("matches the G536 -> B11 benchmark specification without and with safety margin", () => {
    const baseInput: SchedulerInput = {
      targetArrivalSec: 9 * 3600, // 09:00:00 (32400s)
      serviceDate: "2026-09-15", // Regular Tuesday (weekday)
      safetyMarginMin: 0,
      zSkew: 1.4,
      legs: [
        {
          id: "leg-walk-1",
          seq: 1,
          legType: "walk",
          label: "Walk to G536 stop",
          defaultMinutes: 6
        },
        {
          id: "leg-g536",
          seq: 2,
          legType: "transit",
          label: "Zonal G536",
          routeId: "route-g536",
          routeShortName: "G536",
          system: "zonal_urbano",
          originStopId: "stop-g536-origin",
          destStopId: "stop-g536-dest",
          defaultMinutes: 24,
          cvHPrior: 0.55,
          initialBiasMin: 5,
          travelSigmaOverrideMin: 4.5
        },
        {
          id: "leg-transfer",
          seq: 3,
          legType: "transfer",
          label: "Transfer to B11 station",
          defaultMinutes: 5
        },
        {
          id: "leg-b11",
          seq: 4,
          legType: "transit",
          label: "Troncal B11",
          routeId: "route-b11",
          routeShortName: "B11",
          system: "troncal",
          originStopId: "stop-b11-origin",
          destStopId: "stop-b11-dest",
          defaultMinutes: 18,
          cvHPrior: 0.3,
          initialBiasMin: 2,
          travelSigmaOverrideMin: 2.2
        },
        {
          id: "leg-walk-2",
          seq: 5,
          legType: "walk",
          label: "Walk to destination",
          defaultMinutes: 7
        }
      ]
    };

    const profileLookup = (key: ProfileLookupKey): LegProfileSnapshot | null => {
      if (key.routeId === "route-g536") {
        return {
          operates: true,
          schedHeadwayMin: 12,
          schedRuntimeMin: 24,
          firstDepSec: 4 * 3600 + 30 * 60,
          lastDepSec: 23 * 3600
        };
      }
      if (key.routeId === "route-b11") {
        return {
          operates: true,
          schedHeadwayMin: 5,
          schedRuntimeMin: 18,
          firstDepSec: 4 * 3600 + 30 * 60,
          lastDepSec: 23 * 3600
        };
      }
      return null;
    };

    const noMargin = computeBackwardSchedule(baseInput, profileLookup);
    assert.doesNotThrow(() => ScheduleResultSchema.parse(noMargin));
    assert.equal(noMargin.mode, "theoretical_schedule");
    assert.equal(noMargin.serviceDay.dayGroup, "weekday");
    assert.equal(noMargin.inactiveReasons.length, 0);
    assert.equal(noMargin.previousDayOffset, 0);

    // Legs must be returned in forward order 1..5
    assert.deepEqual(
      noMargin.legs.map((l) => l.seq),
      [1, 2, 3, 4, 5]
    );

    const g536 = noMargin.legs[1];
    const b11 = noMargin.legs[3];
    assert.ok(g536 && b11);

    assert.equal(g536.waitRegime, "frequency");
    assertClose(g536.travelMeanMin, 29, 1e-6, "G536 travelMeanMin");
    assertClose(g536.waitMeanMin, 7.815, 0.005, "G536 E[W_1]");
    assertClose(g536.waitSigmaMin, 6.267, 0.005, "G536 sigma_W_1");

    assert.equal(b11.waitRegime, "frequency");
    assertClose(b11.travelMeanMin, 20, 1e-6, "B11 travelMeanMin");
    assertClose(b11.waitMeanMin, 2.725, 0.005, "B11 E[W_2]");
    assertClose(b11.waitSigmaMin, 1.815, 0.005, "B11 sigma_W_2");

    assertClose(noMargin.totalMeanMin, 77.54, 0.01, "totalMeanMin");
    assertClose(noMargin.totalBudgetedMin, 89.06, 0.02, "totalBudgetedMin (margin=0)");
    assert.notEqual(noMargin.recommendedLeaveSec, null);
    assert.ok(
      noMargin.recommendedLeaveClock === "07:30" || noMargin.recommendedLeaveClock === "07:31",
      `Expected leave clock ~07:30-07:31, got ${String(noMargin.recommendedLeaveClock)}`
    );

    // Verify RSS buffer is strictly smaller than naive linear P90 stacking
    const naiveLinearBuffer =
      1.4 * (g536.waitSigmaMin + g536.travelSigmaMin + b11.waitSigmaMin + b11.travelSigmaMin);
    assert.ok(
      noMargin.reliabilityBufferMin < naiveLinearBuffer,
      "RSS reliability buffer must be strictly smaller than naive linear stacking"
    );

    // Now verify with safetyMarginMin = 5
    const withMargin = computeBackwardSchedule(
      { ...baseInput, safetyMarginMin: 5 },
      profileLookup
    );
    assertClose(withMargin.totalMeanMin, 77.54, 0.01, "totalMeanMin (margin=5)");
    assertClose(withMargin.totalBudgetedMin, 94.06, 0.02, "totalBudgetedMin (margin=5)");
    assert.ok(
      withMargin.recommendedLeaveClock === "07:25" ||
        withMargin.recommendedLeaveClock === "07:26",
      `Expected leave clock ~07:25-07:26, got ${String(withMargin.recommendedLeaveClock)}`
    );
  });

  it("returns inactive_service on 2026-07-13 (Law 2578 holiday) when B11 does not operate", () => {
    const input: SchedulerInput = {
      targetArrivalSec: 9 * 3600,
      serviceDate: "2026-07-13", // Statutory Law 2578 holiday -> sunday_holiday
      safetyMarginMin: 5,
      legs: [
        { seq: 1, legType: "walk", defaultMinutes: 5 },
        {
          id: "leg-b11",
          seq: 2,
          legType: "transit",
          routeId: "route-b11",
          routeShortName: "B11",
          system: "troncal",
          originStopId: "stop-a",
          destStopId: "stop-b",
          defaultMinutes: 20
        },
        { seq: 3, legType: "walk", defaultMinutes: 5 }
      ]
    };

    const result = computeBackwardSchedule(input, (key) => {
      if (key.dayGroup === "sunday_holiday" && key.routeId === "route-b11") {
        return {
          operates: false,
          schedHeadwayMin: null,
          schedRuntimeMin: null,
          firstDepSec: null,
          lastDepSec: null
        };
      }
      return {
        operates: true,
        schedHeadwayMin: 5,
        schedRuntimeMin: 20,
        firstDepSec: 5 * 3600,
        lastDepSec: 22 * 3600
      };
    });

    assert.equal(result.serviceDay.isHoliday, true);
    assert.equal(result.serviceDay.dayGroup, "sunday_holiday");
    assert.equal(result.mode, "inactive_service");
    assert.equal(result.recommendedLeaveSec, null);
    assert.equal(result.recommendedLeaveClock, null);
    assert.equal(result.inactiveReasons.length, 1);

    const reason = result.inactiveReasons[0];
    assert.ok(reason);
    assert.equal(reason.code, "route_not_operating");
    assert.equal(reason.routeShortName, "B11");
    assert.ok(
      reason.message.includes("B11"),
      `Expected inactive reason message to mention B11, got: ${reason.message}`
    );
  });

  it("handles discrete-dispatch regime (H=20 min) with explicit departures and synthesized grid", () => {
    const baseInput: SchedulerInput = {
      targetArrivalSec: 8 * 3600 + 30 * 60, // 08:30:00 (30600s)
      serviceDate: "2026-09-15",
      safetyMarginMin: 0,
      zSkew: 1.4,
      discreteHeadwayThresholdMin: 15,
      discreteEarlinessMin: 4,
      legs: [
        { seq: 1, legType: "walk", defaultMinutes: 5 },
        {
          id: "leg-c101",
          seq: 2,
          legType: "transit",
          routeId: "route-c101",
          routeShortName: "C101",
          system: "zonal_complementario",
          originStopId: "stop-1",
          destStopId: "stop-2",
          defaultMinutes: 20,
          travelSigmaOverrideMin: 2.0
        },
        { seq: 3, legType: "walk", defaultMinutes: 5 }
      ]
    };

    // Required arrival at stop-2 = 08:30 - 5m = 08:25 (30300s).
    // Travel mean = 20m -> requiredDepartureSec = 08:05 (29100s).
    // Explicit departures: 07:40 (27600), 08:00 (28800), 08:20 (30000).
    // Latest feasible departure d* <= 29100 is 08:00 (28800s).
    // Schedule slack = (29100 - 28800) / 60 = 5 min.
    // Earliness buffer = 4 min -> waitMeanMin = 9 min, waitVariance = 0.
    // Backward cursor after leg 2 = 28800 - 240 = 28560 (07:56), after walk 1 = 28260 (07:51).
    // RSS sigma = 2.0 -> reliabilityBuffer = 1.4 * 2.0 = 2.8 min (168s).
    // Leave sec = 28260 - 168 = 28092 (07:48:12 -> "07:48").
    const explicitResult = computeBackwardSchedule(baseInput, () => ({
      operates: true,
      schedHeadwayMin: 20,
      schedRuntimeMin: 20,
      firstDepSec: 6 * 3600,
      lastDepSec: 21 * 3600,
      scheduledDeparturesSec: [
        7 * 3600 + 20 * 60,
        7 * 3600 + 40 * 60,
        8 * 3600,
        8 * 3600 + 20 * 60
      ]
    }));

    assert.equal(explicitResult.mode, "theoretical_schedule");
    const explicitLeg = explicitResult.legs[1];
    assert.ok(explicitLeg);
    assert.equal(explicitLeg.waitRegime, "discrete_dispatch");
    assert.equal(explicitLeg.selectedDepartureSec, 8 * 3600);
    assertClose(explicitLeg.earlinessBufferMin, 4, 1e-6, "earlinessBufferMin");
    assertClose(explicitLeg.scheduleSlackMin, 5, 1e-6, "scheduleSlackMin");
    assertClose(explicitLeg.waitMeanMin, 9, 1e-6, "waitMeanMin");
    assert.equal(explicitLeg.waitVarianceMin2, 0);
    assertClose(explicitResult.totalMeanMin, 39, 1e-6, "totalMeanMin (5+20+9+5)");
    assertClose(explicitResult.rssSigmaMin, 2.0, 1e-6, "rssSigmaMin");
    assertClose(explicitResult.reliabilityBufferMin, 2.8, 1e-6, "reliabilityBufferMin");
    assertClose(explicitResult.totalBudgetedMin, 41.8, 1e-6, "totalBudgetedMin");
    assert.equal(explicitResult.recommendedLeaveSec, 28092);
    assert.equal(explicitResult.recommendedLeaveClock, "07:48");

    // Without explicit departures: synthesize grid starting at 06:00 (21600s) stepping by 20 min (1200s)
    // Grid hits 08:00 (28800s) and 08:20 (30000s) -> identical d* = 28800s.
    const synthesizedResult = computeBackwardSchedule(baseInput, () => ({
      operates: true,
      schedHeadwayMin: 20,
      schedRuntimeMin: 20,
      firstDepSec: 6 * 3600,
      lastDepSec: 21 * 3600
    }));

    const synthLeg = synthesizedResult.legs[1];
    assert.ok(synthLeg);
    assert.equal(synthLeg.waitRegime, "discrete_dispatch");
    assert.equal(synthLeg.selectedDepartureSec, 8 * 3600);
    assertClose(synthLeg.scheduleSlackMin, 5, 1e-6, "synthesized scheduleSlackMin");
    assert.equal(synthesizedResult.recommendedLeaveSec, explicitResult.recommendedLeaveSec);

    // Explicit departures where none is feasible <= requiredDepartureSec (29100s) -> inactive_service
    const infeasibleResult = computeBackwardSchedule(baseInput, () => ({
      operates: true,
      schedHeadwayMin: 20,
      schedRuntimeMin: 20,
      firstDepSec: 6 * 3600,
      lastDepSec: 21 * 3600,
      scheduledDeparturesSec: [8 * 3600 + 20 * 60, 8 * 3600 + 40 * 60]
    }));

    assert.equal(infeasibleResult.mode, "inactive_service");
    assert.equal(infeasibleResult.inactiveReasons[0]?.code, "no_feasible_departure");
  });

  it("queries an earlier hour_bucket for leg 1 than leg 2 when crossing an hour boundary", () => {
    const queriedKeys: ProfileLookupKey[] = [];

    const input: SchedulerInput = {
      targetArrivalSec: 9 * 3600, // 09:00:00
      serviceDate: "2026-09-15",
      legs: [
        {
          seq: 1,
          legType: "transit",
          routeId: "route-leg-1",
          routeShortName: "L1",
          system: "zonal_urbano",
          originStopId: "stop-1",
          destStopId: "stop-2",
          defaultMinutes: 25
        },
        { seq: 2, legType: "transfer", defaultMinutes: 5 },
        {
          seq: 3,
          legType: "transit",
          routeId: "route-leg-2",
          routeShortName: "L2",
          system: "troncal",
          originStopId: "stop-2",
          destStopId: "stop-3",
          defaultMinutes: 25
        },
        { seq: 4, legType: "walk", defaultMinutes: 5 }
      ]
    };

    const result = computeBackwardSchedule(input, (key) => {
      queriedKeys.push(key);
      if (key.routeId === "route-leg-2") {
        // Leg 2 arrives at 08:55 -> bucket 8, boards at 08:30 -> stays in bucket 8
        return {
          operates: true,
          schedHeadwayMin: 6,
          schedRuntimeMin: 25,
          firstDepSec: 5 * 3600,
          lastDepSec: 22 * 3600
        };
      }
      // Leg 1 arrives at ~08:21 (bucket 8), travel 25 min -> boards at ~07:56 (bucket 7!)
      // Give bucket 7 a distinct headway (10 min) vs bucket 8 (14 min) to confirm refinement was used.
      return {
        operates: true,
        schedHeadwayMin: key.hourBucket === 7 ? 10 : 14,
        schedRuntimeMin: 25,
        firstDepSec: 5 * 3600,
        lastDepSec: 22 * 3600
      };
    });

    assert.equal(result.mode, "theoretical_schedule");
    const leg1 = result.legs[0];
    const leg2 = result.legs[2];
    assert.ok(leg1 && leg2);

    assert.equal(leg2.hourBucket, 8);
    assert.equal(leg1.hourBucket, 7);
    assert.equal(leg1.schedHeadwayMin, 10);

    // Verify leg 1 performed initial lookup at bucket 8 and refinement lookup at bucket 7
    const leg1Buckets = queriedKeys
      .filter((k) => k.routeId === "route-leg-1")
      .map((k) => k.hourBucket);
    assert.deepEqual(leg1Buckets, [8, 7]);
  });

  it("applies Ciclovia surcharge only to zonal legs during Sunday/holiday 07:00-14:00 window", () => {
    const buildInput = (serviceDate: string, targetArrivalSec: number): SchedulerInput => ({
      targetArrivalSec,
      serviceDate,
      legs: [
        {
          seq: 1,
          legType: "transit",
          routeId: "route-zonal",
          routeShortName: "Z1",
          system: "zonal_urbano",
          originStopId: "s1",
          destStopId: "s2",
          defaultMinutes: 20,
          cicloviaSurchargeMin: 8
        },
        {
          seq: 2,
          legType: "transit",
          routeId: "route-troncal",
          routeShortName: "T1",
          system: "troncal",
          originStopId: "s2",
          destStopId: "s3",
          defaultMinutes: 15,
          cicloviaSurchargeMin: 8
        }
      ]
    });

    const lookup = (): LegProfileSnapshot => ({
      operates: true,
      schedHeadwayMin: 10,
      schedRuntimeMin: 20,
      firstDepSec: 5 * 3600,
      lastDepSec: 22 * 3600
    });

    // Sunday 2026-07-12 at 08:30 -> boarding around 07:45 (inside Ciclovia 07:00-14:00)
    const sundayMorning = computeBackwardSchedule(
      buildInput("2026-07-12", 8 * 3600 + 30 * 60),
      lookup
    );
    assert.equal(sundayMorning.legs[0]?.cicloviaApplied, true);
    assert.equal(sundayMorning.legs[0]?.cicloviaSurchargeMin, 8);
    assertClose(sundayMorning.legs[0]?.travelMeanMin ?? 0, 28, 1e-6, "Sunday 08:00 zonal travel");
    // Troncal does NOT receive Ciclovia surcharge
    assert.equal(sundayMorning.legs[1]?.cicloviaApplied, false);
    assert.equal(sundayMorning.legs[1]?.cicloviaSurchargeMin, 0);

    // Sunday 2026-07-12 at 15:30 -> boarding around 14:45 (after 14:00 Ciclovia end)
    const sundayAfternoon = computeBackwardSchedule(
      buildInput("2026-07-12", 15 * 3600 + 30 * 60),
      lookup
    );
    assert.equal(sundayAfternoon.legs[0]?.cicloviaApplied, false);
    assert.equal(sundayAfternoon.legs[0]?.cicloviaSurchargeMin, 0);
    assertClose(sundayAfternoon.legs[0]?.travelMeanMin ?? 0, 20, 1e-6, "Sunday 15:00 zonal travel");

    // Weekday 2026-07-14 (Tuesday) at 08:30 -> Ciclovia inactive
    const weekdayMorning = computeBackwardSchedule(
      buildInput("2026-07-14", 8 * 3600 + 30 * 60),
      lookup
    );
    assert.equal(weekdayMorning.legs[0]?.cicloviaApplied, false);
    assert.equal(weekdayMorning.legs[0]?.cicloviaSurchargeMin, 0);
    assertClose(weekdayMorning.legs[0]?.travelMeanMin ?? 0, 20, 1e-6, "Weekday 08:00 zonal travel");
  });

  it("inflates effective headway for cancellationRate and clamps extreme rates at divisor 0.5", () => {
    const runWithCancellation = (cancellationRate: number) =>
      computeBackwardSchedule(
        {
          targetArrivalSec: 9 * 3600,
          serviceDate: "2026-09-15",
          legs: [
            {
              seq: 1,
              legType: "transit",
              routeId: "route-cancel",
              system: "alimentador",
              originStopId: "s1",
              destStopId: "s2",
              defaultMinutes: 15,
              cancellationRate
            }
          ]
        },
        () => ({
          operates: true,
          schedHeadwayMin: 6,
          schedRuntimeMin: 15,
          firstDepSec: 5 * 3600,
          lastDepSec: 22 * 3600
        })
      );

    // r_cancel = 0.25 -> H_eff = 6 / 0.75 = 8.0 min
    const r25 = runWithCancellation(0.25);
    const leg25 = r25.legs[0];
    assert.ok(leg25);
    assertClose(leg25.effectiveHeadwayMin ?? 0, 8.0, 1e-9, "H_eff at r_cancel=0.25");
    const expectedWait25 = computeOsunaNewellWait(8.0, SYSTEM_PRIORS.alimentador.defaultCvH);
    assertClose(leg25.waitMeanMin, expectedWait25.meanMin, 1e-9, "E[W] at r_cancel=0.25");

    // Extreme r_cancel = 0.80 -> divisor clamped at 0.5 -> H_eff = 6 / 0.5 = 12.0 min
    const r80 = runWithCancellation(0.8);
    const leg80 = r80.legs[0];
    assert.ok(leg80);
    assertClose(leg80.effectiveHeadwayMin ?? 0, 12.0, 1e-9, "H_eff clamped at r_cancel=0.80");
    const expectedWait80 = computeOsunaNewellWait(12.0, SYSTEM_PRIORS.alimentador.defaultCvH);
    assertClose(leg80.waitMeanMin, expectedWait80.meanMin, 1e-9, "E[W] clamped at r_cancel=0.80");
  });

  it("selects theoretical_schedule vs calibrated_schedule and respects nValid >= 5 for sigma", () => {
    const profileMap = new Map<string, LegProfileSnapshot>([
      [
        buildProfileKey({
          routeId: "route-t",
          originStopId: "s1",
          destStopId: "s2",
          dayGroup: "weekday",
          hourBucket: 8
        }),
        {
          operates: true,
          schedHeadwayMin: 8,
          schedRuntimeMin: 20,
          firstDepSec: 5 * 3600,
          lastDepSec: 22 * 3600
        }
      ]
    ]);

    const makeInput = (
      calibration: { nValid: number; ewmaBiasMin: number; robustSigmaMin: number } | null
    ): SchedulerInput => ({
      targetArrivalSec: 8 * 3600 + 45 * 60,
      serviceDate: "2026-09-15",
      legs: [
        {
          seq: 1,
          legType: "transit",
          routeId: "route-t",
          system: "troncal",
          originStopId: "s1",
          destStopId: "s2",
          defaultMinutes: 20,
          initialBiasMin: 1.5,
          calibration
        }
      ]
    });

    // nValid = 0 -> theoretical_schedule, falls back to initialBiasMin & system prior sigma
    const n0 = computeBackwardSchedule(
      makeInput({ nValid: 0, ewmaBiasMin: 9, robustSigmaMin: 1.2 }),
      profileMap
    );
    assert.equal(n0.mode, "theoretical_schedule");
    assert.equal(n0.legs[0]?.usedCalibrationBias, false);
    assert.equal(n0.legs[0]?.usedCalibrationSigma, false);
    assertClose(n0.legs[0]?.travelMeanMin ?? 0, 21.5, 1e-6, "nValid=0 uses initialBiasMin");
    assertClose(
      n0.legs[0]?.travelSigmaMin ?? 0,
      21.5 * SYSTEM_PRIORS.troncal.defaultTravelSigmaRatio,
      1e-6,
      "nValid=0 uses system prior sigma"
    );

    // nValid = 3 -> calibrated_schedule (uses ewmaBiasMin, but nValid < 5 keeps prior sigma)
    const n3 = computeBackwardSchedule(
      makeInput({ nValid: 3, ewmaBiasMin: 4, robustSigmaMin: 1.2 }),
      profileMap
    );
    assert.equal(n3.mode, "calibrated_schedule");
    assert.equal(n3.legs[0]?.usedCalibrationBias, true);
    assert.equal(n3.legs[0]?.usedCalibrationSigma, false);
    assertClose(n3.legs[0]?.travelMeanMin ?? 0, 24, 1e-6, "nValid=3 uses ewmaBiasMin");
    assertClose(
      n3.legs[0]?.travelSigmaMin ?? 0,
      24 * SYSTEM_PRIORS.troncal.defaultTravelSigmaRatio,
      1e-6,
      "nValid=3 keeps system prior sigma"
    );

    // nValid = 5 -> calibrated_schedule (uses both ewmaBiasMin and robustSigmaMin)
    const n5 = computeBackwardSchedule(
      makeInput({ nValid: 5, ewmaBiasMin: 4, robustSigmaMin: 1.75 }),
      profileMap
    );
    assert.equal(n5.mode, "calibrated_schedule");
    assert.equal(n5.legs[0]?.usedCalibrationBias, true);
    assert.equal(n5.legs[0]?.usedCalibrationSigma, true);
    assertClose(n5.legs[0]?.travelSigmaMin ?? 0, 1.75, 1e-6, "nValid=5 uses robustSigmaMin");
  });

  it("handles midnight wrap-around safely with previousDayOffset = -1 and normalized clock", () => {
    const result = computeBackwardSchedule(
      {
        targetArrivalSec: 20 * 60, // 00:20:00 (1200s)
        serviceDate: "2026-09-15",
        safetyMarginMin: 5,
        legs: [
          { seq: 1, legType: "walk", defaultMinutes: 35 }
        ]
      },
      () => null
    );

    // 00:20 - 40 min = -20 min -> previous day 23:40:00 (85200s)
    assert.equal(result.mode, "theoretical_schedule");
    assert.equal(result.previousDayOffset, -1);
    assert.equal(result.recommendedLeaveSec, 23 * 3600 + 40 * 60);
    assert.equal(result.recommendedLeaveClock, "23:40");
  });

  it("enforces system priors for all 7 subsystems and rejects invalid inputs via Zod", () => {
    const expectedPriors: Record<TransitSystem, { cv: number; ratio: number }> = {
      troncal: { cv: 0.3, ratio: 0.12 },
      dual: { cv: 0.3, ratio: 0.12 },
      alimentador: { cv: 0.4, ratio: 0.15 },
      zonal_urbano: { cv: 0.55, ratio: 0.18 },
      zonal_complementario: { cv: 0.55, ratio: 0.18 },
      zonal_especial: { cv: 0.55, ratio: 0.18 },
      transmicable: { cv: 0.2, ratio: 0.08 }
    };

    for (const [system, expected] of Object.entries(expectedPriors)) {
      const prior = SYSTEM_PRIORS[system as TransitSystem];
      assert.equal(prior.defaultCvH, expected.cv);
      assert.equal(prior.defaultTravelSigmaRatio, expected.ratio);
    }

    // Duplicate seq must fail schema validation
    assert.throws(() =>
      SchedulerInputSchema.parse({
        targetArrivalSec: 32400,
        serviceDate: "2026-09-15",
        legs: [
          { seq: 1, legType: "walk", defaultMinutes: 5 },
          { seq: 1, legType: "walk", defaultMinutes: 5 }
        ]
      })
    );

    // Non-positive zSkew must fail schema validation
    assert.throws(() =>
      SchedulerInputSchema.parse({
        targetArrivalSec: 32400,
        serviceDate: "2026-09-15",
        zSkew: 0,
        legs: [{ seq: 1, legType: "walk", defaultMinutes: 5 }]
      })
    );
  });

  it("marks service inactive when required departure falls outside [firstDepSec, lastDepSec]", () => {
    const input: SchedulerInput = {
      targetArrivalSec: 5 * 3600, // 05:00:00
      serviceDate: "2026-09-15",
      legs: [
        {
          seq: 1,
          legType: "transit",
          routeId: "route-early",
          routeShortName: "E01",
          system: "troncal",
          originStopId: "s1",
          destStopId: "s2",
          defaultMinutes: 30
        }
      ]
    };

    // Required departure is 04:30 (16200s), but service starts at 05:00 (18000s)
    const result = computeBackwardSchedule(input, () => ({
      operates: true,
      schedHeadwayMin: 6,
      schedRuntimeMin: 30,
      firstDepSec: 5 * 3600,
      lastDepSec: 22 * 3600
    }));

    assert.equal(result.mode, "inactive_service");
    assert.equal(result.inactiveReasons.length, 1);
    assert.equal(result.inactiveReasons[0]?.code, "before_first_departure");
    assert.ok(result.inactiveReasons[0]?.message.includes("E01"));
  });
});

describe("Multi-leg deterministic forward ETA engine (Osuna-Newell + RSS)", () => {
  it("propagates walk -> transit -> transfer -> transit -> walk chronologically across hour-bucket transitions", () => {
    const queriedKeys: ProfileLookupKey[] = [];

    const input: ForwardEtaInput = {
      departureSec: 7 * 3600 + 25 * 60, // 07:25:00
      serviceDate: "2026-09-15", // Regular Tuesday (weekday)
      safetyMarginMin: 5,
      zSkew: 1.4,
      legs: [
        {
          id: "leg-walk-1",
          seq: 1,
          legType: "walk",
          label: "Walk to G536 stop",
          defaultMinutes: 6
        },
        {
          id: "leg-g536",
          seq: 2,
          legType: "transit",
          label: "Zonal G536",
          routeId: "route-g536",
          routeShortName: "G536",
          system: "zonal_urbano",
          originStopId: "stop-g536-origin",
          destStopId: "stop-g536-dest",
          defaultMinutes: 24,
          cvHPrior: 0.55,
          initialBiasMin: 5,
          travelSigmaOverrideMin: 4.5
        },
        {
          id: "leg-transfer",
          seq: 3,
          legType: "transfer",
          label: "Transfer to B11 station",
          defaultMinutes: 5
        },
        {
          id: "leg-b11",
          seq: 4,
          legType: "transit",
          label: "Troncal B11",
          routeId: "route-b11",
          routeShortName: "B11",
          system: "troncal",
          originStopId: "stop-b11-origin",
          destStopId: "stop-b11-dest",
          defaultMinutes: 18,
          cvHPrior: 0.3,
          initialBiasMin: 2,
          travelSigmaOverrideMin: 2.2
        },
        {
          id: "leg-walk-2",
          seq: 5,
          legType: "walk",
          label: "Walk to destination",
          defaultMinutes: 7
        }
      ]
    };

    const result = computeForwardEta(input, (key) => {
      queriedKeys.push(key);
      if (key.routeId === "route-g536") {
        // Leg 1 arrives at stop at 07:31 -> hour bucket 7
        return {
          operates: true,
          schedHeadwayMin: key.hourBucket === 7 ? 12 : 16,
          schedRuntimeMin: 24,
          firstDepSec: 4 * 3600 + 30 * 60,
          lastDepSec: 23 * 3600
        };
      }
      if (key.routeId === "route-b11") {
        // Leg 2 arrives at station at ~08:12 -> hour bucket 8
        return {
          operates: true,
          schedHeadwayMin: key.hourBucket === 8 ? 5 : 9,
          schedRuntimeMin: 18,
          firstDepSec: 4 * 3600 + 30 * 60,
          lastDepSec: 23 * 3600
        };
      }
      return null;
    });

    assert.doesNotThrow(() => ForwardEtaResultSchema.parse(result));
    assert.equal(result.mode, "theoretical");
    assert.equal(result.departureClock, "07:25");
    assert.equal(result.inactiveReasons.length, 0);
    assert.equal(result.expectedArrivalDayOffset, 0);
    assert.equal(result.bufferedArrivalDayOffset, 0);
    assert.equal(result.safeArrivalDayOffset, 0);
    assert.deepEqual(
      result.legs.map((leg) => leg.seq),
      [1, 2, 3, 4, 5]
    );

    const g536 = result.legs[1];
    const b11 = result.legs[3];
    assert.ok(g536 && b11);

    // Leg 1 boarded in hour bucket 7 (07:31); leg 2 boarded in hour bucket 8 (~08:12)
    assert.equal(g536.hourBucket, 7);
    assert.equal(g536.schedHeadwayMin, 12);
    assert.equal(g536.startClock, "07:31");
    assert.equal(b11.hourBucket, 8);
    assert.equal(b11.schedHeadwayMin, 5);
    assert.deepEqual(
      queriedKeys.map((k) => `${k.routeId}:${String(k.hourBucket)}`),
      ["route-g536:7", "route-b11:8"]
    );

    // Matches G536 -> B11 benchmark totals symmetrically
    assertClose(result.totalExpectedMin, 77.54, 0.01, "forward totalExpectedMin");
    assertClose(result.rssBufferMin, 11.52, 0.02, "forward rssBufferMin");
    assertClose(result.totalBudgetMin, 94.06, 0.02, "forward totalBudgetMin");

    // 07:25 + 77.54m = 08:42:33 -> 08:42; + 11.52m = 08:54; + 5m = 08:59
    assert.equal(result.expectedArrivalClock, "08:42");
    assert.equal(result.bufferedArrivalClock, "08:54");
    assert.equal(result.safeArrivalClock, "08:59");
    assert.ok(
      (result.expectedArrivalSec ?? 0) < (result.bufferedArrivalSec ?? 0) &&
        (result.bufferedArrivalSec ?? 0) < (result.safeArrivalSec ?? 0)
    );
  });

  it("switches calibrated vs theoretical mode, applies Ciclovia surcharge window, and scales 3-tier z_skew RSS buffers", () => {
    const profileLookup = (): LegProfileSnapshot => ({
      operates: true,
      schedHeadwayMin: 10,
      schedRuntimeMin: 20,
      firstDepSec: 5 * 3600,
      lastDepSec: 22 * 3600
    });

    const baseLegs: ForwardEtaInput["legs"] = [
      {
        id: "leg-zonal",
        seq: 1,
        legType: "transit",
        routeId: "route-z1",
        routeShortName: "Z1",
        system: "zonal_urbano",
        originStopId: "s1",
        destStopId: "s2",
        defaultMinutes: 20,
        initialBiasMin: 1,
        cicloviaSurchargeMin: 7
      },
      {
        id: "leg-troncal",
        seq: 2,
        legType: "transit",
        routeId: "route-t1",
        routeShortName: "T1",
        system: "troncal",
        originStopId: "s2",
        destStopId: "s3",
        defaultMinutes: 15,
        cicloviaSurchargeMin: 7
      }
    ];

    // 1. Theoretical vs Calibrated (nValid=3 uses bias only; nValid=5 uses bias + MAD sigma)
    const theoretical = computeForwardEta(
      {
        departureSec: 8 * 3600,
        serviceDate: "2026-09-15",
        legs: baseLegs
      },
      profileLookup
    );
    assert.equal(theoretical.mode, "theoretical");
    assert.equal(theoretical.legs[0]?.usedCalibrationBias, false);
    assert.equal(theoretical.legs[0]?.usedCalibrationSigma, false);

    const calibratedWarm = computeForwardEta(
      {
        departureSec: 8 * 3600,
        serviceDate: "2026-09-15",
        legs: baseLegs
      },
      profileLookup,
      (key) =>
        key.legId === "leg-zonal"
          ? { nValid: 3, ewmaBiasMin: 4.5, robustSigmaMin: 2.0, rollingP85Min: 27 }
          : null
    );
    assert.equal(calibratedWarm.mode, "calibrated");
    assert.equal(calibratedWarm.legs[0]?.usedCalibrationBias, true);
    assert.equal(calibratedWarm.legs[0]?.usedCalibrationSigma, false);
    assertClose(calibratedWarm.legs[0]?.travelMeanMin ?? 0, 24.5, 1e-6, "nValid=3 bias");

    const calibratedFull = computeForwardEta(
      {
        departureSec: 8 * 3600,
        serviceDate: "2026-09-15",
        legs: baseLegs
      },
      profileLookup,
      (key) =>
        key.legId === "leg-zonal"
          ? { nValid: 6, ewmaBiasMin: 4.5, robustSigmaMin: 2.1, rollingP85Min: 27 }
          : null
    );
    assert.equal(calibratedFull.mode, "calibrated");
    assert.equal(calibratedFull.legs[0]?.usedCalibrationBias, true);
    assert.equal(calibratedFull.legs[0]?.usedCalibrationSigma, true);
    assertClose(calibratedFull.legs[0]?.travelSigmaMin ?? 0, 2.1, 1e-6, "nValid=6 MAD sigma");

    // 2. Ciclovia surcharge applies only to zonal legs during Sunday/holiday 07:00-14:00
    const sundayMorning = computeForwardEta(
      {
        departureSec: 8 * 3600,
        serviceDate: "2026-07-12", // Sunday
        legs: baseLegs
      },
      profileLookup
    );
    assert.equal(sundayMorning.legs[0]?.cicloviaApplied, true);
    assert.equal(sundayMorning.legs[0]?.cicloviaSurchargeMin, 7);
    assertClose(sundayMorning.legs[0]?.travelMeanMin ?? 0, 28, 1e-6, "Sunday morning zonal travel");
    assert.equal(sundayMorning.legs[1]?.cicloviaApplied, false);
    assert.equal(sundayMorning.legs[1]?.cicloviaSurchargeMin, 0);

    const sundayAfternoon = computeForwardEta(
      {
        departureSec: 14 * 3600 + 30 * 60,
        serviceDate: "2026-07-12",
        legs: baseLegs
      },
      profileLookup
    );
    assert.equal(sundayAfternoon.legs[0]?.cicloviaApplied, false);
    assert.equal(sundayAfternoon.legs[0]?.cicloviaSurchargeMin, 0);

    // 3. 3-tier z_skew RSS buffer scaling (1.00 < 1.40 < 2.00)
    const strict = computeForwardEta(
      { departureSec: 8 * 3600, serviceDate: "2026-09-15", zSkew: 1.0, legs: baseLegs },
      profileLookup
    );
    const recommended = computeForwardEta(
      { departureSec: 8 * 3600, serviceDate: "2026-09-15", zSkew: 1.4, legs: baseLegs },
      profileLookup
    );
    const safe = computeForwardEta(
      { departureSec: 8 * 3600, serviceDate: "2026-09-15", zSkew: 2.0, legs: baseLegs },
      profileLookup
    );

    assertClose(strict.rssBufferMin, strict.rssSigmaMin * 1.0, 1e-9, "zSkew=1.00 buffer");
    assertClose(recommended.rssBufferMin, recommended.rssSigmaMin * 1.4, 1e-9, "zSkew=1.40 buffer");
    assertClose(safe.rssBufferMin, safe.rssSigmaMin * 2.0, 1e-9, "zSkew=2.00 buffer");
    assert.ok(strict.rssBufferMin < recommended.rssBufferMin);
    assert.ok(recommended.rssBufferMin < safe.rssBufferMin);
  });

  it("handles post-midnight rollover cleanly (23:45 -> 00:20 (+1d)) and discrete-dispatch waits", () => {
    // Walk rollover across midnight
    const rollover = computeForwardEta(
      {
        departureSec: 23 * 3600 + 45 * 60, // 23:45
        serviceDate: "2026-09-15",
        safetyMarginMin: 5,
        legs: [{ seq: 1, legType: "walk", defaultMinutes: 35 }]
      },
      () => null
    );

    assert.equal(rollover.mode, "theoretical");
    assert.equal(rollover.departureClock, "23:45");
    assert.equal(rollover.expectedArrivalClock, "00:20");
    assert.equal(rollover.expectedArrivalDayOffset, 1);
    assert.equal(rollover.safeArrivalClock, "00:25");
    assert.equal(rollover.safeArrivalDayOffset, 1);
    assert.equal(
      formatClockWithDayOffset(
        rollover.legs[0]?.startClock ?? "",
        rollover.legs[0]?.startDayOffset ?? 0
      ),
      "23:45"
    );
    assert.equal(
      formatClockWithDayOffset(
        rollover.legs[0]?.endClock ?? "",
        rollover.legs[0]?.endDayOffset ?? 0
      ),
      "00:20 (+1d)"
    );

    // Discrete dispatch: arrive at stop at 08:05, next bus at 08:20 -> 15m wait + 20m ride = 08:40
    const discrete = computeForwardEta(
      {
        departureSec: 8 * 3600, // 08:00
        serviceDate: "2026-09-15",
        safetyMarginMin: 0,
        discreteHeadwayThresholdMin: 15,
        legs: [
          { seq: 1, legType: "walk", defaultMinutes: 5 },
          {
            seq: 2,
            legType: "transit",
            routeId: "route-c101",
            routeShortName: "C101",
            system: "zonal_complementario",
            originStopId: "s1",
            destStopId: "s2",
            defaultMinutes: 20,
            travelSigmaOverrideMin: 2.0
          }
        ]
      },
      () => ({
        operates: true,
        schedHeadwayMin: 20,
        schedRuntimeMin: 20,
        firstDepSec: 6 * 3600,
        lastDepSec: 21 * 3600,
        scheduledDeparturesSec: [8 * 3600, 8 * 3600 + 20 * 60, 8 * 3600 + 40 * 60]
      })
    );

    assert.equal(discrete.mode, "theoretical");
    assert.equal(discrete.legs[1]?.waitRegime, "discrete_dispatch");
    assert.equal(discrete.legs[1]?.selectedDepartureSec, 8 * 3600 + 20 * 60);
    assertClose(discrete.legs[1]?.waitMeanMin ?? 0, 15, 1e-6, "discrete forward wait");
    assert.equal(discrete.expectedArrivalClock, "08:40");
  });

  it("detects late-night cutoff on downstream rolled-over transit legs with structured diagnostics", () => {
    const lateShift = computeForwardEta(
      {
        departureSec: 23 * 3600 + 35 * 60, // 23:35 on Tuesday 2026-09-15
        serviceDate: "2026-09-15",
        safetyMarginMin: 5,
        legs: [
          { seq: 1, legType: "walk", defaultMinutes: 5 }, // 23:35 -> 23:40
          {
            id: "leg-first",
            seq: 2,
            legType: "transit",
            routeId: "route-b11",
            routeShortName: "B11",
            system: "troncal",
            originStopId: "s1",
            destStopId: "s2",
            defaultMinutes: 25
          },
          { seq: 3, legType: "transfer", defaultMinutes: 5 }, // crosses midnight into 00:xx (+1d)
          {
            id: "leg-cutoff",
            seq: 4,
            legType: "transit",
            routeId: "route-g536",
            routeShortName: "G536",
            system: "zonal_urbano",
            originStopId: "s2",
            destStopId: "s3",
            defaultMinutes: 20
          }
        ]
      },
      (key) => {
        if (key.routeId === "route-b11" && key.hourBucket === 23) {
          return {
            operates: true,
            schedHeadwayMin: 8,
            schedRuntimeMin: 25,
            firstDepSec: 4 * 3600 + 30 * 60,
            lastDepSec: 23 * 3600 + 55 * 60
          };
        }
        // No service for G536 at rolled-over hour 0 on 2026-09-16
        return null;
      }
    );

    assert.equal(lateShift.mode, "inactive_service");
    assert.equal(lateShift.expectedArrivalSec, null);
    assert.equal(lateShift.expectedArrivalClock, null);
    assert.equal(lateShift.bufferedArrivalClock, null);
    assert.equal(lateShift.safeArrivalClock, null);
    assert.equal(lateShift.legs[1]?.operates, true);
    assert.equal(lateShift.legs[3]?.operates, false);
    assert.equal(lateShift.legs[3]?.resolvedServiceDate, "2026-09-16");
    assert.equal(lateShift.legs[3]?.hourBucket, 0);

    assert.equal(lateShift.inactiveReasons.length, 1);
    const reason = lateShift.inactiveReasons[0];
    assert.ok(reason);
    assert.equal(reason.seq, 4);
    assert.equal(reason.routeShortName, "G536");
    assert.equal(reason.serviceDate, "2026-09-16");
    assert.equal(reason.hourBucket, 0);
    assert.equal(reason.code, "missing_profile");
    assert.ok(reason.message.includes("G536"));
    assert.ok(reason.message.includes("2026-09-16"));
    assert.ok(reason.message.includes("hour 0"));

    // Same-day late-night cutoff after lastDepSec
    const afterLast = computeForwardEta(
      {
        departureSec: 23 * 3600 + 10 * 60, // 23:10
        serviceDate: "2026-09-15",
        legs: [
          {
            seq: 1,
            legType: "transit",
            routeId: "route-late",
            routeShortName: "L99",
            system: "troncal",
            originStopId: "s1",
            destStopId: "s2",
            defaultMinutes: 20
          }
        ]
      },
      () => ({
        operates: true,
        schedHeadwayMin: 8,
        schedRuntimeMin: 20,
        firstDepSec: 5 * 3600,
        lastDepSec: 23 * 3600
      })
    );
    assert.equal(afterLast.mode, "inactive_service");
    assert.equal(afterLast.inactiveReasons[0]?.code, "after_last_departure");
    assert.ok(afterLast.inactiveReasons[0]?.message.includes("L99"));

    // Rejects invalid inputs via Zod
    assert.throws(() =>
      ForwardEtaInputSchema.parse({
        departureSec: 28800,
        serviceDate: "2026-09-15",
        zSkew: -1,
        legs: [{ seq: 1, legType: "walk", defaultMinutes: 5 }]
      })
    );
    assert.throws(() =>
      ForwardEtaInputSchema.parse({
        departureSec: 28800,
        serviceDate: "2026-09-15",
        legs: [
          { seq: 1, legType: "walk", defaultMinutes: 5 },
          { seq: 1, legType: "walk", defaultMinutes: 5 }
        ]
      })
    );
  });
});
