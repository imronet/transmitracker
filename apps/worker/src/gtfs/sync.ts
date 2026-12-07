import { access, rm } from "node:fs/promises";
import path from "node:path";
import { toBogotaDateParts } from "@transmitracker/core";
import {
  createDbClient,
  getActiveGtfsSnapshot,
  getActiveTransitLegTargets,
  upsertGtfsCatalogSync,
  upsertWorkerHeartbeat,
  type DbSql,
  type TransitLegTarget
} from "@transmitracker/db";
import type { WorkerLogger } from "../logger.js";
import {
  computeFileSha256,
  downloadGtfsZip,
  validateZipFile,
  type GtfsDownloadOptions,
  type GtfsDownloadSourceKind
} from "./downloader.js";
import { parseGtfsZip, type ParseGtfsStats } from "./parser.js";

export const GTFS_SYNC_WORKER_NAME = "gtfs-sync";

export interface RunGtfsSyncOptions {
  sql: DbSql;
  zipPath: string;
  extraTargets?: readonly TransitLegTarget[] | undefined;
  forceRecomputeProfiles?: boolean | undefined;
  forceDownload?: boolean | undefined;
  batchSize?: number | undefined;
  workerName?: string | undefined;
  now?: (() => Date) | undefined;
  logger?: WorkerLogger | undefined;
  downloadOptions?: Omit<GtfsDownloadOptions, "destPath" | "now"> | undefined;
}

