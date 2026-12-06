import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CICLOVIA_END_SEC,
  CICLOVIA_START_SEC,
  DayGroupSchema,
  HolidayOverrideSchema,
  computeEasterSunday,
  getColombiaHolidays,
  isCicloviaWindowActive,
  nextMonday,
  resolveServiceDay,
  type HolidayOverride
} from "./holidays.js";

describe("Colombian holiday engine and service day resolver", () => {
  it("computes Easter Sunday and nextMonday (Ley Emiliani) deterministically", () => {
    assert.equal(computeEasterSunday(2026), "2026-04-05");
    assert.equal(computeEasterSunday(2027), "2027-03-28");

    // Already Monday -> unchanged
    assert.equal(nextMonday("2026-07-13"), "2026-07-13");
    // Sunday -> next day (Monday)
    assert.equal(nextMonday("2026-07-12"), "2026-07-13");
    // Thursday -> upcoming Monday
    assert.equal(nextMonday("2026-07-09"), "2026-07-13");
    // Saturday -> +2 days (Monday)
    assert.equal(nextMonday("2026-08-15"), "2026-08-17");
  });

  it("returns all 19 official Colombian holidays for 2026 in chronological order", () => {
    const holidays = getColombiaHolidays(2026);
    assert.equal(holidays.length, 19);

    assert.deepEqual(
      holidays.map((h) => h.date),
      [
        "2026-01-01", // New Year's Day
        "2026-01-12", // Epiphany (Jan 6 Tue -> Mon Jan 12)
        "2026-03-23", // Saint Joseph's Day (Mar 19 Thu -> Mon Mar 23)
        "2026-04-02", // Maundy Thursday (Easter 2026-04-05 - 3d)
        "2026-04-03", // Good Friday (Easter 2026-04-05 - 2d)
        "2026-05-01", // Labour Day
        "2026-05-18", // Ascension of Jesus (Easter + 43d)
        "2026-06-08", // Corpus Christi (Easter + 64d)
        "2026-06-15", // Sacred Heart (Easter + 71d)
        "2026-06-29", // Saint Peter and Saint Paul (Jun 29 Mon -> unchanged)
        "2026-07-13", // Law 2578 of 2026 (Jul 9 Thu -> Mon Jul 13)
        "2026-07-20", // Independence Day
        "2026-08-07", // Battle of Boyaca
        "2026-08-17", // Assumption of Mary (Aug 15 Sat -> Mon Aug 17)
        "2026-10-12", // Race Day (Oct 12 Mon -> unchanged)
        "2026-11-02", // All Saints' Day (Nov 1 Sun -> Mon Nov 2)
        "2026-11-16", // Independence of Cartagena (Nov 11 Wed -> Mon Nov 16)
        "2026-12-08", // Immaculate Conception
        "2026-12-25"  // Christmas Day
      ]
    );
  });

  it("returns all 19 official Colombian holidays for 2027 in chronological order", () => {
    const holidays = getColombiaHolidays(2027);
    assert.equal(holidays.length, 19);

    assert.deepEqual(
      holidays.map((h) => h.date),
      [
        "2027-01-01", // New Year's Day
        "2027-01-11", // Epiphany (Jan 6 Wed -> Mon Jan 11)
        "2027-03-22", // Saint Joseph's Day (Mar 19 Fri -> Mon Mar 22)
        "2027-03-25", // Maundy Thursday (Easter 2027-03-28 - 3d)
        "2027-03-26", // Good Friday (Easter 2027-03-28 - 2d)
        "2027-05-01", // Labour Day
        "2027-05-10", // Ascension of Jesus (Easter + 43d)
        "2027-05-31", // Corpus Christi (Easter + 64d)
        "2027-06-07", // Sacred Heart (Easter + 71d)
        "2027-07-05", // Saint Peter and Saint Paul (Jun 29 Tue -> Mon Jul 5)
        "2027-07-12", // Law 2578 of 2026 (Jul 9 Fri -> Mon Jul 12)
        "2027-07-20", // Independence Day
        "2027-08-07", // Battle of Boyaca
        "2027-08-16", // Assumption of Mary (Aug 15 Sun -> Mon Aug 16)
        "2027-10-18", // Race Day (Oct 12 Tue -> Mon Oct 18)
        "2027-11-01", // All Saints' Day (Nov 1 Mon -> unchanged)
        "2027-11-15", // Independence of Cartagena (Nov 11 Thu -> Mon Nov 15)
        "2027-12-08", // Immaculate Conception
        "2027-12-25"  // Christmas Day
      ]
    );
  });

  it("supports toggling includeLaw2578 and overriding 2026-07-13 via HolidayOverride", () => {
    const withoutLaw2578 = getColombiaHolidays(2026, { includeLaw2578: false });
    assert.equal(withoutLaw2578.length, 18);
    assert.equal(withoutLaw2578.some((h) => h.date === "2026-07-13"), false);

    // By default 2026-07-13 is a statutory holiday (Monday -> sunday_holiday)
    const statutoryDay = resolveServiceDay("2026-07-13");
    assert.equal(statutoryDay.dayGroup, "sunday_holiday");
    assert.equal(statutoryDay.isHoliday, true);
    assert.equal(statutoryDay.source, "statutory");
    assert.equal(statutoryDay.defaultCicloviaActive, true);

    // Override simulating a Constitutional Court ruling reversing Law 2578
    const courtOverride: HolidayOverride = HolidayOverrideSchema.parse({
      holidayDate: "2026-07-13",
      isHoliday: false,
      reason: "Constitutional Court ruling",
      cicloviaOverride: null
    });

    const overriddenDay = resolveServiceDay("2026-07-13", [courtOverride]);
    assert.equal(overriddenDay.dayOfWeek, 1);
    assert.equal(overriddenDay.dayGroup, "weekday");
    assert.equal(overriddenDay.isHoliday, false);
    assert.equal(overriddenDay.holidayName, null);
    assert.equal(overriddenDay.source, "override");
    assert.equal(overriddenDay.defaultCicloviaActive, false);
  });

  it("applies a custom civic holiday override on a weekday and flips dayGroup to sunday_holiday", () => {
    const regularTuesday = resolveServiceDay("2026-09-15");
    assert.equal(DayGroupSchema.parse(regularTuesday.dayGroup), "weekday");
    assert.equal(regularTuesday.isHoliday, false);
    assert.equal(regularTuesday.source, "regular");

    const civicHoliday: HolidayOverride = HolidayOverrideSchema.parse({
      holidayDate: "2026-09-15",
      isHoliday: true,
      reason: "Bogota Civic Day",
      cicloviaOverride: null
    });

    const resolved = resolveServiceDay("2026-09-15", [civicHoliday]);
    assert.equal(resolved.dayGroup, "sunday_holiday");
    assert.equal(resolved.isHoliday, true);
    assert.equal(resolved.holidayName, "Bogota Civic Day");
    assert.equal(resolved.source, "override");
    assert.equal(resolved.defaultCicloviaActive, true);
  });

  it("evaluates Ciclovia window boundaries and cicloviaOverride = false on a Sunday", () => {
    const sunday = resolveServiceDay("2026-07-12");
    assert.equal(sunday.dayOfWeek, 0);
    assert.equal(sunday.dayGroup, "sunday_holiday");
    assert.equal(sunday.defaultCicloviaActive, true);

    assert.equal(isCicloviaWindowActive(sunday, CICLOVIA_START_SEC - 1), false); // 06:59:59
    assert.equal(isCicloviaWindowActive(sunday, CICLOVIA_START_SEC), true);      // 07:00:00
    assert.equal(isCicloviaWindowActive(sunday, CICLOVIA_END_SEC - 1), true);    // 13:59:59
    assert.equal(isCicloviaWindowActive(sunday, CICLOVIA_END_SEC), false);       // 14:00:00

    const suspendedSunday = resolveServiceDay("2026-07-12", [
      {
        holidayDate: "2026-07-12",
        isHoliday: false,
        reason: "Ciclovia suspended for election day",
        cicloviaOverride: false
      }
    ]);
    assert.equal(suspendedSunday.dayGroup, "sunday_holiday");
    assert.equal(suspendedSunday.defaultCicloviaActive, false);
    assert.equal(isCicloviaWindowActive(suspendedSunday, CICLOVIA_START_SEC), false);
  });
});
