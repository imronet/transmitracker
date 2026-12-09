import { formatSecondsToClock, toBogotaDateParts } from "@transmitracker/core";

export type WorkerHealthStatus = "healthy" | "stale" | "missing";

export interface ExpectedWorkerSpec {
  workerName: string;
  label: string;
  cadenceLabel: string;
  staleAfterSec: number;
}

export const EXPECTED_WORKERS: readonly ExpectedWorkerSpec[] = [
  {
    workerName: "evaluator",
    label: "Schedule Evaluator",
    cadenceLabel: "Every 60s",
    staleAfterSec: 180
  },
  {
    workerName: "outbox-dispatcher",
    label: "Outbox Dispatcher",
    cadenceLabel: "Continuous",
    staleAfterSec: 180
  },
  {
    workerName: "telegram-poller",
    label: "Telegram Poller",
    cadenceLabel: "Long poll",
    staleAfterSec: 300
  },
  {
    workerName: "gtfs-sync",
    label: "GTFS Catalog Sync",
    cadenceLabel: "Daily",
    staleAfterSec: 30 * 3600
  },
  {
    workerName: "gtfsrt-monitor",
    label: "GTFS-RT Live Monitor",
    cadenceLabel: "Every 60s",
    staleAfterSec: 300
  }
];

const DEFAULT_STALE_AFTER_SEC = 300;

export interface WorkerHeartbeatClassification {
  workerName: string;
  status: WorkerHealthStatus;
  ageSec: number | null;
  thresholdSec: number;
  ageLabel: string;
}

export function getWorkerStaleThresholdSec(workerName: string): number {
  const match = EXPECTED_WORKERS.find((spec) => spec.workerName === workerName);
  return match ? match.staleAfterSec : DEFAULT_STALE_AFTER_SEC;
}

export function formatRelativeAge(ageSec: number | null): string {
  if (ageSec === null || !Number.isFinite(ageSec)) {
    return "Never seen";
  }

  const clamped = Math.max(0, Math.floor(ageSec));
  if (clamped < 60) {
    return `${clamped}s ago`;
  }
  if (clamped < 3600) {
    const mins = Math.floor(clamped / 60);
    return `${mins}m ago`;
  }
  if (clamped < 86_400) {
    const hours = Math.floor(clamped / 3600);
    const remMins = Math.floor((clamped % 3600) / 60);
    return remMins > 0 ? `${hours}h ${remMins}m ago` : `${hours}h ago`;
  }
  const days = Math.floor(clamped / 86_400);
  const remHours = Math.floor((clamped % 86_400) / 3600);
  return remHours > 0 ? `${days}d ${remHours}h ago` : `${days}d ago`;
}

/**
 * Classifies a worker heartbeat as "healthy", "stale", or "missing" based on
 * the age of lastSeenAt relative to now and the worker's expected cadence.
 */
export function classifyWorkerHeartbeat(
  workerName: string,
  lastSeenAt: string | Date | null | undefined,
  now: Date = new Date()
): WorkerHeartbeatClassification {
  const thresholdSec = getWorkerStaleThresholdSec(workerName);

  if (!lastSeenAt) {
    return {
      workerName,
      status: "missing",
      ageSec: null,
      thresholdSec,
      ageLabel: "Never seen"
    };
  }

  const parsed = lastSeenAt instanceof Date ? lastSeenAt : new Date(lastSeenAt);
  if (Number.isNaN(parsed.getTime())) {
    return {
      workerName,
      status: "missing",
      ageSec: null,
      thresholdSec,
      ageLabel: "Invalid timestamp"
    };
  }

  const rawAgeSec = Math.floor((now.getTime() - parsed.getTime()) / 1000);
  const ageSec = Math.max(0, rawAgeSec);
  const status: WorkerHealthStatus = ageSec <= thresholdSec ? "healthy" : "stale";

  return {
    workerName,
    status,
    ageSec,
    thresholdSec,
    ageLabel: formatRelativeAge(ageSec)
  };
}

/**
 * Formats an ISO timestamp or Date in fixed America/Bogota time (UTC-5),
 * independent of the host or browser timezone.
 */
export function formatBogotaTimestamp(
  value: string | Date | null | undefined
): string {
  if (!value) {
    return "--";
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "--";
  }

  const parts = toBogotaDateParts(date);
  return `${parts.isoDate} ${formatSecondsToClock(parts.secondsOfDay)} COT`;
}

export function formatShortSha256(sha256: string | null | undefined): string {
  if (!sha256) {
    return "--";
  }
  const trimmed = sha256.trim();
  if (trimmed.length === 0) {
    return "--";
  }
  return trimmed.slice(0, 12);
}

export function maskChatId(chatId: string | null | undefined): string {
  if (!chatId) {
    return "unpaired";
  }
  const trimmed = chatId.trim();
  if (trimmed.length === 0) {
    return "unpaired";
  }
  if (trimmed.length <= 4) {
    return "***";
  }
  return `***${trimmed.slice(-4)}`;
}

function parseJsonObjectSafe(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "string") {
        const inner: unknown = JSON.parse(parsed);
        if (inner && typeof inner === "object" && !Array.isArray(inner)) {
          return inner as Record<string, unknown>;
        }
      } else if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

export interface FormattedChannelDestination {
  label: string;
  maskedTarget: string;
  pairedAt: string | null;
}

export function formatChannelDestination(
  type: string,
  destinationJson: unknown
): FormattedChannelDestination {
  const obj = parseJsonObjectSafe(destinationJson);

  if (type === "telegram") {
    const chatId = typeof obj.chat_id === "string" ? obj.chat_id : null;
    const username = typeof obj.username === "string" && obj.username.trim().length > 0
      ? `@${obj.username.trim().replace(/^@/, "")}`
      : null;
    const firstName = typeof obj.first_name === "string" && obj.first_name.trim().length > 0
      ? obj.first_name.trim()
      : null;
    const pairedAt = typeof obj.paired_at === "string" ? obj.paired_at : null;

    const label = username ?? firstName ?? (chatId ? "Telegram Chat" : "Pending Telegram Pairing");
    return {
      label,
      maskedTarget: chatId ? `chat ${maskChatId(chatId)}` : "Awaiting /pair",
      pairedAt
    };
  }

  return {
    label: type.toUpperCase(),
    maskedTarget: "Configured endpoint",
    pairedAt: null
  };
}
