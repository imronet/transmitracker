import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getCardsRootAttributes } from "@cards/react/ssr";

import { createTranslator, parseLocale } from "../dist/lib/i18n/index.js";
import { parseTheme } from "../dist/lib/theme.js";
import { formatRelativeCountdown } from "../dist/lib/ux-copy.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "..", "..");

function listFilesRecursive(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

describe("US-028 C.A.R.D.S. v1.2.2 Migration & Commuter UX Redesign", () => {
  it("computes SSR root attributes deterministically with Mythic Signal 02 transit pack", () => {
    const defaults = {
      theme: "dark",
      accent: "transit",
      density: "comfortable",
      canvas: "fluid",
      locale: "es"
    };

    const defaultAttrs = getCardsRootAttributes({
      theme: parseTheme(undefined),
      accent: "transit",
      density: "comfortable",
      canvas: "fluid",
      locale: parseLocale(undefined),
      allowedLocales: ["es", "en"],
      defaults
    });

    assert.deepEqual(defaultAttrs, {
      "data-cards-theme": "dark",
      "data-cards-accent": "transit",
      "data-cards-density": "comfortable",
      "data-cards-canvas": "fluid",
      "data-cards-locale": "es",
      lang: "es"
    });

    const lightEnAttrs = getCardsRootAttributes({
      theme: parseTheme("light"),
      accent: "transit",
      density: "comfortable",
      canvas: "fluid",
      locale: parseLocale("en"),
      allowedLocales: ["es", "en"],
      defaults
    });

    assert.deepEqual(lightEnAttrs, {
      "data-cards-theme": "light",
      "data-cards-accent": "transit",
      "data-cards-density": "comfortable",
      "data-cards-canvas": "fluid",
      "data-cards-locale": "en",
      lang: "en"
    });
  });

  it("formats deterministic relative countdowns for backward and forward commutes in ES and EN", () => {
    const tEs = createTranslator("es");
    const tEn = createTranslator("en");

    // 10 minutes before departure (urgent)
    const urgentEs = formatRelativeCountdown({
      targetSec: 8 * 3600,
      nowSecOfDay: 7 * 3600 + 50 * 60,
      isForward: false,
      t: tEs
    });
    assert.equal(urgentEs.label, "En 10 min");
    assert.equal(urgentEs.tone, "urgent");

    // 1h 25m before departure (upcoming)
    const upcomingEn = formatRelativeCountdown({
      targetSec: 9 * 3600 + 25 * 60,
      nowSecOfDay: 8 * 3600,
      isForward: true,
      t: tEn
    });
    assert.equal(upcomingEn.label, "In 1h 25m");
    assert.equal(upcomingEn.tone, "upcoming");

    // Exact hour boundary
    const exactHourEs = formatRelativeCountdown({
      targetSec: 10 * 3600,
      nowSecOfDay: 8 * 3600,
      isForward: false,
      t: tEs
    });
    assert.equal(exactHourEs.label, "En 2h");
    assert.equal(exactHourEs.tone, "upcoming");

    // Leave now / Departing now
    const nowBackwardEn = formatRelativeCountdown({
      targetSec: 7 * 3600,
      nowSecOfDay: 7 * 3600 + 30,
      isForward: false,
      t: tEn
    });
    assert.equal(nowBackwardEn.label, "Leave now");
    assert.equal(nowBackwardEn.tone, "urgent");

    const nowForwardEs = formatRelativeCountdown({
      targetSec: 7 * 3600,
      nowSecOfDay: 7 * 3600,
      isForward: true,
      t: tEs
    });
    assert.equal(nowForwardEs.label, "Saliendo ahora");
    assert.equal(nowForwardEs.tone, "urgent");

    // Passed 14 minutes ago
    const passedEn = formatRelativeCountdown({
      targetSec: 7 * 3600,
      nowSecOfDay: 7 * 3600 + 14 * 60,
      isForward: false,
      t: tEn
    });
    assert.equal(passedEn.label, "14 min ago");
    assert.equal(passedEn.tone, "passed");
  });

  it("verifies vendored C.A.R.D.S. v1.2.2 setup has zero workspace:* references", () => {
    const webPkg = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "package.json"), "utf8"));
    for (const pkgName of ["@cards/core", "@cards/css", "@cards/react"]) {
      const spec = webPkg.dependencies?.[pkgName];
      assert.equal(typeof spec, "string", `Expected ${pkgName} in apps/web/package.json`);
      assert.equal(
        spec.includes("workspace:"),
        false,
        `${pkgName} must not use workspace:* protocol`
      );
      assert.match(spec, /^file:\.\.\/\.\.\/vendor\/cards\/cards-.*-v1\.2\.2\.tar\.gz$/);
    }

    const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    for (const pkgName of ["@cards/core", "@cards/css", "@cards/react"]) {
      const overrideSpec = rootPkg.pnpm?.overrides?.[pkgName];
      assert.equal(
        typeof overrideSpec,
        "string",
        `Expected pnpm.overrides["${pkgName}"] in root package.json`
      );
      assert.equal(overrideSpec.includes("workspace:"), false);
    }
  });

  it("enforces zero dangerouslySetInnerHTML, C.A.R.D.S. SSR layout, deduplicated Telegram panel, and 3-level disclosure", () => {
    const srcFiles = listFilesRecursive(path.join(WEB_ROOT, "src"));
    for (const filePath of srcFiles) {
      const content = fs.readFileSync(filePath, "utf8");
      assert.equal(
        content.includes("dangerouslySetInnerHTML"),
        false,
        `Prohibited dangerouslySetInnerHTML found in ${filePath}`
      );
    }

    const layoutSource = fs.readFileSync(path.join(WEB_ROOT, "src", "app", "layout.tsx"), "utf8");
    assert.match(layoutSource, /import "@cards\/css"/);
    assert.match(layoutSource, /getCardsRootAttributes/);
    assert.match(layoutSource, /accent:\s*"transit"/);

    const globalsSource = fs.readFileSync(
      path.join(WEB_ROOT, "src", "app", "globals.css"),
      "utf8"
    );
    assert.match(globalsSource, /--bg-canvas:\s*var\(--cards-bg-canvas\)/);
    assert.match(globalsSource, /--tl-emerald:\s*var\(--cards-accent-secondary\)/);
    assert.match(globalsSource, /--tm-crimson:\s*var\(--cards-accent-solid\)/);
    assert.match(globalsSource, /\.cards-disclosure/);

    const overviewSource = fs.readFileSync(
      path.join(WEB_ROOT, "src", "app", "(app)", "page.tsx"),
      "utf8"
    );
    assert.equal(
      overviewSource.includes("TelegramPairingPanel"),
      false,
      "Overview must not render duplicated TelegramPairingPanel"
    );
    assert.match(overviewSource, /\/commutes#telegram/);
    assert.equal(
      overviewSource.includes("defaultExpanded: idx === 0"),
      false,
      "Overview cards must start collapsed by default (Level 1)"
    );

    const commutesSource = fs.readFileSync(
      path.join(WEB_ROOT, "src", "app", "(app)", "commutes", "page.tsx"),
      "utf8"
    );
    assert.match(commutesSource, /<TelegramPairingPanel\s+linkedChannel=\{linkedTelegram\}\s*\/>/);

    const planCardSource = fs.readFileSync(
      path.join(WEB_ROOT, "src", "components", "departure-plan-card.tsx"),
      "utf8"
    );
    assert.match(planCardSource, /variant="pills"/);
    assert.match(planCardSource, /presentation="commuter"/);
    assert.match(planCardSource, /cards-disclosure/);

    const holidaysSource = fs.readFileSync(
      path.join(WEB_ROOT, "src", "components", "holidays-manager.tsx"),
      "utf8"
    );
    assert.match(holidaysSource, /cards-calendar__grid/);
    assert.match(holidaysSource, /cards-calendar__day/);
    assert.match(holidaysSource, /cards-calendar__dots/);
  });
});
