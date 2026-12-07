import readline from "node:readline";
import yauzl, { type Entry, type ZipFile } from "yauzl";
import {
  computeMedian,
  parseGtfsTimeToSeconds,
  resolveServiceDay,
  secondsToHourBucket,
  type DayGroup,
  type TransitSystem
} from "@transmitracker/core";
import type {
  RouteLegProfileUpsertInput,
  TrackedRoutePatternUpsertInput,
  TrackedRouteUpsertInput,
  TrackedStopUpsertInput,
  TransitLegTarget
} from "@transmitracker/db";

const ALL_DAY_GROUPS: readonly DayGroup[] = ["weekday", "saturday", "sunday_holiday"];
const ZONAL_SECTOR_LETTERS = new Set(["A", "B", "C", "D", "F", "G", "H", "K", "L"]);

const PAIRED_ZONAL_CODE_EXACT_RE = /^([ABCDFGHKL])([ABCDFGHKL])(\d{2,4}[A-Z]?)$/;
const PAIRED_ZONAL_TOKEN_RE = /\b([ABCDFGHKL])([ABCDFGHKL])(\d{2,4}[A-Z]?)\b/g;
const HYPHEN_OR_SLASH_PAIR_RE = /\b([A-M]\d{1,4}[A-Z]?)\s*[-/]\s*([A-M]\d{1,4}[A-Z]?)\b/g;
const ALIMENTADOR_CODE_RE = /^\d{1,2}-\d{1,2}[A-Z]?$/;
const DUAL_CODE_RE = /^[ABCDEFGHJKLM]8\d$/;
const TRONCAL_SHORT_CODE_RE = /^[ABCDEFGHJKLM]\d{1,2}$/;
const ESPECIAL_CODE_RE = /^SE\d+[A-Z]?$/;
const COMPACT_YYYYMMDD_RE = /^(\d{4})(\d{2})(\d{2})$/;

const TRONCAL_COLORS = new Set(["E30613", "ED1C24", "D9232E", "FF0000", "C8102E"]);
const ZONAL_URBANO_COLORS = new Set(["005DA9", "0072BC", "0066CC", "004B93", "0055A5", "1E88E5"]);
const COMPLEMENTARIO_COLORS = new Set(["F7941D", "F39200", "FF7900", "E87722", "FF6600"]);
const ESPECIAL_COLORS = new Set(["7F3F98", "8E24AA", "6A1B9A", "9B26AF"]);
const ALIMENTADOR_COLORS = new Set(["009E49", "53B848", "00A651", "2E7D32"]);

export interface RouteClassificationInput {
  routeType?: string | null | undefined;
  shortName?: string | null | undefined;
  longName?: string | null | undefined;
  routeDesc?: string | null | undefined;
  routeColor?: string | null | undefined;
}

export interface ParseGtfsZipOptions {
  zipPath: string;
  targets?: readonly TransitLegTarget[] | undefined;
}

export interface ParseGtfsStats {
  routesParsed: number;
  stopsParsed: number;
  tripsScanned: number;
  representativeTripsSelected: number;
  targetTripsIndexed: number;
  stopTimesScanned: number;
  stopTimesRetained: number;
  routePatternsBuilt: number;
  legProfilesBuilt: number;
}

export interface ParsedGtfsCatalog {
  routes: TrackedRouteUpsertInput[];
  stops: TrackedStopUpsertInput[];
  routePatterns: TrackedRoutePatternUpsertInput[];
  legProfiles: RouteLegProfileUpsertInput[];
  stats: ParseGtfsStats;
}

export interface ExtractLegProfilesOptions {
  zipPath: string;
  targets: readonly TransitLegTarget[];
}

export interface ExtractLegProfilesStats {
  tripsScanned: number;
  targetTripsIndexed: number;
  stopTimesScanned: number;
  stopTimesRetained: number;
  legProfilesBuilt: number;
}

export interface ExtractedGtfsLegProfiles {
  legProfiles: RouteLegProfileUpsertInput[];
  matchedTargetsCount: number;
  stats: ExtractLegProfilesStats;
}

interface RepresentativeTripMeta {
  routeId: string;
  directionId: 0 | 1;
  headsign: string | null;
  hasWeekday: boolean;
}

interface TargetTripMeta {
  routeId: string;
  dayGroups: DayGroup[];
}

interface FrequencyInterval {
  startSec: number;
  endSec: number;
  headwaySecs: number;
}

interface TripStopObservation {
  stopId: string;
  seq: number;
  arrSec: number;
  depSec: number;
}

interface DepartureSample {
  depSec: number;
  runtimeMin: number;
  frequencyHeadwayMin: number | null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function stripBom(value: string): string {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

/**
 * Lightweight RFC-4180 compliant CSV single-line parser supporting quoted fields,
 * embedded commas, and escaped double quotes ("").
 */
export function parseCsvLine(rawLine: string): string[] {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current);
      current = "";
    } else {
      current += ch;
    }
  }

  fields.push(current);
  return fields;
}

/**
 * Extracts normalized, deduplicated uppercase rider-facing codes for a Bogota route.
 * Expands paired zonal codes such as "HK635" into ["HK635", "H635", "K635"] while
 * leaving non-paired codes (e.g. "SE14", "18-3", "C25") intact.
 */
