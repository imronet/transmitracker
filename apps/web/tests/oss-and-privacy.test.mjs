import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "..", "..");

const PUBLIC_DOCS = [
  "LICENSE",
  "README.md",
  "README.en.md",
  "PRIVACY.md",
  "PRIVACY.en.md",
  "SECURITY.md",
  "CONTRIBUTING.md"
];

const EMOJI_REGEX = /\p{Extended_Pictographic}/u;
const PERSONAL_EMAIL_REGEX = /[a-z0-9._%+-]+@gmail\.com/i;
const LOCAL_HOME_PATH_REGEX = /(?:C:\\Users\\|\/home\/[a-z0-9._-]+)/i;

function loadPublicExactPathsFromMiddleware() {
  const middlewareHelperPath = path.join(WEB_ROOT, "src", "lib", "supabase", "middleware.ts");
  const source = fs.readFileSync(middlewareHelperPath, "utf8");
  const match = source.match(/const PUBLIC_EXACT_PATHS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(match, "Expected PUBLIC_EXACT_PATHS set in supabase/middleware.ts");

  const paths = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  return new Set(paths);
}

describe("Open Source documentation, anti-PII hygiene, and public /privacy route (US-025)", () => {
  it("verifies all required OSS docs exist, are valid UTF-8, and contain zero emojis", () => {
    for (const relPath of PUBLIC_DOCS) {
      const fullPath = path.join(REPO_ROOT, relPath);
      assert.ok(fs.existsSync(fullPath), `Missing required OSS doc: ${relPath}`);

      const content = fs.readFileSync(fullPath, "utf8");
      assert.ok(content.trim().length > 0, `Expected non-empty content in ${relPath}`);
      assert.equal(
        content.includes("\uFFFD"),
        false,
        `Found U+FFFD replacement character in ${relPath}`
      );
      assert.equal(
        EMOJI_REGEX.test(content),
        false,
        `Found prohibited emoji character in ${relPath}`
      );
    }
  });

  it("verifies zero leaked personal emails or local machine paths in public docs", () => {
    for (const relPath of PUBLIC_DOCS) {
      const fullPath = path.join(REPO_ROOT, relPath);
      const content = fs.readFileSync(fullPath, "utf8");

      assert.equal(
        PERSONAL_EMAIL_REGEX.test(content),
        false,
        `Found personal Gmail address in ${relPath}`
      );
      assert.equal(
        LOCAL_HOME_PATH_REGEX.test(content),
        false,
        `Found local filesystem home path in ${relPath}`
      );
    }
  });

  it("allows public unauthenticated access to /privacy while keeping app and API routes protected", () => {
    const publicPaths = loadPublicExactPathsFromMiddleware();

    assert.equal(publicPaths.has("/privacy"), true, "Expected /privacy to be in PUBLIC_EXACT_PATHS");
    assert.equal(publicPaths.has("/login"), true, "Expected /login to remain in PUBLIC_EXACT_PATHS");

    const protectedPaths = [
      "/",
      "/commutes",
      "/holidays",
      "/calibration",
      "/api/status",
      "/api/commutes"
    ];

    for (const protectedPath of protectedPaths) {
      assert.equal(
        publicPaths.has(protectedPath),
        false,
        `Expected ${protectedPath} to remain protected`
      );
    }

    const privacyPagePath = path.join(WEB_ROOT, "src", "app", "privacy", "page.tsx");
    assert.ok(fs.existsSync(privacyPagePath), "Expected apps/web/src/app/privacy/page.tsx to exist");
    const privacySource = fs.readFileSync(privacyPagePath, "utf8");
    assert.equal(
      privacySource.includes("requireAuthorizedOwner"),
      false,
      "/privacy page must not enforce requireAuthorizedOwner redirect"
    );
  });
});
