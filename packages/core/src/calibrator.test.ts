import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CalibrationConfigSchema,
  applyCalibrationObservation,
  buildCalibrationKey,
  buildProfileKey,
  computeBackwardSchedule,
  computeMadSigma,
  computeMedian,
  computePercentile,
  createInitialCalibrationState,
  recomputeCalibrationFromHistory,
  toLegCalibrationSnapshot,
  type CalibrationObservationInput
} from "./index.js";

function assertClose(actual: number, expected: number, tolerance = 1e-6): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `Expected ${String(actual)} to be within ${String(tolerance)} of ${String(expected)}`
  );
}

describe("calibrator math helpers", () => {
  it("computes median for odd and even arrays without mutating input", () => {
    const odd = [21, 18, 20, 19, 23];
    const oddCopy = [...odd];
    assert.equal(computeMedian(odd), 20);
    assert.deepEqual(odd, oddCopy);

    const even = [24, 18, 20, 22];
    assert.equal(computeMedian(even), 21);

    assert.throws(() => computeMedian([]), RangeError);
  });

  it("computes MAD sigma with Gaussian consistency scale and minRobustSigmaMin floor", () => {
    // Perfectly constant observations -> MAD = 0 -> floored at 1.5
    assert.equal(computeMadSigma([20, 20, 20, 20, 20]), 1.5);

    // Spread observations: [15, 17, 20, 23, 25], median = 20, |x - med| = [5, 3, 0, 3, 5], MAD = 3
    // 1.4826 * 3 = 4.4478 > 1.5
    assertClose(computeMadSigma([15, 17, 20, 23, 25]), 1.4826 * 3, 1e-9);
  });

  it("computes NIST / R-7 linear interpolation percentiles", () => {
    const sample = [10, 20, 30, 40, 50];
    assert.equal(computePercentile(sample, 0), 10);
    assert.equal(computePercentile(sample, 0.5), 30);
    assert.equal(computePercentile(sample, 1), 50);
    // p = 0.85 over 5 elements -> index = 0.85 * 4 = 3.4 -> 40 + 0.4 * (50 - 40) = 44
    assertClose(computePercentile(sample, 0.85), 44, 1e-9);
    assert.equal(computePercentile([19.5], 0.85), 19.5);

    assert.throws(() => computePercentile([], 0.85), RangeError);
    assert.throws(() => computePercentile([10, 20], -0.1), RangeError);
    assert.throws(() => computePercentile([10, 20], 1.1), RangeError);
  });

  it("validates CalibrationConfigSchema defaults and invariants", () => {
    const defaults = CalibrationConfigSchema.parse({});
    assert.equal(defaults.minPlausibilityFactor, 0.5);
    assert.equal(defaults.maxPlausibilityFactor, 2.5);
    assert.equal(defaults.windowSize, 20);
    assert.equal(defaults.minSamplesForRobustStats, 5);
    assert.equal(defaults.madScaleFactor, 1.4826);
    assert.equal(defaults.minRobustSigmaMin, 1.5);
    assert.equal(defaults.winsorMultiplier, 2.5);
    assert.equal(defaults.alpha, 0.2);
    assert.equal(defaults.coldStartWeight, 4);
    assert.equal(defaults.defaultInitialBiasMin, 0);

    assert.throws(() =>
      CalibrationConfigSchema.parse({
        minPlausibilityFactor: 2.5,
        maxPlausibilityFactor: 2.5
      })
    );
  });
});