export function extractRiderCodes(
  shortName: string,
  longName?: string | null
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();

  const addCode = (raw: string): void => {
    const normalized = raw.trim().toUpperCase();
    if (normalized.length > 0 && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  };

  const expandPairedToken = (l1: string, l2: string, digits: string): void => {
    if (ZONAL_SECTOR_LETTERS.has(l1) && ZONAL_SECTOR_LETTERS.has(l2) && l1 !== l2) {
      addCode(`${l1}${l2}${digits}`);
      addCode(`${l1}${digits}`);
      addCode(`${l2}${digits}`);
    }
  };

  const normalizedShort = shortName.trim().toUpperCase();
  if (normalizedShort.length > 0) {
    addCode(normalizedShort);
    const exactPair = PAIRED_ZONAL_CODE_EXACT_RE.exec(normalizedShort);
    if (exactPair && exactPair[1] && exactPair[2] && exactPair[3]) {
      expandPairedToken(exactPair[1], exactPair[2], exactPair[3]);
    }
  }

  const scanText = `${normalizedShort} ${(longName ?? "").toUpperCase()}`;

  PAIRED_ZONAL_TOKEN_RE.lastIndex = 0;
  let pairMatch = PAIRED_ZONAL_TOKEN_RE.exec(scanText);
  while (pairMatch !== null) {
    if (pairMatch[1] && pairMatch[2] && pairMatch[3]) {
      expandPairedToken(pairMatch[1], pairMatch[2], pairMatch[3]);
    }
    pairMatch = PAIRED_ZONAL_TOKEN_RE.exec(scanText);
  }

  HYPHEN_OR_SLASH_PAIR_RE.lastIndex = 0;
  let hyphenMatch = HYPHEN_OR_SLASH_PAIR_RE.exec(scanText);
  while (hyphenMatch !== null) {
    if (hyphenMatch[1] && hyphenMatch[2]) {
      addCode(hyphenMatch[1]);
      addCode(hyphenMatch[2]);
    }
    hyphenMatch = HYPHEN_OR_SLASH_PAIR_RE.exec(scanText);
  }

  return result;
}

/**
 * Deterministically classifies a GTFS route into one of the 7 TransMiTracker
 * database TransitSystem enum values with safe fallback to "zonal_urbano".
 */
export function classifyTransitSystem(input: RouteClassificationInput): TransitSystem {
  const routeType = (input.routeType ?? "").trim();
  const shortName = (input.shortName ?? "").trim().toUpperCase();
  const longName = (input.longName ?? "").trim().toUpperCase();
  const routeDesc = (input.routeDesc ?? "").trim().toUpperCase();
  const routeColor = (input.routeColor ?? "").trim().replace(/^#/, "").toUpperCase();

  const textContext = `${routeDesc} ${longName}`;

  // 1. TransMiCable (GTFS route_type 6 = Gondola / Aerial lift)
  if (
    routeType === "6" ||
    /\bTRANSMICABLE\b/.test(textContext) ||
    /\bCABLE\b/.test(routeDesc) ||
    shortName === "T" ||
    shortName === "CABLE"
  ) {
    return "transmicable";
  }

  // 2. Explicit route_desc / long_name subsystem descriptors
  if (/\bDUAL\b/.test(textContext)) {
    return "dual";
  }
  if (/\bALIMENTADOR\b/.test(textContext)) {
    return "alimentador";
  }
  if (/\bCOMPLEMENTARIO\b/.test(textContext)) {
    return "zonal_complementario";
  }
  if (/\bESPECIAL\b/.test(textContext)) {
    return "zonal_especial";
  }
  if (/\bTRONCAL\b/.test(routeDesc) || /\bTRONCAL\b/.test(longName)) {
    return "troncal";
  }
  if (/\bZONAL\b/.test(routeDesc) || /\bURBANO\b/.test(routeDesc)) {
    return "zonal_urbano";
  }

  // 3. Explicit GTFS route_type for BRT / rail-like trunk corridors
  if (routeType === "0" || routeType === "1" || routeType === "702") {
    return "troncal";
  }

  // 4. Explicit Bogota route_color conventions
  if (routeColor.length > 0) {
    if (TRONCAL_COLORS.has(routeColor)) {
      return "troncal";
    }
    if (ALIMENTADOR_COLORS.has(routeColor)) {
      return "alimentador";
    }
    if (COMPLEMENTARIO_COLORS.has(routeColor)) {
      return "zonal_complementario";
    }
    if (ESPECIAL_COLORS.has(routeColor)) {
      return "zonal_especial";
    }
    if (ZONAL_URBANO_COLORS.has(routeColor)) {
      return "zonal_urbano";
    }
  }

  // 5. Short-name structural heuristics
  if (ALIMENTADOR_CODE_RE.test(shortName)) {
    return "alimentador";
  }
  if (ESPECIAL_CODE_RE.test(shortName)) {
    return "zonal_especial";
  }
  if (DUAL_CODE_RE.test(shortName)) {
    return "dual";
  }
  if (PAIRED_ZONAL_CODE_EXACT_RE.test(shortName)) {
    return "zonal_urbano";
  }
  if (TRONCAL_SHORT_CODE_RE.test(shortName)) {
    return "troncal";
  }

  return "zonal_urbano";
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

function getField(fields: readonly string[], idx: number | undefined): string {
  if (idx === undefined || idx < 0 || idx >= fields.length) {
    return "";
  }
  return (fields[idx] ?? "").trim();
}

function parseDirectionId(raw: string): 0 | 1 {
  return raw === "1" ? 1 : 0;
}

function tryParseGtfsSeconds(raw: string): number | null {
  if (!raw) {
    return null;
  }
  try {
    return parseGtfsTimeToSeconds(raw);
  } catch {
    return null;
  }
}

function addServiceDayGroup(
  map: Map<string, Set<DayGroup>>,
  serviceId: string,
  dayGroup: DayGroup
): void {
  let set = map.get(serviceId);
  if (!set) {
    set = new Set<DayGroup>();
    map.set(serviceId, set);
  }
  set.add(dayGroup);
}

function deduplicateTargets(targets: readonly TransitLegTarget[]): {
  deduplicatedTargets: TransitLegTarget[];
  targetRouteIds: Set<string>;
  targetStopsByRoute: Map<string, Set<string>>;
} {
  const deduplicatedTargets: TransitLegTarget[] = [];
  const seenTargets = new Set<string>();
  const targetRouteIds = new Set<string>();
  const targetStopsByRoute = new Map<string, Set<string>>();

  for (const target of targets) {
    const key = `${target.routeId}|${target.originStopId}|${target.destStopId}`;
    if (seenTargets.has(key)) {
      continue;
    }
    seenTargets.add(key);
    deduplicatedTargets.push(target);
    targetRouteIds.add(target.routeId);

    let stopSet = targetStopsByRoute.get(target.routeId);
    if (!stopSet) {
      stopSet = new Set<string>();
      targetStopsByRoute.set(target.routeId, stopSet);
    }
    stopSet.add(target.originStopId);
    stopSet.add(target.destStopId);
  }

  return { deduplicatedTargets, targetRouteIds, targetStopsByRoute };
}

async function loadServiceDayGroups(
  zipfile: ZipFile,
  entries: ReadonlyMap<string, Entry>
): Promise<Map<string, Set<DayGroup>>> {
  const serviceDayGroups = new Map<string, Set<DayGroup>>();
  const calendarEntry = entries.get("calendar.txt");
  if (calendarEntry) {
    await streamCsvEntry(zipfile, calendarEntry, (fields, h) => {
      const serviceId = getField(fields, h.get("service_id"));
      if (!serviceId) {
        return;
      }
      const weekdayActive =
        getField(fields, h.get("monday")) === "1" ||
        getField(fields, h.get("tuesday")) === "1" ||
        getField(fields, h.get("wednesday")) === "1" ||
        getField(fields, h.get("thursday")) === "1" ||
        getField(fields, h.get("friday")) === "1";

      if (weekdayActive) {
        addServiceDayGroup(serviceDayGroups, serviceId, "weekday");
      }
      if (getField(fields, h.get("saturday")) === "1") {
        addServiceDayGroup(serviceDayGroups, serviceId, "saturday");
      }
      if (getField(fields, h.get("sunday")) === "1") {
        addServiceDayGroup(serviceDayGroups, serviceId, "sunday_holiday");
      }
    });
  }

  const calendarDatesEntry = entries.get("calendar_dates.txt");
  if (calendarDatesEntry) {
    const calendarDefinedServiceIds = new Set(serviceDayGroups.keys());
    await streamCsvEntry(zipfile, calendarDatesEntry, (fields, h) => {
      const serviceId = getField(fields, h.get("service_id"));
      if (!serviceId || calendarDefinedServiceIds.has(serviceId)) {
        return;
      }
      const exceptionType = getField(fields, h.get("exception_type"));
      if (exceptionType !== "1") {
        return;
      }
      const rawDate = getField(fields, h.get("date"));
      const match = COMPACT_YYYYMMDD_RE.exec(rawDate);
      if (!match) {
        return;
      }
      const isoDate = `${match[1]}-${match[2]}-${match[3]}`;
      const dayInfo = resolveServiceDay(isoDate);
      addServiceDayGroup(serviceDayGroups, serviceId, dayInfo.dayGroup);
    });
  }

  return serviceDayGroups;
}

async function loadTripFrequencies(
  zipfile: ZipFile,
  entries: ReadonlyMap<string, Entry>,
  targetTripsMap: ReadonlyMap<string, TargetTripMeta>
): Promise<Map<string, FrequencyInterval[]>> {
  const tripFrequencies = new Map<string, FrequencyInterval[]>();
  const frequenciesEntry = entries.get("frequencies.txt");
  if (frequenciesEntry && targetTripsMap.size > 0) {
    await streamCsvEntry(zipfile, frequenciesEntry, (fields, h) => {
      const tripId = getField(fields, h.get("trip_id"));
      if (!tripId || !targetTripsMap.has(tripId)) {
        return;
      }
      const startSec = tryParseGtfsSeconds(getField(fields, h.get("start_time")));
      const endSec = tryParseGtfsSeconds(getField(fields, h.get("end_time")));
      const headwaySecs = Number(getField(fields, h.get("headway_secs")));
      if (
        startSec === null ||
        endSec === null ||
        !Number.isFinite(headwaySecs) ||
        headwaySecs <= 0 ||
        endSec < startSec
      ) {
        return;
      }
      let list = tripFrequencies.get(tripId);
      if (!list) {
        list = [];
        tripFrequencies.set(tripId, list);
      }
      list.push({ startSec, endSec, headwaySecs });
    });
  }
  return tripFrequencies;
}

function aggregateLegProfiles(params: {
  deduplicatedTargets: readonly TransitLegTarget[];
  targetTripsMap: ReadonlyMap<string, TargetTripMeta>;
  targetTripStops: ReadonlyMap<string, TripStopObservation[]>;
  tripFrequencies: ReadonlyMap<string, FrequencyInterval[]>;
  freqTripFirstStop: ReadonlyMap<string, { minSeq: number; depSec: number }>;
}): { legProfiles: RouteLegProfileUpsertInput[]; matchedTargetsCount: number } {
  const {
    deduplicatedTargets,
    targetTripsMap,
    targetTripStops,
    tripFrequencies,
    freqTripFirstStop
  } = params;

  const targetsByRoute = new Map<string, TransitLegTarget[]>();
  for (const target of deduplicatedTargets) {
    let list = targetsByRoute.get(target.routeId);
    if (!list) {
      list = [];
      targetsByRoute.set(target.routeId, list);
    }
    list.push(target);
  }

  // Map key: `${routeId}|${originStopId}|${destStopId}|${dayGroup}`
  const samplesByTargetDayGroup = new Map<string, DepartureSample[]>();
  const addSample = (
    target: TransitLegTarget,
    dayGroup: DayGroup,
    sample: DepartureSample
  ): void => {
    const key = `${target.routeId}|${target.originStopId}|${target.destStopId}|${dayGroup}`;
    let list = samplesByTargetDayGroup.get(key);
    if (!list) {
      list = [];
      samplesByTargetDayGroup.set(key, list);
    }
    list.push(sample);
  };

  for (const [tripId, tripMeta] of targetTripsMap) {
    const obsList = targetTripStops.get(tripId);
    if (!obsList || obsList.length < 2) {
      continue;
    }
    const routeTargets = targetsByRoute.get(tripMeta.routeId);
    if (!routeTargets) {
      continue;
    }

    const freqIntervals = tripFrequencies.get(tripId);
    const tripFirstDepSec = freqTripFirstStop.get(tripId)?.depSec ?? null;

    for (const target of routeTargets) {
      let bestOrigin: TripStopObservation | null = null;
      let bestDest: TripStopObservation | null = null;

      for (const origin of obsList) {
        if (origin.stopId !== target.originStopId) {
          continue;
        }
        for (const dest of obsList) {
          if (dest.stopId !== target.destStopId) {
            continue;
          }
          if (origin.seq < dest.seq && dest.arrSec >= origin.depSec) {
            if (
              bestOrigin === null ||
              bestDest === null ||
              dest.seq - origin.seq < bestDest.seq - bestOrigin.seq
            ) {
              bestOrigin = origin;
              bestDest = dest;
            }
          }
        }
      }

      if (!bestOrigin || !bestDest) {
        continue;
      }

      const runtimeMin = (bestDest.arrSec - bestOrigin.depSec) / 60;

      if (freqIntervals && freqIntervals.length > 0) {
        const offsetSec =
          tripFirstDepSec !== null && bestOrigin.depSec >= tripFirstDepSec
            ? bestOrigin.depSec - tripFirstDepSec
            : 0;

        for (const interval of freqIntervals) {
          const effectiveStart = interval.startSec + offsetSec;
          const effectiveEnd = interval.endSec + offsetSec;
          const headwayMin = interval.headwaySecs / 60;

          if (effectiveStart === effectiveEnd) {
            for (const dayGroup of tripMeta.dayGroups) {
              addSample(target, dayGroup, {
                depSec: effectiveStart,
                runtimeMin,
                frequencyHeadwayMin: headwayMin
              });
            }
            continue;
          }

          for (let depSec = effectiveStart; depSec < effectiveEnd; depSec += interval.headwaySecs) {
            for (const dayGroup of tripMeta.dayGroups) {
              addSample(target, dayGroup, {
                depSec,
                runtimeMin,
                frequencyHeadwayMin: headwayMin
              });
            }
          }
        }
      } else {
        for (const dayGroup of tripMeta.dayGroups) {
          addSample(target, dayGroup, {
            depSec: bestOrigin.depSec,
            runtimeMin,
            frequencyHeadwayMin: null
          });
        }
      }
    }
  }

  const legProfiles: RouteLegProfileUpsertInput[] = [];
  let matchedTargetsCount = 0;

  for (const target of deduplicatedTargets) {
    const hasAnyTripSample = ALL_DAY_GROUPS.some((dayGroup) => {
      const key = `${target.routeId}|${target.originStopId}|${target.destStopId}|${dayGroup}`;
      return (samplesByTargetDayGroup.get(key)?.length ?? 0) > 0;
    });

    if (!hasAnyTripSample) {
      // Target has zero matching trips across all day groups in this snapshot;
      // avoid fabricating synthetic inactive rows.
      continue;
    }

    matchedTargetsCount += 1;

    for (const dayGroup of ALL_DAY_GROUPS) {
      const key = `${target.routeId}|${target.originStopId}|${target.destStopId}|${dayGroup}`;
      const samples = samplesByTargetDayGroup.get(key) ?? [];

      if (samples.length === 0) {
        // Emit explicit inactive marker rows across all 24 buckets so
        // computeBackwardSchedule() deterministically returns inactive_service.
        for (let hourBucket = 0; hourBucket < 24; hourBucket += 1) {
          legProfiles.push({
            routeId: target.routeId,
            originStopId: target.originStopId,
            destStopId: target.destStopId,
            dayGroup,
            hourBucket,
            schedHeadwayMin: null,
            schedRuntimeMin: null,
            firstDepSec: null,
            lastDepSec: null,
            operates: false
          });
        }
        continue;
      }

      let firstDepSec = Number.POSITIVE_INFINITY;
      let lastDepSec = Number.NEGATIVE_INFINITY;
      const byBucket = new Map<number, DepartureSample[]>();

      for (const sample of samples) {
        if (sample.depSec < firstDepSec) firstDepSec = sample.depSec;
        if (sample.depSec > lastDepSec) lastDepSec = sample.depSec;

        const bucket = secondsToHourBucket(sample.depSec);
        let bucketList = byBucket.get(bucket);
        if (!bucketList) {
          bucketList = [];
          byBucket.set(bucket, bucketList);
        }
        bucketList.push(sample);
      }

      const sortedBuckets = Array.from(byBucket.keys()).sort((a, b) => a - b);

      for (const hourBucket of sortedBuckets) {
        const bucketSamples = byBucket.get(hourBucket) ?? [];
        if (bucketSamples.length === 0) {
          continue;
        }

        bucketSamples.sort((a, b) => a.depSec - b.depSec);

        const positiveRuntimes = bucketSamples
          .map((s) => s.runtimeMin)
          .filter((r) => Number.isFinite(r) && r > 0);
        const schedRuntimeMin =
          positiveRuntimes.length > 0 ? round2(computeMedian(positiveRuntimes)) : null;

        const explicitFreqHeadways = bucketSamples
          .map((s) => s.frequencyHeadwayMin)
          .filter((h): h is number => h !== null && Number.isFinite(h) && h > 0);

        let schedHeadwayMin: number | null = null;
        if (explicitFreqHeadways.length > 0) {
          schedHeadwayMin = round2(computeMedian(explicitFreqHeadways));
        } else if (bucketSamples.length >= 2) {
          const deltasMin: number[] = [];
          for (let i = 1; i < bucketSamples.length; i += 1) {
            const prev = bucketSamples[i - 1];
            const curr = bucketSamples[i];
            if (prev && curr && curr.depSec > prev.depSec) {
              deltasMin.push((curr.depSec - prev.depSec) / 60);
            }
          }
          if (deltasMin.length > 0) {
            schedHeadwayMin = round2(computeMedian(deltasMin));
          }
        }

        legProfiles.push({
          routeId: target.routeId,
          originStopId: target.originStopId,
          destStopId: target.destStopId,
          dayGroup,
          hourBucket,
          schedHeadwayMin,
          schedRuntimeMin,
          firstDepSec: Math.trunc(firstDepSec),
          lastDepSec: Math.trunc(lastDepSec),
          operates: true
        });
      }
    }
  }

  return { legProfiles, matchedTargetsCount };
}

/**
 * Lightweight streaming extraction of `route_leg_profiles` strictly for the
 * requested `targets` from a local GTFS ZIP archive.
 *
 * Unlike `parseGtfsZip()`, this skips `routes.txt`, `stops.txt`, and
 * representative stop-pattern tracking, minimizing CPU and heap overhead on
 * low-power worker hardware (Pentium N3530).
 */
export async function extractLegProfilesFromGtfsZip(
  options: ExtractLegProfilesOptions
): Promise<ExtractedGtfsLegProfiles> {
  const { deduplicatedTargets, targetRouteIds, targetStopsByRoute } = deduplicateTargets(
    options.targets
  );

  if (deduplicatedTargets.length === 0) {
    return {
      legProfiles: [],
      matchedTargetsCount: 0,
      stats: {
        tripsScanned: 0,
        targetTripsIndexed: 0,
        stopTimesScanned: 0,
        stopTimesRetained: 0,
        legProfilesBuilt: 0
      }
    };
  }

  const zipfile = await openZipFile(options.zipPath);

  try {
    const entries = await indexZipEntries(zipfile);
    const tripsEntry = entries.get("trips.txt");
    const stopTimesEntry = entries.get("stop_times.txt");

    if (!tripsEntry || !stopTimesEntry) {
      const missing = [
        !tripsEntry ? "trips.txt" : null,
        !stopTimesEntry ? "stop_times.txt" : null
      ].filter((item): item is string => item !== null);
      throw new Error(`GTFS ZIP is missing required entries: ${missing.join(", ")}`);
    }

    const serviceDayGroups = await loadServiceDayGroups(zipfile, entries);

    const targetTripsMap = new Map<string, TargetTripMeta>();
    let tripsScanned = 0;

    await streamCsvEntry(zipfile, tripsEntry, (fields, h) => {
      tripsScanned += 1;
      const routeId = getField(fields, h.get("route_id"));
      if (!routeId || !targetRouteIds.has(routeId)) {
        return;
      }
      const tripId = getField(fields, h.get("trip_id"));
      const serviceId = getField(fields, h.get("service_id"));
      if (!tripId) {
        return;
      }
      const dayGroupSet = serviceDayGroups.get(serviceId);
      if (dayGroupSet && dayGroupSet.size > 0) {
        targetTripsMap.set(tripId, {
          routeId,
          dayGroups: Array.from(dayGroupSet)
        });
      }
    });

    if (targetTripsMap.size === 0) {
      return {
        legProfiles: [],
        matchedTargetsCount: 0,
        stats: {
          tripsScanned,
          targetTripsIndexed: 0,
          stopTimesScanned: 0,
          stopTimesRetained: 0,
          legProfilesBuilt: 0
        }
      };
    }

    const tripFrequencies = await loadTripFrequencies(zipfile, entries, targetTripsMap);

    const targetTripStops = new Map<string, TripStopObservation[]>();
    const freqTripFirstStop = new Map<string, { minSeq: number; depSec: number }>();

    let stopTimesScanned = 0;
    let stopTimesRetained = 0;

    {
      const stream = await openEntryStream(zipfile, stopTimesEntry);
      const rl = readline.createInterface({
        input: stream,
        crlfDelay: Infinity
      });

      let tripIdIdx = -1;
      let arrivalIdx = -1;
      let departureIdx = -1;
      let stopIdIdx = -1;
      let stopSeqIdx = -1;
      let headerParsed = false;

      try {
        for await (const rawLine of rl) {
          if (!headerParsed) {
            const cleaned = stripBom(rawLine);
            if (cleaned.trim().length === 0) {
              continue;
            }
            const headers = parseCsvLine(cleaned);
            for (let i = 0; i < headers.length; i += 1) {
              const name = (headers[i] ?? "").trim().toLowerCase();
              if (name === "trip_id") tripIdIdx = i;
              else if (name === "arrival_time") arrivalIdx = i;
              else if (name === "departure_time") departureIdx = i;
              else if (name === "stop_id") stopIdIdx = i;
              else if (name === "stop_sequence") stopSeqIdx = i;
            }
            if (tripIdIdx < 0 || stopIdIdx < 0 || stopSeqIdx < 0) {
              throw new Error(
                "GTFS stop_times.txt is missing required columns (trip_id, stop_id, stop_sequence)."
              );
            }
            headerParsed = true;
            continue;
          }

          if (rawLine.length === 0 || (rawLine.length === 1 && rawLine === "\r")) {
            continue;
          }
          stopTimesScanned += 1;

          let fields: string[] | null = null;
          let tripId: string;
          if (tripIdIdx === 0 && !rawLine.includes('"')) {
            const firstComma = rawLine.indexOf(",");
            if (firstComma <= 0) {
              continue;
            }
            tripId = rawLine.slice(0, firstComma).trim();
          } else {
            fields = parseCsvLine(rawLine);
            tripId = getField(fields, tripIdIdx);
          }

          const targetMeta = targetTripsMap.get(tripId);
          if (!targetMeta) {
            continue;
          }

          if (fields === null) {
            const cleanedLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
            fields = cleanedLine.split(",");
          }

          const stopId = getField(fields, stopIdIdx);
          const seq = Number(getField(fields, stopSeqIdx));
          if (!stopId || !Number.isFinite(seq)) {
            continue;
          }

          const isFreqTrip = tripFrequencies.has(tripId);
          const relevantStops = targetStopsByRoute.get(targetMeta.routeId);
          const isRelevantStop = relevantStops?.has(stopId) ?? false;

          if (!isRelevantStop && !isFreqTrip) {
            continue;
          }

          const rawDep = getField(fields, departureIdx);
          const rawArr = getField(fields, arrivalIdx);
          const depSec = tryParseGtfsSeconds(rawDep) ?? tryParseGtfsSeconds(rawArr);
          const arrSec = tryParseGtfsSeconds(rawArr) ?? depSec;

          if (depSec === null || arrSec === null) {
            continue;
          }

          stopTimesRetained += 1;

          if (isFreqTrip) {
            const currentMin = freqTripFirstStop.get(tripId);
            if (!currentMin || seq < currentMin.minSeq) {
              freqTripFirstStop.set(tripId, { minSeq: seq, depSec });
            }
          }

          if (isRelevantStop) {
            let obsList = targetTripStops.get(tripId);
            if (!obsList) {
              obsList = [];
              targetTripStops.set(tripId, obsList);
            }
            obsList.push({ stopId, seq, arrSec, depSec });
          }
        }
      } finally {
        rl.close();
      }
    }

    const { legProfiles, matchedTargetsCount } = aggregateLegProfiles({
      deduplicatedTargets,
      targetTripsMap,
      targetTripStops,
      tripFrequencies,
      freqTripFirstStop
    });

    return {
      legProfiles,
      matchedTargetsCount,
      stats: {
        tripsScanned,
        targetTripsIndexed: targetTripsMap.size,
        stopTimesScanned,
        stopTimesRetained,
        legProfilesBuilt: legProfiles.length
      }
    };
  } finally {
    zipfile.close();
  }
}

/**
 * Streams a GTFS ZIP archive directly from disk in two memory-bounded passes:
 * - Pass 1: routes.txt, stops.txt, calendar.txt, calendar_dates.txt, trips.txt, frequencies.txt.
 * - Pass 2: line-by-line stop_times.txt scan discarding >95% of rows immediately.
 */
export async function parseGtfsZip(options: ParseGtfsZipOptions): Promise<ParsedGtfsCatalog> {
  const { deduplicatedTargets, targetRouteIds, targetStopsByRoute } = deduplicateTargets(
    options.targets ?? []
  );

  const zipfile = await openZipFile(options.zipPath);

  try {
    const entries = await indexZipEntries(zipfile);

    const routesEntry = entries.get("routes.txt");
    const stopsEntry = entries.get("stops.txt");
    const tripsEntry = entries.get("trips.txt");
    const stopTimesEntry = entries.get("stop_times.txt");

    if (!routesEntry || !stopsEntry || !tripsEntry || !stopTimesEntry) {
      const missing = [
        !routesEntry ? "routes.txt" : null,
        !stopsEntry ? "stops.txt" : null,
        !tripsEntry ? "trips.txt" : null,
        !stopTimesEntry ? "stop_times.txt" : null
      ].filter((item): item is string => item !== null);
      throw new Error(`GTFS ZIP is missing required entries: ${missing.join(", ")}`);
    }

    // =========================================================================
    // Pass 1a: routes.txt
    // =========================================================================
    const routesById = new Map<string, TrackedRouteUpsertInput>();
    await streamCsvEntry(zipfile, routesEntry, (fields, h) => {
      const routeId = getField(fields, h.get("route_id"));
      if (!routeId) {
        return;
      }
      const shortNameRaw = getField(fields, h.get("route_short_name"));
      const longNameRaw = getField(fields, h.get("route_long_name"));
      const routeDesc = getField(fields, h.get("route_desc"));
      const routeType = getField(fields, h.get("route_type"));
      const routeColor = getField(fields, h.get("route_color"));

      const shortName = shortNameRaw || routeId;
      const longName = longNameRaw.length > 0 ? longNameRaw : null;
      const riderCodes = extractRiderCodes(shortName, longName);
      const system = classifyTransitSystem({
        routeType,
        shortName,
        longName,
        routeDesc,
        routeColor
      });

      routesById.set(routeId, {
        routeId,
        shortName,
        longName,
        riderCodes,
        system,
        directionLabel: longName
      });
    });

    // =========================================================================
    // Pass 1b: stops.txt
    // =========================================================================
    const stopsById = new Map<string, TrackedStopUpsertInput>();
    await streamCsvEntry(zipfile, stopsEntry, (fields, h) => {
      const stopId = getField(fields, h.get("stop_id"));
      const name = getField(fields, h.get("stop_name"));
      if (!stopId || !name) {
        return;
      }
      const lat = Number(getField(fields, h.get("stop_lat")));
      const lon = Number(getField(fields, h.get("stop_lon")));
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return;
      }

      const codeRaw = getField(fields, h.get("stop_code"));
      const parentRaw = getField(fields, h.get("parent_station"));

      stopsById.set(stopId, {
        stopId,
        code: codeRaw.length > 0 ? codeRaw : null,
        name,
        lat,
        lon,
        parentStation: parentRaw.length > 0 ? parentRaw : null
      });
    });

    // =========================================================================
    // Pass 1c: calendar.txt and calendar_dates.txt fallback
    // =========================================================================
    const serviceDayGroups = await loadServiceDayGroups(zipfile, entries);

    // =========================================================================
    // Pass 1d: trips.txt (select representative trips + index target trips only)
    // =========================================================================
    const repTripIdByRouteDir = new Map<string, string>();
    const representativeTrips = new Map<string, RepresentativeTripMeta>();
    const targetTripsMap = new Map<string, TargetTripMeta>();
    let tripsScanned = 0;

    await streamCsvEntry(zipfile, tripsEntry, (fields, h) => {
      tripsScanned += 1;
      const routeId = getField(fields, h.get("route_id"));
      const tripId = getField(fields, h.get("trip_id"));
      const serviceId = getField(fields, h.get("service_id"));
      if (!routeId || !tripId) {
        return;
      }

      const directionId = parseDirectionId(getField(fields, h.get("direction_id")));
      const headsignRaw = getField(fields, h.get("trip_headsign"));
      const headsign = headsignRaw.length > 0 ? headsignRaw : null;
      const dayGroupSet = serviceDayGroups.get(serviceId);
      const hasWeekday = dayGroupSet?.has("weekday") ?? false;

      if (routesById.has(routeId)) {
        const routeDirKey = `${routeId}|${String(directionId)}`;
        const existingTripId = repTripIdByRouteDir.get(routeDirKey);
        if (existingTripId === undefined) {
          repTripIdByRouteDir.set(routeDirKey, tripId);
          representativeTrips.set(tripId, {
            routeId,
            directionId,
            headsign,
            hasWeekday
          });
        } else if (hasWeekday) {
          const existingMeta = representativeTrips.get(existingTripId);
          if (existingMeta && !existingMeta.hasWeekday) {
            representativeTrips.delete(existingTripId);
            repTripIdByRouteDir.set(routeDirKey, tripId);
            representativeTrips.set(tripId, {
              routeId,
              directionId,
              headsign,
              hasWeekday
            });
          }
        }
      }

      if (targetRouteIds.has(routeId) && dayGroupSet && dayGroupSet.size > 0) {
        targetTripsMap.set(tripId, {
          routeId,
          dayGroups: Array.from(dayGroupSet)
        });
      }
    });

    // =========================================================================
    // Pass 1e: optional frequencies.txt (filtered strictly to targetTripsMap)
    // =========================================================================
    const tripFrequencies = await loadTripFrequencies(zipfile, entries, targetTripsMap);

    // =========================================================================
    // Pass 2: streaming stop_times.txt line-by-line (bounded memory)
    // =========================================================================
    const patternStops = new Map<string, Array<{ seq: number; stopId: string }>>();
    const targetTripStops = new Map<string, TripStopObservation[]>();
    const freqTripFirstStop = new Map<string, { minSeq: number; depSec: number }>();

    let stopTimesScanned = 0;
    let stopTimesRetained = 0;

    {
      const stream = await openEntryStream(zipfile, stopTimesEntry);
      const rl = readline.createInterface({
        input: stream,
        crlfDelay: Infinity
      });

      let tripIdIdx = -1;
      let arrivalIdx = -1;
      let departureIdx = -1;
      let stopIdIdx = -1;
      let stopSeqIdx = -1;
      let headerParsed = false;

      try {
        for await (const rawLine of rl) {
          if (!headerParsed) {
            const cleaned = stripBom(rawLine);
            if (cleaned.trim().length === 0) {
              continue;
            }
            const headers = parseCsvLine(cleaned);
            for (let i = 0; i < headers.length; i += 1) {
              const name = (headers[i] ?? "").trim().toLowerCase();
              if (name === "trip_id") tripIdIdx = i;
              else if (name === "arrival_time") arrivalIdx = i;
              else if (name === "departure_time") departureIdx = i;
              else if (name === "stop_id") stopIdIdx = i;
              else if (name === "stop_sequence") stopSeqIdx = i;
            }
            if (tripIdIdx < 0 || stopIdIdx < 0 || stopSeqIdx < 0) {
              throw new Error(
                "GTFS stop_times.txt is missing required columns (trip_id, stop_id, stop_sequence)."
              );
            }
            headerParsed = true;
            continue;
          }

          if (rawLine.length === 0 || (rawLine.length === 1 && rawLine === "\r")) {
            continue;
          }
          stopTimesScanned += 1;

          // Zero-allocation fast trip_id peek when trip_id is column 0 and line has no quotes
          let fields: string[] | null = null;
          let tripId: string;
          if (tripIdIdx === 0 && !rawLine.includes('"')) {
            const firstComma = rawLine.indexOf(",");
            if (firstComma <= 0) {
              continue;
            }
            tripId = rawLine.slice(0, firstComma).trim();
          } else {
            fields = parseCsvLine(rawLine);
            tripId = getField(fields, tripIdIdx);
          }

          const isRepresentative = representativeTrips.has(tripId);
          const targetMeta = targetTripsMap.get(tripId);
          if (!isRepresentative && !targetMeta) {
            continue;
          }

          if (fields === null) {
            const cleanedLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
            fields = cleanedLine.split(",");
          }

          const stopId = getField(fields, stopIdIdx);
          const seq = Number(getField(fields, stopSeqIdx));
          if (!stopId || !Number.isFinite(seq)) {
            continue;
          }

          stopTimesRetained += 1;

          if (isRepresentative) {
            let list = patternStops.get(tripId);
            if (!list) {
              list = [];
              patternStops.set(tripId, list);
            }
            list.push({ seq, stopId });
          }

          if (targetMeta) {
            const isFreqTrip = tripFrequencies.has(tripId);
            const relevantStops = targetStopsByRoute.get(targetMeta.routeId);
            const isRelevantStop = relevantStops?.has(stopId) ?? false;

            if (isRelevantStop || isFreqTrip) {
              const rawDep = getField(fields, departureIdx);
              const rawArr = getField(fields, arrivalIdx);
              const depSec = tryParseGtfsSeconds(rawDep) ?? tryParseGtfsSeconds(rawArr);
              const arrSec = tryParseGtfsSeconds(rawArr) ?? depSec;

              if (depSec !== null && arrSec !== null) {
                if (isFreqTrip) {
                  const currentMin = freqTripFirstStop.get(tripId);
                  if (!currentMin || seq < currentMin.minSeq) {
                    freqTripFirstStop.set(tripId, { minSeq: seq, depSec });
                  }
                }

                if (isRelevantStop) {
                  let obsList = targetTripStops.get(tripId);
                  if (!obsList) {
                    obsList = [];
                    targetTripStops.set(tripId, obsList);
                  }
                  obsList.push({ stopId, seq, arrSec, depSec });
                }
              }
            }
          }
        }
      } finally {
        rl.close();
      }
    }

    // =========================================================================
    // Build tracked_route_patterns
    // =========================================================================
    const routePatterns: TrackedRoutePatternUpsertInput[] = [];
    for (const [tripId, meta] of representativeTrips) {
      const stops = patternStops.get(tripId) ?? [];
      stops.sort((a, b) => a.seq - b.seq);
      routePatterns.push({
        routeId: meta.routeId,
        directionId: meta.directionId,
        headsign: meta.headsign,
        stopIds: stops.map((s) => s.stopId)
      });
    }
    routePatterns.sort((a, b) => {
      const routeCmp = a.routeId.localeCompare(b.routeId);
      return routeCmp !== 0 ? routeCmp : a.directionId - b.directionId;
    });

    // =========================================================================
    // Aggregate route_leg_profiles for requested targets
    // =========================================================================
    const { legProfiles } = aggregateLegProfiles({
      deduplicatedTargets,
      targetTripsMap,
      targetTripStops,
      tripFrequencies,
      freqTripFirstStop
    });

    const routes = Array.from(routesById.values()).sort((a, b) =>
      a.routeId.localeCompare(b.routeId)
    );
    const stops = Array.from(stopsById.values()).sort((a, b) =>
      a.stopId.localeCompare(b.stopId)
    );

    return {
      routes,
      stops,
      routePatterns,
      legProfiles,
      stats: {
        routesParsed: routes.length,
        stopsParsed: stops.length,
        tripsScanned,
        representativeTripsSelected: representativeTrips.size,
        targetTripsIndexed: targetTripsMap.size,
        stopTimesScanned,
        stopTimesRetained,
        routePatternsBuilt: routePatterns.length,
        legProfilesBuilt: legProfiles.length
      }
    };
  } finally {
    zipfile.close();
  }
}