export interface GtfsSyncSummary {
  snapshotId: string;
  versionDate: string;
  sourceUrl: string;
  sourceKind: GtfsDownloadSourceKind | "local_cache";
  sha256: string;
  skippedDownload: boolean;
  skippedCatalogSync: boolean;
  targetsCount: number;
  routesUpserted: number;
  stopsUpserted: number;
  routePatternsUpserted: number;
  legProfilesUpserted: number;
  parseStats: ParseGtfsStats | null;
  durationMs: number;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function mergeTransitLegTargets(
  dbTargets: readonly TransitLegTarget[],
  extraTargets: readonly TransitLegTarget[]
): TransitLegTarget[] {
  const merged = new Map<string, TransitLegTarget>();
  for (const target of [...dbTargets, ...extraTargets]) {
    const key = `${target.routeId}|${target.originStopId}|${target.destStopId}`;
    if (!merged.has(key)) {
      merged.set(key, target);
    }
  }
  return Array.from(merged.values());
}

/**
 * Orchestrates daily GTFS ingestion and filtered Supabase catalog sync:
 * 1. Reuses a cached local ZIP if it already matches the active DB snapshot for today
 *    (avoiding redundant downloads); otherwise streams the latest ZIP atomically.
 * 2. Skips parsing and catalog upsert when SHA-256 is unchanged and
 *    `forceRecomputeProfiles` is false.
 * 3. Streams the ZIP in two memory-bounded passes for active commute leg targets
 *    and upserts the filtered catalog atomically in bounded batches.
 * 4. Updates `public.worker_heartbeats` for `worker_name = 'gtfs-sync'`.
 */
export async function runGtfsSync(options: RunGtfsSyncOptions): Promise<GtfsSyncSummary> {
  const startedAt = Date.now();
  const workerName = options.workerName ?? GTFS_SYNC_WORKER_NAME;
  const forceRecomputeProfiles = options.forceRecomputeProfiles ?? false;
  const forceDownload = options.forceDownload ?? false;
  const nowFn = options.now ?? (() => new Date());
  const bogotaToday = toBogotaDateParts(nowFn()).isoDate;

  const activeSnapshot = await getActiveGtfsSnapshot(options.sql);

  let hasValidLocalZip = false;
  if (await fileExists(options.zipPath)) {
    try {
      await validateZipFile(options.zipPath);
      hasValidLocalZip = !forceDownload;
    } catch (zipErr: unknown) {
      options.logger?.warn(
        "gtfs-sync",
        "Cached GTFS ZIP failed integrity validation; purging corrupt file before re-download",
        {
          zipPath: options.zipPath,
          error: zipErr instanceof Error ? zipErr.message : String(zipErr)
        }
      );
      await rm(options.zipPath, { force: true });
    }
  }

  const resolveDownloaded = async (): Promise<{
    sha256: string;
    sourceUrl: string;
    sourceKind: GtfsDownloadSourceKind | "local_cache";
    versionDate: string;
    skippedDownload: boolean;
  }> => {
    if (hasValidLocalZip && activeSnapshot !== null && activeSnapshot.version_date === bogotaToday) {
      const localSha = await computeFileSha256(options.zipPath);
      if (localSha === activeSnapshot.sha256) {
        return {
          sha256: localSha,
          sourceUrl: activeSnapshot.source_url,
          sourceKind: "local_cache",
          versionDate: activeSnapshot.version_date,
          skippedDownload: true
        };
      }
    }

    const downloaded = await downloadGtfsZip({
      logger: options.logger,
      ...options.downloadOptions,
      destPath: options.zipPath,
      now: nowFn
    });
    return {
      sha256: downloaded.sha256,
      sourceUrl: downloaded.sourceUrl,
      sourceKind: downloaded.sourceKind,
      versionDate: downloaded.versionDate,
      skippedDownload: false
    };
  };

  const { sha256, sourceUrl, sourceKind, versionDate, skippedDownload } = await resolveDownloaded();

  if (
    activeSnapshot !== null &&
    activeSnapshot.sha256 === sha256 &&
    !forceRecomputeProfiles
  ) {
    const durationMs = Date.now() - startedAt;
    await upsertWorkerHeartbeat(options.sql, {
      workerName,
      gtfsRtLive: false,
      gtfsVersion: activeSnapshot.version_date,
      metaJson: {
        sha256,
        source_url: sourceUrl,
        source_kind: sourceKind,
        skipped_download: skippedDownload,
        skipped_catalog_sync: true,
        duration_ms: durationMs
      }
    });

    return {
      snapshotId: activeSnapshot.id,
      versionDate: activeSnapshot.version_date,
      sourceUrl,
      sourceKind,
      sha256,
      skippedDownload,
      skippedCatalogSync: true,
      targetsCount: 0,
      routesUpserted: 0,
      stopsUpserted: 0,
      routePatternsUpserted: 0,
      legProfilesUpserted: 0,
      parseStats: null,
      durationMs
    };
  }

  const dbTargets = await getActiveTransitLegTargets(options.sql);
  const mergedTargets = mergeTransitLegTargets(dbTargets, options.extraTargets ?? []);

  const parsed = await parseGtfsZip({
    zipPath: options.zipPath,
    targets: mergedTargets
  });

  const syncResult = await upsertGtfsCatalogSync(options.sql, {
    snapshot: {
      versionDate,
      sourceUrl,
      sha256
    },
    routes: parsed.routes,
    stops: parsed.stops,
    routePatterns: parsed.routePatterns,
    legProfiles: parsed.legProfiles,
    batchSize: options.batchSize
  });

  const durationMs = Date.now() - startedAt;

  await upsertWorkerHeartbeat(options.sql, {
    workerName,
    gtfsRtLive: false,
    gtfsVersion: syncResult.snapshot.version_date,
    metaJson: {
      snapshot_id: syncResult.snapshot.id,
      sha256,
      source_url: sourceUrl,
      source_kind: sourceKind,
      skipped_download: skippedDownload,
      skipped_catalog_sync: false,
      targets_count: mergedTargets.length,
      routes_upserted: syncResult.routesUpserted,
      stops_upserted: syncResult.stopsUpserted,
      route_patterns_upserted: syncResult.routePatternsUpserted,
      leg_profiles_upserted: syncResult.legProfilesUpserted,
      stop_times_scanned: parsed.stats.stopTimesScanned,
      stop_times_retained: parsed.stats.stopTimesRetained,
      duration_ms: durationMs
    }
  });

  return {
    snapshotId: syncResult.snapshot.id,
    versionDate: syncResult.snapshot.version_date,
    sourceUrl,
    sourceKind,
    sha256,
    skippedDownload,
    skippedCatalogSync: false,
    targetsCount: mergedTargets.length,
    routesUpserted: syncResult.routesUpserted,
    stopsUpserted: syncResult.stopsUpserted,
    routePatternsUpserted: syncResult.routePatternsUpserted,
    legProfilesUpserted: syncResult.legProfilesUpserted,
    parseStats: parsed.stats,
    durationMs
  };
}

/**
 * CLI entry point for manual or cron-triggered GTFS catalog sync.
 */
export async function runGtfsSyncCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const connectionString =
    process.env.DATABASE_URL_SESSION ?? process.env.DATABASE_URL ?? "";
  if (!connectionString.trim()) {
    throw new Error(
      "Missing DATABASE_URL_SESSION (or DATABASE_URL) environment variable for GTFS sync."
    );
  }

  const zipPath =
    process.env.GTFS_CACHE_PATH ?? path.resolve(process.cwd(), "gtfs-cache/GTFS.zip");
  const forceRecomputeProfiles = argv.includes("--force-recompute");
  const forceDownload = argv.includes("--force-download");

  const sql = createDbClient({
    connectionString,
    profile: "session"
  });

  try {
    const summary = await runGtfsSync({
      sql,
      zipPath,
      forceRecomputeProfiles,
      forceDownload
    });
    console.log(JSON.stringify(summary));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isMainModule) {
  runGtfsSyncCli().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
