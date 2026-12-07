import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_THEME,
  parseTheme,
  parseThemeFromCookieHeader,
  serializeThemeCookie,
  THEME_COOKIE_NAME
} from "../dist/lib/theme.js";
import {
  APP_NAME,
  parseReleaseStage,
  RELEASE_STAGE,
  RELEASE_STAGE_LABEL,
  WEB_VERSION,
  WEB_VERSION_LABEL
} from "../dist/lib/version.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_DIR, "..", "..");
const WEB_SRC_DIR = path.join(WEB_DIR, "src");

function collectFilesRecursive(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

const SEMVER_2_REGEX =
  /^\d+\.\d+\.\d+(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

test("WEB_VERSION matches root package.json and apps/web/package.json SemVer 2.0.0 and release stage metadata", () => {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const webPkg = JSON.parse(fs.readFileSync(path.join(WEB_DIR, "package.json"), "utf8"));

  assert.match(WEB_VERSION, SEMVER_2_REGEX);
  assert.equal(WEB_VERSION, "0.5.0-alpha.1");
  assert.equal(WEB_VERSION, webPkg.version);
  assert.equal(WEB_VERSION, rootPkg.version);
  assert.equal(WEB_VERSION_LABEL, `v${WEB_VERSION}`);
  assert.equal(RELEASE_STAGE, "alpha");
  assert.equal(RELEASE_STAGE_LABEL, "ALPHA");
  assert.equal(APP_NAME, "TransMiTracker");

  assert.equal(parseReleaseStage("0.5.0-alpha.1"), "alpha");
  assert.equal(parseReleaseStage("0.5.0-beta.2"), "beta");
  assert.equal(parseReleaseStage("1.0.0-rc.1"), "rc");
  assert.equal(parseReleaseStage("1.0.0"), "stable");
  assert.equal(parseReleaseStage("1.0.0+build.42"), "stable");
});

test("parseTheme defaults to dark and only accepts dark or light", () => {
  assert.equal(DEFAULT_THEME, "dark");
  assert.equal(parseTheme(undefined), "dark");
  assert.equal(parseTheme(null), "dark");
  assert.equal(parseTheme(""), "dark");
  assert.equal(parseTheme("dark"), "dark");
  assert.equal(parseTheme("light"), "light");
  assert.equal(parseTheme("  LIGHT  "), "light");
  assert.equal(parseTheme("system"), "dark");
  assert.equal(parseTheme("sepia"), "dark");
  assert.equal(parseTheme("<script>"), "dark");
});

test("parseThemeFromCookieHeader and serializeThemeCookie round-trip cleanly", () => {
  assert.equal(parseThemeFromCookieHeader(undefined), "dark");
  assert.equal(parseThemeFromCookieHeader(""), "dark");
  assert.equal(parseThemeFromCookieHeader("other=1; foo=bar"), "dark");
  assert.equal(parseThemeFromCookieHeader(`other=1; ${THEME_COOKIE_NAME}=light; foo=bar`), "light");
  assert.equal(parseThemeFromCookieHeader(`${THEME_COOKIE_NAME}=dark`), "dark");
  assert.equal(parseThemeFromCookieHeader(`${THEME_COOKIE_NAME}=invalid`), "dark");

  const lightCookie = serializeThemeCookie("light");
  assert.match(lightCookie, /^tm_theme=light; Max-Age=31536000; Path=\/; SameSite=Lax$/);
  assert.equal(parseThemeFromCookieHeader(lightCookie), "light");

  const darkCookie = serializeThemeCookie("dark");
  assert.match(darkCookie, /^tm_theme=dark; Max-Age=31536000; Path=\/; SameSite=Lax$/);
  assert.equal(parseThemeFromCookieHeader(darkCookie), "dark");
});

test("all source files under apps/web/src/ are valid UTF-8 with zero emojis and zero mojibake", () => {
  const files = collectFilesRecursive(WEB_SRC_DIR);
  assert.ok(files.length > 0, "Expected source files under apps/web/src/");

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const emojiRegex = /\p{Extended_Pictographic}/u;

  for (const filePath of files) {
    const rawBytes = fs.readFileSync(filePath);
    const decoded = decoder.decode(rawBytes);
    const relPath = path.relative(REPO_ROOT, filePath);

    assert.equal(
      decoded.includes("\uFFFD"),
      false,
      `Found U+FFFD replacement character (mojibake) in ${relPath}`
    );
    assert.equal(
      emojiRegex.test(decoded),
      false,
      `Found prohibited emoji character in ${relPath}`
    );
  }
});
