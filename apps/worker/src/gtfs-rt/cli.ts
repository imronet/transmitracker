import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MANIFEST_URL } from "../gtfs/downloader.js";
import { runGtfsRtAudit } from "./audit.js";
import { formatAuditReportMarkdown, saveAuditReportFiles } from "./report.js";

export const DEFAULT_AUDIT_OUTPUT_DIR = "tmp/gtfsrt-audit";

export interface CliParsedArgs {
  help: boolean;
  manifestUrl: string;
  samples: number;
  intervalSec: number;
  gtfsZipPath?: string | undefined;
  downloadGtfs: boolean;
  routes: string[];
  save: boolean;
  outDir: string;
}

export function buildHelpText(): string {
  return [
    "TransMiTracker GTFS-RT Live Feed Research & Peak-Hour Audit CLI (Read-Only)",
    "",
    "Usage:",
    "  pnpm gtfsrt:audit -- [options]",
    "",
    "Options:",
    `  --manifest-url <url>   Override manifest.json URL (default: ${DEFAULT_MANIFEST_URL})`,
    "  --samples <N>          Number of consecutive snapshots to collect (default: 1)",
    "  --interval-sec <S>     Seconds to wait between samples (default: 30)",
    "  --gtfs-zip <path>      Path to local static GTFS.zip for ID cross-referencing",
    "  --download-gtfs        Download static GTFS.zip into local cache if missing",
    "  --routes <codes>       Comma-separated route codes or IDs (e.g. GG536,B11,H635)",
    `  --out <dir>            Save .md and .json reports to <dir> (implies --save)`,
    `  --save                 Save .md and .json reports to default dir (${DEFAULT_AUDIT_OUTPUT_DIR})`,
    "  --help, -h             Show this help message and exit",
    "",
    "Examples:",
    "  pnpm gtfsrt:audit -- --samples 1",
    "  pnpm gtfsrt:audit -- --samples 6 --interval-sec 60 --routes GG536,B11 --save",
    "  pnpm gtfsrt:audit -- --samples 4 --interval-sec 30 --gtfs-zip ./data/GTFS.zip --out tmp/gtfsrt-audit",
    "  pnpm gtfsrt:audit -- --samples 2 --interval-sec 15 --download-gtfs --routes H635 --save",
    ""
  ].join("\n");
}

function parsePositiveIntArg(flag: string, raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid value for ${flag}: expected a positive integer, got "${raw ?? ""}".`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid value for ${flag}: expected integer >= 1, got "${raw}".`);
  }
  return value;
}

function parseNonNegativeIntArg(flag: string, raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid value for ${flag}: expected a non-negative integer, got "${raw ?? ""}".`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid value for ${flag}: expected integer >= 0, got "${raw}".`);
  }
  return value;
}

export function parseCliArgs(argv: readonly string[]): CliParsedArgs {
  let help = false;
  let manifestUrl = DEFAULT_MANIFEST_URL;
  let samples = 1;
  let intervalSec = 30;
  let gtfsZipPath: string | undefined;
  let downloadGtfs = false;
  const routes: string[] = [];
  let save = false;
  let outDir = DEFAULT_AUDIT_OUTPUT_DIR;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--download-gtfs") {
      downloadGtfs = true;
      continue;
    }
    if (arg === "--save") {
      save = true;
      continue;
    }

    const next = argv[i + 1];
    if (arg === "--manifest-url") {
      if (!next) {
        throw new Error("Missing value for --manifest-url.");
      }
      manifestUrl = next.trim();
      i += 1;
      continue;
    }
    if (arg === "--samples") {
      samples = parsePositiveIntArg("--samples", next);
      i += 1;
      continue;
    }
    if (arg === "--interval-sec") {
      intervalSec = parseNonNegativeIntArg("--interval-sec", next);
      i += 1;
      continue;
    }
    if (arg === "--gtfs-zip") {
      if (!next) {
        throw new Error("Missing value for --gtfs-zip.");
      }
      gtfsZipPath = next.trim();
      i += 1;
      continue;
    }
    if (arg === "--routes") {
      if (!next) {
        throw new Error("Missing value for --routes.");
      }
      for (const part of next.split(",")) {
        const trimmed = part.trim();
        if (trimmed.length > 0) {
          routes.push(trimmed);
        }
      }
      i += 1;
      continue;
    }
    if (arg === "--out") {
      if (!next) {
        throw new Error("Missing value for --out.");
      }
      outDir = next.trim();
      save = true;
      i += 1;
      continue;
    }

    throw new Error(`Unknown CLI argument: ${arg}. Run with --help for usage.`);
  }

  return {
    help,
    manifestUrl,
    samples,
    intervalSec,
    gtfsZipPath,
    downloadGtfs,
    routes,
    save,
    outDir
  };
}

export async function runCli(argv: readonly string[]): Promise<number> {
  let parsed: CliParsedArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err: unknown) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.stderr.write("Run with --help to see supported options.\n");
    return 1;
  }

  if (parsed.help) {
    process.stdout.write(buildHelpText());
    return 0;
  }

  const report = await runGtfsRtAudit({
    manifestUrl: parsed.manifestUrl,
    samples: parsed.samples,
    intervalSec: parsed.intervalSec,
    gtfsZipPath: parsed.gtfsZipPath,
    downloadGtfs: parsed.downloadGtfs,
    routes: parsed.routes,
    onProgress: (msg) => {
      process.stderr.write(`[gtfsrt-audit] ${msg}\n`);
    }
  });

  const markdown = formatAuditReportMarkdown(report);
  process.stdout.write(markdown);

  if (parsed.save) {
    const resolvedOutDir = path.resolve(parsed.outDir);
    const saved = await saveAuditReportFiles(report, resolvedOutDir);
    process.stderr.write(
      `[gtfsrt-audit] Saved Markdown report: ${saved.markdownPath}\n` +
        `[gtfsrt-audit] Saved JSON report: ${saved.jsonPath}\n`
    );
  }

  return 0;
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(
        `[gtfsrt-audit] Fatal error: ${err instanceof Error ? err.message : String(err)}\n`
      );
      process.exitCode = 1;
    });
}
