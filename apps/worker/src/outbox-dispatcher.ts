import {
  claimOutboxBatch,
  getNotificationChannelsByIds,
  markOutboxDeadLetter,
  markOutboxSent,
  requeueStaleOutbox,
  rescheduleOutboxRetry,
  upsertWorkerHeartbeat,
  type DbSql,
  type NotificationChannelRow,
  type NotificationChannelType,
  type NotificationOutboxRow
} from "@transmitracker/db";
import type { WorkerLogger } from "./logger.js";

export const OUTBOX_DISPATCHER_WORKER_NAME = "outbox-dispatcher";
export const DEFAULT_OUTBOX_BATCH_SIZE = 5;
export const DEFAULT_OUTBOX_STALE_AFTER_SECONDS = 120;
export const DEFAULT_OUTBOX_MAX_CONCURRENCY = 2;

export type ChannelSendResult =
  | { ok: true }
  | { ok: false; permanent: boolean; error: string };

export interface ChannelAdapter {
  readonly channelType: NotificationChannelType;
  send(
    item: NotificationOutboxRow,
    channel: NotificationChannelRow
  ): Promise<ChannelSendResult>;
}

export type ChannelAdapterRegistry =
  | ReadonlyMap<NotificationChannelType, ChannelAdapter>
  | Partial<Record<NotificationChannelType, ChannelAdapter>>;

export interface OutboxDispatcherDependencies {
  sql: DbSql;
  adapters: ChannelAdapterRegistry;
  logger?: WorkerLogger | undefined;
  batchSize?: number | undefined;
  staleAfterSeconds?: number | undefined;
  maxConcurrency?: number | undefined;
  workerName?: string | undefined;
}

export interface OutboxTickSummary {
  staleRequeuedCount: number;
  claimedCount: number;
  sentCount: number;
  retriedCount: number;
  deadLetteredCount: number;
  durationMs: number;
}

/**
 * Computes deterministic exponential retry backoff in seconds:
 * 30s, 60s, 120s, 240s, 480s, capped at 900s (15 minutes).
 */
export function computeRetryBackoffSeconds(attempts: number): number {
  const safeAttempts = Number.isFinite(attempts) ? Math.trunc(attempts) : 1;
  return Math.min(900, 30 * 2 ** Math.max(0, safeAttempts - 1));
}

/**
 * Lightweight fallback channel adapter for environments where delivery credentials
 * (such as Telegram Bot tokens or Web Push VAPID keys) are not configured yet.
 * Emits a structured log entry without external network I/O.
 */
export class LoggingFallbackAdapter implements ChannelAdapter {
  public readonly channelType: NotificationChannelType;
  private readonly logger: WorkerLogger | undefined;

  public constructor(channelType: NotificationChannelType, logger?: WorkerLogger) {
    this.channelType = channelType;
    this.logger = logger;
  }

  public async send(
    item: NotificationOutboxRow,
    channel: NotificationChannelRow
  ): Promise<ChannelSendResult> {
    this.logger?.info("outbox-dispatcher", "LoggingFallbackAdapter delivered notification", {
      outboxId: item.id,
      dedupeKey: item.dedupe_key,
      channelId: channel.id,
      channelType: channel.type,
      attempts: item.attempts
    });
    return { ok: true };
  }
}

/**
 * Creates a default adapter registry populated with `LoggingFallbackAdapter`
 * for every supported notification channel type.
 */
export function createDefaultAdapterRegistry(
  logger?: WorkerLogger
): Map<NotificationChannelType, ChannelAdapter> {
  return new Map<NotificationChannelType, ChannelAdapter>([
    ["telegram", new LoggingFallbackAdapter("telegram", logger)],
    ["webpush", new LoggingFallbackAdapter("webpush", logger)]
  ]);
}

function resolveAdapter(
  registry: ChannelAdapterRegistry,
  channelType: NotificationChannelType
): ChannelAdapter | undefined {
  if (registry instanceof Map) {
    return registry.get(channelType);
  }
  return (registry as Partial<Record<NotificationChannelType, ChannelAdapter>>)[channelType];
}

