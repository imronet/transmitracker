import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  formatLocalClock,
  formatSecondsToClock,
  parseGtfsTimeToSeconds,
  secondsToHourBucket,
  toBogotaDateParts
} from "./time.js";

describe("GTFS extended time utilities", () => {
  it("parses valid standard and extended GTFS time strings", () => {
    assert.equal(parseGtfsTimeToSeconds("00:00:00"), 0);
    assert.equal(parseGtfsTimeToSeconds("07:05:09"), 25_509);
    assert.equal(parseGtfsTimeToSeconds("23:59:59"), 86_399);
    assert.equal(parseGtfsTimeToSeconds("24:00:00"), 86_400);
    assert.equal(parseGtfsTimeToSeconds("25:30:00"), 91_800);
    assert.equal(parseGtfsTimeToSeconds("25:30:15"), 91_815);
    assert.equal(parseGtfsTimeToSeconds(" 05:00:00 "), 18_000);
  });

  it("rejects malformed, negative, or out-of-range GTFS time strings", () => {
    const invalidInputs = [
      "",
      "-01:00:00",
      "12:60:00",
      "12:00:60",
      "12:5:00",
      "12:00",
      "ab:cd:ef",
      "12:00:00.5"
    ];

    for (const raw of invalidInputs) {
      assert.throws(() => parseGtfsTimeToSeconds(raw), `Expected failure for "${raw}"`);
    }
  });

  it("formats seconds to extended HH:MM:SS and modulo-24h local HH:MM", () => {
    assert.equal(formatSecondsToClock(0), "00:00:00");
    assert.equal(formatSecondsToClock(86_399), "23:59:59");
    assert.equal(formatSecondsToClock(86_400), "24:00:00");
    assert.equal(formatSecondsToClock(91_815), "25:30:15");

    assert.equal(formatLocalClock(0), "00:00");
    assert.equal(formatLocalClock(86_399), "23:59");
    assert.equal(formatLocalClock(86_400), "00:00");
    assert.equal(formatLocalClock(91_815), "01:30");

    assert.throws(() => formatSecondsToClock(-1));
    assert.throws(() => formatSecondsToClock(1.5));
    assert.throws(() => formatLocalClock(-1));
  });

  it("maps seconds into hour buckets 0..23 wrapping extended hours", () => {
    assert.equal(secondsToHourBucket(0), 0);
    assert.equal(secondsToHourBucket(3_599), 0);
    assert.equal(secondsToHourBucket(3_600), 1);
    assert.equal(secondsToHourBucket(86_399), 23);
    assert.equal(secondsToHourBucket(86_400), 0);
    assert.equal(secondsToHourBucket(91_815), 1);

    assert.throws(() => secondsToHourBucket(-1));
    assert.throws(() => secondsToHourBucket(Number.NaN));
  });

  it("converts UTC instants to America/Bogota (UTC-5) independent of host timezone", () => {
    // 2026-07-13T04:59:59Z is still 2026-07-12 23:59:59 in Bogota (Sunday, dayOfWeek = 0)
    const justBeforeMidnight = toBogotaDateParts(new Date("2026-07-13T04:59:59.000Z"));
    assert.deepEqual(justBeforeMidnight, {
      year: 2026,
      month: 7,
      day: 12,
      isoDate: "2026-07-12",
      dayOfWeek: 0,
      secondsOfDay: 86_399
    });

    // 2026-07-13T05:00:00Z is 2026-07-13 00:00:00 in Bogota (Monday, dayOfWeek = 1)
    const exactMidnight = toBogotaDateParts(new Date("2026-07-13T05:00:00.000Z"));
    assert.deepEqual(exactMidnight, {
      year: 2026,
      month: 7,
      day: 13,
      isoDate: "2026-07-13",
      dayOfWeek: 1,
      secondsOfDay: 0
    });

    assert.throws(() => toBogotaDateParts(new Date("invalid")));
  });
});
