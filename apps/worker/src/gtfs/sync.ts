import { access, constants as fsConstants, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { toBogotaDateParts, type DayGroup } from "@transmitracker/core";
import {
  createDbClient,
  getActiveGtfsSnapshot,
  getActiveTransitLegTargets,
  getMissingTransitLegTargets,
  upsertGtfsCatalogSync,
  upsertRouteLegProfiles,
  upsertWorkerHeartbeat,
  type DbSql,
  type RouteLegProfileUpsertInput,
  type TransitLegTarget
} from "@transmitracker/db";
import { createLogger, type WorkerLogger } from "../logger.js";
import {
  computeFileSha256,
  downloadGtfsZip,
  validateZipFile,
  type GtfsDownloadOptions,
  type GtfsDownloadSourceKind
} from "./downloader.js";
import {
  extractLegProfilesFromGtfsZip,
  parseGtfsZip,
  type ExtractLegProfilesStats,
  type ParseGtfsStats
} from "./parser.js";

export const GTFS_SYNC_WORKER_NAME = "gtfs-sync";
export const DEFAULT_GTFS_CACHE_DIR = "/tmp/transmitracker-gtfs";

export interface AsyncMutex {
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
  isLocked(): boolean;
}

/**
 * Lightweight FIFO in-process async mutex to serialize GTFS ZIP downloads and
 * streaming parses so daily `gtfs-sync` and on-demand backfill never run
 * concurrently on low-power worker hardware.
 */
export function createAsyncMutex(): AsyncMutex {
  let tail: Promise<void> = Promise.resolve();
  let lockedCount = 0;

  return {
    async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
      const previous = tail;
      let releaseCurrent!: () => void;
      tail = new Promise<void>((resolve) => {
        releaseCurrent = resolve;
      });

      lockedCount += 1;
      await previous;
      try {
        return await fn();
      } finally {
        lockedCount -= 1;
        releaseCurrent();
      }
    },
    isLocked(): boolean {
      return lockedCount > 0;
    }
  };
}

/**
 * Shared default process-wide mutex coordinating daily GTFS sync and on-demand
 * profile backfill.
 */
export const defaultGtfsSyncMutex: AsyncMutex = createAsyncMutex();

/**
 * Builds a canonical key for a `(routeId, originStopId, destStopId)` transit leg tuple.
 */
export function buildTransitLegTargetKey(target: TransitLegTarget): string {
  return `${target.routeId}|${target.originStopId}|${target.destStopId}`;
}

/**
 * Snapshot-scoped in-memory tracker of transit leg tuples already attempted for
 * on-demand profile extraction. Prevents repeated GTFS ZIP scans when a leg
 * legitimately has zero matching trips in the current snapshot, and resets
 * automatically whenever `snapshotId` changes.
 */
export class SnapshotAttemptedLegTracker {
  private activeSnapshotId: string | null = null;
  private readonly attemptedKeys = new Set<string>();

  private syncSnapshot(snapshotId: string): void {
    if (this.activeSnapshotId !== snapshotId) {
      this.activeSnapshotId = snapshotId;
      this.attemptedKeys.clear();
    }
  }

  filterUnattempted(
    snapshotId: string,
    targets: readonly TransitLegTarget[]
  ): TransitLegTarget[] {
    this.syncSnapshot(snapshotId);
    return targets.filter((target) => !this.attemptedKeys.has(buildTransitLegTargetKey(target)));
  }

  markAttempted(snapshotId: string, targets: readonly TransitLegTarget[]): void {
    this.syncSnapshot(snapshotId);
    for (const target of targets) {
      this.attemptedKeys.add(buildTransitLegTargetKey(target));
    }
  }

  hasAttempted(snapshotId: string, target: TransitLegTarget): boolean {
    if (this.activeSnapshotId !== snapshotId) {
      return false;
    }
    return this.attemptedKeys.has(buildTransitLegTargetKey(target));
  }

  getActiveSnapshotId(): string | null {
    return this.activeSnapshotId;
  }

  size(): number {
    return this.attemptedKeys.size;
  }

  reset(): void {
    this.activeSnapshotId = null;
    this.attemptedKeys.clear();
  }
}

/**
 * Resolves the GTFS cache directory from environment variables:
 * `GTFS_CACHE_DIR` -> `GTFS_DATA_DIR` -> `/tmp/transmitracker-gtfs`.
 */
