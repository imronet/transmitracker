import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import yauzl from "yauzl";
import { toBogotaDateParts } from "@transmitracker/core";
import type { WorkerLogger } from "../logger.js";

export const DEFAULT_MANIFEST_URL = "https://gtfs.transmilenio.gov.co/manifest.json";
export const DEFAULT_PRIMARY_GTFS_URL = "https://gtfs.transmilenio.gov.co/GTFS.zip";
export const DEFAULT_GCS_BASE_URL = "https://storage.googleapis.com/gtfs-estaticos";
export const DEFAULT_MAX_BYTES = 350 * 1024 * 1024; // 350 MiB
export const DEFAULT_MANIFEST_TIMEOUT_MS = 15_000; // 15s
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 600_000; // 10 min total ceiling
export const DEFAULT_STALL_TIMEOUT_MS = 45_000; // 45s chunk inactivity ceiling
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
export const DEFAULT_GCS_LOOKBACK_DAYS = 3;
export const GTFS_CACHE_DIR_MODE = 0o755;
export const GTFS_CACHE_FILE_MODE = 0o644;

const MIN_ZIP_FILE_BYTES = 22;
const ZIP_LOCAL_HEADER_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

export type GtfsDownloadSourceKind = "manifest" | "primary_fallback" | "gcs_fallback";

export interface GtfsDownloadOptions {
  destPath: string;
  manifestUrl?: string | undefined;
  primaryGtfsUrl?: string | undefined;
  gcsBaseUrl?: string | undefined;
  gcsLookbackDays?: number | undefined;
  maxBytes?: number | undefined;
  manifestTimeoutMs?: number | undefined;
  downloadTimeoutMs?: number | undefined;
  stallTimeoutMs?: number | undefined;
  maxRetries?: number | undefined;
  retryBaseDelayMs?: number | undefined;
  fetchFn?: typeof fetch | undefined;
  sleepFn?: ((ms: number) => Promise<void>) | undefined;
  now?: (() => Date) | undefined;
  logger?: WorkerLogger | undefined;
}

export interface GtfsDownloadResult {
  filePath: string;
  sourceUrl: string;
  sourceKind: GtfsDownloadSourceKind;
  sha256: string;
  bytesWritten: number;
  versionDate: string;
}

export interface ManifestGtfsEntry {
  url: string | null;
  versionDate: string | null;
  expectedSizeBytes: number | null;
}

export interface ZipValidationResult {
  sizeBytes: number;
  entryCount: number;
}

interface DownloadCandidate {
  url: string;
  sourceKind: GtfsDownloadSourceKind;
  versionDate: string;
  expectedSizeBytes: number | null;
}

class NonRetryableDownloadError extends Error {
  readonly statusCode: number | undefined;

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "NonRetryableDownloadError";
    this.statusCode = statusCode;
  }
}

class RetryableDownloadError extends Error {
  readonly statusCode: number | undefined;

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "RetryableDownloadError";
    this.statusCode = statusCode;
  }
}

const ISO_DATE_RE = /(\d{4})-(\d{2})-(\d{2})/;
const COMPACT_DATE_RE = /GTFS[_-]?(\d{4})(\d{2})(\d{2})/i;
const REALTIME_HINT_RE = /(gtfs[-_]?rt|realtime|\.pb(\?|$))/i;

const DATE_KEYS = new Set([
  "version_date",
  "date",
  "updated_at",
  "published_at",
  "last_modified",
  "generated_at",
  "version"
]);

const SIZE_KEYS = new Set([
  "size_bytes",
  "sizebytes",
  "file_size",
  "content_length",
  "bytes"
]);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function extractIsoDateFromString(value: string): string | null {
  const isoMatch = ISO_DATE_RE.exec(value);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  }
  const compactMatch = COMPACT_DATE_RE.exec(value);
  if (compactMatch) {
    return `${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}`;
  }
  return null;
}

function parsePositiveInteger(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return null;
}

function extractSizeFromRecord(record: Record<string, unknown>): number | null {
  for (const [key, val] of Object.entries(record)) {
    if (SIZE_KEYS.has(key.toLowerCase())) {
      const parsed = parsePositiveInteger(val);
      if (parsed !== null) {
        return parsed;
      }
    }
  }
  return null;
}

