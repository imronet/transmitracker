import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import type { DbSql } from "@transmitracker/db";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(CURRENT_DIR, "../../../supabase/migrations");

const SUPABASE_TEST_HARNESS_SQL = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN BYPASSRLS;

  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public
    GRANT USAGE, SELECT ON SEQUENCES TO anon, authenticated, service_role;

  CREATE SCHEMA auth;
  GRANT USAGE ON SCHEMA auth TO PUBLIC;

  CREATE OR REPLACE FUNCTION auth.jwt()
  RETURNS jsonb
  LANGUAGE sql
  STABLE
  AS $$
    SELECT COALESCE(
      NULLIF(current_setting('request.jwt.claims', true), '')::jsonb,
      '{}'::jsonb
    );
  $$;

  CREATE OR REPLACE FUNCTION auth.uid()
  RETURNS uuid
  LANGUAGE sql
  STABLE
  AS $$
    SELECT NULLIF(auth.jwt() ->> 'sub', '')::uuid;
  $$;
`;

const PG_OID_JSON = 114;
const PG_OID_JSONB = 3802;
const DIRECT_JSON_PARAM_CAST_RE = /\$(\d+)\s*::\s*jsonb?\b/gi;

/**
 * Mirrors `postgres.js`'s `ParameterDescription` + `Bind` serialization behavior
 * against PGlite so tests catch double-serialized JSONB parameters immediately.
 * When PostgreSQL infers a parameter OID as `json` (114) or `jsonb` (3802),
 * `postgres.js` invokes `JSON.stringify(value)` on the bound JS value.
 */
async function bindPostgresJsCompatibleParams(
  db: PGlite,
  isInTransaction: boolean,
  text: string,
  values: readonly unknown[]
): Promise<unknown[]> {
  if (values.length === 0) {
    return [];
  }

  if (!isInTransaction) {
    const described = await db.describeQuery(text);
    return values.map((val, idx) => {
      const oid = described.queryParams[idx]?.dataTypeID;
      if (val !== null && (oid === PG_OID_JSON || oid === PG_OID_JSONB)) {
        return JSON.stringify(val);
      }
      return val;
    });
  }

  const directJsonParamIndices = new Set<number>();
  for (const match of text.matchAll(DIRECT_JSON_PARAM_CAST_RE)) {
    const paramNum = Number(match[1]);
    if (Number.isInteger(paramNum) && paramNum >= 1) {
      directJsonParamIndices.add(paramNum - 1);
    }
  }
  return values.map((val, idx) => {
    if (val !== null && directJsonParamIndices.has(idx)) {
      return JSON.stringify(val);
    }
    return val;
  });
}

export function createPgliteSqlAdapter(db: PGlite): DbSql {
  const wrapRunner = (runner: { query: PGlite["query"] }, isInTransaction: boolean): DbSql => {
    const fn = async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<unknown[]> => {
      let text = strings[0] ?? "";
      for (let i = 0; i < values.length; i += 1) {
        text += `$${i + 1}${strings[i + 1] ?? ""}`;
      }
      const boundValues = await bindPostgresJsCompatibleParams(db, isInTransaction, text, values);
      const res = await runner.query(text, boundValues);
      return res.rows;
    };
    (fn as unknown as { begin?: unknown }).begin = async <T>(
      cb: (txSql: DbSql) => Promise<T>
    ): Promise<T> => db.transaction(async (tx) => cb(wrapRunner(tx, true)));
    return fn as unknown as DbSql;
  };

  return wrapRunner(db, false);
}

export const DEFAULT_TEST_OWNER_ID = "11111111-1111-4111-8111-111111111111";
export const DEFAULT_TEST_OWNER_EMAIL = "owner@example.test";

export async function createWorkerTestDb(): Promise<{ db: PGlite; sql: DbSql }> {
  const db = new PGlite();
  await db.exec(SUPABASE_TEST_HARNESS_SQL);
  for (const fileName of [
    "0001_initial_schema.sql",
    "0002_rls_and_outbox_functions.sql",
    "0003_route_patterns.sql",
    "0004_trip_checkins.sql",
    "0005_whoami_rpc.sql",
    "0006_commute_builder_and_grants.sql",
    "0007_commute_alert_timing.sql",
    "0008_gtfsrt_leg_telemetry.sql",
    "0009_multi_tenant_rls.sql",
    "0010_invite_portal_and_telegram_tokens.sql",
    "0011_commute_schedule_mode.sql"
  ]) {
    const migrationSql = await readFile(path.join(MIGRATIONS_DIR, fileName), "utf8");
    await db.exec(migrationSql);
  }
  await db.query(
    `INSERT INTO public.authorized_users (user_id, email, role, status, max_commutes)
     VALUES ($1::uuid, $2, 'owner', 'active', 20)
     ON CONFLICT (user_id) DO NOTHING`,
    [DEFAULT_TEST_OWNER_ID, DEFAULT_TEST_OWNER_EMAIL]
  );
  return { db, sql: createPgliteSqlAdapter(db) };
}