export function resolveGtfsCacheDir(
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  const fromCacheDir = env.GTFS_CACHE_DIR?.trim();
  if (fromCacheDir) {
    return fromCacheDir;
  }
  const fromDataDir = env.GTFS_DATA_DIR?.trim();
  if (fromDataDir) {
    return fromDataDir;
  }
  return DEFAULT_GTFS_CACHE_DIR;
}

/**
 * Resolves the local cached `GTFS.zip` path from environment variables:
 * `GTFS_CACHE_PATH` -> `<resolveGtfsCacheDir(env)>/GTFS.zip`.
 */
export function resolveGtfsZipPath(
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  const explicitPath = env.GTFS_CACHE_PATH?.trim();
  if (explicitPath) {
    return explicitPath;
  }
  return path.join(resolveGtfsCacheDir(env), "GTFS.zip");
}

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
  mutex?: AsyncMutex | undefined;
  attemptedLegTracker?: SnapshotAttemptedLegTracker | undefined;
}

export interface GtfsSyncSummary {
  snapshotId: string;
  versionDate: string;
  sourceUrl: string;
  sourceKind: GtfsDownloadSourceKind | "local_cache";
  sha256: string;
  skippedDownload: boolean;
  skippedCatalogSync: boolean;
  backfilledMissingTargetsCount: number;
  targetsCount: number;
  routesUpserted: number;
  stopsUpserted: number;
  routePatternsUpserted: number;
  legProfilesUpserted: number;
  parseStats: ParseGtfsStats | null;
  durationMs: number;
}

export interface BackfillMissingLegProfilesOptions {
  sql: DbSql;
  zipPath: string;
  tracker?: SnapshotAttemptedLegTracker | undefined;
  mutex?: AsyncMutex | undefined;
  batchSize?: number | undefined;
  now?: (() => Date) | undefined;
  logger?: WorkerLogger | undefined;
  downloadOptions?: Omit<GtfsDownloadOptions, "destPath" | "now"> | undefined;
}

export type BackfillLegProfilesStatus =
  | "no_active_snapshot"
  | "no_missing_targets"
  | "all_attempted"
  | "backfilled";

export interface BackfillLegProfilesSummary {
  status: BackfillLegProfilesStatus;
  snapshotId: string | null;
  legsRequested: number;
  legsMatched: number;
  profilesUpserted: number;
  redownloadedZip: boolean;
  extractStats: ExtractLegProfilesStats | null;
  durationMs: number;
}

async function isReadableFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.R_OK);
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
    const key = buildTransitLegTargetKey(target);
    if (!merged.has(key)) {
      merged.set(key, target);
    }
  }
  return Array.from(merged.values());
}

// Decide before batching. A single operating hour replaces the entire day,
// while 24 inactive markers and a completely absent leg both mean no samples.
export function findMissingServiceDays(
  targets: readonly TransitLegTarget[],
  profiles: readonly RouteLegProfileUpsertInput[]
) {
  const operating = new Map<string, Set<DayGroup>>();
  for (const profile of profiles) {
    if (!profile.operates) continue;
    const key = buildTransitLegTargetKey(profile);
    const days = operating.get(key) ?? new Set<DayGroup>();
    days.add(profile.dayGroup);
    operating.set(key, days);
  }

  const groups: DayGroup[] = ["weekday", "saturday", "sunday_holiday"];
  return targets.flatMap((target) => {
    const days = operating.get(buildTransitLegTargetKey(target));
    return groups.filter((group) => !days?.has(group)).map((dayGroup) => ({ ...target, dayGroup }));
  });
}

async function ensureValidCachedZip(options: {
  zipPath: string;
  forceDownload: boolean;
  nowFn: () => Date;
  logger?: WorkerLogger | undefined;
  downloadOptions?: Omit<GtfsDownloadOptions, "destPath" | "now"> | undefined;
}): Promise<{ validLocalZip: boolean }> {
  if (await isReadableFile(options.zipPath)) {
    try {
      await validateZipFile(options.zipPath);
      return { validLocalZip: !options.forceDownload };
    } catch (zipErr: unknown) {
      options.logger?.warn(
        "gtfs-sync",
        "Cached GTFS ZIP failed integrity validation; purging corrupt file before re-download",
        {
          zipPath: options.zipPath,
          error: zipErr instanceof Error ? zipErr.message : String(zipErr)
        }
      );
      await rm(options.zipPath, { force: true }).catch(() => undefined);
    }
  }
  return { validLocalZip: false };
}