function extractDateFromRecord(record: Record<string, unknown>): string | null {
  for (const [key, val] of Object.entries(record)) {
    if (typeof val === "string" && DATE_KEYS.has(key.toLowerCase())) {
      const parsed = extractIsoDateFromString(val);
      if (parsed !== null) {
        return parsed;
      }
    }
  }
  return null;
}

function resolveStaticUrlCandidate(raw: string, baseUrl: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || REALTIME_HINT_RE.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed, baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Extracts the static GTFS ZIP URL, optional version date, and optional
 * `expectedSizeBytes` (`size_bytes`) from TransMilenio's `manifest.json`.
 *
 * Explicitly supports the live TransMilenio `files[]` manifest schema:
 * `{ files: [{ file_name: "GTFS.zip", size_bytes: 115183645, available: true, url: "..." }] }`
 * while retaining flexible fallback traversal for alternate schemas.
 */
export function extractStaticGtfsFromManifest(
  manifest: unknown,
  manifestUrl: string
): ManifestGtfsEntry {
  if (manifest !== null && typeof manifest === "object" && !Array.isArray(manifest)) {
    const root = manifest as Record<string, unknown>;
    const rootDate = extractDateFromRecord(root);

    if (Array.isArray(root.files)) {
      interface ScoredFileEntry {
        score: number;
        url: string;
        versionDate: string | null;
        expectedSizeBytes: number | null;
      }

      const candidates: ScoredFileEntry[] = [];
      for (const item of root.files) {
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
          continue;
        }
        const entry = item as Record<string, unknown>;
        if (entry.available === false) {
          continue;
        }

        const fileNameRaw =
          typeof entry.file_name === "string"
            ? entry.file_name
            : typeof entry.filename === "string"
              ? entry.filename
              : typeof entry.name === "string"
                ? entry.name
                : "";
        const urlRaw =
          typeof entry.url === "string"
            ? entry.url
            : typeof entry.download_url === "string"
              ? entry.download_url
              : typeof entry.href === "string"
                ? entry.href
                : fileNameRaw;

        if (!urlRaw || REALTIME_HINT_RE.test(fileNameRaw) || REALTIME_HINT_RE.test(urlRaw)) {
          continue;
        }

        const isZip = /\.zip(\?|$)/i.test(fileNameRaw) || /\.zip(\?|$)/i.test(urlRaw);
        if (!isZip) {
          continue;
        }

        const resolvedUrl = resolveStaticUrlCandidate(urlRaw, manifestUrl);
        if (!resolvedUrl) {
          continue;
        }

        let score = 1;
        if (/^gtfs\.zip$/i.test(fileNameRaw.trim())) {
          score = 3;
        } else if (/^gtfs.*\.zip$/i.test(fileNameRaw.trim()) || /\/gtfs[^/]*\.zip(\?|$)/i.test(resolvedUrl)) {
          score = 2;
        }

        const entryDate =
          extractDateFromRecord(entry) ??
          rootDate ??
          extractIsoDateFromString(resolvedUrl);
        const expectedSizeBytes = extractSizeFromRecord(entry);

        candidates.push({
          score,
          url: resolvedUrl,
          versionDate: entryDate,
          expectedSizeBytes
        });
      }

      if (candidates.length > 0) {
        candidates.sort((a, b) => b.score - a.score);
        const best = candidates[0]!;
        return {
          url: best.url,
          versionDate: best.versionDate,
          expectedSizeBytes: best.expectedSizeBytes
        };
      }
    }
  }

  let foundUrl: string | null = null;
  let foundDate: string | null = null;
  let foundSizeBytes: number | null = null;

  const preferredUrlKeys = new Set([
    "static_url",
    "gtfs_url",
    "static_gtfs_url",
    "zip_url",
    "download_url",
    "url",
    "href",
    "file"
  ]);

  const visited = new Set<unknown>();

  const walk = (node: unknown, depth: number): void => {
    if (depth > 5 || node === null || node === undefined) {
      return;
    }
    if (typeof node === "string") {
      if (foundUrl === null && /\.zip(\?|$)/i.test(node)) {
        const resolved = resolveStaticUrlCandidate(node, manifestUrl);
        if (resolved) {
          foundUrl = resolved;
        }
      }
      if (foundDate === null) {
        const parsedDate = extractIsoDateFromString(node);
        if (parsedDate) {
          foundDate = parsedDate;
        }
      }
      return;
    }

    if (typeof node !== "object" || visited.has(node)) {
      return;
    }
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, depth + 1);
      }
      return;
    }

    const record = node as Record<string, unknown>;
    if (record.available === false) {
      return;
    }

    for (const [key, val] of Object.entries(record)) {
      const lowerKey = key.toLowerCase();
      if (REALTIME_HINT_RE.test(lowerKey)) {
        continue;
      }
      if (typeof val === "string") {
        if (foundDate === null && DATE_KEYS.has(lowerKey)) {
          const parsedDate = extractIsoDateFromString(val);
          if (parsedDate) {
            foundDate = parsedDate;
          }
        }
        if (foundUrl === null && preferredUrlKeys.has(lowerKey)) {
          const resolved = resolveStaticUrlCandidate(val, manifestUrl);
          if (resolved) {
            foundUrl = resolved;
            if (foundSizeBytes === null) {
              foundSizeBytes = extractSizeFromRecord(record);
            }
          }
        }
      }
    }

    for (const [key, val] of Object.entries(record)) {
      const lowerKey = key.toLowerCase();
      if (REALTIME_HINT_RE.test(lowerKey)) {
        continue;
      }
      walk(val, depth + 1);
    }
  };

  walk(manifest, 0);

  if (foundDate === null && foundUrl !== null) {
    foundDate = extractIsoDateFromString(foundUrl);
  }

  return {
    url: foundUrl,
    versionDate: foundDate,
    expectedSizeBytes: foundSizeBytes
  };
}

