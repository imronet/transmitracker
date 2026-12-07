import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  GTFS_RT_FEED_KINDS,
  type GtfsRtAuditReport,
  type GtfsRtFeedSample
} from "./audit.js";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function buildAuditTimestampSlug(date: Date = new Date()): string {
  // America/Bogota is fixed UTC-5 year-round (no daylight saving time).
  const bogota = new Date(date.getTime() - 5 * 3600 * 1000);
  return (
    `${String(bogota.getUTCFullYear()).padStart(4, "0")}${pad2(bogota.getUTCMonth() + 1)}${pad2(bogota.getUTCDate())}-` +
    `${pad2(bogota.getUTCHours())}${pad2(bogota.getUTCMinutes())}${pad2(bogota.getUTCSeconds())}`
  );
}

function fmtNum(val: number | null | undefined, suffix = ""): string {
  if (val === null || val === undefined || !Number.isFinite(val)) {
    return "n/a";
  }
  return `${String(val)}${suffix}`;
}

function fmtPct(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) {
    return "n/a";
  }
  return `${val.toFixed(2)}%`;
}

function fmtKeyValueCounts(record: Record<string, number>): string {
  const entries = Object.entries(record).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) {
    return "none";
  }
  return entries.map(([k, v]) => `${k}=${String(v)}`).join(", ");
}

function stripInternalSampleFields(sample: GtfsRtFeedSample): Omit<
  GtfsRtFeedSample,
  "_vehicleSnapshots" | "_tripSnapshots" | "_alertSnapshots"
> {
  const {
    _vehicleSnapshots: _v,
    _tripSnapshots: _t,
    _alertSnapshots: _a,
    ...publicSample
  } = sample;
  return publicSample;
}

/**
 * Serializes the audit report to pretty-printed UTF-8 JSON, omitting internal
 * snapshot maps used only during in-memory churn calculation.
 */
export function formatAuditReportJson(report: GtfsRtAuditReport): string {
  const sanitized = {
    ...report,
    samplesByFeed: {
      positions: report.samplesByFeed.positions.map(stripInternalSampleFields),
      tripupdates: report.samplesByFeed.tripupdates.map(stripInternalSampleFields),
      alerts: report.samplesByFeed.alerts.map(stripInternalSampleFields)
    }
  };
  return `${JSON.stringify(sanitized, null, 2)}\n`;
}

/**
 * Formats the audit report into clean, zero-emoji UTF-8 Markdown suitable for
 * both terminal output and saved `.md` research artifacts.
 */
