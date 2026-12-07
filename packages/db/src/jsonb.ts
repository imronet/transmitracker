import type { JsonObject } from "./schema.js";

/**
 * Serializes a JSON-compatible value into UTF-8 JSON text for SQL parameters
 * explicitly cast as `(${toJsonbText(value)}::text)::jsonb`.
 *
 * Casting the parameter to `::text` first forces PostgreSQL's `Parse`/`Describe`
 * protocol to report parameter OID 25 (`text`) instead of OID 3802 (`jsonb`).
 * This prevents `postgres.js` from running its built-in `jsonb` serializer
 * (`JSON.stringify`) a second time under both `prepare: true` (`:5432`) and
 * `prepare: false` (`:6543`), while behaving identically on PGlite.
 */
export function toJsonbText(value: unknown): string {
  return JSON.stringify(value);
}

/**
 * Defensively normalizes a JSONB object column returned from PostgreSQL.
 * Returns plain object values as-is, and safely unwraps legacy double-serialized
 * JSON strings if encountered during rollout.
 */
export function normalizeJsonObject(value: unknown): JsonObject {
  let current: unknown = value;
  for (let depth = 0; depth < 2 && typeof current === "string"; depth += 1) {
    const trimmed = current.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("\"")) {
      break;
    }
    try {
      current = JSON.parse(trimmed) as unknown;
    } catch {
      break;
    }
  }

  if (current !== null && typeof current === "object" && !Array.isArray(current)) {
    return current as JsonObject;
  }
  return {};
}
