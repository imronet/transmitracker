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

export function createPgliteSqlAdapter(db: PGlite): DbSql {
  const wrapRunner = (runner: { query: PGlite["query"] }): DbSql => {
    const fn = async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<unknown[]> => {
      let text = strings[0] ?? "";
      for (let i = 0; i < values.length; i += 1) {
        text += `$${i + 1}${strings[i + 1] ?? ""}`;
      }
      const res = await runner.query(text, values);
      return res.rows;
    };
    (fn as unknown as { begin?: unknown }).begin = async <T>(
      cb: (txSql: DbSql) => Promise<T>
    ): Promise<T> => db.transaction(async (tx) => cb(wrapRunner(tx)));
    return fn as unknown as DbSql;
  };

  return wrapRunner(db);
}

export async function createWorkerTestDb(): Promise<{ db: PGlite; sql: DbSql }> {
  const db = new PGlite();
  await db.exec(SUPABASE_TEST_HARNESS_SQL);
  for (const fileName of [
    "0001_initial_schema.sql",
    "0002_rls_and_outbox_functions.sql",
    "0003_route_patterns.sql",
    "0004_trip_checkins.sql"
  ]) {
    const migrationSql = await readFile(path.join(MIGRATIONS_DIR, fileName), "utf8");
    await db.exec(migrationSql);
  }
  return { db, sql: createPgliteSqlAdapter(db) };
}
