import type { Command } from "commander";

import { CfLogSearchError } from "../errors.js";
import type { LogSearchFilters } from "../query-builder.js";

import type { LogFilterOpts } from "./commandTypes.js";
import { collectRepeatable } from "./output.js";

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

function parseStatusOption(value: string): number {
  const trimmed = value.trim();
  const status = /^\d{3}$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!(status >= 100 && status <= 599)) {
    throw new CfLogSearchError("CONFIG", `--status "${value}" is not an HTTP status code (an integer from 100 to 599)`);
  }
  return status;
}

/**
 * Text with no letter or digit analyzes to zero words, so as `--query` it
 * would silently match nothing and as `--exclude-query` silently exclude
 * nothing — both read as a real answer. Rejected up front instead.
 */
function requireWord(flag: string, value: string): string {
  if (!WORD_CHARACTER.test(value)) {
    throw new CfLogSearchError("CONFIG", `${flag} "${value}" has no letter or digit to match on — the message is matched word by word`);
  }
  return value;
}

function parseQueryOption(value: string): string {
  return requireWord("--query", value);
}

function collectExcludedQuery(value: string, previous: readonly string[]): readonly string[] {
  return collectRepeatable(requireWord("--exclude-query", value), previous);
}

/** Registers the row filters `search` and `count` share, so the two can never accept different filters. */
export function withLogFilterOptions(command: Command): Command {
  return command
    .option("--app <name>", "filter by CF app name")
    .option("--log-space <name>", "filter by CF space name (the logs' own space_name field — see --space for which space to connect to)")
    .option("--level <level>", "filter by exact log level (debug, info, warn, error, ...) — APP-log rows only, RTR rows have none")
    .option("--logger <name>", "filter by exact logger name — APP-log rows only")
    .option("--source-type <type>", "filter by source type: RTR, APP/PROC/WEB, CELL, STG, API, or an APP/TASK/<id>")
    .option(
      "--query <text>",
      "full-text match on the log message: every word must appear, in any order; plain words only, no OR/NOT, quotes or wildcards (APP-log rows only; RTR rows have no message field)",
      parseQueryOption,
    )
    .option("--exclude-logger <name>", "drop APP-log rows from this exact logger, e.g. a chatty one drowning out the rest (repeatable; RTR rows are never dropped)", collectRepeatable, [])
    .option("--exclude-query <text>", "drop APP-log rows whose message contains every word of <text> (repeatable; RTR rows are never dropped)", collectExcludedQuery, [])
    .option("--vcap-request-id <id>", "filter by the exact per-hop request id (see `trace <id> --with-span` to pull the correlated OTel spans)")
    .option("--correlation-id <id>", "filter by the coarser end-to-end business-transaction id (many requests share one)")
    .option("--status <code>", "filter RTR rows by exact HTTP response status code", parseStatusOption);
}

export function toLogSearchFilters(opts: LogFilterOpts): LogSearchFilters {
  return {
    ...(opts.app === undefined ? {} : { app: opts.app }),
    ...(opts.logSpace === undefined ? {} : { space: opts.logSpace }),
    ...(opts.level === undefined ? {} : { level: opts.level }),
    ...(opts.logger === undefined ? {} : { logger: opts.logger }),
    ...(opts.sourceType === undefined ? {} : { sourceType: opts.sourceType }),
    ...(opts.query === undefined ? {} : { query: opts.query }),
    ...(opts.vcapRequestId === undefined ? {} : { vcapRequestId: opts.vcapRequestId }),
    ...(opts.correlationId === undefined ? {} : { correlationId: opts.correlationId }),
    ...(opts.status === undefined ? {} : { status: opts.status }),
    ...(opts.since === undefined ? {} : { since: opts.since }),
    ...(opts.until === undefined ? {} : { until: opts.until }),
    excludeLoggers: opts.excludeLogger,
    excludeQueries: opts.excludeQuery,
  };
}
