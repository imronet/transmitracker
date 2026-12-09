import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PAIRING_TTL_MINUTES,
  createDbClient,
  createTelegramPairingRequest,
  type DbSql,
  type TelegramPairingRequest
} from "@transmitracker/db";

export interface PairTelegramCliOptions {
  env?: Readonly<Record<string, string | undefined>> | undefined;
  argv?: readonly string[] | undefined;
  sql?: DbSql | undefined;
  write?: ((line: string) => void) | undefined;
}

function parseTtlMinutes(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>
): number {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--ttl" && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.trunc(parsed);
      }
      throw new RangeError(`Invalid --ttl value: "${argv[i + 1]}"`);
    }
  }

  if (env.PAIRING_TTL_MINUTES) {
    const parsed = Number(env.PAIRING_TTL_MINUTES);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.trunc(parsed);
    }
    throw new RangeError(`Invalid PAIRING_TTL_MINUTES value: "${env.PAIRING_TTL_MINUTES}"`);
  }

  return DEFAULT_PAIRING_TTL_MINUTES;
}

function parseOptionalUserId(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--user-id" && argv[i + 1]) {
      return argv[i + 1]!.trim();
    }
  }
  return undefined;
}

/**
 * Generates a one-time Telegram pairing code from the CLI so an authorized user
 * (defaults to the active owner when `--user-id` is omitted) can verify their
 * Telegram chat via `/pair <CODE>`.
 */
export async function runPairTelegramCli(
  options: PairTelegramCliOptions = {}
): Promise<TelegramPairingRequest> {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv.slice(2);
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));

  const ttlMinutes = parseTtlMinutes(argv, env);
  const userId = parseOptionalUserId(argv);
  let ownedSql: DbSql | null = null;
  let sql = options.sql;

  if (!sql) {
    const connectionString = env.DATABASE_URL_SESSION?.trim();
    if (!connectionString) {
      throw new Error("DATABASE_URL_SESSION is required to create a Telegram pairing request.");
    }
    ownedSql = createDbClient({
      connectionString,
      profile: "session"
    });
    sql = ownedSql;
  }

  try {
    const request = await createTelegramPairingRequest(sql, ttlMinutes, new Date(), userId);
    write("Telegram pairing request created.");
    write(`Channel ID: ${request.channelId}`);
    write(`Expires at: ${request.expiresAt.toISOString()}`);
    write(`Send this command to your TransMiTracker Telegram bot:`);
    write(`/pair ${request.pairingCode}`);
    return request;
  } finally {
    if (ownedSql) {
      await ownedSql.end({ timeout: 5 });
    }
  }
}

function isDirectEntrypoint(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isDirectEntrypoint()) {
  runPairTelegramCli().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${message}\n`);
    process.exitCode = 1;
  });
}
