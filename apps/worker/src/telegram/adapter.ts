import { formatSecondsToClock } from "@transmitracker/core";
import {
  getVerifiedTelegramChannelById,
  type DbSql,
  type NotificationChannelRow,
  type NotificationOutboxRow,
  type PlanMode
} from "@transmitracker/db";
import type { AlertStage, NotificationAlertPayload } from "../evaluator.js";
import type { WorkerLogger } from "../logger.js";
import type { ChannelAdapter, ChannelSendResult } from "../outbox-dispatcher.js";
import { TelegramApiError, type TelegramBotClient } from "./api.js";
import {
  buildNextInlineKeyboard,
  type TransitLegButtonDescriptor
} from "./callbacks.js";
import { formatTelegramLiveTelemetryLines } from "./live-telemetry.js";

export interface TelegramChannelAdapterOptions {
  sql: DbSql;
  api: TelegramBotClient;
  logger?: WorkerLogger | undefined;
}

const STAGE_HEADERS: Readonly<Record<AlertStage, string>> = {
  t30: "[T-30]",
  t10: "[T-10]",
  t0: "[LEAVE NOW]",
  scheduled: "[ALERT]",
  inactive_service: "[SERVICE INACTIVE]"
};

const MODE_TAGS: Readonly<Record<PlanMode, string>> = {
  calibrated_schedule: "[Calibrated]",
  theoretical_schedule: "[Theoretical]",
  live_adjusted: "[Live]",
  inactive_service: "[Inactive]"
};

function formatClockHHMM(clockOrSec: string | number | null): string {
  if (typeof clockOrSec === "string" && clockOrSec.length >= 5) {
    return clockOrSec.slice(0, 5);
  }
  if (typeof clockOrSec === "number" && Number.isFinite(clockOrSec) && clockOrSec >= 0) {
    return formatSecondsToClock(clockOrSec).slice(0, 5);
  }
  return "--:--";
}

function formatMinutes(value: number): string {
  if (!Number.isFinite(value)) {
    return "0.0";
  }
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? `${String(rounded)}` : rounded.toFixed(1);
}

/**
 * Formats a terminal-clean, zero-emoji plain-text Telegram departure alert
 * from an evaluated `NotificationAlertPayload`.
 */
export function formatDepartureAlertMessage(
  payload: NotificationAlertPayload,
  now: Date = new Date()
): string {
  let stageTag = STAGE_HEADERS[payload.stage];
  if (payload.stage === "scheduled") {
    if (typeof payload.alertFixedSec === "number") {
      stageTag = `[${formatClockHHMM(payload.alertFixedSec)} COT]`;
    } else if (typeof payload.alertLeadMin === "number") {
      stageTag = `[T-${String(payload.alertLeadMin)}]`;
    }
  }
  const modeTag = MODE_TAGS[payload.mode];
  const isForward = payload.scheduleMode === "forward";
  const targetClock = formatClockHHMM(payload.targetArrivalSec);
  const scheduledDepClock = formatClockHHMM(
    payload.targetDepartureSec ?? payload.recommendedLeaveClock ?? payload.recommendedLeaveSec
  );

  const lines: string[] = [
    `${stageTag} ${payload.commuteName} ${modeTag}`
  ];

  if (payload.stage === "inactive_service" || payload.mode === "inactive_service") {
    if (isForward) {
      lines.push(`Date: ${payload.serviceDate} | Scheduled departure: ${scheduledDepClock}`);
    } else {
      lines.push(`Date: ${payload.serviceDate} | Target arrival: ${targetClock}`);
    }
    lines.push("Status: One or more transit legs do not operate for this schedule.");
    if (payload.inactiveReasons.length > 0) {
      lines.push("Details:");
      for (const reason of payload.inactiveReasons) {
        const routeLabel = reason.routeShortName ?? reason.routeId ?? `Leg ${String(reason.seq)}`;
        lines.push(`  - ${routeLabel}: ${reason.message}`);
      }
    }
    return lines.join("\n");
  }

  const leaveClock = formatClockHHMM(
    payload.recommendedLeaveClock ?? payload.recommendedLeaveSec
  );

  if (isForward) {
    const expectedClock = formatClockHHMM(
      payload.expectedArrivalClock ?? payload.expectedArrivalSec ?? payload.targetArrivalSec
    );
    const expectedDaySuffix =
      typeof payload.expectedArrivalDayOffset === "number" && payload.expectedArrivalDayOffset > 0
        ? ` (+${String(payload.expectedArrivalDayOffset)}d)`
        : "";
    lines.push(
      `Scheduled departure: ${scheduledDepClock} | Estimated arrival: ~${expectedClock}${expectedDaySuffix}`
    );
    if (payload.safeArrivalClock) {
      const safeDaySuffix =
        typeof payload.safeArrivalDayOffset === "number" && payload.safeArrivalDayOffset > 0
          ? ` (+${String(payload.safeArrivalDayOffset)}d)`
          : "";
      lines.push(`Safe arrival: ${formatClockHHMM(payload.safeArrivalClock)}${safeDaySuffix}`);
    }
  } else {
    lines.push(`Leave at: ${leaveClock} | Target arrival: ${targetClock}`);
  }
  lines.push(
    `Total budget: ${formatMinutes(payload.totalBudgetedMin)} min ` +
      `(mean ${formatMinutes(payload.breakdown.totalMeanMin)} + ` +
      `RSS buffer ${formatMinutes(payload.breakdown.reliabilityBufferMin)} + ` +
      `margin ${formatMinutes(payload.breakdown.safetyMarginMin)})`
  );

  if (payload.breakdown.legs.length > 0) {
    lines.push("Legs:");
    for (const leg of payload.breakdown.legs) {
      if (leg.legType === "walk") {
        lines.push(`  ${String(leg.seq)}. Walk: ${formatMinutes(leg.travelMeanMin)} min`);
      } else if (leg.legType === "transfer") {
        lines.push(`  ${String(leg.seq)}. Transfer: ${formatMinutes(leg.travelMeanMin)} min`);
      } else {
        const routeLabel = leg.routeShortName ?? leg.routeId ?? "Transit";
        lines.push(
          `  ${String(leg.seq)}. ${routeLabel}: ` +
            `wait ${formatMinutes(leg.waitMeanMin)} min + ` +
            `ride ${formatMinutes(leg.travelMeanMin)} min`
        );
      }
    }
  }

  lines.push(
    `RSS sigma: ${formatMinutes(payload.breakdown.rssSigmaMin)} min | ` +
      `Buffer: ${formatMinutes(payload.breakdown.reliabilityBufferMin)} min | ` +
      `Safety margin: ${formatMinutes(payload.breakdown.safetyMarginMin)} min`
  );

  const liveLines = formatTelegramLiveTelemetryLines(payload.liveTelemetry, now);
  if (liveLines.length > 0) {
    lines.push(...liveLines);
  }

  return lines.join("\n");
}

