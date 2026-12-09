import { secondsToHourBucket, toBogotaDateParts } from "@transmitracker/core";
import {
  completeTelegramPairing,
  findVerifiedTelegramChannelByChatId,
  getPlanContextForCheckin,
  getWorkerHeartbeat,
  listTripCheckins,
  recordLegObservationAndRecalibrate,
  recordTripCheckin,
  upsertWorkerHeartbeat,
  type CommuteLegRow,
  type DayGroup,
  type DbSql,
  type RouteLegProfileRow
} from "@transmitracker/db";
import type { WorkerLogger } from "../logger.js";
import {
  DEFAULT_TELEGRAM_POLL_TIMEOUT_SEC,
  TelegramApiError,
  isAbortError,
  type TelegramBotClient,
  type TelegramCallbackQuery,
  type TelegramMessage,
  type TelegramUpdate
} from "./api.js";
import {
  buildNextInlineKeyboard,
  callbackActionToEventKey,
  decodeCallbackData,
  decodeInteractiveCallbackData,
  type TransitLegButtonDescriptor
} from "./callbacks.js";
import {
  UNAUTHORIZED_CHAT_REPLY,
  handleVerifiedInteractiveCallback,
  handleVerifiedInteractiveCommand,
  handleVincularCommand,
  parseTelegramCommand,
  registerTelegramBotCommands
} from "./commands.js";

export const TELEGRAM_POLLER_WORKER_NAME = "telegram-poller";
export const TELEGRAM_POLL_ALLOWED_UPDATES = ["message", "callback_query"] as const;
export const DEFAULT_POLL_ERROR_BACKOFF_MS = 3_000;
export const DEFAULT_POLL_CONFLICT_BACKOFF_MS = 5_000;
export const DEFAULT_POLL_FAST_FAILURE_DELAY_MS = 2_000;

export interface TelegramPollerOffsetState {
  hydrated: boolean;
  nextOffset: number | null;
}

export interface TelegramPollerDependencies {
  sql: DbSql;
  api: TelegramBotClient;
  logger?: WorkerLogger | undefined;
  workerName?: string | undefined;
  pollTimeoutSec?: number | undefined;
  now?: (() => Date) | undefined;
  errorBackoffMs?: number | undefined;
  conflictBackoffMs?: number | undefined;
  fastFailureDelayMs?: number | undefined;
  offsetState?: TelegramPollerOffsetState | undefined;
  refreshEvaluator?: ((now: Date) => Promise<unknown>) | undefined;
}

export interface TelegramPollOnceResult {
  offsetUsed: number | null;
  nextOffset: number | null;
  lastUpdateId: number | null;
  heartbeatPersisted: boolean;
  updatesReceived: number;
  updatesProcessed: number;
  pairingCompletedCount: number;
  commandsHandledCount: number;
  callbacksHandledCount: number;
  calibrationsRecordedCount: number;
  unauthorizedIgnoredCount: number;
}

export interface TelegramPollerLoop {
  start(): void;
  stop(): Promise<void>;
  isRunning(): boolean;
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Reads the persisted `last_update_id` from `public.worker_heartbeats.meta_json`
 * for the Telegram poller worker, or `null` if no offset has been persisted yet.
 */
export async function loadPersistedLastUpdateId(
  sql: DbSql,
  workerName = TELEGRAM_POLLER_WORKER_NAME
): Promise<number | null> {
  const hb = await getWorkerHeartbeat(sql, workerName);
  if (!hb || !hb.meta_json || typeof hb.meta_json !== "object") {
    return null;
  }
  const raw = (hb.meta_json as Record<string, unknown>).last_update_id;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
    return raw;
  }
  return null;
}

async function persistPollerHeartbeat(
  sql: DbSql,
  workerName: string,
  lastUpdateId: number | null,
  stats: {
    updatesProcessed: number;
    pairingCompleted: number;
    callbacksHandled: number;
    calibrationsRecorded: number;
  }
): Promise<void> {
  await upsertWorkerHeartbeat(sql, {
    workerName,
    gtfsRtLive: false,
    metaJson: {
      last_update_id: lastUpdateId,
      updates_processed: stats.updatesProcessed,
      pairing_completed: stats.pairingCompleted,
      callbacks_handled: stats.callbacksHandled,
      calibrations_recorded: stats.calibrationsRecorded
    }
  });
}