describe("calibrator 4-step deterministic pipeline", () => {
  it("reproduces 30-working-day synthetic benchmark with Day 8 and Day 18 outliers", () => {
    const schedMinutes = 14.0;
    const initialBiasMin = 2.0;

    // 30 working days: realistic peak observations around 19.5 min (P85 ~22.8 min),
    // with extreme outliers injected on Day 8 (index 7: 42.0 min) and Day 18 (index 17: 75.0 min).
    const dailyRawMinutes = [
      18.2, 19.4, 20.1, 17.9, 22.8, // Days 1-5
      19.0, 20.5, 42.0, 18.8, 23.1, // Days 6-10 (Day 8 = 42.0 outlier)
      19.6, 18.4, 20.8, 22.6, 19.2, // Days 11-15
      17.8, 19.9, 75.0, 20.4, 23.0, // Days 16-20 (Day 18 = 75.0 outlier)
      19.1, 18.7, 20.2, 22.9, 19.5, // Days 21-25
      18.6, 20.0, 22.7, 19.3, 19.8  // Days 26-30
    ];

    const observations: CalibrationObservationInput[] = dailyRawMinutes.map(
      (rawMinutes) => ({ rawMinutes, schedMinutes })
    );

    const { state, results } = recomputeCalibrationFromHistory(
      observations,
      initialBiasMin
    );

    assert.equal(results.length, 30);

    // Day 8 (index 7): 42.0 > 2.5 * 14.0 = 35.0 -> rejected_outlier, state strictly identical to Day 7
    const day7State = results[6]!.state;
    const day8Result = results[7]!;
    assert.equal(day8Result.status, "rejected_outlier");
    assert.equal(day8Result.effectiveMinutes, null);
    assert.equal(day8Result.observedBiasMin, null);
    assert.equal(day8Result.alphaEffective, null);
    assert.deepEqual(day8Result.state, day7State);

    // Day 18 (index 17): 75.0 > 35.0 -> rejected_outlier, state strictly identical to Day 17
    const day17State = results[16]!.state;
    const day18Result = results[17]!;
    assert.equal(day18Result.status, "rejected_outlier");
    assert.equal(day18Result.effectiveMinutes, null);
    assert.equal(day18Result.observedBiasMin, null);
    assert.equal(day18Result.alphaEffective, null);
    assert.deepEqual(day18Result.state, day17State);

    // 28 valid observations total, rolling window capped at 20
    assert.equal(state.nValid, 28);
    assert.equal(state.recentWindowMinutes.length, 20);

    // Calibrated mean (sched + ewmaBiasMin) converges near ~19.0..21.0 min (ewmaBiasMin ~5.0..7.0)
    const calibratedMeanMin = schedMinutes + state.ewmaBiasMin;
    assert.ok(
      calibratedMeanMin >= 19.0 && calibratedMeanMin <= 21.0,
      `Expected calibratedMeanMin in [19.0, 21.0], got ${String(calibratedMeanMin)}`
    );
    assert.ok(
      state.ewmaBiasMin >= 5.0 && state.ewmaBiasMin <= 7.0,
      `Expected ewmaBiasMin near +5.5 min, got ${String(state.ewmaBiasMin)}`
    );

    // Rolling P85 tracks near ~22.0..24.0 min
    assert.ok(state.rollingP85Min !== null);
    assert.ok(
      state.rollingP85Min >= 22.0 && state.rollingP85Min <= 24.0,
      `Expected rollingP85Min in [22.0, 24.0], got ${String(state.rollingP85Min)}`
    );
  });

  it("rejects observations below the lower hard sanity gate without mutating state", () => {
    const initial = createInitialCalibrationState(2.0);
    const step1 = applyCalibrationObservation(initial, {
      rawMinutes: 19.0,
      schedMinutes: 14.0
    });

    // 6.5 < 0.5 * 14.0 = 7.0
    const rejected = applyCalibrationObservation(step1.state, {
      rawMinutes: 6.5,
      schedMinutes: 14.0
    });

    assert.equal(rejected.status, "rejected_outlier");
    assert.equal(rejected.effectiveMinutes, null);
    assert.equal(rejected.observedBiasMin, null);
    assert.equal(rejected.clampCeilingMin, null);
    assert.equal(rejected.alphaEffective, null);
    assert.deepEqual(rejected.state, step1.state);
    assert.notEqual(rejected.state, step1.state);
  });

  it("winsorizes upper-tail spikes inside the sanity gate once >= 5 valid samples exist", () => {
    const schedMinutes = 14.0;
    const steady = [18.5, 19.0, 19.2, 18.8, 19.5].map((rawMinutes) => ({
      rawMinutes,
      schedMinutes
    }));
    const { state: after5 } = recomputeCalibrationFromHistory(steady, 2.0);
    assert.equal(after5.nValid, 5);

    const expectedMed = computeMedian(after5.recentWindowMinutes);
    const expectedSigma = computeMadSigma(after5.recentWindowMinutes);
    const expectedCeiling = expectedMed + 2.5 * expectedSigma;

    // 32.0 is inside [7.0, 35.0] hard sanity gate, but above med + 2.5 * sigma_rob (~22.75)
    const spikeResult = applyCalibrationObservation(after5, {
      rawMinutes: 32.0,
      schedMinutes
    });

    assert.equal(spikeResult.status, "clamped");
    assert.ok(spikeResult.clampCeilingMin !== null);
    assertClose(spikeResult.clampCeilingMin, expectedCeiling, 1e-9);
    assert.ok(spikeResult.effectiveMinutes !== null);
    assertClose(spikeResult.effectiveMinutes, expectedCeiling, 1e-9);
    assert.equal(spikeResult.state.nValid, 6);
    assertClose(
      spikeResult.state.recentWindowMinutes[spikeResult.state.recentWindowMinutes.length - 1]!,
      expectedCeiling,
      1e-9
    );
  });

  it("applies cold-start shrinkage formula smoothly converging toward alpha = 0.20", () => {
    const observations: CalibrationObservationInput[] = Array.from(
      { length: 20 },
      () => ({ rawMinutes: 19.0, schedMinutes: 14.0 })
    );
    const { results } = recomputeCalibrationFromHistory(observations, 0);

    // n = 1: alpha_eff = 0.20 * (1 / 5) + (1 / 5) = 0.24
    assertClose(results[0]!.alphaEffective!, 0.2 * (1 / 5) + 1 / 5, 1e-9);

    // n = 4: alpha_eff = 0.20 * (4 / 8) + (1 / 8) = 0.225
    assertClose(results[3]!.alphaEffective!, 0.2 * (4 / 8) + 1 / 8, 1e-9);

    // n = 20: alpha_eff = 0.20 * (20 / 24) + (1 / 24) = 0.2083333...
    assertClose(results[19]!.alphaEffective!, 0.2 * (20 / 24) + 1 / 24, 1e-9);

    // Monotonically decreasing toward asymptotic alpha = 0.20
    assert.ok(results[0]!.alphaEffective! > results[3]!.alphaEffective!);
    assert.ok(results[3]!.alphaEffective! > results[19]!.alphaEffective!);
    assert.ok(results[19]!.alphaEffective! > 0.2);
  });

  it("evicts oldest observations beyond rolling window size W = 20", () => {
    const observations: CalibrationObservationInput[] = Array.from(
      { length: 25 },
      (_, idx) => ({
        rawMinutes: 18.0 + idx * 0.1,
        schedMinutes: 14.0
      })
    );

    const { state } = recomputeCalibrationFromHistory(observations, 0);
    assert.equal(state.nValid, 25);
    assert.equal(state.recentWindowMinutes.length, 20);
    assertClose(state.recentWindowMinutes[0]!, 18.5, 1e-9);
    assertClose(state.recentWindowMinutes[19]!, 20.4, 1e-9);
  });

  it("matches sequential application deterministically and integrates with computeBackwardSchedule", () => {
    const observations: CalibrationObservationInput[] = [
      { rawMinutes: 18.5, schedMinutes: 14.0 },
      { rawMinutes: 19.2, schedMinutes: 14.0 },
      { rawMinutes: 20.1, schedMinutes: 14.0 },
      { rawMinutes: 19.4, schedMinutes: 14.0 },
      { rawMinutes: 21.0, schedMinutes: 14.0 },
      { rawMinutes: 19.8, schedMinutes: 14.0 }
    ];

    let seqState = createInitialCalibrationState(2.0);
    for (const obs of observations) {
      seqState = applyCalibrationObservation(seqState, obs).state;
    }

    const batch = recomputeCalibrationFromHistory(observations, 2.0);
    assert.deepEqual(batch.state, seqState);

    const snapshot = toLegCalibrationSnapshot(batch.state);
    assert.equal(snapshot.nValid, 6);
    assert.equal(snapshot.ewmaBiasMin, batch.state.ewmaBiasMin);
    assert.equal(snapshot.robustSigmaMin, batch.state.robustSigmaMin);
    assert.equal(snapshot.rollingP85Min, batch.state.rollingP85Min);

    const profileMap = new Map([
      [
        buildProfileKey({
          routeId: "SITP-192",
          originStopId: "STOP-A",
          destStopId: "STOP-B",
          dayGroup: "weekday",
          hourBucket: 7
        }),
        {
          operates: true,
          schedHeadwayMin: 8,
          schedRuntimeMin: 14,
          firstDepSec: 5 * 3600,
          lastDepSec: 22 * 3600
        }
      ]
    ]);

    const calibrationMap = new Map([
      [
        buildCalibrationKey({
          legId: "leg-1",
          dayGroup: "weekday",
          hourBucket: 7
        }),
        snapshot
      ]
    ]);

    const schedule = computeBackwardSchedule(
      {
        targetArrivalSec: 7 * 3600 + 45 * 60,
        serviceDate: "2026-03-10",
        legs: [
          {
            id: "leg-1",
            seq: 1,
            legType: "transit",
            routeId: "SITP-192",
            system: "zonal_urbano",
            originStopId: "STOP-A",
            destStopId: "STOP-B",
            defaultMinutes: 14
          }
        ]
      },
      profileMap,
      calibrationMap
    );

    assert.equal(schedule.mode, "calibrated_schedule");
    assert.equal(schedule.legs.length, 1);
    assert.equal(schedule.legs[0]!.usedCalibrationBias, true);
    assert.equal(schedule.legs[0]!.usedCalibrationSigma, true);
    assertClose(schedule.legs[0]!.biasMin!, snapshot.ewmaBiasMin, 1e-9);
    assertClose(schedule.legs[0]!.travelSigmaMin, snapshot.robustSigmaMin, 1e-9);
  });
});
