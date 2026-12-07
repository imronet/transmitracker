import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_REDIRECT_PATH, sanitizeNextPath } from "../dist/lib/redirect.js";

describe("@transmitracker/web redirect sanitization", () => {
  it("accepts safe same-origin relative paths", () => {
    assert.equal(sanitizeNextPath("/"), "/");
    assert.equal(sanitizeNextPath("/commutes"), "/commutes");
    assert.equal(sanitizeNextPath("/holidays?year=2026"), "/holidays?year=2026");
    assert.equal(sanitizeNextPath("/calibration#recent"), "/calibration#recent");
    assert.equal(sanitizeNextPath("  /commutes  "), "/commutes");
  });

  it("rejects absolute URLs, protocol-relative URLs, backslashes, and control characters", () => {
    assert.equal(sanitizeNextPath("https://evil.com"), DEFAULT_REDIRECT_PATH);
    assert.equal(sanitizeNextPath("http://evil.com/commutes"), DEFAULT_REDIRECT_PATH);
    assert.equal(sanitizeNextPath("//evil.com"), DEFAULT_REDIRECT_PATH);
    assert.equal(sanitizeNextPath("///evil.com"), DEFAULT_REDIRECT_PATH);
    assert.equal(sanitizeNextPath("/\\evil.com"), DEFAULT_REDIRECT_PATH);
    assert.equal(sanitizeNextPath("javascript:alert(1)"), DEFAULT_REDIRECT_PATH);
    assert.equal(sanitizeNextPath("commutes"), DEFAULT_REDIRECT_PATH);
    assert.equal(sanitizeNextPath("/commutes\r\nSet-Cookie: a=b"), DEFAULT_REDIRECT_PATH);
    assert.equal(sanitizeNextPath(""), DEFAULT_REDIRECT_PATH);
    assert.equal(sanitizeNextPath(null), DEFAULT_REDIRECT_PATH);
    assert.equal(sanitizeNextPath(undefined), DEFAULT_REDIRECT_PATH);
  });

  it("supports custom fallback paths", () => {
    assert.equal(sanitizeNextPath("https://evil.com", "/login"), "/login");
  });
});
