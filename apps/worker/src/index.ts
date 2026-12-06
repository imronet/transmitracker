import { createServiceHealth, type ServiceHealth } from "@transmitracker/core";

export {
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_GCS_BASE_URL,
  DEFAULT_GCS_LOOKBACK_DAYS,
  DEFAULT_MANIFEST_TIMEOUT_MS,
  DEFAULT_MANIFEST_URL,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_RETRIES,
  DEFAULT_PRIMARY_GTFS_URL,
  DEFAULT_RETRY_BASE_DELAY_MS,
  buildGcsFallbackCandidates,
  computeFileSha256,
  downloadGtfsZip,
  extractStaticGtfsFromManifest,
  type GtfsDownloadOptions,
  type GtfsDownloadResult,
  type GtfsDownloadSourceKind
} from "./gtfs/downloader.js";

export {
  classifyTransitSystem,
  extractRiderCodes,
  parseCsvLine,
  parseGtfsZip,
  type ParseGtfsStats,
  type ParseGtfsZipOptions,
  type ParsedGtfsCatalog,
  type RouteClassificationInput
} from "./gtfs/parser.js";

export {
  GTFS_SYNC_WORKER_NAME,
  runGtfsSync,
  runGtfsSyncCli,
  type GtfsSyncSummary,
  type RunGtfsSyncOptions
} from "./gtfs/sync.js";

export function getWorkerHeartbeat(): ServiceHealth {
  return createServiceHealth("worker");
}

function main(): void {
  const heartbeat = getWorkerHeartbeat();
  console.log(JSON.stringify(heartbeat));
}

const isMainModule =
  process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isMainModule) {
  main();
}
