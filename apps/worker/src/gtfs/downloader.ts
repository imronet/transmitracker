import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import { toBogotaDateParts } from "@transmitracker/core";

export const DEFAULT_MANIFEST_URL = "https://gtfs.transmilenio.gov.co/manifest.json";
export const DEFAULT_PRIMARY_GTFS_URL = "https://gtfs.transmilenio.gov.co/GTFS.zip";
export const DEFAULT_GCS_BASE_URL = "https://storage.googleapis.com/gtfs-estaticos";
export const DEFAULT_MAX_BYTES = 350 * 1024 * 1024; // 350 MiB
export const DEFAULT_MANIFEST_TIMEOUT_MS = 15_000;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 180_000;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
export const DEFAULT_GCS_LOOKBACK_DAYS = 3;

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
  maxRetries?: number | undefined;
  retryBaseDelayMs?: number | undefined;
  fetchFn?: typeof fetch | undefined;
  sleepFn?: ((ms: number) => Promise<void>) | undefined;
  now?: (() => Date) | undefined;
}

export interface GtfsDownloadResult {
  filePath: string;
  sourceUrl: string;
  sourceKind: GtfsDownloadSourceKind;
  sha256: string;
  bytesWritten: number;
  versionDate: string;
}

interface DownloadCandidate {
  url: string;
  sourceKind: GtfsDownloadSourceKind;
  versionDate: string;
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
 * Extracts a static GTFS ZIP URL and optional version date from TransMilenio's
 * manifest.json payload without assuming a rigid schema.
 */
export function extractStaticGtfsFromManifest(
  manifest: unknown,
  manifestUrl: string
): { url: string | null; versionDate: string | null } {
  let foundUrl: string | null = null;
  let foundDate: string | null = null;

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
  const dateKeys = new Set([
    "version_date",
    "date",
    "updated_at",
    "published_at",
    "last_modified",
    "generated_at",
    "version"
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

    // Prioritize explicit static keys first
    for (const [key, val] of Object.entries(record)) {
      const lowerKey = key.toLowerCase();
      if (REALTIME_HINT_RE.test(lowerKey)) {
        continue;
      }
      if (typeof val === "string") {
        if (foundDate === null && dateKeys.has(lowerKey)) {
          const parsedDate = extractIsoDateFromString(val);
          if (parsedDate) {
            foundDate = parsedDate;
          }
        }
        if (foundUrl === null && preferredUrlKeys.has(lowerKey)) {
          const resolved = resolveStaticUrlCandidate(val, manifestUrl);
          if (resolved) {
            foundUrl = resolved;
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

  return { url: foundUrl, versionDate: foundDate };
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
): Promise<{ url: string | null; versionDate: string | null } | null> {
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
  timeoutMs: number,
  fetchFn: typeof fetch
): Promise<{ sha256: string; bytesWritten: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Download timed out after ${String(timeoutMs)}ms: ${url}`));
  }, timeoutMs);

  let fileStream: ReturnType<typeof createWriteStream> | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  try {
    const response = await fetchFn(url, {
      method: "GET",
      signal: controller.signal,
      headers: {
        "User-Agent": "TransMiTracker-Worker/0.1"
      }
    });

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

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader !== null) {
      const declaredBytes = Number(contentLengthHeader);
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new NonRetryableDownloadError(
          `Declared Content-Length (${String(declaredBytes)} bytes) exceeds maxBytes (${String(maxBytes)} bytes).`
        );
      }
    }

    if (!response.body) {
      throw new RetryableDownloadError(`Empty response body from ${url}`);
    }

    await mkdir(path.dirname(partPath), { recursive: true });
    fileStream = createWriteStream(partPath);
    const hash = createHash("sha256");
    let bytesWritten = 0;

    reader = response.body.getReader();

    while (true) {
      const readResult = await reader.read();
      if (readResult.done) {
        break;
      }
      const chunk = readResult.value;
      if (chunk.byteLength === 0) {
        continue;
      }

      bytesWritten += chunk.byteLength;
      if (bytesWritten > maxBytes) {
        throw new NonRetryableDownloadError(
          `Download exceeded maxBytes limit (${String(maxBytes)} bytes) from ${url}`
        );
      }

      hash.update(chunk);
      await writeChunkWithBackpressure(fileStream, chunk);
    }

    fileStream.end();
    await finished(fileStream);
    fileStream = null;

    if (bytesWritten === 0) {
      throw new RetryableDownloadError(`Downloaded 0 bytes from ${url}`);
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
    }
    await rm(partPath, { force: true }).catch(() => undefined);

    if (error instanceof NonRetryableDownloadError || error instanceof RetryableDownloadError) {
      throw error;
    }
    throw new RetryableDownloadError(
      error instanceof Error ? error.message : String(error)
    );
  } finally {
    clearTimeout(timer);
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
      versionDate: parts.isoDate
    });
  }

  return candidates;
}

/**
 * Downloads the latest TransMilenio GTFS ZIP atomically to `destPath` using a
 * streaming `.part` file with incremental SHA-256 hashing, bounded byte cap,
 * bounded retries on network/5xx errors, and zero retries on 4xx/429 responses.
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
      versionDate: manifestResult.versionDate ?? bogotaToday
    });
  }

  pushCandidate({
    url: primaryGtfsUrl,
    sourceKind: "primary_fallback",
    versionDate: manifestResult?.versionDate ?? bogotaToday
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
          fetchFn
        );

        await mkdir(path.dirname(options.destPath), { recursive: true });
        await rename(partPath, options.destPath);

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
