import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(WEB_ROOT, "public");
const MANIFEST_PATH = path.join(WEB_ROOT, "src", "app", "manifest.ts");
const MIDDLEWARE_PATH = path.join(WEB_ROOT, "src", "middleware.ts");

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function loadManifestObject() {
  const source = fs.readFileSync(MANIFEST_PATH, "utf8");
  const match = source.match(/return\s+(\{[\s\S]*\});\s*\}/);
  assert.ok(match, "Expected manifest.ts to return a manifest object literal");
  // Evaluate the static object literal in a clean function scope.
  return new Function(`return (${match[1]});`)();
}

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.ok(buf.length >= 24, `PNG file too small: ${filePath}`);
  assert.deepEqual(buf.subarray(0, 8), PNG_SIGNATURE, `Invalid PNG signature: ${filePath}`);
  assert.equal(buf.subarray(12, 16).toString("ascii"), "IHDR", `Missing IHDR chunk: ${filePath}`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20)
  };
}

function loadMiddlewareMatcherRegex() {
  const source = fs.readFileSync(MIDDLEWARE_PATH, "utf8");
  const match = source.match(/matcher:\s*\[\s*"([^"]+)"\s*\]/);
  assert.ok(match, "Expected middleware.ts to export a matcher pattern");
  // Unescape JS string literal backslashes before constructing RegExp.
  const pattern = match[1].replace(/\\\\/g, "\\");
  return new RegExp(`^${pattern}$`);
}

describe("PWA manifest, icons, and public asset bypass (US-024)", () => {
  it("defines required standalone manifest fields for Bogota", () => {
    const manifest = loadManifestObject();

    assert.equal(manifest.name, "TransMiTracker");
    assert.equal(manifest.short_name, "TransMiTracker");
    assert.equal(
      manifest.description,
      "Planeador deterministico de transporte publico para Bogota (TransMilenio + SITP)."
    );
    assert.equal(manifest.start_url, "/");
    assert.equal(manifest.scope, "/");
    assert.equal(manifest.display, "standalone");
    assert.equal(manifest.orientation, "portrait");
    assert.equal(manifest.background_color, "#000000");
    assert.equal(manifest.theme_color, "#000000");
    assert.equal(manifest.lang, "es-CO");

    assert.ok(Array.isArray(manifest.icons), "Expected manifest.icons to be an array");
    assert.equal(manifest.icons.length, 3);
    assert.ok(
      manifest.icons.some((icon) => icon.sizes === "192x192" && icon.purpose === "any"),
      "Expected 192x192 any icon"
    );
    assert.ok(
      manifest.icons.some((icon) => icon.sizes === "512x512" && icon.purpose === "any"),
      "Expected 512x512 any icon"
    );
    assert.ok(
      manifest.icons.some((icon) => icon.sizes === "512x512" && icon.purpose === "maskable"),
      "Expected 512x512 maskable icon"
    );
  });

  it("verifies every manifest icon and apple-touch-icon exists as a valid PNG with exact dimensions", () => {
    const manifest = loadManifestObject();

    for (const icon of manifest.icons) {
      assert.equal(icon.type, "image/png", `Expected PNG type for ${icon.src}`);
      assert.ok(icon.src.startsWith("/icons/"), `Expected /icons/ path for ${icon.src}`);

      const diskPath = path.join(PUBLIC_DIR, icon.src.replace(/^\//, ""));
      assert.ok(fs.existsSync(diskPath), `Missing icon file on disk: ${diskPath}`);

      const [expectedW, expectedH] = icon.sizes.split("x").map(Number);
      const { width, height } = readPngDimensions(diskPath);
      assert.equal(width, expectedW, `Width mismatch for ${icon.src}`);
      assert.equal(height, expectedH, `Height mismatch for ${icon.src}`);
    }

    const appleTouchPath = path.join(PUBLIC_DIR, "icons", "apple-touch-icon.png");
    assert.ok(fs.existsSync(appleTouchPath), "Missing apple-touch-icon.png");
    const appleDims = readPngDimensions(appleTouchPath);
    assert.equal(appleDims.width, 180);
    assert.equal(appleDims.height, 180);

    const svgPath = path.join(PUBLIC_DIR, "icons", "icon.svg");
    assert.ok(fs.existsSync(svgPath), "Missing icon.svg");
    const svgText = fs.readFileSync(svgPath, "utf8");
    assert.ok(svgText.includes("<svg"), "icon.svg must contain an <svg> element");
  });

  it("excludes manifest, icons, favicon, and apple-icon paths from auth middleware", () => {
    const matcher = loadMiddlewareMatcherRegex();

    const publicPaths = [
      "/manifest.webmanifest",
      "/icons/icon-192.png",
      "/icons/icon-512.png",
      "/icons/icon-maskable-512.png",
      "/icons/apple-touch-icon.png",
      "/icons/icon.svg",
      "/favicon.ico",
      "/favicon.svg",
      "/apple-icon.png",
      "/apple-icon-180x180.png"
    ];

    for (const publicPath of publicPaths) {
      assert.equal(
        matcher.test(publicPath),
        false,
        `Expected middleware matcher to bypass ${publicPath}`
      );
    }

    const protectedPaths = ["/", "/commutes", "/holidays", "/calibration"];
    for (const protectedPath of protectedPaths) {
      assert.equal(
        matcher.test(protectedPath),
        true,
        `Expected middleware matcher to protect ${protectedPath}`
      );
    }
  });
});
