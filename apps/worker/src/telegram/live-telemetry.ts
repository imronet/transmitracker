import type { PlanLiveTelemetrySummary } from "../evaluator.js";
import { GTFSRT_MAX_STALENESS_SEC } from "../gtfs-rt/window.js";

const MAX_TELEGRAM_ALERT_HEADERS = 2;

/**
 * Checks whether a `PlanLiveTelemetrySummary` is fresh relative to `now` (within 5 minutes)
 * and has an active status (`live` or `no_vehicles`).
 */
export function isPlanLiveTelemetryFresh(
  telemetry: PlanLiveTelemetrySummary | null | undefined,
  now: Date = new Date(),
  maxStalenessSec: number = GTFSRT_MAX_STALENESS_SEC
): telemetry is PlanLiveTelemetrySummary {
  if (!telemetry) {
    return false;
  }
  if (telemetry.status !== "live" && telemetry.status !== "no_vehicles") {
    return false;
  }
  const nowMs = now.getTime();
  const polledMs = Date.parse(telemetry.polledAt);
  if (!Number.isFinite(polledMs)) {
    return false;
  }
  const polledAgeSec = (nowMs - polledMs) / 1000;
  if (polledAgeSec > maxStalenessSec || polledAgeSec < -60) {
    return false;
  }
  if (telemetry.feedTimestamp) {
    const feedMs = Date.parse(telemetry.feedTimestamp);
    if (!Number.isFinite(feedMs)) {
      return false;
    }
    const feedAgeSec = (nowMs - feedMs) / 1000;
    if (feedAgeSec > maxStalenessSec || feedAgeSec < -60) {
      return false;
    }
  }
  return true;
}

/**
 * Extracts a `PlanLiveTelemetrySummary` from a `commute_plans_today.breakdown_json` object,
 * returning `null` if absent or malformed.
 */
export function extractPlanLiveTelemetry(
  breakdownJson: unknown
): PlanLiveTelemetrySummary | null {
  let obj: unknown = breakdownJson;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj) as unknown;
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return null;
  }
  const raw = (obj as Record<string, unknown>).liveTelemetry;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.status !== "string" ||
    typeof rec.polledAt !== "string" ||
    typeof rec.totalLiveDelayAdjustmentSec !== "number" ||
    !Array.isArray(rec.legs)
  ) {
    return null;
  }
  return raw as PlanLiveTelemetrySummary;
}

function formatVehiclePhraseEs(approachingCount: number, activeCount: number): string {
  if (approachingCount > 0) {
    return approachingCount === 1
      ? "1 bus en camino"
      : `${String(approachingCount)} buses en camino`;
  }
  if (activeCount > 0) {
    return activeCount === 1
      ? "1 bus activo"
      : `${String(activeCount)} buses activos`;
  }
  return "sin buses detectados";
}

/**
 * Formats a concise, zero-emoji Colombian Spanish live GTFS-RT block for Telegram
 * departure alerts and `/hoy` replies. Returns an empty array when telemetry is
 * missing, stale, or unavailable.
 */
export function formatTelegramLiveTelemetryLines(
  telemetry: PlanLiveTelemetrySummary | null | undefined,
  now: Date = new Date()
): string[] {
  if (!isPlanLiveTelemetryFresh(telemetry, now)) {
    return [];
  }

  const lines: string[] = [];
  const delayMin = Math.round(Math.max(0, telemetry.totalLiveDelayAdjustmentSec) / 60);
  const delayedRoutes = Array.from(
    new Set(
      telemetry.legs
        .filter((leg) => leg.liveDelayAdjustmentSec > 0)
        .map((leg) => leg.routeShortName || leg.routeId)
    )
  );
  const noVehicleRoutes = Array.from(
    new Set(
      telemetry.legs
        .filter((leg) => leg.status === "no_vehicles")
        .map((leg) => leg.routeShortName || leg.routeId)
    )
  );

  const vehiclePhrase = formatVehiclePhraseEs(
    telemetry.approachingVehicleCount,
    telemetry.activeVehicleCount
  );

  if (telemetry.status === "no_vehicles" && telemetry.activeVehicleCount === 0) {
    const routesText = noVehicleRoutes.length > 0 ? noVehicleRoutes.join(", ") : "la ruta";
    lines.push(`Aviso: sin buses activos detectados en ${routesText}.`);
  } else {
    if (delayMin > 0) {
      const routePart = delayedRoutes.length > 0 ? ` en ${delayedRoutes.join(", ")}` : "";
      lines.push(
        `Telemetría viva (GTFS-RT): +${String(delayMin)} min retraso${routePart} (${vehiclePhrase})`
      );
    } else {
      lines.push(`Telemetría viva (GTFS-RT): En horario (${vehiclePhrase})`);
    }

    if (noVehicleRoutes.length > 0) {
      lines.push(`Aviso: sin buses activos detectados en ${noVehicleRoutes.join(", ")}.`);
    }
  }

  const seenAlerts = new Set<string>();
  const alertHeaders: string[] = [];
  for (const rawHeader of telemetry.activeAlertHeaders ?? []) {
    const cleaned = rawHeader.trim().replace(/\s+/g, " ");
    if (cleaned.length > 0 && !seenAlerts.has(cleaned)) {
      seenAlerts.add(cleaned);
      alertHeaders.push(cleaned);
      if (alertHeaders.length >= MAX_TELEGRAM_ALERT_HEADERS) {
        break;
      }
    }
  }

  for (const header of alertHeaders) {
    lines.push(`Desvío activo: ${header}`);
  }

  return lines;
}
