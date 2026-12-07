import { access, constants as fsConstants } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import yauzl, { type Entry, type ZipFile } from "yauzl";
import { extractRiderCodes, parseCsvLine } from "../gtfs/parser.js";

export const DEFAULT_LOCAL_GTFS_CACHE_DIR = "/tmp/transmitracker-gtfs";

export interface StaticRouteInfo {
  routeId: string;
  shortName: string;
  longName: string;
  riderCodes: string[];
}

export interface StaticStopInfo {
  stopId: string;
  stopCode: string;
  stopName: string;
}

export interface StaticGtfsIndex {
  zipPath: string;
  routes: Map<string, StaticRouteInfo>;
  stops: Map<string, StaticStopInfo>;
  tripToRouteId: Map<string, string>;
  codeToRouteIds: Map<string, Set<string>>;
  stats: {
    routesIndexed: number;
    stopsIndexed: number;
    tripsIndexed: number;
  };
}

export interface ResolvedRouteFilter {
  token: string;
  normalizedToken: string;
  matchedRouteIds: Set<string>;
}

function stripBom(value: string): string {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function getField(fields: readonly string[], idx: number | undefined): string {
  if (idx === undefined || idx < 0 || idx >= fields.length) {
    return "";
  }
  return (fields[idx] ?? "").trim();
}

function openZipFile(zipPath: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: false }, (err, zipfile) => {
      if (err || !zipfile) {
        reject(err ?? new Error(`Failed to open ZIP file: ${zipPath}`));
        return;
      }
      resolve(zipfile);
    });
  });
}

function indexZipEntries(zipfile: ZipFile): Promise<Map<string, Entry>> {
  return new Promise((resolve, reject) => {
    const entries = new Map<string, Entry>();

    const onEntry = (entry: Entry): void => {
      if (!entry.fileName.endsWith("/")) {
        const normalizedBase = entry.fileName.split("/").pop()?.toLowerCase() ?? "";
        if (normalizedBase.length > 0 && !entries.has(normalizedBase)) {
          entries.set(normalizedBase, entry);
        }
      }
      zipfile.readEntry();
    };

    const onEnd = (): void => {
      cleanup();
      resolve(entries);
    };

    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };

    const cleanup = (): void => {
      zipfile.off("entry", onEntry);
      zipfile.off("end", onEnd);
      zipfile.off("error", onError);
    };

    zipfile.on("entry", onEntry);
    zipfile.on("end", onEnd);
    zipfile.on("error", onError);
    zipfile.readEntry();
  });
}

function openEntryStream(zipfile: ZipFile, entry: Entry): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        reject(err ?? new Error(`Failed to open ZIP entry stream: ${entry.fileName}`));
        return;
      }
      resolve(stream);
    });
  });
}

async function streamCsvEntry(
  zipfile: ZipFile,
  entry: Entry,
  onRow: (fields: string[], headerMap: Map<string, number>) => void
): Promise<void> {
  const stream = await openEntryStream(zipfile, entry);
  const rl = readline.createInterface({
    input: stream,
    crlfDelay: Infinity
  });

  let headerMap: Map<string, number> | null = null;
  try {
    for await (const rawLine of rl) {
      if (headerMap === null) {
        const cleanedHeaderLine = stripBom(rawLine);
        if (cleanedHeaderLine.trim().length === 0) {
          continue;
        }
        const headers = parseCsvLine(cleanedHeaderLine);
        headerMap = new Map<string, number>();
        for (let i = 0; i < headers.length; i += 1) {
          const name = (headers[i] ?? "").trim().toLowerCase();
          if (name.length > 0) {
            headerMap.set(name, i);
          }
        }
        continue;
      }

      if (rawLine.length === 0 || (rawLine.length === 1 && rawLine === "\r")) {
        continue;
      }

      const fields = parseCsvLine(rawLine);
      onRow(fields, headerMap);
    }
  } finally {
    rl.close();
  }
}

function addCodeMapping(
  codeToRouteIds: Map<string, Set<string>>,
  rawCode: string,
  routeId: string
): void {
  const normalized = rawCode.trim().toUpperCase();
  if (normalized.length === 0) {
    return;
  }
  let set = codeToRouteIds.get(normalized);
  if (!set) {
    set = new Set<string>();
    codeToRouteIds.set(normalized, set);
  }
  set.add(routeId);
}

/**
 * Streams only the minimal columns needed from `routes.txt`, `stops.txt`, and
 * `trips.txt` inside a local static `GTFS.zip` archive into lightweight in-memory
 * lookup indexes. Never touches `stop_times.txt`.
 */
