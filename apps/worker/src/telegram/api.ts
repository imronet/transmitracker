export const DEFAULT_TELEGRAM_API_BASE_URL = "https://api.telegram.org";
export const DEFAULT_TELEGRAM_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_TELEGRAM_POLL_TIMEOUT_SEC = 30;

export interface TelegramInlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

export interface TelegramUser {
  id: number;
  is_bot?: boolean | undefined;
  first_name?: string | undefined;
  username?: string | undefined;
}

export interface TelegramChat {
  id: number;
  type: string;
  username?: string | undefined;
  first_name?: string | undefined;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser | undefined;
  chat: TelegramChat;
  date: number;
  text?: string | undefined;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage | undefined;
  data?: string | undefined;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage | undefined;
  callback_query?: TelegramCallbackQuery | undefined;
}

export interface TelegramGetUpdatesParams {
  offset?: number | undefined;
  timeout?: number | undefined;
  allowedUpdates?: readonly string[] | undefined;
  signal?: AbortSignal | undefined;
}

export type TelegramParseMode = "HTML" | "MarkdownV2";

export interface TelegramBotCommand {
  command: string;
  description: string;
}

export interface TelegramSendMessageParams {
  chatId: string | number;
  text: string;
  parseMode?: TelegramParseMode | undefined;
  replyMarkup?: TelegramInlineKeyboardMarkup | undefined;
  signal?: AbortSignal | undefined;
}

export interface TelegramEditMessageTextParams {
  chatId: string | number;
  messageId: number;
  text: string;
  parseMode?: TelegramParseMode | undefined;
  replyMarkup?: TelegramInlineKeyboardMarkup | undefined;
  signal?: AbortSignal | undefined;
}

export interface TelegramEditMessageReplyMarkupParams {
  chatId: string | number;
  messageId: number;
  replyMarkup: TelegramInlineKeyboardMarkup;
  signal?: AbortSignal | undefined;
}

export interface TelegramAnswerCallbackQueryParams {
  callbackQueryId: string;
  text?: string | undefined;
  showAlert?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export interface TelegramSetMyCommandsParams {
  commands: readonly TelegramBotCommand[];
  signal?: AbortSignal | undefined;
}

export interface TelegramBotClientOptions {
  token: string;
  fetchFn?: typeof fetch | undefined;
  apiBaseUrl?: string | undefined;
  requestTimeoutMs?: number | undefined;
}

interface TelegramApiEnvelope<T> {
  ok?: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: {
    retry_after?: number;
  };
}

/**
 * Strips any occurrence of the bot token from a string so secrets can never
 * leak into errors or logs.
 */
export function sanitizeTelegramErrorText(text: string, token: string): string {
  if (!token) {
    return text;
  }
  return text.split(token).join("[REDACTED]");
}

/**
 * Structured error thrown by `TelegramBotClient` with explicit permanent vs.
 * transient and 409-conflict classification. Never contains the bot token.
 */
export class TelegramApiError extends Error {
  public readonly method: string;
  public readonly statusCode: number | null;
  public readonly permanent: boolean;
  public readonly isConflict: boolean;
  public readonly retryAfterSec: number | null;
  public readonly description: string;

  public constructor(params: {
    method: string;
    statusCode: number | null;
    permanent: boolean;
    isConflict: boolean;
    retryAfterSec: number | null;
    description: string;
  }) {
    const codeLabel =
      params.statusCode !== null ? `HTTP ${String(params.statusCode)}` : "network_error";
    const retrySuffix =
      params.retryAfterSec !== null
        ? ` (retry_after=${String(params.retryAfterSec)}s)`
        : "";
    super(
      `Telegram API ${params.method} failed (${codeLabel}): ${params.description}${retrySuffix}`
    );
    this.name = "TelegramApiError";
    this.method = params.method;
    this.statusCode = params.statusCode;
    this.permanent = params.permanent;
    this.isConflict = params.isConflict;
    this.retryAfterSec = params.retryAfterSec;
    this.description = params.description;
  }
}

export function isAbortError(err: unknown): boolean {
  if (err instanceof Error) {
    return err.name === "AbortError";
  }
  return false;
}

/**
 * Lightweight, zero-dependency Telegram Bot API client over native Node 22 `fetch`.
 * Never logs or exposes the bot token or raw bot URL.
 */
export class TelegramBotClient {
  private readonly token: string;
  private readonly fetchFn: typeof fetch;
  private readonly apiBaseUrl: string;
  private readonly requestTimeoutMs: number;

  public constructor(options: TelegramBotClientOptions) {
    const trimmedToken = options.token.trim();
    if (trimmedToken.length === 0) {
      throw new Error("TelegramBotClient requires a non-empty bot token.");
    }
    this.token = trimmedToken;
    this.fetchFn = options.fetchFn ?? fetch;
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_TELEGRAM_API_BASE_URL).replace(/\/+$/, "");
    this.requestTimeoutMs = Math.max(
      1_000,
      Math.trunc(options.requestTimeoutMs ?? DEFAULT_TELEGRAM_REQUEST_TIMEOUT_MS)
    );
  }

