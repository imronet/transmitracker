import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  classifyWorkerHeartbeat,
  EXPECTED_WORKERS,
  formatBogotaTimestamp,
  formatChannelDestination,
  formatRelativeAge,
  formatShortSha256,
  maskChatId
} from "../dist/lib/status.js";
import {
  createTelegramPairingPayload,
  DEFAULT_PAIRING_TTL_MINUTES,
  formatPairingCommand,
  formatPairingDisplayCode,
  generatePairingCode,
  hashPairingCode,
  PAIRING_CODE_LENGTH
} from "../dist/lib/pairing.js";

describe("@transmitracker/web worker heartbeat classifier and formatting helpers", () => {
  const fixedNow = new Date("2026-12-06T15:00:00.000Z"); // 10:00:00 COT

  it("classifies missing, healthy, and stale worker heartbeats according to cadence", () => {
    const missing = classifyWorkerHeartbeat("evaluator", null, fixedNow);
    assert.equal(missing.status, "missing");
    assert.equal(missing.ageSec, null);
    assert.equal(missing.ageLabel, "Never seen");

    const invalid = classifyWorkerHeartbeat("evaluator", "not-a-date", fixedNow);
    assert.equal(invalid.status, "missing");

    // evaluator threshold is 180s
    const healthyEval = classifyWorkerHeartbeat(
      "evaluator",
      "2026-12-06T14:58:00.000Z",
      fixedNow
    );
    assert.equal(healthyEval.status, "healthy");
    assert.equal(healthyEval.ageSec, 120);
    assert.equal(healthyEval.ageLabel, "2m ago");

    const staleEval = classifyWorkerHeartbeat(
      "evaluator",
      "2026-12-06T14:55:00.000Z",
      fixedNow
    );
    assert.equal(staleEval.status, "stale");
    assert.equal(staleEval.ageSec, 300);

    // gtfs-sync is daily (threshold 30h)
    const healthyGtfs = classifyWorkerHeartbeat(
      "gtfs-sync",
      "2026-12-05T15:00:00.000Z",
      fixedNow
    );
    assert.equal(healthyGtfs.status, "healthy");
    assert.equal(healthyGtfs.ageLabel, "1d ago");

    const staleGtfs = classifyWorkerHeartbeat(
      "gtfs-sync",
      "2026-12-04T15:00:00.000Z",
      fixedNow
    );
    assert.equal(staleGtfs.status, "stale");
    assert.equal(staleGtfs.ageLabel, "2d ago");

    // slight future clock skew is clamped to 0s and healthy
    const futureSkew = classifyWorkerHeartbeat(
      "outbox-dispatcher",
      "2026-12-06T15:00:05.000Z",
      fixedNow
    );
    assert.equal(futureSkew.status, "healthy");
    assert.equal(futureSkew.ageSec, 0);
    assert.equal(futureSkew.ageLabel, "0s ago");
  });

  it("formats Bogota timestamps, SHA-256 prefixes, relative ages, and masked Telegram channels", () => {
    assert.equal(formatBogotaTimestamp(fixedNow), "2026-12-06 10:00:00 COT");
    assert.equal(formatBogotaTimestamp(null), "--");
    assert.equal(
      formatShortSha256("abcdef0123456789abcdef0123456789"),
      "abcdef012345"
    );
    assert.equal(formatShortSha256(""), "--");
    assert.equal(formatRelativeAge(45), "45s ago");
    assert.equal(formatRelativeAge(3900), "1h 5m ago");
    assert.equal(maskChatId("123456789"), "***6789");
    assert.equal(maskChatId("1234"), "***");

    const objChannel = formatChannelDestination("telegram", {
      chat_id: "987654321",
      username: "bogota_commuter",
      first_name: "Ana"
    });
    assert.equal(objChannel.label, "@bogota_commuter");
    assert.equal(objChannel.maskedTarget, "chat ***4321");

    // Defensively parses legacy stringified JSONB values
    const legacyChannel = formatChannelDestination(
      "telegram",
      '{"chat_id":"555111222","first_name":"Carlos"}'
    );
    assert.equal(legacyChannel.label, "Carlos");
    assert.equal(legacyChannel.maskedTarget, "chat ***1222");
  });

  it("generates unambiguous 6-char Telegram linking codes and exact SHA-256 hashes", () => {
    assert.deepEqual(
      EXPECTED_WORKERS.map((w) => w.workerName),
      ["evaluator", "outbox-dispatcher", "telegram-poller", "gtfs-sync", "gtfsrt-monitor"]
    );

    const code = generatePairingCode();
    assert.equal(code.length, PAIRING_CODE_LENGTH);
    assert.equal(PAIRING_CODE_LENGTH, 6);
    assert.equal(DEFAULT_PAIRING_TTL_MINUTES, 10);
    assert.match(code, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/);

    // Verify exact hash parity with trimmed uppercase SHA-256 hex digest
    const expectedHash = createHash("sha256").update("AB23CD", "utf8").digest("hex");
    assert.equal(hashPairingCode("  ab23cd  "), expectedHash);

    assert.equal(formatPairingCommand(" ab23cd "), "/vincular AB23CD");
    assert.equal(formatPairingDisplayCode("ab23cd"), "AB2 3CD");
    assert.equal(formatPairingDisplayCode("ab23cd45"), "AB23 CD45");

    const payload = createTelegramPairingPayload(10, fixedNow);
    assert.equal(payload.pairingCode.length, 6);
    assert.equal(payload.pairingCodeHash, hashPairingCode(payload.pairingCode));
    assert.equal(payload.command, `/vincular ${payload.pairingCode}`);
    assert.equal(payload.expiresAtIso, "2026-12-06T15:10:00.000Z");
  });
});
