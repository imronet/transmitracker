import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_MANIFEST_TIMEOUT_MS,
  DEFAULT_MANIFEST_URL,
  DEFAULT_PRIMARY_GTFS_URL,
  DEFAULT_STALL_TIMEOUT_MS,
  computeFileSha256,
  downloadGtfsZip,
  extractStaticGtfsFromManifest,
  validateZipFile
} from "./downloader.js";
import { buildTestZipBuffer } from "./zipTestHelper.js";

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeValidZip(tag: string): Buffer {
  return buildTestZipBuffer([
    {
      name: "routes.txt",
      content: `route_id,route_short_name\nR-${tag},${tag}\n`
    }
  ]);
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

describe("GTFS atomic streaming downloader (US-006 + BUG-001)", () => {
  it("exposes hardened default timeout constants (15s manifest, 10m total, 45s stall)", () => {
    assert.equal(DEFAULT_MANIFEST_TIMEOUT_MS, 15_000);
    assert.equal(DEFAULT_DOWNLOAD_TIMEOUT_MS, 600_000);
    assert.equal(DEFAULT_STALL_TIMEOUT_MS, 45_000);
  });

  it("extracts static ZIP URL from legacy manifest while ignoring GTFS-RT .pb entries", () => {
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
    assert.equal(parsed.expectedSizeBytes, null);
  });

  it("BUG-001: extracts url and size_bytes from real TransMilenio manifest.files[] schema", () => {
    const liveSchemaManifest = {
      generated_at: "2026-12-06T03:15:00-05:00",
      files: [
        {
          file_name: "trip_updates.pb",
          size_bytes: 42000,
          available: true,
          url: "https://gtfs.transmilenio.gov.co/trip_updates.pb"
        },
        {
          file_name: "GTFS_unavailable.zip",
          size_bytes: 999999,
          available: false,
          url: "https://gtfs.transmilenio.gov.co/GTFS_unavailable.zip"
        },
        {
          file_name: "GTFS.zip",
          size_bytes: 115183645,
          available: true,
          url: "https://gtfs.transmilenio.gov.co/GTFS.zip"
        }
      ]
    };

    const parsed = extractStaticGtfsFromManifest(liveSchemaManifest, DEFAULT_MANIFEST_URL);
    assert.equal(parsed.url, "https://gtfs.transmilenio.gov.co/GTFS.zip");
    assert.equal(parsed.expectedSizeBytes, 115183645);
    assert.equal(parsed.versionDate, "2026-12-06");
  });

  it("downloads via manifest.json primary path, computes incremental SHA-256, validates ZIP, and renames .part atomically", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-dl-manifest-"));
    try {
      const destPath = path.join(tmpDir, "GTFS.zip");
      const fullPayload = makeValidZip("MANIFEST");
      const splitIdx = Math.floor(fullPayload.length / 2);
      const chunk1 = fullPayload.subarray(0, splitIdx);
      const chunk2 = fullPayload.subarray(splitIdx);
      const expectedSha = sha256Hex(fullPayload);
      const manifestStaticUrl = "https://gtfs.transmilenio.gov.co/static/GTFS_20261206.zip";

      const requestedUrls: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        requestedUrls.push(url);

        if (url === DEFAULT_MANIFEST_URL) {
          return new Response(
            JSON.stringify({
              files: [
                {
                  file_name: "GTFS.zip",
                  size_bytes: fullPayload.length,
                  available: true,
                  url: manifestStaticUrl
                }
              ],
              version_date: "2026-12-06"
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }

        if (url === manifestStaticUrl) {
          // Simulate HTTP/2 streamed response with NO Content-Length header
          return new Response(makeByteStream([chunk1, chunk2]), {
            status: 200,
            headers: { "content-type": "application/zip" }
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

      const validated = await validateZipFile(destPath);
      assert.equal(validated.sizeBytes, fullPayload.length);
      assert.equal(validated.entryCount, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to GCS archive using Bogota date lookback when manifest and primary fail", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-dl-gcs-"));
    try {
      const destPath = path.join(tmpDir, "GTFS.zip");
      const payload = makeValidZip("GCS20261204");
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
      const payload = makeValidZip("RECOVER503");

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

  it("BUG-001: rejects truncated ZIP stream (valid PK\\x03\\x04 header without EOCD, with and without Content-Length), deletes .part, and falls back cleanly", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-dl-trunc-"));
    try {
      const destPath = path.join(tmpDir, "GTFS.zip");
      const fullPrimaryZip = makeValidZip("PRIMARY");
      // Cut off the last 22+ bytes so magic header PK\x03\x04 is present, but EOCD is missing
      const truncatedZip = fullPrimaryZip.subarray(0, fullPrimaryZip.length - 30);
      assert.equal(truncatedZip[0], 0x50);
      assert.equal(truncatedZip[1], 0x4b);
      assert.equal(truncatedZip[2], 0x03);
      assert.equal(truncatedZip[3], 0x04);

      const validGcsZip = makeValidZip("GCS-CLEAN");

      // Case A: Truncated stream WITHOUT Content-Length header (live TransMilenio HTTP/2 behavior)
      const urlsCaseA: string[] = [];
      const mockFetchNoLen: typeof fetch = async (input) => {
        const url = String(input);
        urlsCaseA.push(url);
        if (url === DEFAULT_MANIFEST_URL) {
          return new Response("Not Found", { status: 404 });
        }
        if (url === DEFAULT_PRIMARY_GTFS_URL) {
          return new Response(makeByteStream([truncatedZip]), {
            status: 200,
            headers: { "content-type": "application/zip" }
          });
        }
        if (url === "https://storage.googleapis.com/gtfs-estaticos/GTFS_20261206.zip") {
          return new Response(makeByteStream([validGcsZip]), { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      };

      const resA = await downloadGtfsZip({
        destPath,
        maxRetries: 0,
        fetchFn: mockFetchNoLen,
        sleepFn: async () => undefined,
        now: () => new Date("2026-12-06T12:00:00Z")
      });

      assert.equal(resA.sourceKind, "gcs_fallback");
      assert.equal(resA.sha256, sha256Hex(validGcsZip));
      assert.equal(await exists(`${destPath}.part`), false);
      assert.deepEqual(urlsCaseA, [
        DEFAULT_MANIFEST_URL,
        DEFAULT_PRIMARY_GTFS_URL,
        "https://storage.googleapis.com/gtfs-estaticos/GTFS_20261206.zip"
      ]);

      // Case B: Truncated stream WITH Content-Length header larger than actual bytes sent
      await rm(destPath, { force: true });
      const urlsCaseB: string[] = [];
      const mockFetchWithLen: typeof fetch = async (input) => {
        const url = String(input);
        urlsCaseB.push(url);
        if (url === DEFAULT_MANIFEST_URL) {
          return new Response("Not Found", { status: 404 });
        }
        if (url === DEFAULT_PRIMARY_GTFS_URL) {
          return new Response(makeByteStream([truncatedZip]), {
            status: 200,
            headers: {
              "content-type": "application/zip",
              "content-length": String(fullPrimaryZip.length)
            }
          });
        }
        if (url === "https://storage.googleapis.com/gtfs-estaticos/GTFS_20261206.zip") {
          return new Response(makeByteStream([validGcsZip]), {
            status: 200,
            headers: { "content-length": String(validGcsZip.length) }
          });
        }
        return new Response("Not Found", { status: 404 });
      };

      const resB = await downloadGtfsZip({
        destPath,
        maxRetries: 0,
        fetchFn: mockFetchWithLen,
        sleepFn: async () => undefined,
        now: () => new Date("2026-12-06T12:00:00Z")
      });

      assert.equal(resB.sourceKind, "gcs_fallback");
      assert.equal(resB.sha256, sha256Hex(validGcsZip));
      assert.equal(await exists(`${destPath}.part`), false);
      assert.deepEqual(urlsCaseB, [
        DEFAULT_MANIFEST_URL,
        DEFAULT_PRIMARY_GTFS_URL,
        "https://storage.googleapis.com/gtfs-estaticos/GTFS_20261206.zip"
      ]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("BUG-001: rejects manifest size_bytes mismatch and falls back cleanly to GCS", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-dl-size-"));
    try {
      const destPath = path.join(tmpDir, "GTFS.zip");
      const primaryZip = makeValidZip("PRIMARY-SIZE-MISMATCH");
      const gcsZip = makeValidZip("GCS-SIZE-OK");

      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url === DEFAULT_MANIFEST_URL) {
          return new Response(
            JSON.stringify({
              files: [
                {
                  file_name: "GTFS.zip",
                  size_bytes: primaryZip.length + 5000, // Deliberate mismatch
                  available: true,
                  url: DEFAULT_PRIMARY_GTFS_URL
                }
              ]
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (url === DEFAULT_PRIMARY_GTFS_URL) {
          return new Response(makeByteStream([primaryZip]), {
            status: 200,
            headers: { "content-type": "application/zip" }
          });
        }
        if (url === "https://storage.googleapis.com/gtfs-estaticos/GTFS_20261206.zip") {
          return new Response(makeByteStream([gcsZip]), { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      };

      const res = await downloadGtfsZip({
        destPath,
        maxRetries: 0,
        fetchFn: mockFetch,
        sleepFn: async () => undefined,
        now: () => new Date("2026-12-06T12:00:00Z")
      });

      assert.equal(res.sourceKind, "gcs_fallback");
      assert.equal(res.sha256, sha256Hex(gcsZip));
      assert.equal(await exists(`${destPath}.part`), false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("BUG-001: fails fast on stalled stream via stallTimeoutMs while steady chunked downloads succeed", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-dl-stall-"));
    try {
      const destPath = path.join(tmpDir, "GTFS.zip");
      const validZip = makeValidZip("STEADY-CHUNKS");

      // 1. Stalled stream hangs after first chunk -> stallTimeoutMs aborts quickly
      const stalledFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url === DEFAULT_MANIFEST_URL) {
          return new Response("Not Found", { status: 404 });
        }
        let sentFirst = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sentFirst) {
              sentFirst = true;
              controller.enqueue(new Uint8Array(validZip.subarray(0, 10)));
              return;
            }
            // Never resolves -> simulates stalled TCP socket
            return new Promise<void>(() => undefined);
          }
        });
        return new Response(stream, { status: 200 });
      };

      const startMs = Date.now();
      await assert.rejects(
        downloadGtfsZip({
          destPath,
          downloadTimeoutMs: 5_000,
          stallTimeoutMs: 60,
          gcsLookbackDays: 0,
          maxRetries: 0,
          fetchFn: stalledFetch,
          sleepFn: async () => undefined,
          now: () => new Date("2026-12-06T12:00:00Z")
        }),
        /stalled after 60ms/i
      );
      const elapsedMs = Date.now() - startMs;
      assert.ok(elapsedMs < 2_000, `Expected fast stall abort, took ${String(elapsedMs)}ms`);
      assert.equal(await exists(`${destPath}.part`), false);
      assert.equal(await exists(destPath), false);

      // 2. Steady slow download: total time exceeds stallTimeoutMs, but each chunk arrives
      //    before stallTimeoutMs expires -> succeeds cleanly!
      const steadyFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url === DEFAULT_MANIFEST_URL) {
          return new Response("Not Found", { status: 404 });
        }
        const chunkCount = 4;
        const chunkSize = Math.ceil(validZip.length / chunkCount);
        let idx = 0;
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (idx >= validZip.length) {
              controller.close();
              return;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
            const next = validZip.subarray(idx, Math.min(idx + chunkSize, validZip.length));
            idx += chunkSize;
            controller.enqueue(new Uint8Array(next));
          }
        });
        return new Response(stream, { status: 200 });
      };

      const steadyResult = await downloadGtfsZip({
        destPath,
        downloadTimeoutMs: 5_000,
        stallTimeoutMs: 70, // 4 chunks * 25ms = 100ms > 70ms, but each gap is 25ms < 70ms
        gcsLookbackDays: 0,
        maxRetries: 0,
        fetchFn: steadyFetch,
        sleepFn: async () => undefined,
        now: () => new Date("2026-12-06T12:00:00Z")
      });

      assert.equal(steadyResult.sha256, sha256Hex(validZip));
      assert.equal(await exists(destPath), true);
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