/**
 * Lightweight on-demand backfill for enabled transit legs that currently have
 * zero `route_leg_profiles` rows for the active GTFS snapshot:
 *
 * 1. Cheap SQL query for missing enabled transit legs. Returns immediately
 *    with zero disk/CPU work when empty.
 * 2. Filters out `(snapshotId, routeId, originStopId, destStopId)` tuples
 *    already attempted in-memory for the active snapshot.
 * 3. Acquires the shared GTFS mutex, re-checks missing targets, ensures the
 *    local cached `GTFS.zip` is readable and valid (only re-downloading if
 *    missing/corrupted), stream-extracts profiles strictly for the missing
 *    legs, and upserts them into `public.route_leg_profiles`.
 * 4. Records attempted tuples for `snapshotId` and logs a concise summary.
 */
export async function backfillMissingLegProfiles(
  options: BackfillMissingLegProfilesOptions
): Promise<BackfillLegProfilesSummary> {
  const startedAt = Date.now();
  const nowFn = options.now ?? (() => new Date());
  const mutex = options.mutex ?? defaultGtfsSyncMutex;

  // Step 1: Fast cheap SQL check before acquiring mutex or touching disk
  const activeSnapshot = await getActiveGtfsSnapshot(options.sql);
  if (activeSnapshot === null) {
    return {
      status: "no_active_snapshot",
      snapshotId: null,
      legsRequested: 0,
      legsMatched: 0,
      profilesUpserted: 0,
      redownloadedZip: false,
      extractStats: null,
      durationMs: Date.now() - startedAt
    };
  }

  const initialMissing = await getMissingTransitLegTargets(options.sql, activeSnapshot.id);
  if (initialMissing.length === 0) {
    return {
      status: "no_missing_targets",
      snapshotId: activeSnapshot.id,
      legsRequested: 0,
      legsMatched: 0,
      profilesUpserted: 0,
      redownloadedZip: false,
      extractStats: null,
      durationMs: Date.now() - startedAt
    };
  }

  // Step 2: Filter out tuples already attempted for this active snapshot
  const initialPending = options.tracker
    ? options.tracker.filterUnattempted(activeSnapshot.id, initialMissing)
    : initialMissing;

  if (initialPending.length === 0) {
    return {
      status: "all_attempted",
      snapshotId: activeSnapshot.id,
      legsRequested: 0,
      legsMatched: 0,
      profilesUpserted: 0,
      redownloadedZip: false,
      extractStats: null,
      durationMs: Date.now() - startedAt
    };
  }

  // Step 3: Serialize against daily gtfs-sync via shared in-process mutex
  return mutex.runExclusive(async () => {
    const currentSnapshot = await getActiveGtfsSnapshot(options.sql);
    if (currentSnapshot === null) {
      return {
        status: "no_active_snapshot",
        snapshotId: null,
        legsRequested: 0,
        legsMatched: 0,
        profilesUpserted: 0,
        redownloadedZip: false,
        extractStats: null,
        durationMs: Date.now() - startedAt
      };
    }

    const currentMissing = await getMissingTransitLegTargets(options.sql, currentSnapshot.id);
    if (currentMissing.length === 0) {
      return {
        status: "no_missing_targets",
        snapshotId: currentSnapshot.id,
        legsRequested: 0,
        legsMatched: 0,
        profilesUpserted: 0,
        redownloadedZip: false,
        extractStats: null,
        durationMs: Date.now() - startedAt
      };
    }

    const targetsToExtract = options.tracker
      ? options.tracker.filterUnattempted(currentSnapshot.id, currentMissing)
      : currentMissing;

    if (targetsToExtract.length === 0) {
      return {
        status: "all_attempted",
        snapshotId: currentSnapshot.id,
        legsRequested: 0,
        legsMatched: 0,
        profilesUpserted: 0,
        redownloadedZip: false,
        extractStats: null,
        durationMs: Date.now() - startedAt
      };
    }

    let redownloadedZip = false;
    const { validLocalZip } = await ensureValidCachedZip({
      zipPath: options.zipPath,
      forceDownload: false,
      nowFn,
      logger: options.logger,
      downloadOptions: options.downloadOptions
    });

    if (!validLocalZip) {
      options.logger?.info(
        "gtfs-backfill",
        "Local cached GTFS ZIP missing or unreadable; downloading before profile backfill",
        {
          snapshotId: currentSnapshot.id,
          zipPath: options.zipPath,
          legsRequested: targetsToExtract.length
        }
      );
      await downloadGtfsZip({
        logger: options.logger,
        ...options.downloadOptions,
        destPath: options.zipPath,
        now: nowFn
      });
      redownloadedZip = true;
    }

    const extracted = await extractLegProfilesFromGtfsZip({
      zipPath: options.zipPath,
      targets: targetsToExtract
    });

    const profilesUpserted =
      extracted.legProfiles.length > 0
        ? await upsertRouteLegProfiles(options.sql, {
            snapshotId: currentSnapshot.id,
            legProfiles: extracted.legProfiles,
            batchSize: options.batchSize
          })
        : 0;

    // Step 4: Record attempted tuples for this snapshotId only after extraction & upsert succeed
    options.tracker?.markAttempted(currentSnapshot.id, targetsToExtract);

    const durationMs = Date.now() - startedAt;
    options.logger?.info("gtfs-backfill", "Completed on-demand leg profile backfill", {
      snapshotId: currentSnapshot.id,
      legsRequested: targetsToExtract.length,
      legsMatched: extracted.matchedTargetsCount,
      profilesUpserted,
      redownloadedZip,
      stopTimesScanned: extracted.stats.stopTimesScanned,
      stopTimesRetained: extracted.stats.stopTimesRetained,
      durationMs
    });

    return {
      status: "backfilled",
      snapshotId: currentSnapshot.id,
      legsRequested: targetsToExtract.length,
      legsMatched: extracted.matchedTargetsCount,
      profilesUpserted,
      redownloadedZip,
      extractStats: extracted.stats,
      durationMs
    };
  });
}