export async function loadStaticGtfsIndex(zipPath: string): Promise<StaticGtfsIndex> {
  const zipfile = await openZipFile(zipPath);
  const routes = new Map<string, StaticRouteInfo>();
  const stops = new Map<string, StaticStopInfo>();
  const tripToRouteId = new Map<string, string>();
  const codeToRouteIds = new Map<string, Set<string>>();

  try {
    const entries = await indexZipEntries(zipfile);

    const routesEntry = entries.get("routes.txt");
    if (routesEntry) {
      await streamCsvEntry(zipfile, routesEntry, (fields, h) => {
        const routeId = getField(fields, h.get("route_id"));
        if (!routeId) {
          return;
        }
        const shortName = getField(fields, h.get("route_short_name"));
        const longName = getField(fields, h.get("route_long_name"));
        const riderCodes = extractRiderCodes(shortName, longName);

        routes.set(routeId, {
          routeId,
          shortName,
          longName,
          riderCodes
        });

        addCodeMapping(codeToRouteIds, routeId, routeId);
        if (shortName) {
          addCodeMapping(codeToRouteIds, shortName, routeId);
        }
        for (const code of riderCodes) {
          addCodeMapping(codeToRouteIds, code, routeId);
        }
      });
    }

    const stopsEntry = entries.get("stops.txt");
    if (stopsEntry) {
      await streamCsvEntry(zipfile, stopsEntry, (fields, h) => {
        const stopId = getField(fields, h.get("stop_id"));
        if (!stopId) {
          return;
        }
        const stopCode = getField(fields, h.get("stop_code"));
        const stopName = getField(fields, h.get("stop_name"));
        stops.set(stopId, {
          stopId,
          stopCode,
          stopName
        });
      });
    }

    const tripsEntry = entries.get("trips.txt");
    if (tripsEntry) {
      await streamCsvEntry(zipfile, tripsEntry, (fields, h) => {
        const tripId = getField(fields, h.get("trip_id"));
        const routeId = getField(fields, h.get("route_id"));
        if (!tripId || !routeId) {
          return;
        }
        tripToRouteId.set(tripId, routeId);
      });
    }
  } finally {
    zipfile.close();
  }

  return {
    zipPath,
    routes,
    stops,
    tripToRouteId,
    codeToRouteIds,
    stats: {
      routesIndexed: routes.size,
      stopsIndexed: stops.size,
      tripsIndexed: tripToRouteId.size
    }
  };
}

/**
 * Resolves user-supplied route filter tokens (e.g. `GG536`, `B11`, `H635`, or raw
 * `route_id`) against the optional static GTFS catalog while preserving direct
 * case-insensitive GTFS-RT `route_id` matching.
 */
export function resolveRouteFilters(
  rawTokens: readonly string[],
  catalog: StaticGtfsIndex | null
): ResolvedRouteFilter[] {
  const results: ResolvedRouteFilter[] = [];
  const seen = new Set<string>();

  for (const raw of rawTokens) {
    const trimmed = raw.trim();
    const normalizedToken = trimmed.toUpperCase();
    if (!normalizedToken || seen.has(normalizedToken)) {
      continue;
    }
    seen.add(normalizedToken);

    const matchedRouteIds = new Set<string>();
    if (catalog) {
      const fromIndex = catalog.codeToRouteIds.get(normalizedToken);
      if (fromIndex) {
        for (const routeId of fromIndex) {
          matchedRouteIds.add(routeId);
        }
      }
      if (catalog.routes.has(trimmed)) {
        matchedRouteIds.add(trimmed);
      }
    }

    results.push({
      token: trimmed,
      normalizedToken,
      matchedRouteIds
    });
  }

  return results;
}

/**
 * Resolves the default cached `GTFS.zip` path if one already exists on disk.
 */
export async function findExistingDefaultGtfsZipPath(
  env: NodeJS.ProcessEnv = process.env
): Promise<string | null> {
  const cacheDir = env.GTFS_CACHE_DIR?.trim() || DEFAULT_LOCAL_GTFS_CACHE_DIR;
  const candidates = [
    path.join(cacheDir, "GTFS.zip"),
    path.resolve("data", "GTFS.zip"),
    path.resolve("tmp", "GTFS.zip")
  ];

  for (const candidate of candidates) {
    try {
      await access(candidate, fsConstants.R_OK);
      return candidate;
    } catch {
      // continue checking next candidate
    }
  }

  return null;
}

/**
 * Returns the default destination path used when `--download-gtfs` is requested
 * without an explicit `--gtfs-zip` path.
 */
export function getDefaultGtfsDownloadPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  const cacheDir = env.GTFS_CACHE_DIR?.trim() || DEFAULT_LOCAL_GTFS_CACHE_DIR;
  return path.join(cacheDir, "GTFS.zip");
}