type DispatchOutcome = "sent" | "retried" | "dead_lettered";

async function dispatchSingleItem(
  item: NotificationOutboxRow,
  channel: NotificationChannelRow | undefined,
  deps: OutboxDispatcherDependencies,
  now: Date
): Promise<DispatchOutcome> {
  if (!channel) {
    await markOutboxDeadLetter(deps.sql, item.id, "channel_not_found");
    deps.logger?.warn("outbox-dispatcher", "Dead-lettered outbox item: channel missing", {
      outboxId: item.id,
      channelId: item.channel_id
    });
    return "dead_lettered";
  }

  if (item.user_id && channel.user_id && item.user_id !== channel.user_id) {
    await markOutboxDeadLetter(deps.sql, item.id, "cross_tenant_channel_mismatch");
    deps.logger?.error("outbox-dispatcher", "Dead-lettered outbox item: cross-tenant user_id mismatch", {
      outboxId: item.id,
      outboxUserId: item.user_id,
      channelId: channel.id,
      channelUserId: channel.user_id
    });
    return "dead_lettered";
  }

  if (!channel.active) {
    await markOutboxDeadLetter(deps.sql, item.id, "channel_inactive");
    deps.logger?.warn("outbox-dispatcher", "Dead-lettered outbox item: channel inactive", {
      outboxId: item.id,
      channelId: channel.id,
      channelType: channel.type
    });
    return "dead_lettered";
  }

  if (!channel.verified) {
    await markOutboxDeadLetter(deps.sql, item.id, "channel_unverified");
    deps.logger?.warn("outbox-dispatcher", "Dead-lettered outbox item: channel unverified", {
      outboxId: item.id,
      channelId: channel.id,
      channelType: channel.type
    });
    return "dead_lettered";
  }

  const adapter = resolveAdapter(deps.adapters, channel.type);
  if (!adapter) {
    const errorMessage = `no_adapter_registered:${channel.type}`;
    if (item.attempts >= item.max_attempts) {
      await markOutboxDeadLetter(deps.sql, item.id, errorMessage);
      deps.logger?.warn("outbox-dispatcher", "Dead-lettered outbox item: missing adapter", {
        outboxId: item.id,
        channelType: channel.type,
        attempts: item.attempts
      });
      return "dead_lettered";
    }

    const backoffSeconds = computeRetryBackoffSeconds(item.attempts);
    const nextScheduledFor = new Date(now.getTime() + backoffSeconds * 1000);
    await rescheduleOutboxRetry(deps.sql, item.id, nextScheduledFor, errorMessage);
    deps.logger?.warn("outbox-dispatcher", "Rescheduled outbox item: missing adapter", {
      outboxId: item.id,
      channelType: channel.type,
      attempts: item.attempts,
      backoffSeconds
    });
    return "retried";
  }

  let result: ChannelSendResult;
  try {
    result = await adapter.send(item, channel);
  } catch (err: unknown) {
    result = {
      ok: false,
      permanent: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }

  if (result.ok) {
    await markOutboxSent(deps.sql, item.id);
    return "sent";
  }

  if (result.permanent || item.attempts >= item.max_attempts) {
    await markOutboxDeadLetter(deps.sql, item.id, result.error);
    deps.logger?.warn("outbox-dispatcher", "Dead-lettered outbox item after failure", {
      outboxId: item.id,
      channelType: channel.type,
      permanent: result.permanent,
      attempts: item.attempts,
      maxAttempts: item.max_attempts,
      error: result.error
    });
    return "dead_lettered";
  }

  const backoffSeconds = computeRetryBackoffSeconds(item.attempts);
  const nextScheduledFor = new Date(now.getTime() + backoffSeconds * 1000);
  await rescheduleOutboxRetry(deps.sql, item.id, nextScheduledFor, result.error);
  deps.logger?.warn("outbox-dispatcher", "Rescheduled outbox item after transient failure", {
    outboxId: item.id,
    channelType: channel.type,
    attempts: item.attempts,
    maxAttempts: item.max_attempts,
    backoffSeconds,
    error: result.error
  });
  return "retried";
}

/**
 * Runs a single channel-agnostic outbox dispatch tick:
 * 1. Requeues stale `processing` rows via `requeueStaleOutbox(sql, staleAfterSeconds)`.
 * 2. Claims up to `batchSize` due rows atomically via `claimOutboxBatch(sql, batchSize)`
 *    (row lock is released immediately before any adapter I/O runs).
 * 3. Loads channel metadata for claimed items and dispatches with bounded concurrency
 *    (default max 2 for low-power hosts).
 * 4. Updates `public.worker_heartbeats` for `worker_name = 'outbox-dispatcher'`.
 */
export async function runOutboxTick(
  deps: OutboxDispatcherDependencies,
  now: Date = new Date()
): Promise<OutboxTickSummary> {
  const startedAt = Date.now();
  const workerName = deps.workerName ?? OUTBOX_DISPATCHER_WORKER_NAME;
  const batchSize = Math.max(0, Math.trunc(deps.batchSize ?? DEFAULT_OUTBOX_BATCH_SIZE));
  const staleAfterSeconds = Math.max(
    0,
    Math.trunc(deps.staleAfterSeconds ?? DEFAULT_OUTBOX_STALE_AFTER_SECONDS)
  );
  const maxConcurrency = Math.max(
    1,
    Math.trunc(deps.maxConcurrency ?? DEFAULT_OUTBOX_MAX_CONCURRENCY)
  );

  const staleRequeuedCount = await requeueStaleOutbox(deps.sql, staleAfterSeconds);

  // Atomic SKIP LOCKED claim commits immediately so no DB lock is held during adapter I/O.
  const claimed = await claimOutboxBatch(deps.sql, batchSize);

  let sentCount = 0;
  let retriedCount = 0;
  let deadLetteredCount = 0;

  if (claimed.length > 0) {
    const channels = await getNotificationChannelsByIds(
      deps.sql,
      claimed.map((row) => row.channel_id)
    );
    const channelsById = new Map<string, NotificationChannelRow>(
      channels.map((ch) => [ch.id, ch])
    );

    const outcomes: DispatchOutcome[] = new Array<DispatchOutcome>(claimed.length);
    let cursor = 0;
    const workerCount = Math.min(maxConcurrency, claimed.length);

    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        const item = claimed[index];
        if (!item) {
          return;
        }
        const channel = channelsById.get(item.channel_id);
        outcomes[index] = await dispatchSingleItem(item, channel, deps, now);
      }
    });

    await Promise.all(workers);

    for (const outcome of outcomes) {
      if (outcome === "sent") {
        sentCount += 1;
      } else if (outcome === "retried") {
        retriedCount += 1;
      } else {
        deadLetteredCount += 1;
      }
    }
  }

  const durationMs = Date.now() - startedAt;

  await upsertWorkerHeartbeat(deps.sql, {
    workerName,
    gtfsRtLive: false,
    metaJson: {
      stale_requeued: staleRequeuedCount,
      claimed: claimed.length,
      sent: sentCount,
      retried: retriedCount,
      dead_lettered: deadLetteredCount,
      duration_ms: durationMs
    }
  });

  const summary: OutboxTickSummary = {
    staleRequeuedCount,
    claimedCount: claimed.length,
    sentCount,
    retriedCount,
    deadLetteredCount,
    durationMs
  };

  deps.logger?.info("outbox-dispatcher", "Completed outbox dispatch tick", {
    staleRequeuedCount: summary.staleRequeuedCount,
    claimedCount: summary.claimedCount,
    sentCount: summary.sentCount,
    retriedCount: summary.retriedCount,
    deadLetteredCount: summary.deadLetteredCount,
    durationMs: summary.durationMs
  });

  return summary;
}