/**
 * Orchestrates daily GTFS ingestion and filtered Supabase catalog sync:
 * 1. Reuses a cached local ZIP if it already matches the active DB snapshot for today
 *    (avoiding redundant downloads); otherwise streams the latest ZIP atomically.
 * 2. When SHA-256 matches the active snapshot and `forceRecomputeProfiles` is false,
 *    skips full catalog upsert, checks for any enabled transit legs missing
 *    `route_leg_profiles` for the active snapshot, and backfills them from the
 *    local cached ZIP before returning.
 * 3. Streams the ZIP in two memory-bounded passes for active commute leg targets
 *    and upserts the filtered catalog atomically in bounded batches.
 * 4. Updates `public.worker_heartbeats` for `worker_name = 'gtfs-sync'`.
 */
export async function runGtfsSync(options: RunGtfsSyncOptions): Promise<GtfsSyncSummary> {
  const mutex = options.mutex ?? defaultGtfsSyncMutex;

  return mutex.runExclusive(async () => {
    const startedAt = Date.now();
    const workerName = options.workerName ?? GTFS_SYNC_WORKER_NAME;
    const forceRecomputeProfiles = options.forceRecomputeProfiles ?? false;
    const forceDownload = options.forceDownload ?? false;
    const nowFn = options.now ?? (() => new Date());
    const bogotaToday = toBogotaDateParts(nowFn()).isoDate;

    const activeSnapshot = await getActiveGtfsSnapshot(options.sql);

    const { validLocalZip: hasValidLocalZip } = await ensureValidCachedZip({
      zipPath: options.zipPath,
      forceDownload,
      nowFn,
      logger: options.logger,
      downloadOptions: options.downloadOptions
    });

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

    const { sha256, sourceUrl, sourceKind, versionDate, skippedDownload } =
      await resolveDownloaded();

    if (
      activeSnapshot !== null &&
      activeSnapshot.sha256 === sha256 &&
      !forceRecomputeProfiles
    ) {
      // Even when SHA-256 is unchanged, backfill any enabled transit legs that
      // still have zero profiles for the active snapshot from the local cached ZIP.
      const missingTargets = await getMissingTransitLegTargets(options.sql, activeSnapshot.id);
      let backfilledProfilesCount = 0;

      if (missingTargets.length > 0) {
        const extracted = await extractLegProfilesFromGtfsZip({
          zipPath: options.zipPath,
          targets: missingTargets
        });

        if (extracted.legProfiles.length > 0) {
          backfilledProfilesCount = await upsertRouteLegProfiles(options.sql, {
            snapshotId: activeSnapshot.id,
            legProfiles: extracted.legProfiles,
            batchSize: options.batchSize
          });
        }

        options.attemptedLegTracker?.markAttempted(activeSnapshot.id, missingTargets);

        options.logger?.info(
          "gtfs-sync",
          "Backfilled missing leg profiles from cached GTFS ZIP on unchanged SHA-256",
          {
            snapshotId: activeSnapshot.id,
            legsRequested: missingTargets.length,
            legsMatched: extracted.matchedTargetsCount,
            profilesUpserted: backfilledProfilesCount
          }
        );
      }

      const durationMs = Date.now() - startedAt;
      await upsertWorkerHeartbeat(options.sql, {
        workerName,
        gtfsRtLive: false,
        gtfsVersion: activeSnapshot.version_date,
        metaJson: {
          snapshot_id: activeSnapshot.id,
          sha256,
          source_url: sourceUrl,
          source_kind: sourceKind,
          skipped_download: skippedDownload,
          skipped_catalog_sync: true,
          backfilled_missing_targets: missingTargets.length,
          leg_profiles_upserted: backfilledProfilesCount,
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
        backfilledMissingTargetsCount: missingTargets.length,
        targetsCount: missingTargets.length,
        routesUpserted: 0,
        stopsUpserted: 0,
        routePatternsUpserted: 0,
        legProfilesUpserted: backfilledProfilesCount,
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
      missingServiceDays: findMissingServiceDays(mergedTargets, parsed.legProfiles),
      missingWeekdayTrips: parsed.stats.tripsByDayGroup.weekday === 0,
      batchSize: options.batchSize
    });

    // Record targets covered during full sync against the newly activated snapshot
    options.attemptedLegTracker?.markAttempted(syncResult.snapshot.id, mergedTargets);

    const durationMs = Date.now() - startedAt;
    const coverage = {
      trips_by_day_group: parsed.stats.tripsByDayGroup,
      routes_refreshed: syncResult.routesUpserted,
      routes_carried_forward: syncResult.routesCarriedForward,
      patterns_refreshed: syncResult.routePatternsUpserted,
      patterns_carried_forward: syncResult.routePatternsCarriedForward,
      operating_hours_refreshed: syncResult.operatingHoursRefreshed,
      operating_hours_carried_forward: syncResult.operatingHoursCarriedForward
    };
    options.logger?.info("gtfs-sync", "GTFS service coverage", {
      snapshot_id: syncResult.snapshot.id,
      ...coverage
    });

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
        backfilled_missing_targets: 0,
        targets_count: mergedTargets.length,
        ...coverage,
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
      backfilledMissingTargetsCount: 0,
      targetsCount: mergedTargets.length,
      routesUpserted: syncResult.routesUpserted,
      stopsUpserted: syncResult.stopsUpserted,
      routePatternsUpserted: syncResult.routePatternsUpserted,
      legProfilesUpserted: syncResult.legProfilesUpserted,
      parseStats: parsed.stats,
      durationMs
    };
  });
}

/**
 * CLI entry point for manual or cron-triggered GTFS catalog sync and on-demand
 * leg profile backfill.
 *
 * Supported flags:
 * - `--backfill-profiles`: Backfill only missing enabled transit leg profiles
 *   against the active snapshot using the cached local ZIP.
 * - `--force-recompute`: Re-parse and upsert the full catalog even when SHA-256
 *   is unchanged.
 * - `--force-download`: Force re-downloading `GTFS.zip` from upstream.
 */
export async function runGtfsSyncCli(
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<void> {
  const connectionString = env.DATABASE_URL_SESSION ?? env.DATABASE_URL ?? "";
  if (!connectionString.trim()) {
    throw new Error(
      "Missing DATABASE_URL_SESSION (or DATABASE_URL) environment variable for GTFS sync."
    );
  }

  const zipPath = resolveGtfsZipPath(env);
  const backfillProfilesOnly = argv.includes("--backfill-profiles");
  const forceRecomputeProfiles = argv.includes("--force-recompute");
  const forceDownload = argv.includes("--force-download");
  const logger = createLogger();

  const sql = createDbClient({
    connectionString,
    profile: "session"
  });

  try {
    if (backfillProfilesOnly) {
      const summary = await backfillMissingLegProfiles({
        sql,
        zipPath,
        logger
      });
      console.log(JSON.stringify(summary));
      return;
    }

    const summary = await runGtfsSync({
      sql,
      zipPath,
      forceRecomputeProfiles,
      forceDownload,
      logger
    });
    console.log(JSON.stringify(summary));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function isDirectCliInvocation(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isDirectCliInvocation()) {
  runGtfsSyncCli().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