  public async getUpdates(params: TelegramGetUpdatesParams = {}): Promise<TelegramUpdate[]> {
    const pollTimeoutSec =
      params.timeout !== undefined
        ? Math.max(0, Math.trunc(params.timeout))
        : DEFAULT_TELEGRAM_POLL_TIMEOUT_SEC;

    const body: Record<string, unknown> = {
      timeout: pollTimeoutSec
    };
    if (params.offset !== undefined) {
      body.offset = Math.trunc(params.offset);
    }
    if (params.allowedUpdates !== undefined) {
      body.allowed_updates = Array.from(params.allowedUpdates);
    }

    const httpTimeoutMs = Math.max(
      this.requestTimeoutMs,
      (pollTimeoutSec + 15) * 1000
    );

    return this.callMethod<TelegramUpdate[]>(
      "getUpdates",
      body,
      httpTimeoutMs,
      params.signal
    );
  }

  public async sendMessage(params: TelegramSendMessageParams): Promise<TelegramMessage> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      text: params.text
    };
    if (params.parseMode !== undefined) {
      body.parse_mode = params.parseMode;
    }
    if (params.replyMarkup !== undefined) {
      body.reply_markup = params.replyMarkup;
    }

    return this.callMethod<TelegramMessage>(
      "sendMessage",
      body,
      this.requestTimeoutMs,
      params.signal
    );
  }

  public async editMessageText(
    params: TelegramEditMessageTextParams
  ): Promise<TelegramMessage | boolean> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      message_id: params.messageId,
      text: params.text
    };
    if (params.parseMode !== undefined) {
      body.parse_mode = params.parseMode;
    }
    if (params.replyMarkup !== undefined) {
      body.reply_markup = params.replyMarkup;
    }

    return this.callMethod<TelegramMessage | boolean>(
      "editMessageText",
      body,
      this.requestTimeoutMs,
      params.signal
    );
  }

  public async editMessageReplyMarkup(
    params: TelegramEditMessageReplyMarkupParams
  ): Promise<TelegramMessage | boolean> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      message_id: params.messageId,
      reply_markup: params.replyMarkup
    };

    return this.callMethod<TelegramMessage | boolean>(
      "editMessageReplyMarkup",
      body,
      this.requestTimeoutMs,
      params.signal
    );
  }

  public async answerCallbackQuery(
    params: TelegramAnswerCallbackQueryParams
  ): Promise<boolean> {
    const body: Record<string, unknown> = {
      callback_query_id: params.callbackQueryId
    };
    if (params.text !== undefined) {
      body.text = params.text;
    }
    if (params.showAlert !== undefined) {
      body.show_alert = params.showAlert;
    }

    return this.callMethod<boolean>(
      "answerCallbackQuery",
      body,
      this.requestTimeoutMs,
      params.signal
    );
  }

  public async setMyCommands(params: TelegramSetMyCommandsParams): Promise<boolean> {
    const body: Record<string, unknown> = {
      commands: params.commands.map((cmd) => ({
        command: cmd.command,
        description: cmd.description
      }))
    };

    return this.callMethod<boolean>(
      "setMyCommands",
      body,
      this.requestTimeoutMs,
      params.signal
    );
  }

  private async callMethod<T>(
    method: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
    callerSignal?: AbortSignal
  ): Promise<T> {
    const url = `${this.apiBaseUrl}/bot${this.token}/${method}`;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal =
      callerSignal !== undefined
        ? AbortSignal.any([callerSignal, timeoutSignal])
        : timeoutSignal;

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: JSON.stringify(payload),
        signal
      });
    } catch (err: unknown) {
      if (callerSignal?.aborted) {
        const abortErr = new Error(`Telegram API ${method} aborted by caller`);
        abortErr.name = "AbortError";
        throw abortErr;
      }

      const rawMsg = err instanceof Error ? err.message : String(err);
      const description = sanitizeTelegramErrorText(rawMsg, this.token);
      throw new TelegramApiError({
        method,
        statusCode: null,
        permanent: false,
        isConflict: false,
        retryAfterSec: null,
        description
      });
    }

    let rawBody = "";
    try {
      rawBody = await response.text();
    } catch (err: unknown) {
      if (callerSignal?.aborted) {
        const abortErr = new Error(`Telegram API ${method} aborted while reading response`);
        abortErr.name = "AbortError";
        throw abortErr;
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      throw new TelegramApiError({
        method,
        statusCode: response.status,
        permanent: false,
        isConflict: false,
        retryAfterSec: null,
        description: sanitizeTelegramErrorText(rawMsg, this.token)
      });
    }

    let envelope: TelegramApiEnvelope<T> | null = null;
    if (rawBody.trim().length > 0) {
      try {
        envelope = JSON.parse(rawBody) as TelegramApiEnvelope<T>;
      } catch {
        envelope = null;
      }
    }

    if (response.ok && envelope?.ok === true) {
      return envelope.result as T;
    }

    const statusCode =
      typeof envelope?.error_code === "number" && Number.isInteger(envelope.error_code)
        ? envelope.error_code
        : response.status;

    const rawDescription =
      typeof envelope?.description === "string" && envelope.description.trim().length > 0
        ? envelope.description.trim()
        : response.statusText || "Unexpected Telegram API response";
    const description = sanitizeTelegramErrorText(rawDescription, this.token);

    const rawRetryAfter = envelope?.parameters?.retry_after;
    const retryAfterSec =
      statusCode === 429 &&
      typeof rawRetryAfter === "number" &&
      Number.isFinite(rawRetryAfter) &&
      rawRetryAfter > 0
        ? Math.ceil(rawRetryAfter)
        : null;

    const permanent = statusCode === 400 || statusCode === 403;
    const isConflict = statusCode === 409;

    throw new TelegramApiError({
      method,
      statusCode,
      permanent,
      isConflict,
      retryAfterSec,
      description
    });
  }
}
