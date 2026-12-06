import postgres from "postgres";

export type DbConnectionProfile = "transaction" | "session";

export interface DbClientConfig {
  connectionString: string;
  profile: DbConnectionProfile;
  maxConnections?: number;
}

export interface ResolvedPostgresOptions {
  connectionString: string;
  prepare: boolean;
  max: number;
  idle_timeout: number;
  connect_timeout: number;
}

/**
 * Resolves postgres.js connection options for Supavisor profiles:
 * - "transaction" (:6543): forces prepare: false for Vercel serverless / Edge compatibility.
 * - "session" (:5432): enables prepared statements for long-lived worker connections.
 */
export function buildPostgresOptions(config: DbClientConfig): ResolvedPostgresOptions {
  if (!config.connectionString.trim()) {
    throw new Error("Database connectionString must not be empty.");
  }

  const isTransaction = config.profile === "transaction";

  return {
    connectionString: config.connectionString,
    prepare: !isTransaction,
    max: config.maxConnections ?? (isTransaction ? 1 : 5),
    idle_timeout: isTransaction ? 20 : 60,
    connect_timeout: 10
  };
}

/**
 * Creates a configured postgres.js client instance without opening a connection eagerly.
 */
export function createDbClient(config: DbClientConfig): postgres.Sql {
  const options = buildPostgresOptions(config);
  return postgres(options.connectionString, {
    prepare: options.prepare,
    max: options.max,
    idle_timeout: options.idle_timeout,
    connect_timeout: options.connect_timeout
  });
}