function resolveScheduledLegMinutes(
  leg: CommuteLegRow,
  profiles: readonly RouteLegProfileRow[],
  dayGroup: DayGroup,
  hourBucket: number
): number {
  if (
    leg.route_id !== null &&
    leg.origin_stop_id !== null &&
    leg.dest_stop_id !== null
  ) {
    const exact = profiles.find(
      (p) =>
        p.route_id === leg.route_id &&
        p.origin_stop_id === leg.origin_stop_id &&
        p.dest_stop_id === leg.dest_stop_id &&
        p.day_group === dayGroup &&
        p.hour_bucket === hourBucket &&
        p.sched_runtime_min !== null &&
        Number(p.sched_runtime_min) > 0
    );
    if (exact && exact.sched_runtime_min !== null) {
      return Number(exact.sched_runtime_min);
    }

    const fallbackProfile = profiles.find(
      (p) =>
        p.route_id === leg.route_id &&
        p.origin_stop_id === leg.origin_stop_id &&
        p.dest_stop_id === leg.dest_stop_id &&
        p.day_group === dayGroup &&
        p.sched_runtime_min !== null &&
        Number(p.sched_runtime_min) > 0
    );
    if (fallbackProfile && fallbackProfile.sched_runtime_min !== null) {
      return Number(fallbackProfile.sched_runtime_min);
    }
  }

  const defaultMin = Number(leg.default_minutes);
  return Number.isFinite(defaultMin) && defaultMin > 0 ? defaultMin : 1;
}

function formatSignedMinutes(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  const sign = rounded >= 0 ? "+" : "";
  return `${sign}${rounded.toFixed(1)}`;
}

