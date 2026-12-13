import assert from "node:assert/strict";
import test from "node:test";

import { buildMonthlyCalendarGrid } from "../dist/lib/holidays.js";
import { createTranslator } from "../dist/lib/i18n/index.js";
import {
  formatHumanInactiveReason,
  summarizeCalibrationLegInsight
} from "../dist/lib/ux-copy.js";
import { RELEASE_STAGE, RELEASE_STAGE_LABEL, WEB_VERSION } from "../dist/lib/version.js";

test("buildMonthlyCalendarGrid aligns Monday-to-Sunday and classifies holidays, Ciclovia, and overrides", () => {
  const overrides = [
    {
      holiday_date: "2026-07-20",
      is_holiday: false,
      reason: "Special workday override",
      ciclovia_override: false
    },
    {
      holiday_date: "2026-07-15",
      is_holiday: true,
      reason: "Personal day off",
      ciclovia_override: true
    }
  ];

  const cells = buildMonthlyCalendarGrid(2026, 7, overrides, "2026-07-15");
  assert.equal(cells.length % 7, 0);
  assert.ok(cells.length >= 35 && cells.length <= 42);
  // First column must always be Monday (dayOfWeek === 1)
  assert.equal(cells[0].dayOfWeek, 1);
  // Last column must always be Sunday (dayOfWeek === 0)
  assert.equal(cells[cells.length - 1].dayOfWeek, 0);

  // July 20, 2026 is Colombia Independence Day, overridden to regular workday
  const july20 = cells.find((c) => c.isoDate === "2026-07-20");
  assert.ok(july20);
  assert.equal(july20.inCurrentMonth, true);
  assert.ok(july20.statutoryHolidayName);
  assert.ok(july20.override);
  assert.equal(july20.effectiveIsHoliday, false);
  assert.equal(july20.effectiveCicloviaActive, false);

  // July 15, 2026 is today and overridden to holiday + Ciclovia ON
  const july15 = cells.find((c) => c.isoDate === "2026-07-15");
  assert.ok(july15);
  assert.equal(july15.isToday, true);
  assert.equal(july15.effectiveIsHoliday, true);
  assert.equal(july15.effectiveCicloviaActive, true);
  assert.equal(july15.effectiveDayGroup, "sunday_holiday");

  // Sunday July 5, 2026 has default Ciclovia active
  const july5 = cells.find((c) => c.isoDate === "2026-07-05");
  assert.ok(july5);
  assert.equal(july5.dayOfWeek, 0);
  assert.equal(july5.effectiveCicloviaActive, true);
});

test("summarizeCalibrationLegInsight produces plain-language states and progress ratios", () => {
  const empty = summarizeCalibrationLegInsight([], 5);
  assert.equal(empty.kind, "empty");
  assert.equal(empty.progressRatio, 0);
  assert.equal(empty.isCalibrated, false);

  const learning = summarizeCalibrationLegInsight(
    [{ n_valid: 2, ewma_bias_min: 3.2, updated_at: "2026-07-10T12:00:00Z" }],
    5
  );
  assert.equal(learning.kind, "learning");
  assert.equal(learning.bestSamples, 2);
  assert.equal(learning.progressRatio, 0.4);
  assert.equal(learning.isCalibrated, false);

  const onSchedule = summarizeCalibrationLegInsight(
    [{ n_valid: 6, ewma_bias_min: 0.4, updated_at: "2026-07-10T12:00:00Z" }],
    5
  );
  assert.equal(onSchedule.kind, "on_schedule");
  assert.equal(onSchedule.progressRatio, 1);
  assert.equal(onSchedule.isCalibrated, true);

  const slower = summarizeCalibrationLegInsight(
    [{ n_valid: 7, ewma_bias_min: 4.1, updated_at: "2026-07-10T12:00:00Z" }],
    5
  );
  assert.equal(slower.kind, "slower");
  assert.equal(slower.roundedDeltaMin, 4);

  const faster = summarizeCalibrationLegInsight(
    [{ n_valid: 8, ewma_bias_min: -2.6, updated_at: "2026-07-10T12:00:00Z" }],
    5
  );
  assert.equal(faster.kind, "faster");
  assert.equal(faster.roundedDeltaMin, 3);
});

test("formatHumanInactiveReason maps internal codes to friendly ES and EN messages", () => {
  const tEs = createTranslator("es");
  const tEn = createTranslator("en");
  const legs = [{ seq: 2, routeShortName: "B11" }];

  const afterEs = formatHumanInactiveReason(
    { seq: 2, code: "after_last_departure", message: "raw internal debug" },
    legs,
    tEs
  );
  assert.ok(afterEs.includes("B11"));
  assert.equal(afterEs.includes("after_last_departure"), false);
  assert.equal(afterEs.includes("raw internal debug"), false);

  const afterEn = formatHumanInactiveReason(
    { seq: 2, code: "after_last_departure", message: "raw internal debug" },
    legs,
    tEn
  );
  assert.ok(afterEn.includes("B11"));
  assert.equal(afterEn.includes("after_last_departure"), false);

  const syncingEs = formatHumanInactiveReason(
    { seq: 2, code: "missing_profile", message: "no row in route_leg_profiles" },
    legs,
    tEs
  );
  assert.ok(syncingEs.includes("B11"));
  assert.equal(syncingEs.includes("route_leg_profiles"), false);
});

test("SemVer is synchronized at 0.6.0-beta.2 with BETA release stage", () => {
  assert.equal(WEB_VERSION, "0.6.0-beta.2");
  assert.equal(RELEASE_STAGE, "beta");
  assert.equal(RELEASE_STAGE_LABEL, "BETA");
});
