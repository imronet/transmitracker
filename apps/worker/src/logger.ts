export type LogLevel = "debug" | "info" | "warn" | "error";

export interface StructuredLogEntry {
  timestamp: string;
  level: LogLevel;
  component: string;
  message: string;
  meta?: Record<string, unknown> | undefined;
}

export interface WorkerLogger {
  debug(component: string, message: string, meta?: Record<string, unknown>): void;
  info(component: string, message: string, meta?: Record<string, unknown>): void;
  warn(component: string, message: string, meta?: Record<string, unknown>): void;
  error(component: string, message: string, meta?: Record<string, unknown>): void;
}

export interface CreateLoggerOptions {
  write?: ((line: string) => void) | undefined;
  now?: (() => Date) | undefined;
  minLevel?: LogLevel | undefined;
}

export const REDACTED_VALUE = "[REDACTED]";

const SENSITIVE_KEY_FRAGMENTS = [
  "token",
  "password",
  "secret",
  "authorization",
  "database_url"
] as const;

const LEVEL_PRIORITY: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40
};

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/-/g, "_");
  return SENSITIVE_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

/**
 * Recursively clones and redacts sensitive fields from structured log metadata
 * while converting Error objects and breaking circular references safely.
 */
export function redactLogMeta(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message
    };
  }
  if (typeof value !== "object") {
    return String(value);
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactLogMeta(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(key)) {
      out[key] = REDACTED_VALUE;
    } else {
      out[key] = redactLogMeta(entryValue, seen);
    }
  }
  return out;
}

/**
 * Creates a single-line JSON structured logger with automatic secret redaction.
 */
export function createLogger(options: CreateLoggerOptions = {}): WorkerLogger {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => new Date());
  const minPriority = LEVEL_PRIORITY[options.minLevel ?? "info"];

  const emit = (
    level: LogLevel,
    component: string,
    message: string,
    meta?: Record<string, unknown>
  ): void => {
    if (LEVEL_PRIORITY[level] < minPriority) {
      return;
    }

    const entry: StructuredLogEntry = {
      timestamp: now().toISOString(),
      level,
      component,
      message,
      ...(meta !== undefined
        ? { meta: redactLogMeta(meta) as Record<string, unknown> }
        : {})
    };
    write(JSON.stringify(entry));
  };

  return {
    debug: (component, message, meta) => emit("debug", component, message, meta),
    info: (component, message, meta) => emit("info", component, message, meta),
    warn: (component, message, meta) => emit("warn", component, message, meta),
    error: (component, message, meta) => emit("error", component, message, meta)
  };
}