/**
 * Validates that a local file is a structurally intact ZIP archive:
 * 1. File size is non-trivial (>= 22 bytes).
 * 2. Begins with the standard ZIP local file header magic bytes (`50 4B 03 04`).
 * 3. Contains a valid End of Central Directory (EOCD) record readable by `yauzl`
 *    and cleanly closes the file descriptor before resolving.
 */
export async function validateZipFile(filePath: string): Promise<ZipValidationResult> {
  const fileStat = await stat(filePath);
  if (fileStat.size < MIN_ZIP_FILE_BYTES) {
    throw new Error(
      `ZIP file is too small (${String(fileStat.size)} bytes; minimum ${String(MIN_ZIP_FILE_BYTES)} bytes).`
    );
  }

  const magic = Buffer.alloc(4);
  const handle = await open(filePath, "r");
  try {
    const readRes = await handle.read(magic, 0, 4, 0);
    if (readRes.bytesRead < 4 || !magic.equals(ZIP_LOCAL_HEADER_MAGIC)) {
      throw new Error(
        `Invalid ZIP magic header (expected 504b0304, got ${magic.subarray(0, readRes.bytesRead).toString("hex")}).`
      );
    }
  } finally {
    await handle.close();
  }

  const entryCount = await new Promise<number>((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: true, autoClose: true }, (err, zipFile) => {
      if (err || !zipFile) {
        reject(err ?? new Error(`Failed to open ZIP archive: ${filePath}`));
        return;
      }

      const count = zipFile.entryCount;
      let settled = false;
      const done = (): void => {
        if (!settled) {
          settled = true;
          resolve(count);
        }
      };

      zipFile.once("close", done);
      zipFile.once("error", (closeErr) => {
        if (!settled) {
          settled = true;
          reject(closeErr);
        }
      });
      zipFile.close();
    });
  });

  if (entryCount < 1) {
    throw new Error("ZIP archive contains zero entries.");
  }

  return {
    sizeBytes: fileStat.size,
    entryCount
  };
}

/**
 * Ensures the GTFS cache directory exists with readable/traversable permissions
 * (`0o755`) so both the container worker daemon and manual CLI invocations
 * running as the same or sibling users avoid `EACCES` errors.
 */
export async function ensureGtfsCacheDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: GTFS_CACHE_DIR_MODE });
  await chmod(dirPath, GTFS_CACHE_DIR_MODE).catch(() => undefined);
}

/**
 * Computes the SHA-256 hex digest of a local file by streaming from disk.
 */