async function safeAnswerCallbackQuery(
  deps: TelegramPollerDependencies,
  callbackQueryId: string,
  text: string
): Promise<void> {
  try {
    await deps.api.answerCallbackQuery({
      callbackQueryId,
      text
    });
  } catch (err: unknown) {
    deps.logger?.warn("telegram-poller", "Failed to answer Telegram callback_query", {
      callbackQueryId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

interface UpdateCounters {
  pairingCompletedCount: number;
  commandsHandledCount: number;
  callbacksHandledCount: number;
  calibrationsRecordedCount: number;
  unauthorizedIgnoredCount: number;
}

async function handlePairingAttempt(
  deps: TelegramPollerDependencies,
  message: TelegramMessage,
  chatId: string,
  rawCode: string,
  now: Date,
  counters: UpdateCounters
): Promise<void> {
  const paired = await completeTelegramPairing(
    deps.sql,
    rawCode,
    {
      chatId,
      username: message.from?.username ?? message.chat.username ?? null,
      firstName: message.from?.first_name ?? message.chat.first_name ?? null
    },
    now
  );

  if (paired) {
    counters.pairingCompletedCount += 1;
    deps.logger?.info("telegram-poller", "Completed Telegram owner pairing", {
      channelId: paired.id
    });
    await deps.api.sendMessage({
      chatId,
      text: "Pairing complete. This chat is now verified for TransMiTracker departure alerts and 1-tap check-ins."
    });
  } else {
    deps.logger?.warn("telegram-poller", "Rejected invalid or expired Telegram pairing attempt");
    await deps.api.sendMessage({
      chatId,
      text: "Invalid or expired pairing code. Generate a new code and try again."
    });
  }
}

async function handleIncomingMessage(
  deps: TelegramPollerDependencies,
  message: TelegramMessage,
  now: Date,
  counters: UpdateCounters
): Promise<void> {
  const chatId = String(message.chat.id);
  const text = (message.text ?? "").trim();
  const parsed = parseTelegramCommand(text);

  if (parsed?.kind === "link") {
    const result = await handleVincularCommand(
      {
        sql: deps.sql,
        api: deps.api,
        logger: deps.logger
      },
      {
        chatId,
        username: message.from?.username ?? message.chat.username ?? null,
        firstName: message.from?.first_name ?? message.chat.first_name ?? null
      },
      parsed.code,
      now
    );
    if (result.linked) {
      counters.pairingCompletedCount += 1;
    }
    return;
  }

  if (parsed?.kind === "pair") {
    if (parsed.code.length === 0) {
      await deps.api.sendMessage({
        chatId,
        text: "Usage: /pair <CODE>. Generate a one-time pairing code first."
      });
      return;
    }
    await handlePairingAttempt(deps, message, chatId, parsed.code, now, counters);
    return;
  }

  if (parsed?.kind === "start" && parsed.code.length > 0) {
    await handlePairingAttempt(deps, message, chatId, parsed.code, now, counters);
    return;
  }

  // Strictly require a verified notification_channels row before any read/write command
  const verified = await findVerifiedTelegramChannelByChatId(deps.sql, chatId);
  if (!verified) {
    counters.unauthorizedIgnoredCount += 1;
    deps.logger?.warn("telegram-poller", "Rejected message from unauthorized chat");
    try {
      await deps.api.sendMessage({
        chatId,
        text: UNAUTHORIZED_CHAT_REPLY
      });
    } catch (err: unknown) {
      deps.logger?.warn("telegram-poller", "Failed to send denial reply to unauthorized chat", {
        error: err instanceof Error ? err.message : String(err)
      });
    }
    return;
  }

  if (!parsed) {
    return;
  }

  const effectiveCommand =
    parsed.kind === "start" ? ({ kind: "help" } as const) : parsed;

  try {
    await handleVerifiedInteractiveCommand(
      {
        sql: deps.sql,
        api: deps.api,
        logger: deps.logger,
        refreshEvaluator: deps.refreshEvaluator
      },
      chatId,
      verified.user_id,
      effectiveCommand,
      now
    );
    counters.commandsHandledCount += 1;
  } catch (err: unknown) {
    deps.logger?.error("telegram-poller", "Error processing verified Telegram command", {
      commandKind: effectiveCommand.kind,
      error: err instanceof Error ? err.message : String(err)
    });
    try {
      await deps.api.sendMessage({
        chatId,
        text: "No se pudo completar el comando en este momento. Intenta nuevamente."
      });
    } catch {
      // Ignore secondary send error after logging primary failure
    }
  }
}

async function handleIncomingCallbackQuery(
  deps: TelegramPollerDependencies,
  callbackQuery: TelegramCallbackQuery,
  now: Date,
  counters: UpdateCounters
): Promise<void> {
  const rawChatId = callbackQuery.message?.chat.id ?? callbackQuery.from.id;
  const chatId = String(rawChatId);

  const verified = await findVerifiedTelegramChannelByChatId(deps.sql, chatId);
  if (!verified) {
    counters.unauthorizedIgnoredCount += 1;
    deps.logger?.warn("telegram-poller", "Ignored callback_query from unauthorized chat");
    return;
  }

  const interactiveAction = decodeInteractiveCallbackData(callbackQuery.data ?? "");
  if (interactiveAction) {
    try {
      await handleVerifiedInteractiveCallback(
        {
          sql: deps.sql,
          api: deps.api,
          logger: deps.logger,
          refreshEvaluator: deps.refreshEvaluator
        },
        callbackQuery,
        chatId,
        verified.user_id,
        interactiveAction,
        now
      );
      counters.callbacksHandledCount += 1;
    } catch (err: unknown) {
      deps.logger?.error("telegram-poller", "Error processing verified interactive callback_query", {
        actionType: interactiveAction.type,
        error: err instanceof Error ? err.message : String(err)
      });
      await safeAnswerCallbackQuery(
        deps,
        callbackQuery.id,
        "No se pudo procesar la acción."
      );
    }
    return;
  }

  const action = decodeCallbackData(callbackQuery.data ?? "");
  if (!action) {
    await safeAnswerCallbackQuery(deps, callbackQuery.id, "Invalid trip action.");
    return;
  }

  try {
    // Strictly scope plan lookup to the verified Telegram chat's owning user_id
    const planCtx = await getPlanContextForCheckin(
      deps.sql,
      action.planId,
      verified.user_id
    );
    if (!planCtx) {
      await safeAnswerCallbackQuery(deps, callbackQuery.id, "Trip plan not found.");
      return;
    }

    let matchedLeg: CommuteLegRow | null = null;
    let legLabel = "";
    if (action.type === "boarded" || action.type === "alighted") {
      matchedLeg = planCtx.legs.find((leg) => leg.seq === action.seq) ?? null;
      if (!matchedLeg) {
        await safeAnswerCallbackQuery(deps, callbackQuery.id, "Transit leg not found.");
        return;
      }
      legLabel =
        (matchedLeg.route_id ? planCtx.routesById[matchedLeg.route_id]?.short_name : undefined) ??
        matchedLeg.route_id ??
        `Leg ${String(matchedLeg.seq)}`;
    }

    const eventKey = callbackActionToEventKey(action);
    const checkin = await recordTripCheckin(deps.sql, {
      userId: verified.user_id,
      planId: action.planId,
      eventKey,
      legId: matchedLeg?.id ?? null,
      recordedAt: now,
      telegramCallbackId: callbackQuery.id
    });

    const allCheckins = await listTripCheckins(deps.sql, action.planId, verified.user_id);
    let toastText: string;

    if (!checkin.inserted) {
      toastText = "Already recorded.";
    } else if (action.type === "departed") {
      toastText = "Left home recorded.";
    } else if (action.type === "skipped") {
      toastText = "Trip skipped for today. Remaining alerts paused.";
    } else if (action.type === "arrived") {
      toastText = "Arrival recorded. Trip complete.";
    } else if (action.type === "boarded") {
      toastText = `Boarded ${legLabel} recorded.`;
    } else {
      // action.type === "alighted"
      const boardedKey = `boarded:${String(action.seq)}`;
      const boardedCheckin = allCheckins.find((row) => row.event_key === boardedKey);

      if (boardedCheckin && matchedLeg) {
        const boardedAt = new Date(boardedCheckin.recorded_at);
        const alightedAt = new Date(checkin.row.recorded_at);
        const rawMinutes = (alightedAt.getTime() - boardedAt.getTime()) / 60_000;

        if (Number.isFinite(rawMinutes) && rawMinutes > 0) {
          const hourBucket = secondsToHourBucket(
            toBogotaDateParts(boardedAt).secondsOfDay
          );
          const schedMinutes = resolveScheduledLegMinutes(
            matchedLeg,
            planCtx.legProfiles,
            planCtx.dayGroup,
            hourBucket
          );

          const recal = await recordLegObservationAndRecalibrate(deps.sql, {
            userId: verified.user_id,
            planId: action.planId,
            legId: matchedLeg.id,
            dayGroup: planCtx.dayGroup,
            hourBucket,
            rawMinutes,
            schedMinutes,
            recordedAt: alightedAt
          });
          counters.calibrationsRecordedCount += 1;

          const updatedBias = Number(recal.calibrationState.ewma_bias_min);
          toastText =
            `Off ${legLabel} (${rawMinutes.toFixed(1)}m): ` +
            `${recal.observation.status}, bias ${formatSignedMinutes(updatedBias)}m`;
        } else {
          toastText = `Off ${legLabel} recorded.`;
        }
      } else {
        toastText = `Off ${legLabel} recorded.`;
      }
    }

    counters.callbacksHandledCount += 1;
    await safeAnswerCallbackQuery(deps, callbackQuery.id, toastText);

    if (callbackQuery.message) {
      const transitLegs: TransitLegButtonDescriptor[] = planCtx.legs
        .filter((leg) => leg.leg_type === "transit")
        .map((leg) => ({
          seq: leg.seq,
          label:
            (leg.route_id ? planCtx.routesById[leg.route_id]?.short_name : undefined) ??
            leg.route_id ??
            `Leg ${String(leg.seq)}`
        }));

      const nextKeyboard = buildNextInlineKeyboard(
        action.planId,
        transitLegs,
        allCheckins.map((row) => row.event_key)
      );

      try {
        await deps.api.editMessageReplyMarkup({
          chatId,
          messageId: callbackQuery.message.message_id,
          replyMarkup: nextKeyboard
        });
      } catch (err: unknown) {
        const isNotModified =
          err instanceof TelegramApiError &&
          err.statusCode === 400 &&
          err.description.toLowerCase().includes("message is not modified");
        if (!isNotModified) {
          deps.logger?.warn("telegram-poller", "Failed to update inline keyboard markup", {
            planId: action.planId,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
    }
  } catch (err: unknown) {
    deps.logger?.error("telegram-poller", "Error processing verified callback_query", {
      planId: action.planId,
      actionType: action.type,
      error: err instanceof Error ? err.message : String(err)
    });
    await safeAnswerCallbackQuery(deps, callbackQuery.id, "Could not process action.");
  }
}

async function processSingleUpdate(
  deps: TelegramPollerDependencies,
  update: TelegramUpdate,
  now: Date,
  counters: UpdateCounters
): Promise<void> {
  if (update.message) {
    await handleIncomingMessage(deps, update.message, now, counters);
    return;
  }
  if (update.callback_query) {
    await handleIncomingCallbackQuery(deps, update.callback_query, now, counters);
  }
}

/**
 * Executes a single pull-only Telegram `getUpdates` poll cycle:
 * - Hydrates `offsetState.nextOffset` once from persisted `last_update_id + 1` in `worker_heartbeats`
 *   and treats `offsetState.nextOffset` as authoritative in memory thereafter.
 * - Processes `/pair <CODE>` and authorized 1-tap calibration callbacks.
 * - Always advances `offsetState.nextOffset = max(update_id) + 1` BEFORE attempting DB
 *   heartbeat persistence so transient DB failures or malformed rows can never cause replay storms.
 */
export async function runTelegramPollOnce(
  deps: TelegramPollerDependencies,
  signal?: AbortSignal
): Promise<TelegramPollOnceResult> {
  const workerName = deps.workerName ?? TELEGRAM_POLLER_WORKER_NAME;
  const pollTimeoutSec = Math.max(
    0,
    Math.trunc(deps.pollTimeoutSec ?? DEFAULT_TELEGRAM_POLL_TIMEOUT_SEC)
  );
  const nowFn = deps.now ?? (() => new Date());

  const offsetState: TelegramPollerOffsetState = deps.offsetState ?? {
    hydrated: false,
    nextOffset: null
  };

  if (!offsetState.hydrated) {
    const persistedLastUpdateId = await loadPersistedLastUpdateId(deps.sql, workerName);
    if (persistedLastUpdateId !== null) {
      const hydratedOffset = persistedLastUpdateId + 1;
      if (offsetState.nextOffset === null || hydratedOffset > offsetState.nextOffset) {
        offsetState.nextOffset = hydratedOffset;
      }
    }
    offsetState.hydrated = true;
  }

  const offsetUsed = offsetState.nextOffset;
  let lastUpdateId = offsetUsed !== null && offsetUsed > 0 ? offsetUsed - 1 : null;

  const updates = await deps.api.getUpdates({
    ...(offsetUsed !== null ? { offset: offsetUsed } : {}),
    timeout: pollTimeoutSec,
    allowedUpdates: TELEGRAM_POLL_ALLOWED_UPDATES,
    signal
  });

  const orderedUpdates = [...updates].sort((a, b) => a.update_id - b.update_id);
  const counters: UpdateCounters = {
    pairingCompletedCount: 0,
    commandsHandledCount: 0,
    callbacksHandledCount: 0,
    calibrationsRecordedCount: 0,
    unauthorizedIgnoredCount: 0
  };
  let updatesProcessed = 0;

  for (const update of orderedUpdates) {
    if (offsetState.nextOffset !== null && update.update_id < offsetState.nextOffset) {
      continue;
    }

    await processSingleUpdate(deps, update, nowFn(), counters);

    // Advance authoritative in-memory offset BEFORE attempting heartbeat persistence
    // so a transient DB write failure can never replay an already-processed update.
    lastUpdateId = update.update_id;
    const candidateNextOffset = update.update_id + 1;
    if (offsetState.nextOffset === null || candidateNextOffset > offsetState.nextOffset) {
      offsetState.nextOffset = candidateNextOffset;
    }
    updatesProcessed += 1;
  }

  let heartbeatPersisted = true;
  try {
    await persistPollerHeartbeat(deps.sql, workerName, lastUpdateId, {
      updatesProcessed,
      pairingCompleted: counters.pairingCompletedCount,
      callbacksHandled: counters.callbacksHandledCount,
      calibrationsRecorded: counters.calibrationsRecordedCount
    });
  } catch (err: unknown) {
    heartbeatPersisted = false;
    deps.logger?.warn(
      "telegram-poller",
      "Failed to persist Telegram poller heartbeat; keeping advanced in-memory offset",
      {
        lastUpdateId,
        nextOffset: offsetState.nextOffset,
        error: err instanceof Error ? err.message : String(err)
      }
    );
  }

  return {
    offsetUsed,
    nextOffset: offsetState.nextOffset,
    lastUpdateId,
    heartbeatPersisted,
    updatesReceived: updates.length,
    updatesProcessed,
    pairingCompletedCount: counters.pairingCompletedCount,
    commandsHandledCount: counters.commandsHandledCount,
    callbacksHandledCount: counters.callbacksHandledCount,
    calibrationsRecordedCount: counters.calibrationsRecordedCount,
    unauthorizedIgnoredCount: counters.unauthorizedIgnoredCount
  };
}

/**
 * Creates a non-overlapping continuous Telegram long-polling loop with
 * authoritative in-memory offset tracking and graceful `AbortController` shutdown.
 */
export function createTelegramPollerLoop(
  deps: TelegramPollerDependencies
): TelegramPollerLoop {
  const errorBackoffMs = Math.max(
    10,
    Math.trunc(deps.errorBackoffMs ?? DEFAULT_POLL_ERROR_BACKOFF_MS)
  );
  const conflictBackoffMs = Math.max(
    10,
    Math.trunc(deps.conflictBackoffMs ?? DEFAULT_POLL_CONFLICT_BACKOFF_MS)
  );
  const fastFailureDelayMs = Math.max(
    10,
    Math.trunc(deps.fastFailureDelayMs ?? DEFAULT_POLL_FAST_FAILURE_DELAY_MS)
  );
  const pollTimeoutSec = Math.max(
    0,
    Math.trunc(deps.pollTimeoutSec ?? DEFAULT_TELEGRAM_POLL_TIMEOUT_SEC)
  );

  // Authoritative in-memory offset state shared across all poll cycles in this loop
  const offsetState: TelegramPollerOffsetState = deps.offsetState ?? {
    hydrated: false,
    nextOffset: null
  };
  const loopDeps: TelegramPollerDependencies = {
    ...deps,
    offsetState
  };

  let running = false;
  let stopped = false;
  let controller: AbortController | null = null;
  let loopPromise: Promise<void> | null = null;

  const runLoop = async (signal: AbortSignal): Promise<void> => {
    await registerTelegramBotCommands(deps.api, deps.logger, signal);

    while (!signal.aborted) {
      const cycleStartedAt = Date.now();
      try {
        const result = await runTelegramPollOnce(loopDeps, signal);
        const elapsedMs = Date.now() - cycleStartedAt;

        if (!result.heartbeatPersisted) {
          await abortableDelay(fastFailureDelayMs, signal);
        } else if (
          pollTimeoutSec >= 5 &&
          result.updatesReceived === 0 &&
          elapsedMs < 500
        ) {
          // Guard against tight spam loops if upstream returns empty 200 responses unexpectedly fast
          deps.logger?.warn(
            "telegram-poller",
            "Telegram getUpdates returned empty batch unexpectedly fast; applying safety delay",
            { elapsedMs, delayMs: fastFailureDelayMs }
          );
          await abortableDelay(fastFailureDelayMs, signal);
        }
      } catch (err: unknown) {
        if (signal.aborted || isAbortError(err)) {
          break;
        }

        if (err instanceof TelegramApiError && err.isConflict) {
          deps.logger?.error(
            "telegram-poller",
            "Telegram getUpdates conflict (HTTP 409): another poller or active webhook is configured",
            {
              error: err.message,
              backoffMs: conflictBackoffMs
            }
          );
          await abortableDelay(conflictBackoffMs, signal);
          continue;
        }

        const rawBackoffMs =
          err instanceof TelegramApiError && err.retryAfterSec !== null
            ? err.retryAfterSec * 1000
            : errorBackoffMs;
        const backoffMs = Math.max(fastFailureDelayMs, rawBackoffMs);

        deps.logger?.warn("telegram-poller", "Telegram poll cycle failed; backing off", {
          error: err instanceof Error ? err.message : String(err),
          backoffMs
        });
        await abortableDelay(backoffMs, signal);
      }
    }
  };

  return {
    start(): void {
      if (running || stopped) {
        return;
      }
      running = true;
      controller = new AbortController();
      const signal = controller.signal;
      loopPromise = runLoop(signal).finally(() => {
        running = false;
      });
    },

    async stop(): Promise<void> {
      stopped = true;
      running = false;
      if (controller !== null) {
        controller.abort();
      }
      if (loopPromise !== null) {
        await loopPromise;
        loopPromise = null;
      }
    },

    isRunning(): boolean {
      return running;
    }
  };
}