function extractChatId(destinationJson: Record<string, unknown>): string | null {
  const raw = destinationJson.chat_id;
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim();
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return String(Math.trunc(raw));
  }
  return null;
}

function isAlertPayload(value: unknown): value is NotificationAlertPayload {
  if (!value || typeof value !== "object") {
    return false;
  }
  const obj = value as Record<string, unknown>;
  const stage = obj.stage;
  const mode = obj.mode;
  const validStage =
    stage === "t30" ||
    stage === "t10" ||
    stage === "t0" ||
    stage === "scheduled" ||
    stage === "inactive_service";
  const validMode =
    mode === "calibrated_schedule" ||
    mode === "theoretical_schedule" ||
    mode === "inactive_service" ||
    mode === "live_adjusted";
  if (
    !validStage ||
    !validMode ||
    typeof obj.commuteName !== "string" ||
    typeof obj.serviceDate !== "string" ||
    typeof obj.targetArrivalSec !== "number" ||
    typeof obj.totalBudgetedMin !== "number" ||
    !obj.breakdown ||
    typeof obj.breakdown !== "object"
  ) {
    return false;
  }
  const breakdown = obj.breakdown as Record<string, unknown>;
  return Array.isArray(breakdown.legs);
}

function extractTransitLegDescriptors(
  payload: NotificationAlertPayload
): TransitLegButtonDescriptor[] {
  if (Array.isArray(payload.transitLegs) && payload.transitLegs.length > 0) {
    return payload.transitLegs.map((leg) => ({
      seq: leg.seq,
      label: leg.label
    }));
  }

  return payload.breakdown.legs
    .filter((leg) => leg.legType === "transit")
    .map((leg) => ({
      seq: leg.seq,
      label: leg.routeShortName ?? leg.routeId ?? `Leg ${String(leg.seq)}`
    }));
}

/**
 * Outbox `ChannelAdapter` for Telegram delivery.
 * Re-verifies channel active/verified state against Postgres immediately before
 * calling Telegram `sendMessage` to guard against mid-flight revocation.
 */
export class TelegramChannelAdapter implements ChannelAdapter {
  public readonly channelType = "telegram" as const;
  private readonly sql: DbSql;
  private readonly api: TelegramBotClient;
  private readonly logger: WorkerLogger | undefined;

  public constructor(options: TelegramChannelAdapterOptions) {
    this.sql = options.sql;
    this.api = options.api;
    this.logger = options.logger;
  }

  public async send(
    item: NotificationOutboxRow,
    channel: NotificationChannelRow
  ): Promise<ChannelSendResult> {
    const verifiedChannel = await getVerifiedTelegramChannelById(this.sql, channel.id);
    if (!verifiedChannel) {
      return {
        ok: false,
        permanent: true,
        error: "telegram_channel_revoked_or_unverified"
      };
    }

    const chatId = extractChatId(verifiedChannel.destination_json);
    if (!chatId) {
      return {
        ok: false,
        permanent: true,
        error: "telegram_missing_chat_id"
      };
    }

    if (!isAlertPayload(item.payload_json)) {
      return {
        ok: false,
        permanent: true,
        error: "telegram_invalid_alert_payload"
      };
    }

    const payload = item.payload_json;
    const text = formatDepartureAlertMessage(payload);

    let replyMarkup;
    if (
      payload.stage !== "inactive_service" &&
      payload.mode !== "inactive_service" &&
      typeof payload.planId === "string" &&
      payload.planId.length > 0
    ) {
      try {
        const transitLegs = extractTransitLegDescriptors(payload);
        replyMarkup = buildNextInlineKeyboard(payload.planId, transitLegs, []);
      } catch (err: unknown) {
        this.logger?.warn("telegram-adapter", "Skipping inline keyboard due to invalid planId", {
          outboxId: item.id,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    try {
      await this.api.sendMessage({
        chatId,
        text,
        replyMarkup
      });
      this.logger?.info("telegram-adapter", "Delivered Telegram departure alert", {
        outboxId: item.id,
        dedupeKey: item.dedupe_key,
        channelId: verifiedChannel.id,
        stage: payload.stage
      });
      return { ok: true };
    } catch (err: unknown) {
      if (err instanceof TelegramApiError) {
        return {
          ok: false,
          permanent: err.permanent,
          error: err.message
        };
      }
      return {
        ok: false,
        permanent: false,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }
}
