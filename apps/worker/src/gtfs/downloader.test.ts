import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_MANIFEST_URL,
  DEFAULT_PRIMARY_GTFS_URL,
  computeFileSha256,
  downloadGtfsZip,
  extractStaticGtfsFromManifest
} from "./downloader.js";

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeByteStream(chunks: readonly Buffer[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      if (chunk === undefined) {
        controller.close();
        return;
      }
      index += 1;
      controller.enqueue(new Uint8Array(chunk));
    }
  });
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

describe("GTFS atomic streaming downloader (US-006)", () => {
  it("extracts static ZIP URL from manifest while ignoring GTFS-RT .pb entries", () => {
    const manifest = {
      realtime_url: "https://gtfs.transmilenio.gov.co/gtfs-rt/trip_updates.pb",
      static: {
        url: "https://gtfs.transmilenio.gov.co/releases/GTFS_20261206.zip",
        updated_at: "2026-12-06T08:00:00-05:00"
      }
    };

    const parsed = extractStaticGtfsFromManifest(manifest, DEFAULT_MANIFEST_URL);
    assert.equal(parsed.url, "https://gtfs.transmilenio.gov.co/releases/GTFS_20261206.zip");
    assert.equal(parsed.versionDate, "2026-12-06");
  });

  it("downloads via manifest.json primary path, computes incremental SHA-256, and renames .part atomically", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-dl-manifest-"));
    try {
      const destPath = path.join(tmpDir, "GTFS.zip");
      const chunk1 = Buffer.from("PK\x03\x04chunk-one-");
      const chunk2 = Buffer.from("chunk-two-payload");
      const fullPayload = Buffer.concat([chunk1, chunk2]);
      const expectedSha = sha256Hex(fullPayload);
      const manifestStaticUrl = "https://gtfs.transmilenio.gov.co/static/GTFS_20261206.zip";

      const requestedUrls: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        requestedUrls.push(url);

        if (url === DEFAULT_MANIFEST_URL) {
          return new Response(
            JSON.stringify({
              static_url: manifestStaticUrl,
              version_date: "2026-12-06"
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }

        if (url === manifestStaticUrl) {
          return new Response(makeByteStream([chunk1, chunk2]), {
            status: 200,
            headers: { "content-length": String(fullPayload.length) }
          });
        }

        return new Response("Not Found", { status: 404 });
      };

      const result = await downloadGtfsZip({
        destPath,
        fetchFn: mockFetch,
        sleepFn: async () => undefined,
        now: () => new Date("2026-12-06T15:00:00Z")
      });

      assert.equal(result.sourceKind, "manifest");
      assert.equal(result.sourceUrl, manifestStaticUrl);
      assert.equal(result.versionDate, "2026-12-06");
      assert.equal(result.sha256, expectedSha);
      assert.equal(result.bytesWritten, fullPayload.length);
      assert.deepEqual(requestedUrls, [DEFAULT_MANIFEST_URL, manifestStaticUrl]);

      assert.equal(await exists(destPath), true);
      assert.equal(await exists(`${destPath}.part`), false);
      assert.deepEqual(await readFile(destPath), fullPayload);
      assert.equal(await computeFileSha256(destPath), expectedSha);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to GCS archive using Bogota date lookback when manifest and primary fail", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-dl-gcs-"));
    try {
      const destPath = path.join(tmpDir, "GTFS.zip");
      const payload = Buffer.from("gcs-fallback-zip-content-20261204");
      const expectedSha = sha256Hex(payload);

      // 2026-12-07T02:00:00Z is 2026-12-06 21:00:00 in America/Bogota (UTC-5)
      const bogotaNow = () => new Date("2026-12-07T02:00:00Z");

      const requestedUrls: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        requestedUrls.push(url);

        if (url === DEFAULT_MANIFEST_URL) {
          return new Response("Not Found", { status: 404 });
        }
        if (url === DEFAULT_PRIMARY_GTFS_URL) {
          return new Response("Not Found", { status: 404 });
        }
        if (url === "https://storage.googleapis.com/gtfs-estaticos/GTFS_20261204.zip") {
          return new Response(makeByteStream([payload]), { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      };

      const result = await downloadGtfsZip({
        destPath,
        fetchFn: mockFetch,
        sleepFn: async () => undefined,
        now: bogotaNow
      });

      assert.equal(result.sourceKind, "gcs_fallback");
      assert.equal(
        result.sourceUrl,
        "https://storage.googleapis.com/gtfs-estaticos/GTFS_20261204.zip"
      );
      assert.equal(result.versionDate, "2026-12-04");
      assert.equal(result.sha256, expectedSha);
      assert.deepEqual(requestedUrls, [
        DEFAULT_MANIFEST_URL,
        DEFAULT_PRIMARY_GTFS_URL,
        "https://storage.googleapis.com/gtfs-estaticos/GTFS_20261206.zip",
        "https://storage.googleapis.com/gtfs-estaticos/GTFS_20261205.zip",
        "https://storage.googleapis.com/gtfs-estaticos/GTFS_20261204.zip"
      ]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("never retries 4xx/429 responses and retries 5xx up to maxRetries", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-dl-retry-"));
    try {
      const destPath = path.join(tmpDir, "GTFS.zip");
      const payload = Buffer.from("recovered-after-503");

      const counts = new Map<string, number>();
      const sleepDelays: number[] = [];

      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        const attempt = (counts.get(url) ?? 0) + 1;
        counts.set(url, attempt);

        if (url === DEFAULT_MANIFEST_URL) {
          // 429 must never be retried
          return new Response("Too Many Requests", { status: 429 });
        }
        if (url === DEFAULT_PRIMARY_GTFS_URL) {
          // 403 must never be retried
          return new Response("Forbidden", { status: 403 });
        }
        if (url === "https://storage.googleapis.com/gtfs-estaticos/GTFS_20261206.zip") {
          // 503 fails twice, then succeeds on 3rd attempt (attempt === 3 -> 2 retries)
          if (attempt <= 2) {
            return new Response("Service Unavailable", { status: 503 });
          }
          return new Response(makeByteStream([payload]), { status: 200 });
        }

        return new Response("Not Found", { status: 404 });
      };

      const result = await downloadGtfsZip({
        destPath,
        maxRetries: 2,
        retryBaseDelayMs: 50,
        fetchFn: mockFetch,
        sleepFn: async (ms) => {
          sleepDelays.push(ms);
        },
        now: () => new Date("2026-12-06T12:00:00Z")
      });

      assert.equal(counts.get(DEFAULT_MANIFEST_URL), 1);
      assert.equal(counts.get(DEFAULT_PRIMARY_GTFS_URL), 1);
      assert.equal(
        counts.get("https://storage.googleapis.com/gtfs-estaticos/GTFS_20261206.zip"),
        3
      );
      assert.deepEqual(sleepDelays, [50, 100]);
      assert.equal(result.sha256, sha256Hex(payload));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("cleans up .part file on maxBytes overflow and mid-stream error", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-dl-cleanup-"));
    try {
      const destPath = path.join(tmpDir, "GTFS.zip");

      // 1. Mid-stream size overflow beyond maxBytes
      const overflowFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url === DEFAULT_MANIFEST_URL) {
          return new Response("Not Found", { status: 404 });
        }
        return new Response(
          makeByteStream([Buffer.alloc(60, 0x41), Buffer.alloc(60, 0x42)]),
          { status: 200 }
        );
      };

      await assert.rejects(
        downloadGtfsZip({
          destPath,
          maxBytes: 100,
          gcsLookbackDays: 0,
          maxRetries: 0,
          fetchFn: overflowFetch,
          sleepFn: async () => undefined,
          now: () => new Date("2026-12-06T12:00:00Z")
        }),
        /exceeded maxBytes limit/i
      );

      assert.equal(await exists(`${destPath}.part`), false);
      assert.equal(await exists(destPath), false);

      // 2. Mid-stream reader failure
      const failingStreamFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url === DEFAULT_MANIFEST_URL) {
          return new Response("Not Found", { status: 404 });
        }
        let sentFirst = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sentFirst) {
              sentFirst = true;
              controller.enqueue(new Uint8Array(Buffer.from("partial-bytes")));
              return;
            }
            controller.error(new Error("simulated socket reset"));
          }
        });
        return new Response(stream, { status: 200 });
      };

      await assert.rejects(
        downloadGtfsZip({
          destPath,
          gcsLookbackDays: 0,
          maxRetries: 0,
          fetchFn: failingStreamFetch,
          sleepFn: async () => undefined,
          now: () => new Date("2026-12-06T12:00:00Z")
        }),
        /simulated socket reset/i
      );

      assert.equal(await exists(`${destPath}.part`), false);
      assert.equal(await exists(destPath), false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
