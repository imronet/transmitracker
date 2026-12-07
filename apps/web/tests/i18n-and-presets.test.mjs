import assert from "node:assert/strict";
import test from "node:test";

import {
  CommutePayloadSchema,
  DEFAULT_RELIABILITY_PRESET,
  presetToZSkew,
  RELIABILITY_PRESETS,
  RELIABILITY_PRESET_VALUES,
  zSkewToPreset
} from "../dist/lib/commutes.js";
import {
  DEFAULT_LOCALE,
  en,
  es,
  formatActiveDaysSummaryLocalized,
  LOCALE_COOKIE_NAME,
  parseLocale,
  parseLocaleFromCookieHeader,
  serializeLocaleCookie,
  translate
} from "../dist/lib/i18n/index.js";

function extractPlaceholders(value) {
  const matches = value.match(/\{[a-zA-Z0-9_]+\}/g) ?? [];
  return [...new Set(matches)].sort();
}

test("es and en dictionaries have 100% key parity, non-empty values, and matching placeholders", () => {
  const esKeys = Object.keys(es).sort();
  const enKeys = Object.keys(en).sort();

  assert.ok(esKeys.length > 0, "Expected non-empty es dictionary");
  assert.deepEqual(esKeys, enKeys, "es and en dictionaries must have identical key sets");

  for (const key of esKeys) {
    const esVal = es[key];
    const enVal = en[key];

    assert.equal(typeof esVal, "string", `es["${key}"] must be a string`);
    assert.equal(typeof enVal, "string", `en["${key}"] must be a string`);
    assert.ok(esVal.trim().length > 0, `es["${key}"] must not be empty`);
    assert.ok(enVal.trim().length > 0, `en["${key}"] must not be empty`);

    assert.deepEqual(
      extractPlaceholders(esVal),
      extractPlaceholders(enVal),
      `Interpolation placeholders mismatch for key "${key}"`
    );
  }
});

test("es and en dictionaries contain zero mojibake and zero emojis", () => {
  const emojiRegex = /\p{Extended_Pictographic}/u;

  for (const [locale, dict] of [
    ["es", es],
    ["en", en]
  ]) {
    for (const [key, value] of Object.entries(dict)) {
      assert.equal(
        value.includes("\uFFFD"),
        false,
        `Found U+FFFD replacement character in ${locale}["${key}"]`
      );
      assert.equal(
        emojiRegex.test(value),
        false,
        `Found prohibited emoji character in ${locale}["${key}"]`
      );
    }
  }
});

test("parseLocale and cookie helpers default strictly to es and round-trip cleanly", () => {
  assert.equal(DEFAULT_LOCALE, "es");
  assert.equal(parseLocale(undefined), "es");
  assert.equal(parseLocale(null), "es");
  assert.equal(parseLocale(""), "es");
  assert.equal(parseLocale("es"), "es");
  assert.equal(parseLocale("ES"), "es");
  assert.equal(parseLocale("en"), "en");
  assert.equal(parseLocale("  EN  "), "en");
  assert.equal(parseLocale("fr"), "es");
  assert.equal(parseLocale("<script>"), "es");

  assert.equal(parseLocaleFromCookieHeader(undefined), "es");
  assert.equal(parseLocaleFromCookieHeader(""), "es");
  assert.equal(parseLocaleFromCookieHeader("tm_theme=dark"), "es");
  assert.equal(parseLocaleFromCookieHeader(`tm_theme=dark; ${LOCALE_COOKIE_NAME}=en`), "en");
  assert.equal(parseLocaleFromCookieHeader(`${LOCALE_COOKIE_NAME}=es`), "es");
  assert.equal(parseLocaleFromCookieHeader(`${LOCALE_COOKIE_NAME}=invalid`), "es");

  const enCookie = serializeLocaleCookie("en");
  assert.match(enCookie, /^tm_locale=en; Max-Age=31536000; Path=\/; SameSite=Lax$/);
  assert.equal(parseLocaleFromCookieHeader(enCookie), "en");

  const esCookie = serializeLocaleCookie("es");
  assert.match(esCookie, /^tm_locale=es; Max-Age=31536000; Path=\/; SameSite=Lax$/);
  assert.equal(parseLocaleFromCookieHeader(esCookie), "es");

  assert.equal(translate("es", "commutes.countSummary", { active: 2, total: 3 }), "2 activos / 3 en total");
  assert.equal(translate("en", "commutes.countSummary", { active: 2, total: 3 }), "2 active / 3 total");
  assert.equal(formatActiveDaysSummaryLocalized(62, "es"), "Lun-Vie");
  assert.equal(formatActiveDaysSummaryLocalized(62, "en"), "Mon-Fri");
});

test("3-tier reliability presets map cleanly to/from numeric z_skew and pass Zod validation", () => {
  assert.deepEqual(RELIABILITY_PRESETS, ["strict", "recommended", "safe"]);
  assert.equal(DEFAULT_RELIABILITY_PRESET, "recommended");
  assert.equal(RELIABILITY_PRESET_VALUES.strict, 1.0);
  assert.equal(RELIABILITY_PRESET_VALUES.recommended, 1.4);
  assert.equal(RELIABILITY_PRESET_VALUES.safe, 2.0);

  assert.equal(presetToZSkew("strict"), 1.0);
  assert.equal(presetToZSkew("recommended"), 1.4);
  assert.equal(presetToZSkew("safe"), 2.0);

  // Boundary checks for snapping legacy numeric z_skew values
  assert.equal(zSkewToPreset(0.5), "strict");
  assert.equal(zSkewToPreset(1.0), "strict");
  assert.equal(zSkewToPreset(1.2), "strict");
  assert.equal(zSkewToPreset(1.21), "recommended");
  assert.equal(zSkewToPreset(1.4), "recommended");
  assert.equal(zSkewToPreset(1.7), "recommended");
  assert.equal(zSkewToPreset(1.71), "safe");
  assert.equal(zSkewToPreset(2.0), "safe");
  assert.equal(zSkewToPreset(3.0), "safe");
  assert.equal(zSkewToPreset(Number.NaN), "recommended");

  // Zod CommutePayloadSchema accepts all 3 preset numeric values
  for (const preset of RELIABILITY_PRESETS) {
    const zSkew = presetToZSkew(preset);
    const parsed = CommutePayloadSchema.safeParse({
      name: "Morning Office",
      targetArrivalSec: 9 * 3600,
      activeDaysMask: 62,
      safetyMarginMin: 5,
      zSkew,
      enabled: true,
      legs: [{ legType: "walk", defaultMinutes: 10 }]
    });
    assert.equal(parsed.success, true, `Expected CommutePayloadSchema to accept preset "${preset}"`);
    if (parsed.success) {
      assert.equal(parsed.data.zSkew, zSkew);
    }
  }
});
