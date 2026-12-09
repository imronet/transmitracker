import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CALIBRATION_SIGMA_MIN_SAMPLES } from "@transmitracker/core";
import {
  buildColombiaCalendarPreview,
  getIsoDateWeekdayInfo,
  HolidayOverrideDateSchema,
  HolidayOverridePayloadSchema,
  MAX_HOLIDAY_REASON_LENGTH
} from "../dist/lib/holidays.js";
import {
  SIMULATION_ANCHOR_DATES,
  buildCalibrationLookupRecord,
  buildProfileLookupRecord,
  buildSchedulerLegsFromRecords,
  computeLeaveTimeDelta,
  computeSimulatorBaselineSchedule,
  formatSignedMinutes,
  isCommuteActiveOnDay,
  parsePersistedForwardEtaResult,
  parsePersistedScheduleResult,
  parseSimulatorQueryParams,
  resolveSimulationServiceDate,
  resolveSimulatorBaselineContext,
  simulateCommuteSchedule,
  simulateForwardEta,
  summarizeCalibrationDashboard
} from "../dist/lib/plans.js";

describe("@transmitracker/web US-011 holiday overrides, dry-run simulator, and calibration helpers", () => {
  it("validates holiday_overrides payloads with Zod (valid, invalid date, reason length bounds)", () => {
    const valid = HolidayOverridePayloadSchema.safeParse({
      holidayDate: " 2026-07-13 ",
      isHoliday: false,
      cicloviaOverride: false,
      reason: "  Law 2578/2026 regular service override  ",
      originalHolidayDate: ""
    });

    assert.equal(valid.success, true);
    if (valid.success) {
      assert.equal(valid.data.holidayDate, "2026-07-13");
      assert.equal(valid.data.isHoliday, false);
      assert.equal(valid.data.cicloviaOverride, false);
      assert.equal(valid.data.reason, "Law 2578/2026 regular service override");
      assert.equal(valid.data.originalHolidayDate, null);
    }

    // Valid nullable cicloviaOverride (auto mode)
    const validAuto = HolidayOverridePayloadSchema.safeParse({
      holidayDate: "2026-12-24",
      isHoliday: true,
      cicloviaOverride: null,
      reason: "Special holiday schedule"
    });
    assert.equal(validAuto.success, true);
    if (validAuto.success) {
      assert.equal(validAuto.data.cicloviaOverride, null);
    }

    // Reject invalid date format
    const badFormat = HolidayOverridePayloadSchema.safeParse({
      holidayDate: "13/07/2026",
      isHoliday: true,
      cicloviaOverride: null,
      reason: "Invalid format"
    });
    assert.equal(badFormat.success, false);

    // Reject impossible calendar date
    const impossibleDate = HolidayOverrideDateSchema.safeParse("2026-02-30");
    assert.equal(impossibleDate.success, false);

    // Reject empty/whitespace-only reason
    const emptyReason = HolidayOverridePayloadSchema.safeParse({
      holidayDate: "2026-07-13",
      isHoliday: true,
      cicloviaOverride: null,
      reason: "    "
    });
    assert.equal(emptyReason.success, false);

    // Reject overlong reason (> MAX_HOLIDAY_REASON_LENGTH)
    const longReason = HolidayOverridePayloadSchema.safeParse({
      holidayDate: "2026-07-13",
      isHoliday: true,
      cicloviaOverride: null,
      reason: "x".repeat(MAX_HOLIDAY_REASON_LENGTH + 1)
    });
    assert.equal(longReason.success, false);
  });

  it("merges getColombiaHolidays(2026) including Law 2578/2026 with custom DB overrides", () => {
    const dbOverrides = [
      {
        holiday_date: "2026-07-13",
        is_holiday: false,
        reason: "Force regular weekday service for testing",
        ciclovia_override: false
      }
    ];

    const preview2026 = buildColombiaCalendarPreview(2026, dbOverrides);
    assert.equal(preview2026.length, 19);

    // July 9, 2026 is a Thursday -> shifted to Monday 2026-07-13 under Law 2578/2026
    const law2578Row = preview2026.find((row) => row.isLaw2578);
    assert.ok(law2578Row, "Expected Law 2578/2026 entry in 2026 holiday preview");
    assert.equal(law2578Row.date, "2026-07-13");
    assert.equal(law2578Row.weekdayShort, "Mon");
    assert.equal(law2578Row.rule, "law_2578");
    assert.equal(law2578Row.ruleLabel, "Law 2578/2026");
    assert.equal(law2578Row.isOverridden, true);
    assert.equal(law2578Row.effectiveIsHoliday, false);
    assert.equal(law2578Row.effectiveDayGroup, "weekday");
    assert.equal(law2578Row.effectiveCicloviaActive, false);

    // Non-overridden statutory holiday retains sunday_holiday + Ciclovia ON
    const independenceRow = preview2026.find((row) => row.date === "2026-07-20");
    assert.ok(independenceRow);
    assert.equal(independenceRow.isOverridden, false);
    assert.equal(independenceRow.effectiveDayGroup, "sunday_holiday");
    assert.equal(independenceRow.effectiveCicloviaActive, true);
    assert.equal(getIsoDateWeekdayInfo("2026-07-20").shortLabel, "Mon");
  });

  it("simulates deterministic backward schedules across dayGroup, Ciclovia, and calibration toggles", () => {
    const legRecords = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        commute_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        seq: 1,
        leg_type: "walk",
        route_id: null,
        origin_stop_id: null,
        dest_stop_id: null,
        default_minutes: "5.00",
        cv_h_prior: null,
        initial_bias_min: null,
        ciclovia_surcharge_min: null
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        commute_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        seq: 2,
        leg_type: "transit",
        route_id: "R-H635",
        origin_stop_id: "S-ORIG",
        dest_stop_id: "S-DEST",
        default_minutes: "25.00",
        cv_h_prior: "0.50",
        initial_bias_min: "1.00",
        ciclovia_surcharge_min: "6.00"
      }
    ];

    const routesById = {
      "R-H635": {
        route_id: "R-H635",
        short_name: "HK635",
        system: "zonal_urbano"
      }
    };
    const stopsById = {
      "S-ORIG": { stop_id: "S-ORIG", code: "001A", name: "Portal Usme" },
      "S-DEST": { stop_id: "S-DEST", code: "002B", name: "Calle 72" }
    };

    const builtLegs = buildSchedulerLegsFromRecords(legRecords, routesById, stopsById);
    assert.equal(builtLegs.ok, true);
    if (!builtLegs.ok) {
      return;
    }

    const profiles = buildProfileLookupRecord([
      {
        route_id: "R-H635",
        origin_stop_id: "S-ORIG",
        dest_stop_id: "S-DEST",
        day_group: "weekday",
        hour_bucket: 8,
        sched_headway_min: "8.00",
        sched_runtime_min: "24.00",
        first_dep_sec: 18000,
        last_dep_sec: 82800,
        operates: true
      },
      {
        route_id: "R-H635",
        origin_stop_id: "S-ORIG",
        dest_stop_id: "S-DEST",
        day_group: "weekday",
        hour_bucket: 9,
        sched_headway_min: "8.00",
        sched_runtime_min: "24.00",
        first_dep_sec: 18000,
        last_dep_sec: 82800,
        operates: true
      },
      {
        route_id: "R-H635",
        origin_stop_id: "S-ORIG",
        dest_stop_id: "S-DEST",
        day_group: "sunday_holiday",
        hour_bucket: 8,
        sched_headway_min: "12.00",
        sched_runtime_min: "22.00",
        first_dep_sec: 21600,
        last_dep_sec: 79200,
        operates: true
      },
      {
        route_id: "R-H635",
        origin_stop_id: "S-ORIG",
        dest_stop_id: "S-DEST",
        day_group: "sunday_holiday",
        hour_bucket: 9,
        sched_headway_min: "12.00",
        sched_runtime_min: "22.00",
        first_dep_sec: 21600,
        last_dep_sec: 79200,
        operates: true
      }
    ]);

    const calibrations = buildCalibrationLookupRecord([
      {
        leg_id: "22222222-2222-4222-8222-222222222222",
        day_group: "weekday",
        hour_bucket: 8,
        n_valid: 8,
        ewma_bias_min: "4.50",
        robust_sigma_min: "2.20",
        rolling_p85_min: "31.00",
        updated_at: "2026-12-06T12:00:00Z"
      },
      {
        leg_id: "22222222-2222-4222-8222-222222222222",
        day_group: "weekday",
        hour_bucket: 9,
        n_valid: 8,
        ewma_bias_min: "4.50",
        robust_sigma_min: "2.20",
        rolling_p85_min: "31.00",
        updated_at: "2026-12-06T12:00:00Z"
      }
    ]);

    // 1. Weekday with empirical calibration enabled
    const weekdayCalibrated = simulateCommuteSchedule({
      legs: builtLegs.legs,
      profileLookup: profiles,
      calibrationLookup: calibrations,
      targetArrivalSec: 9 * 3600,
      dayGroup: "weekday",
      cicloviaActive: false,
      safetyMarginMin: 5,
      zSkew: 1.4,
      useCalibration: true
    });

    assert.equal(weekdayCalibrated.mode, "calibrated_schedule");
    assert.ok(weekdayCalibrated.recommendedLeaveClock);
    assert.ok(weekdayCalibrated.reliabilityBufferMin > 0);
    assert.equal(weekdayCalibrated.safetyMarginMin, 5);
    assert.equal(weekdayCalibrated.legs[1]?.usedCalibrationBias, true);
    assert.equal(weekdayCalibrated.legs[1]?.usedCalibrationSigma, true);
    assert.equal(weekdayCalibrated.legs[1]?.biasMin, 4.5);

    // 2. Same weekday with Force Theoretical Prior toggle
    const weekdayTheoretical = simulateCommuteSchedule({
      legs: builtLegs.legs,
      profileLookup: profiles,
      calibrationLookup: calibrations,
      targetArrivalSec: 9 * 3600,
      dayGroup: "weekday",
      cicloviaActive: false,
      safetyMarginMin: 5,
      zSkew: 1.4,
      useCalibration: false
    });

    assert.equal(weekdayTheoretical.mode, "theoretical_schedule");
    assert.equal(weekdayTheoretical.legs[1]?.usedCalibrationBias, false);
    assert.equal(weekdayTheoretical.legs[1]?.usedCalibrationSigma, false);
    assert.equal(weekdayTheoretical.legs[1]?.biasMin, 1.0);

    // Leaving earlier with +4.5m empirical bias vs +1.0m prior
    const calibDelta = computeLeaveTimeDelta(weekdayTheoretical, weekdayCalibrated);
    assert.equal(calibDelta.direction, "later");
    assert.ok((calibDelta.deltaMin ?? 0) > 0);

    // 3. Sunday/Holiday with Ciclovia ON vs OFF (09:00 arrival puts boarding inside 07:00-14:00)
    const sundayCicloviaOn = simulateCommuteSchedule({
      legs: builtLegs.legs,
      profileLookup: profiles,
      calibrationLookup: calibrations,
      targetArrivalSec: 9 * 3600,
      dayGroup: "sunday_holiday",
      cicloviaActive: true,
      safetyMarginMin: 5,
      zSkew: 1.4,
      useCalibration: false
    });
    const sundayCicloviaOff = simulateCommuteSchedule({
      legs: builtLegs.legs,
      profileLookup: profiles,
      calibrationLookup: calibrations,
      targetArrivalSec: 9 * 3600,
      dayGroup: "sunday_holiday",
      cicloviaActive: false,
      safetyMarginMin: 5,
      zSkew: 1.4,
      useCalibration: false
    });

    assert.equal(sundayCicloviaOn.legs[1]?.cicloviaApplied, true);
    assert.equal(sundayCicloviaOn.legs[1]?.cicloviaSurchargeMin, 6);
    assert.equal(sundayCicloviaOff.legs[1]?.cicloviaApplied, false);
    assert.equal(sundayCicloviaOff.legs[1]?.cicloviaSurchargeMin, 0);
    assert.ok(sundayCicloviaOn.totalBudgetedMin > sundayCicloviaOff.totalBudgetedMin);

    // 4. Persisted breakdown_json round-trip parsing (object and stringified JSON)
    const parsedFromObj = parsePersistedScheduleResult(weekdayCalibrated);
    const parsedFromString = parsePersistedScheduleResult(JSON.stringify(weekdayCalibrated));
    assert.ok(parsedFromObj);
    assert.ok(parsedFromString);
    assert.equal(parsedFromObj.recommendedLeaveClock, weekdayCalibrated.recommendedLeaveClock);
    assert.equal(parsedFromString.recommendedLeaveClock, weekdayCalibrated.recommendedLeaveClock);
    assert.equal(parsePersistedScheduleResult({ invalid: true }), null);

    // Day-mask & formatting checks
    assert.equal(isCommuteActiveOnDay(62, 1), true);
    assert.equal(isCommuteActiveOnDay(62, 0), false);
    assert.equal(formatSignedMinutes(2.34), "+2.3m");
    assert.equal(formatSignedMinutes(-1.26), "-1.3m");
    assert.equal(formatSignedMinutes(-0.01), "0.0m");
  });

  it("aggregates calibration state readiness and observation status counts accurately", () => {
    const transitLegIds = ["leg-cal", "leg-warm", "leg-cold"];
    const calibrationStates = [
      { leg_id: "leg-cal", n_valid: CALIBRATION_SIGMA_MIN_SAMPLES },
      { leg_id: "leg-cal", n_valid: 2 },
      { leg_id: "leg-warm", n_valid: CALIBRATION_SIGMA_MIN_SAMPLES - 1 }
    ];
    const observations = [
      { status: "accepted" },
      { status: "accepted" },
      { status: "clamped" },
      { status: "rejected_outlier" },
      { status: "accepted" }
    ];

    const summary = summarizeCalibrationDashboard(
      transitLegIds,
      calibrationStates,
      observations,
      12
    );

    assert.equal(summary.totalTransitLegs, 3);
    assert.equal(summary.calibratedLegsCount, 1);
    assert.equal(summary.warmingLegsCount, 1);
    assert.equal(summary.theoreticalOnlyLegsCount, 1);
    assert.equal(summary.minSamplesThreshold, CALIBRATION_SIGMA_MIN_SAMPLES);
    assert.equal(summary.totalObservationsCount, 12);
    assert.deepEqual(summary.statusCounts, {
      accepted: 3,
      clamped: 1,
      rejected_outlier: 1
    });
  });

  it("US-012: propagates selected calendar date into computeBackwardSchedule outputs and inactive-service diagnostics", () => {
    const legRecords = [
      {
        id: "33333333-3333-4333-8333-333333333333",
        commute_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        seq: 1,
        leg_type: "transit",
        route_id: "R-GG536",
        origin_stop_id: "S-ORIG",
        dest_stop_id: "S-DEST",
        default_minutes: "30.00",
        cv_h_prior: null,
        initial_bias_min: null,
        ciclovia_surcharge_min: "5.00"
      }
    ];
    const routesById = {
      "R-GG536": {
        route_id: "R-GG536",
        short_name: "GG536",
        system: "zonal_urbano"
      }
    };
    const stopsById = {
      "S-ORIG": { stop_id: "S-ORIG", code: "100A", name: "Bosa" },
      "S-DEST": { stop_id: "S-DEST", code: "200B", name: "Portal Sur" }
    };

    const builtLegs = buildSchedulerLegsFromRecords(legRecords, routesById, stopsById);
    assert.equal(builtLegs.ok, true);
    if (!builtLegs.ok) {
      return;
    }

    // 1. Selected date 2026-12-07 (Monday -> weekday) matches active dayGroup:
    //    diagnostics MUST report "on 2026-12-07", NOT hardcoded "2026-03-11".
    const dateMatch = resolveSimulationServiceDate({
      selectedServiceDate: "2026-12-07",
      dayGroup: "weekday"
    });
    assert.deepEqual(dateMatch, {
      effectiveServiceDate: "2026-12-07",
      isSyntheticRepresentativeDate: false,
      reason: "selected_date"
    });

    const missingProfileOnSelectedDate = simulateCommuteSchedule({
      legs: builtLegs.legs,
      profileLookup: {},
      calibrationLookup: {},
      targetArrivalSec: 9 * 3600,
      dayGroup: "weekday",
      cicloviaActive: false,
      safetyMarginMin: 5,
      zSkew: 1.4,
      useCalibration: true,
      serviceDate: "2026-12-07"
    });

    assert.equal(missingProfileOnSelectedDate.mode, "inactive_service");
    assert.equal(missingProfileOnSelectedDate.serviceDay.serviceDate, "2026-12-07");
    assert.equal(missingProfileOnSelectedDate.serviceDay.dayGroup, "weekday");
    assert.equal(missingProfileOnSelectedDate.inactiveReasons.length, 1);
    assert.ok(
      missingProfileOnSelectedDate.inactiveReasons[0]?.message.includes("on 2026-12-07"),
      `Expected diagnostic to mention selected date 2026-12-07, got: ${missingProfileOnSelectedDate.inactiveReasons[0]?.message}`
    );
    assert.equal(
      missingProfileOnSelectedDate.inactiveReasons[0]?.message.includes(
        SIMULATION_ANCHOR_DATES.weekday
      ),
      false
    );

    // 2. Selected statutory holiday 2026-12-08 (Immaculate Conception -> sunday_holiday)
    //    retains exact date even when Ciclovia is manually toggled OFF.
    const holidayWithCicloviaOff = simulateCommuteSchedule({
      legs: builtLegs.legs,
      profileLookup: {},
      calibrationLookup: {},
      targetArrivalSec: 9 * 3600,
      dayGroup: "sunday_holiday",
      cicloviaActive: false,
      safetyMarginMin: 5,
      zSkew: 1.4,
      useCalibration: false,
      serviceDate: "2026-12-08"
    });
    assert.equal(holidayWithCicloviaOff.serviceDay.serviceDate, "2026-12-08");
    assert.equal(holidayWithCicloviaOff.serviceDay.dayGroup, "sunday_holiday");
    assert.equal(holidayWithCicloviaOff.serviceDay.defaultCicloviaActive, false);
    assert.ok(
      holidayWithCicloviaOff.inactiveReasons[0]?.message.includes("on 2026-12-08")
    );

    // 3. Explicit dayGroup override differing from selected calendar date falls back
    //    to synthetic representative date and flags isSyntheticRepresentativeDate = true.
    const overrideResolution = resolveSimulationServiceDate({
      selectedServiceDate: "2026-12-07",
      dayGroup: "saturday"
    });
    assert.deepEqual(overrideResolution, {
      effectiveServiceDate: SIMULATION_ANCHOR_DATES.saturday,
      isSyntheticRepresentativeDate: true,
      reason: "day_group_override"
    });

    const overrideSimulation = simulateCommuteSchedule({
      legs: builtLegs.legs,
      profileLookup: {},
      calibrationLookup: {},
      targetArrivalSec: 9 * 3600,
      dayGroup: "saturday",
      cicloviaActive: false,
      safetyMarginMin: 5,
      zSkew: 1.4,
      useCalibration: false,
      serviceDate: "2026-12-07"
    });
    assert.equal(overrideSimulation.serviceDay.serviceDate, SIMULATION_ANCHOR_DATES.saturday);
    assert.equal(overrideSimulation.serviceDay.dayGroup, "saturday");

    // 4. Cleared calendar date falls back to synthetic representative date
    const clearedResolution = resolveSimulationServiceDate({
      selectedServiceDate: "",
      dayGroup: "weekday"
    });
    assert.deepEqual(clearedResolution, {
      effectiveServiceDate: SIMULATION_ANCHOR_DATES.weekday,
      isSyntheticRepresentativeDate: true,
      reason: "empty_date"
    });
  });

  it("US-019: simulates Forward ETA across calibration, Ciclovia, rollover, and late-night cutoff", () => {
    const legRecords = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        commute_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        seq: 1,
        leg_type: "walk",
        route_id: null,
        origin_stop_id: null,
        dest_stop_id: null,
        default_minutes: "5.00",
        cv_h_prior: null,
        initial_bias_min: null,
        ciclovia_surcharge_min: null
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        commute_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        seq: 2,
        leg_type: "transit",
        route_id: "R-H635",
        origin_stop_id: "S-ORIG",
        dest_stop_id: "S-DEST",
        default_minutes: "25.00",
        cv_h_prior: "0.50",
        initial_bias_min: "1.00",
        ciclovia_surcharge_min: "6.00"
      }
    ];
    const routesById = {
      "R-H635": {
        route_id: "R-H635",
        short_name: "HK635",
        system: "zonal_urbano"
      }
    };
    const stopsById = {
      "S-ORIG": { stop_id: "S-ORIG", code: "001A", name: "Portal Usme" },
      "S-DEST": { stop_id: "S-DEST", code: "002B", name: "Calle 72" }
    };

    const builtLegs = buildSchedulerLegsFromRecords(legRecords, routesById, stopsById);
    assert.equal(builtLegs.ok, true);
    if (!builtLegs.ok) {
      return;
    }

    const profiles = buildProfileLookupRecord([
      {
        route_id: "R-H635",
        origin_stop_id: "S-ORIG",
        dest_stop_id: "S-DEST",
        day_group: "weekday",
        hour_bucket: 8,
        sched_headway_min: "8.00",
        sched_runtime_min: "24.00",
        first_dep_sec: 18000,
        last_dep_sec: 82800,
        operates: true
      },
      {
        route_id: "R-H635",
        origin_stop_id: "S-ORIG",
        dest_stop_id: "S-DEST",
        day_group: "sunday_holiday",
        hour_bucket: 8,
        sched_headway_min: "12.00",
        sched_runtime_min: "22.00",
        first_dep_sec: 21600,
        last_dep_sec: 79200,
        operates: true
      }
    ]);

    const calibrations = buildCalibrationLookupRecord([
      {
        leg_id: "22222222-2222-4222-8222-222222222222",
        day_group: "weekday",
        hour_bucket: 8,
        n_valid: 7,
        ewma_bias_min: "4.00",
        robust_sigma_min: "2.50",
        rolling_p85_min: "31.00",
        updated_at: "2026-12-06T12:00:00Z"
      }
    ]);

    const forwardCalibrated = simulateForwardEta({
      legs: builtLegs.legs,
      profileLookup: profiles,
      calibrationLookup: calibrations,
      departureSec: 8 * 3600,
      dayGroup: "weekday",
      cicloviaActive: false,
      safetyMarginMin: 5,
      zSkew: 1.4,
      useCalibration: true,
      serviceDate: "2026-12-07"
    });

    assert.equal(forwardCalibrated.mode, "calibrated");
    assert.equal(forwardCalibrated.departureClock, "08:00");
    assert.ok(forwardCalibrated.expectedArrivalClock);
    assert.ok(forwardCalibrated.bufferedArrivalClock);
    assert.ok(forwardCalibrated.safeArrivalClock);
    assert.ok(forwardCalibrated.totalBudgetMin > forwardCalibrated.totalExpectedMin);
    assert.equal(forwardCalibrated.legs[1]?.usedCalibrationBias, true);

    const forwardTheoretical = simulateForwardEta({
      legs: builtLegs.legs,
      profileLookup: profiles,
      calibrationLookup: calibrations,
      departureSec: 8 * 3600,
      dayGroup: "weekday",
      cicloviaActive: false,
      safetyMarginMin: 5,
      zSkew: 1.4,
      useCalibration: false,
      serviceDate: "2026-12-07"
    });
    assert.equal(forwardTheoretical.mode, "theoretical");
    assert.ok(forwardCalibrated.totalExpectedMin > forwardTheoretical.totalExpectedMin);

    // Sunday Ciclovia ON adds +6m to zonal leg
    const sundayOn = simulateForwardEta({
      legs: builtLegs.legs,
      profileLookup: profiles,
      calibrationLookup: calibrations,
      departureSec: 8 * 3600,
      dayGroup: "sunday_holiday",
      cicloviaActive: true,
      safetyMarginMin: 5,
      zSkew: 1.4,
      useCalibration: false,
      serviceDate: "2026-12-06"
    });
    const sundayOff = simulateForwardEta({
      legs: builtLegs.legs,
      profileLookup: profiles,
      calibrationLookup: calibrations,
      departureSec: 8 * 3600,
      dayGroup: "sunday_holiday",
      cicloviaActive: false,
      safetyMarginMin: 5,
      zSkew: 1.4,
      useCalibration: false,
      serviceDate: "2026-12-06"
    });
    assert.equal(sundayOn.legs[1]?.cicloviaApplied, true);
    assert.equal(sundayOff.legs[1]?.cicloviaApplied, false);
    assert.ok(sundayOn.totalExpectedMin > sundayOff.totalExpectedMin);

    // Late-night cutoff at 23:30 produces inactive_service with date + hour diagnostic
    const lateCutoff = simulateForwardEta({
      legs: builtLegs.legs,
      profileLookup: profiles,
      calibrationLookup: calibrations,
      departureSec: 23 * 3600 + 30 * 60,
      dayGroup: "weekday",
      cicloviaActive: false,
      safetyMarginMin: 5,
      zSkew: 1.4,
      useCalibration: true,
      serviceDate: "2026-12-07"
    });
    assert.equal(lateCutoff.mode, "inactive_service");
    assert.equal(lateCutoff.expectedArrivalClock, null);
    assert.equal(lateCutoff.inactiveReasons.length, 1);
    assert.ok(lateCutoff.inactiveReasons[0]?.message.includes("HK635"));
    assert.ok(lateCutoff.inactiveReasons[0]?.message.includes("2026-12-07"));
  });

  it("US-019: resolves active weekday baseline on non-scheduled Sunday so delta comparisons stay meaningful", () => {
    // 2026-12-06 is Sunday; Mon-Fri commute (mask 62) advances to Monday 2026-12-07 (regular weekday)
    const sundayContext = resolveSimulatorBaselineContext({
      todayIsoDate: "2026-12-06",
      activeDaysMask: 62
    });
    assert.equal(sundayContext.usedFallbackScheduledDay, true);
    assert.equal(sundayContext.serviceDate, "2026-12-07");
    assert.equal(sundayContext.dayGroup, "weekday");
    assert.equal(sundayContext.cicloviaActive, false);

    // 2026-07-12 is Sunday and 2026-07-13 is statutory Law 2578 holiday -> skips to Tuesday 2026-07-14
    const holidaySkipContext = resolveSimulatorBaselineContext({
      todayIsoDate: "2026-07-12",
      activeDaysMask: 62
    });
    assert.equal(holidaySkipContext.usedFallbackScheduledDay, true);
    assert.equal(holidaySkipContext.serviceDate, "2026-07-14");
    assert.equal(holidaySkipContext.dayGroup, "weekday");

    // Regular scheduled weekday stays on today
    const tuesdayContext = resolveSimulatorBaselineContext({
      todayIsoDate: "2026-09-15",
      activeDaysMask: 62
    });
    assert.equal(tuesdayContext.usedFallbackScheduledDay, false);
    assert.equal(tuesdayContext.serviceDate, "2026-09-15");
    assert.equal(tuesdayContext.dayGroup, "weekday");

    // End-to-end baseline delta check on Sunday for a weekday-only route
    const builtLegs = buildSchedulerLegsFromRecords(
      [
        {
          id: "44444444-4444-4444-8444-444444444444",
          commute_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          seq: 1,
          leg_type: "transit",
          route_id: "R-B11",
          origin_stop_id: "S1",
          dest_stop_id: "S2",
          default_minutes: "20.00",
          cv_h_prior: null,
          initial_bias_min: null,
          ciclovia_surcharge_min: null
        }
      ],
      { "R-B11": { route_id: "R-B11", short_name: "B11", system: "troncal" } },
      {
        S1: { stop_id: "S1", code: "1", name: "Portal Sur" },
        S2: { stop_id: "S2", code: "2", name: "Calle 72" }
      }
    );
    assert.equal(builtLegs.ok, true);
    if (!builtLegs.ok) {
      return;
    }

    // Profiles exist ONLY for weekday (not sunday_holiday)
    const weekdayOnlyProfiles = buildProfileLookupRecord([
      {
        route_id: "R-B11",
        origin_stop_id: "S1",
        dest_stop_id: "S2",
        day_group: "weekday",
        hour_bucket: 8,
        sched_headway_min: "6.00",
        sched_runtime_min: "20.00",
        first_dep_sec: 18000,
        last_dep_sec: 82800,
        operates: true
      },
      {
        route_id: "R-B11",
        origin_stop_id: "S1",
        dest_stop_id: "S2",
        day_group: "weekday",
        hour_bucket: 9,
        sched_headway_min: "6.00",
        sched_runtime_min: "20.00",
        first_dep_sec: 18000,
        last_dep_sec: 82800,
        operates: true
      }
    ]);

    // Opened on Sunday (2026-12-06) with Mon-Fri mask 62 -> baseline resolves to active weekday
    const baseline = computeSimulatorBaselineSchedule({
      legs: builtLegs.legs,
      profileLookup: weekdayOnlyProfiles,
      calibrationLookup: {},
      baselineTargetArrivalSec: 9 * 3600,
      baselineDayGroup: "sunday_holiday",
      baselineCicloviaActive: true,
      baselineSafetyMarginMin: 5,
      baselineZSkew: 1.4,
      baselineServiceDate: "2026-12-06",
      activeDaysMask: 62,
      selectedDayGroup: "weekday",
      selectedCicloviaActive: false,
      selectedServiceDate: "2026-12-07"
    });

    assert.equal(baseline.mode, "theoretical_schedule");
    assert.notEqual(baseline.recommendedLeaveClock, null);

    // Tweaking margin from 5m -> 10m produces exact -5.0m earlier delta instead of N/A
    const simulatedExtraMargin = simulateCommuteSchedule({
      legs: builtLegs.legs,
      profileLookup: weekdayOnlyProfiles,
      calibrationLookup: {},
      targetArrivalSec: 9 * 3600,
      dayGroup: "weekday",
      cicloviaActive: false,
      safetyMarginMin: 10,
      zSkew: 1.4,
      useCalibration: true,
      serviceDate: "2026-12-07"
    });

    const delta = computeLeaveTimeDelta(simulatedExtraMargin, baseline);
    assert.equal(delta.direction, "earlier");
    assert.equal(delta.deltaMin, -5);
    assert.equal(delta.label, "-5.0m earlier");
  });

  it("parses simulator URL query parameters cleanly (mode=forward, now=1, and invalid fallback to backward)", () => {
    assert.deepEqual(parseSimulatorQueryParams(undefined), {
      mode: "backward",
      leaveNow: false
    });
    assert.deepEqual(parseSimulatorQueryParams(null), {
      mode: "backward",
      leaveNow: false
    });
    assert.deepEqual(parseSimulatorQueryParams({}), {
      mode: "backward",
      leaveNow: false
    });
    assert.deepEqual(parseSimulatorQueryParams({ mode: "forward" }), {
      mode: "forward",
      leaveNow: false
    });
    assert.deepEqual(parseSimulatorQueryParams({ mode: "FORWARD", now: "1" }), {
      mode: "forward",
      leaveNow: true
    });
    assert.deepEqual(parseSimulatorQueryParams({ mode: ["forward", "backward"], now: ["1", "0"] }), {
      mode: "forward",
      leaveNow: true
    });
    assert.deepEqual(parseSimulatorQueryParams({ mode: "backward", now: "1" }), {
      mode: "backward",
      leaveNow: false
    });
    assert.deepEqual(parseSimulatorQueryParams({ mode: "invalid", now: "1" }), {
      mode: "backward",
      leaveNow: false
    });
    assert.deepEqual(parseSimulatorQueryParams({ mode: "forward", now: "0" }), {
      mode: "forward",
      leaveNow: false
    });
  });

  it("US-026: parses persisted ForwardEtaResult breakdown JSON (object and double-encoded string)", () => {
    const simulated = simulateForwardEta({
      legs: [{ seq: 1, legType: "walk", defaultMinutes: 12 }],
      profileLookup: {},
      calibrationLookup: {},
      departureSec: 3600,
      dayGroup: "weekday",
      cicloviaActive: false,
      safetyMarginMin: 5,
      zSkew: 1.4,
      useCalibration: false,
      serviceDate: "2026-12-07"
    });

    const parsedObj = parsePersistedForwardEtaResult({
      ...simulated,
      scheduleMode: "forward"
    });
    assert.ok(parsedObj);
    assert.equal(parsedObj.departureSec, 3600);
    assert.equal(parsedObj.departureClock, "01:00");
    assert.equal(parsedObj.expectedArrivalClock, "01:12");

    const parsedDoubleEncoded = parsePersistedForwardEtaResult(
      JSON.stringify(JSON.stringify({ ...simulated, scheduleMode: "forward" }))
    );
    assert.ok(parsedDoubleEncoded);
    assert.equal(parsedDoubleEncoded.expectedArrivalClock, "01:12");
    assert.equal(parsePersistedForwardEtaResult({ invalid: true }), null);
  });
});