export async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${String(timeoutMs)}ms: ${url}`));
  }, timeoutMs);

  try {
    return await fetchFn(url, {
      method: "GET",
      signal: controller.signal,
      headers: {
        "User-Agent": "TransMiTracker-Worker/0.1"
      }
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchManifestCandidate(
  manifestUrl: string,
  timeoutMs: number,
  maxRetries: number,
  retryBaseDelayMs: number,
  fetchFn: typeof fetch,
  sleepFn: (ms: number) => Promise<void>
): Promise<ManifestGtfsEntry | null> {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const response = await fetchWithTimeout(fetchFn, manifestUrl, timeoutMs);
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status >= 400 && response.status < 500) {
          return null;
        }
        throw new RetryableDownloadError(
          `Manifest HTTP ${String(response.status)} from ${manifestUrl}`,
          response.status
        );
      }

      const parsed: unknown = await response.json();
      return extractStaticGtfsFromManifest(parsed, manifestUrl);
    } catch (error) {
      if (attempt < maxRetries) {
        const delayMs = retryBaseDelayMs * 2 ** attempt;
        if (delayMs > 0) {
          await sleepFn(delayMs);
        }
        continue;
      }
      void error;
      return null;
    }
  }
  return null;
}

async function writeChunkWithBackpressure(
  stream: ReturnType<typeof createWriteStream>,
  chunk: Uint8Array
): Promise<void> {
  if (!stream.write(chunk)) {
    await once(stream, "drain");
  }
}

async function streamUrlToPartFile(
  url: string,
  partPath: string,
  maxBytes: number,
  downloadTimeoutMs: number,
  stallTimeoutMs: number,
  expectedSizeBytes: number | null,
  fetchFn: typeof fetch,
  logger?: WorkerLogger
): Promise<{ sha256: string; bytesWritten: number }> {
  if (expectedSizeBytes !== null && expectedSizeBytes > maxBytes) {
    throw new NonRetryableDownloadError(
      `Manifest expected size (${String(expectedSizeBytes)} bytes) exceeds maxBytes (${String(maxBytes)} bytes).`
    );
  }

  const controller = new AbortController();
  let bytesWritten = 0;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;

  const resetStallTimer = (): void => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
    }
    stallTimer = setTimeout(() => {
      controller.abort(
        new Error(
          `Download stalled after ${String(stallTimeoutMs)}ms of inactivity (${String(bytesWritten)} bytes received): ${url}`
        )
      );
    }, stallTimeoutMs);
  };

  const totalTimer = setTimeout(() => {
    controller.abort(
      new Error(
        `Download exceeded total timeout of ${String(downloadTimeoutMs)}ms (${String(bytesWritten)} bytes received): ${url}`
      )
    );
  }, downloadTimeoutMs);

  const abortPromise = new Promise<never>((_, reject) => {
    const onAbort = (): void => {
      const reason = controller.signal.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason ?? "Download aborted")));
    };
    if (controller.signal.aborted) {
      onAbort();
      return;
    }
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });
  // Suppress potential unhandledRejection if abort fires after stream completes
  abortPromise.catch(() => undefined);

  let fileStream: ReturnType<typeof createWriteStream> | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  try {
    resetStallTimer();
    const response = await Promise.race([
      fetchFn(url, {
        method: "GET",
        signal: controller.signal,
        headers: {
          "User-Agent": "TransMiTracker-Worker/0.1"
        }
      }),
      abortPromise
    ]);

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status >= 400 && response.status < 500) {
        throw new NonRetryableDownloadError(
          `HTTP ${String(response.status)} from ${url}`,
          response.status
        );
      }
      throw new RetryableDownloadError(
        `HTTP ${String(response.status)} from ${url}`,
        response.status
      );
    }

    let declaredContentLength: number | null = null;
    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader !== null) {
      const parsedLen = parsePositiveInteger(contentLengthHeader);
      if (parsedLen !== null) {
        declaredContentLength = parsedLen;
        if (declaredContentLength > maxBytes) {
          await response.body?.cancel().catch(() => undefined);
          throw new NonRetryableDownloadError(
            `Declared Content-Length (${String(declaredContentLength)} bytes) exceeds maxBytes (${String(maxBytes)} bytes).`
          );
        }
      }
    }

    if (!response.body) {
      throw new RetryableDownloadError(`Empty response body from ${url}`);
    }

    await ensureGtfsCacheDir(path.dirname(partPath));
    fileStream = createWriteStream(partPath, { mode: GTFS_CACHE_FILE_MODE });
    const hash = createHash("sha256");

    reader = response.body.getReader();
    resetStallTimer();

    while (true) {
      const readResult = await Promise.race([reader.read(), abortPromise]);
      if (readResult.done) {
        break;
      }
      const chunk = readResult.value;
      if (chunk.byteLength === 0) {
        continue;
      }

      resetStallTimer();
      bytesWritten += chunk.byteLength;
      if (bytesWritten > maxBytes) {
        throw new NonRetryableDownloadError(
          `Download exceeded maxBytes limit (${String(maxBytes)} bytes) from ${url}`
        );
      }

      hash.update(chunk);
      await writeChunkWithBackpressure(fileStream, chunk);
    }

    // Release timers once network body has finished streaming
    clearTimeout(totalTimer);
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }

    // 1. Ensure the write stream is fully flushed and closed on disk before validating
    fileStream.end();
    await finished(fileStream);
    if (!fileStream.closed) {
      await once(fileStream, "close");
    }
    fileStream = null;

    if (bytesWritten === 0) {
      throw new RetryableDownloadError(`Downloaded 0 bytes from ${url}`);
    }

    // 2. Verify exact byte count against manifest size_bytes and/or HTTP Content-Length
    if (declaredContentLength !== null && bytesWritten !== declaredContentLength) {
      const msg =
        `Downloaded size mismatch against Content-Length for ${url}: ` +
        `received ${String(bytesWritten)} bytes, expected ${String(declaredContentLength)} bytes`;
      logger?.warn("gtfs-downloader", msg, {
        url,
        bytesWritten,
        declaredContentLength,
        expectedSizeBytes
      });
      throw new RetryableDownloadError(msg);
    }

    if (expectedSizeBytes !== null && bytesWritten !== expectedSizeBytes) {
      const msg =
        `Downloaded size mismatch against manifest size_bytes for ${url}: ` +
        `received ${String(bytesWritten)} bytes, expected ${String(expectedSizeBytes)} bytes`;
      logger?.warn("gtfs-downloader", msg, {
        url,
        bytesWritten,
        expectedSizeBytes,
        declaredContentLength
      });
      throw new RetryableDownloadError(msg);
    }

    // 3. Validate ZIP magic header (PK\x03\x04) and End of Central Directory (EOCD)
    try {
      await validateZipFile(partPath);
    } catch (zipErr: unknown) {
      const reason = zipErr instanceof Error ? zipErr.message : String(zipErr);
      const expectedLabel =
        expectedSizeBytes !== null
          ? String(expectedSizeBytes)
          : declaredContentLength !== null
            ? String(declaredContentLength)
            : "unknown";
      const msg =
        `Downloaded GTFS ZIP failed integrity validation for ${url} ` +
        `(bytesWritten=${String(bytesWritten)}, expectedBytes=${expectedLabel}): ${reason}`;
      logger?.warn("gtfs-downloader", msg, {
        url,
        bytesWritten,
        expectedSizeBytes,
        declaredContentLength,
        reason
      });
      throw new RetryableDownloadError(msg);
    }

    return {
      sha256: hash.digest("hex"),
      bytesWritten
    };
  } catch (error) {
    if (reader) {
      await reader.cancel().catch(() => undefined);
    }
    if (fileStream) {
      fileStream.destroy();
      if (!fileStream.closed) {
        await once(fileStream, "close").catch(() => undefined);
      }
    }
    await rm(partPath, { force: true }).catch(() => undefined);

    if (error instanceof NonRetryableDownloadError || error instanceof RetryableDownloadError) {
      throw error;
    }
    throw new RetryableDownloadError(
      error instanceof Error ? error.message : String(error)
    );
  } finally {
    clearTimeout(totalTimer);
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
    }
  }
}

/**
 * Builds the fallback GCS archive URLs for the current Bogota date and up to
 * `lookbackDays` preceding days.
 */
export function buildGcsFallbackCandidates(
  nowDate: Date,
  gcsBaseUrl = DEFAULT_GCS_BASE_URL,
  lookbackDays = DEFAULT_GCS_LOOKBACK_DAYS
): DownloadCandidate[] {
  const trimmedBase = gcsBaseUrl.replace(/\/+$/, "");
  const safeLookback = Math.max(0, Math.trunc(lookbackDays));
  const candidates: DownloadCandidate[] = [];

  for (let offsetDays = 0; offsetDays <= safeLookback; offsetDays += 1) {
    const shifted = new Date(nowDate.getTime() - offsetDays * 86_400_000);
    const parts = toBogotaDateParts(shifted);
    const compactDate = `${String(parts.year).padStart(4, "0")}${pad2(parts.month)}${pad2(parts.day)}`;
    candidates.push({
      url: `${trimmedBase}/GTFS_${compactDate}.zip`,
      sourceKind: "gcs_fallback",
      versionDate: parts.isoDate,
      expectedSizeBytes: null
    });
  }

  return candidates;
}

/**
 * Downloads the latest TransMilenio GTFS ZIP atomically to `destPath` using a
 * streaming `.part` file with incremental SHA-256 hashing, separate total and
 * chunk-stall timeouts, strict byte-size and ZIP EOCD validation prior to rename,
 * bounded retries on network/5xx/truncation errors, and zero retries on 4xx/429 responses.
 */
export async function downloadGtfsZip(
  options: GtfsDownloadOptions
): Promise<GtfsDownloadResult> {
  const manifestUrl = options.manifestUrl ?? DEFAULT_MANIFEST_URL;
  const primaryGtfsUrl = options.primaryGtfsUrl ?? DEFAULT_PRIMARY_GTFS_URL;
  const gcsBaseUrl = options.gcsBaseUrl ?? DEFAULT_GCS_BASE_URL;
  const gcsLookbackDays = options.gcsLookbackDays ?? DEFAULT_GCS_LOOKBACK_DAYS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const manifestTimeoutMs = options.manifestTimeoutMs ?? DEFAULT_MANIFEST_TIMEOUT_MS;
  const downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  const maxRetries = Math.max(0, Math.trunc(options.maxRetries ?? DEFAULT_MAX_RETRIES));
  const retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const nowDate = (options.now ?? (() => new Date()))();

  const bogotaToday = toBogotaDateParts(nowDate).isoDate;
  const candidates: DownloadCandidate[] = [];
  const seenUrls = new Set<string>();

  const pushCandidate = (candidate: DownloadCandidate): void => {
    if (!seenUrls.has(candidate.url)) {
      seenUrls.add(candidate.url);
      candidates.push(candidate);
    }
  };

  const manifestResult = await fetchManifestCandidate(
    manifestUrl,
    manifestTimeoutMs,
    maxRetries,
    retryBaseDelayMs,
    fetchFn,
    sleepFn
  );

  if (manifestResult?.url) {
    pushCandidate({
      url: manifestResult.url,
      sourceKind: "manifest",
      versionDate: manifestResult.versionDate ?? bogotaToday,
      expectedSizeBytes: manifestResult.expectedSizeBytes
    });
  }

  pushCandidate({
    url: primaryGtfsUrl,
    sourceKind: "primary_fallback",
    versionDate: manifestResult?.versionDate ?? bogotaToday,
    expectedSizeBytes: null
  });

  for (const gcsCandidate of buildGcsFallbackCandidates(nowDate, gcsBaseUrl, gcsLookbackDays)) {
    pushCandidate(gcsCandidate);
  }

  const partPath = `${options.destPath}.part`;
  const failures: string[] = [];

  for (const candidate of candidates) {
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const { sha256, bytesWritten } = await streamUrlToPartFile(
          candidate.url,
          partPath,
          maxBytes,
          downloadTimeoutMs,
          stallTimeoutMs,
          candidate.expectedSizeBytes,
          fetchFn,
          options.logger
        );

        await ensureGtfsCacheDir(path.dirname(options.destPath));
        await chmod(partPath, GTFS_CACHE_FILE_MODE).catch(() => undefined);
        await rename(partPath, options.destPath);
        await chmod(options.destPath, GTFS_CACHE_FILE_MODE).catch(() => undefined);

        return {
          filePath: options.destPath,
          sourceUrl: candidate.url,
          sourceKind: candidate.sourceKind,
          sha256,
          bytesWritten,
          versionDate: candidate.versionDate
        };
      } catch (error) {
        await rm(partPath, { force: true }).catch(() => undefined);

        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof NonRetryableDownloadError) {
          failures.push(`${candidate.url}: ${message}`);
          break;
        }

        if (attempt < maxRetries) {
          const delayMs = retryBaseDelayMs * 2 ** attempt;
          if (delayMs > 0) {
            await sleepFn(delayMs);
          }
          continue;
        }

        failures.push(`${candidate.url}: ${message}`);
      }
    }
  }

  throw new Error(
    `Failed to download GTFS ZIP from all candidate sources:\n${failures.join("\n")}`
  );
}