export function formatAuditReportMarkdown(report: GtfsRtAuditReport): string {
  const lines: string[] = [];

  lines.push("# TransMilenio GTFS-RT Live Feed Audit Report");
  lines.push("");
  lines.push(`- Generated (Bogota): ${report.generatedAtBogota}`);
  lines.push(`- Generated (UTC): ${report.generatedAtIso}`);
  lines.push(`- Manifest URL: ${report.manifestUrl}`);
  if (report.manifestFetchError) {
    lines.push(`- Manifest Fetch Error: ${report.manifestFetchError}`);
  }
  lines.push(`- Samples: ${String(report.sampleCount)} (interval: ${String(report.intervalSec)}s)`);
  lines.push("");

  // 1. Feed Discovery & Churn Verdicts
  lines.push("## 1. Feed Discovery & Churn Verdicts");
  lines.push("");
  lines.push(
    "| Feed | Verdict | Manifest Listed | Successful Samples | SHA-256 Changes | Header TS Advances | Manifest Size (B) | Manifest Last-Modified |"
  );
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");

  for (const kind of GTFS_RT_FEED_KINDS) {
    const meta = report.feeds[kind];
    const churn = report.churnByFeed[kind];
    lines.push(
      `| ${kind} | ${churn.verdict} | ${meta.discoveredInManifest ? "yes" : "fallback"} | ` +
        `${String(churn.successfulSamples)}/${String(churn.samplesCollected)} | ` +
        `${String(churn.bytesChangedCount)} | ${String(churn.headerTimestampAdvancedCount)} | ` +
        `${fmtNum(meta.manifestSizeBytes)} | ${meta.manifestLastModified ?? "n/a"} |`
    );
  }
  lines.push("");

  // 2. Per-Feed Sample Metrics
  lines.push("## 2. Per-Feed Quality Metrics");
  lines.push("");

  for (const kind of GTFS_RT_FEED_KINDS) {
    const samples = report.samplesByFeed[kind];
    const churn = report.churnByFeed[kind];
    lines.push(`### Feed: ${kind} (${churn.verdict})`);
    lines.push(`- URL: ${report.feeds[kind].url}`);
    lines.push("");

    for (const s of samples) {
      lines.push(
        `#### Sample ${String(s.sampleIndex)} (${s.sampledAtBogota}) - HTTP ${fmtNum(s.http.status)}, ${String(s.http.bytesReceived)} B, ${String(s.http.latencyMs)} ms`
      );
      if (s.http.error) {
        lines.push(`- Fetch Error: ${s.http.error}`);
        lines.push("");
        continue;
      }
      if (s.decodeError) {
        lines.push(`- Protobuf Decode Error: ${s.decodeError}`);
        lines.push("");
        continue;
      }

      lines.push(
        `- HTTP Headers: ETag=${s.http.etag ?? "n/a"}, Last-Modified=${s.http.lastModified ?? "n/a"}, Cache-Control=${s.http.cacheControl ?? "n/a"}`
      );
      lines.push(`- SHA-256: \`${s.http.sha256 ?? "n/a"}\``);
      lines.push(
        `- Feed Header: version=${s.header?.gtfsRealtimeVersion ?? "n/a"}, incrementality=${s.header?.incrementality ?? "n/a"}, ` +
          `timestamp=${s.header?.timestampBogota ?? "n/a"}, staleness=${fmtNum(s.header?.stalenessSec, "s")}`
      );
      lines.push(`- Entities: ${String(s.entityCount)}`);

      if (s.positionsMetrics) {
        const m = s.positionsMetrics;
        lines.push(
          `- Vehicles: total=${String(m.totalVehicles)}, uniqueVehicleIds=${String(m.uniqueVehicleIds)}, ` +
            `uniqueRouteIds=${String(m.uniqueRouteIds)}, uniqueTripIds=${String(m.uniqueTripIds)}`
        );
        lines.push(
          `- Completeness: validBogotaCoords=${fmtPct(m.validBogotaCoordPct)} (${String(m.validBogotaCoordCount)}/${String(m.totalVehicles)}), ` +
            `route_id=${fmtPct(m.withRouteIdPct)}, trip_id=${fmtPct(m.withTripIdPct)}, ` +
            `stop_id=${fmtPct(m.withStopIdPct)}, timestamp=${fmtPct(m.withTimestampPct)}`
        );
        lines.push(
          `- Vehicle Timestamp Freshness (staleness): min=${fmtNum(m.vehicleMinStalenessSec, "s")}, max=${fmtNum(m.vehicleMaxStalenessSec, "s")}`
        );
      }

      if (s.tripUpdatesMetrics) {
        const m = s.tripUpdatesMetrics;
        lines.push(
          `- Trip Updates: total=${String(m.totalTripUpdates)}, uniqueRouteIds=${String(m.uniqueRouteIds)}, ` +
            `uniqueTripIds=${String(m.uniqueTripIds)}, stopTimeUpdates=${String(m.totalStopTimeUpdates)}`
        );
        lines.push(
          `- StopTimeUpdate Coverage: withDelay=${fmtPct(m.withDelayPct)}, withAbsoluteTime=${fmtPct(m.withAbsoluteTimePct)}`
        );
        lines.push(
          `- Delay Distribution (n=${String(m.delaySampleCount)}): min=${fmtNum(m.delayMinSec, "s")}, ` +
            `median=${fmtNum(m.delayMedianSec, "s")}, max=${fmtNum(m.delayMaxSec, "s")}`
        );
      }

      if (s.alertsMetrics) {
        const m = s.alertsMetrics;
        lines.push(
          `- Alerts: total=${String(m.totalAlerts)}, activePeriods=${String(m.totalActivePeriods)}, ` +
            `informedRoutes=${String(m.informedRouteCount)}, informedStops=${String(m.informedStopCount)}`
        );
        lines.push(`- Causes: ${fmtKeyValueCounts(m.causes)}`);
        lines.push(`- Effects: ${fmtKeyValueCounts(m.effects)}`);
        if (m.sampleHeaderTexts.length > 0) {
          lines.push("- Sample Alert Headers:");
          for (const text of m.sampleHeaderTexts) {
            lines.push(`  - ${text}`);
          }
        }
      }

      lines.push("");
    }

    if (churn.transitions.length > 0) {
      lines.push("#### Consecutive Sample Churn");
      for (const tr of churn.transitions) {
        const extras: string[] = [];
        if (tr.vehiclesAdded !== undefined) {
          extras.push(
            `vehicles(+${String(tr.vehiclesAdded)}/-${String(tr.vehiclesRemoved ?? 0)}/moved=${String(tr.vehiclesMovedOrUpdated ?? 0)})`
          );
        }
        if (tr.tripsAdded !== undefined) {
          extras.push(
            `trips(+${String(tr.tripsAdded)}/-${String(tr.tripsRemoved ?? 0)}/changed=${String(tr.tripsPredictionsChanged ?? 0)})`
          );
        }
        lines.push(
          `- Sample ${String(tr.fromSample)} -> ${String(tr.toSample)}: bytesChanged=${String(tr.bytesChanged)}, ` +
            `etagChanged=${String(tr.etagChanged)}, lastModifiedChanged=${String(tr.lastModifiedChanged)}, ` +
            `headerTsDelta=${fmtNum(tr.headerTimestampDeltaSec, "s")}${extras.length > 0 ? `, ${extras.join(", ")}` : ""}`
        );
      }
      lines.push("");
    }
  }

  // 3. Static GTFS Cross-Reference
  lines.push("## 3. Static GTFS Catalog Cross-Reference");
  lines.push("");
  if (!report.staticCrossReference) {
    lines.push(report.staticCatalogNote ?? "Static GTFS cross-reference was not performed.");
    lines.push("");
  } else {
    const xref = report.staticCrossReference;
    lines.push(`- Static GTFS ZIP: \`${xref.gtfsZipPath}\``);
    lines.push(
      `- Indexed Static Entities: routes=${String(xref.catalogStats.routesIndexed)}, ` +
        `stops=${String(xref.catalogStats.stopsIndexed)}, trips=${String(xref.catalogStats.tripsIndexed)}`
    );
    lines.push("");
    lines.push("| Category | Observed Unique RT IDs | Matched in Static GTFS | Match % | Sample Unmatched IDs (up to 10) |");
    lines.push("| --- | --- | --- | --- | --- |");

    const rows: Array<[string, typeof xref.routes]> = [
      ["route_id", xref.routes],
      ["trip_id", xref.trips],
      ["stop_id", xref.stops]
    ];
    for (const [label, cat] of rows) {
      const sampleText =
        cat.unmatchedSamples.length > 0 ? cat.unmatchedSamples.join(", ") : "none";
      lines.push(
        `| ${label} | ${String(cat.totalObserved)} | ${String(cat.matchedCount)} | ` +
          `${fmtPct(cat.matchPct)} | ${sampleText} |`
      );
    }
    lines.push("");
  }

  // 4. Route Filter Results
  if (report.routeFilters.length > 0) {
    lines.push("## 4. Filtered Route Inspection (Latest Sample)");
    lines.push("");

    for (const rf of report.routeFilters) {
      lines.push(`### Route Filter: ${rf.requestedToken}`);
      if (rf.resolvedStaticRoutes.length > 0) {
        const mapped = rf.resolvedStaticRoutes
          .map((r) => `${r.routeId} (${r.shortName || "n/a"}: ${r.longName || "n/a"})`)
          .join("; ");
        lines.push(`- Resolved Static Routes: ${mapped}`);
      } else {
        lines.push("- Resolved Static Routes: none (matched directly against RT route_id)");
      }
      lines.push(
        `- Live Matches: vehicles=${String(rf.liveVehicles.length)}, tripUpdates=${String(rf.liveTripUpdates.length)}, alerts=${String(rf.liveAlerts.length)}`
      );

      if (rf.liveVehicles.length > 0) {
        lines.push("- Live Vehicles (up to 10):");
        for (const v of rf.liveVehicles.slice(0, 10)) {
          lines.push(
            `  - vehicle=${v.vehicleId ?? v.vehicleKey}, route=${v.routeId ?? "n/a"}, trip=${v.tripId ?? "n/a"}, ` +
              `pos=(${fmtNum(v.latitude)}, ${fmtNum(v.longitude)}), stop=${v.stopId ?? "n/a"}, ts=${v.timestampBogota ?? "n/a"}`
          );
        }
      }

      if (rf.liveTripUpdates.length > 0) {
        lines.push("- Live Trip Updates (up to 5):");
        for (const tu of rf.liveTripUpdates.slice(0, 5)) {
          lines.push(
            `  - trip=${tu.tripId ?? "n/a"}, route=${tu.routeId ?? "n/a"}, vehicle=${tu.vehicleId ?? "n/a"}, stopTimeUpdates=${String(tu.stopTimeUpdatesCount)}`
          );
          for (const stu of tu.sampleStopTimeUpdates.slice(0, 3)) {
            const stopLabel = stu.stopName
              ? `${stu.stopId ?? "n/a"} (${stu.stopName})`
              : (stu.stopId ?? "n/a");
            lines.push(
              `    - seq=${fmtNum(stu.stopSequence)}, stop=${stopLabel}, ` +
                `arrDelay=${fmtNum(stu.arrivalDelaySec, "s")}, depDelay=${fmtNum(stu.departureDelaySec, "s")}, ` +
                `arrTime=${stu.arrivalTimeBogota ?? "n/a"}`
            );
          }
        }
      }

      if (rf.liveAlerts.length > 0) {
        lines.push("- Live Alerts (up to 5):");
        for (const a of rf.liveAlerts.slice(0, 5)) {
          lines.push(
            `  - id=${a.entityId}, cause=${a.cause}, effect=${a.effect}, header=${a.headerText ?? "n/a"}`
          );
        }
      }

      lines.push("");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * Saves both Markdown (`.md`) and JSON (`.json`) audit reports into `outDir`.
 */
export async function saveAuditReportFiles(
  report: GtfsRtAuditReport,
  outDir: string,
  now: Date = new Date()
): Promise<{ markdownPath: string; jsonPath: string }> {
  await mkdir(outDir, { recursive: true });
  const slug = buildAuditTimestampSlug(now);
  const baseName = `gtfsrt-audit-${slug}`;
  const markdownPath = path.join(outDir, `${baseName}.md`);
  const jsonPath = path.join(outDir, `${baseName}.json`);

  await writeFile(markdownPath, formatAuditReportMarkdown(report), "utf8");
  await writeFile(jsonPath, formatAuditReportJson(report), "utf8");

  return { markdownPath, jsonPath };
}
