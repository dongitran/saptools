import type { Command } from "commander";

import type { LogSearchFilters } from "../query-builder.js";

import type { LogFilterOpts } from "./commandTypes.js";
import { collectRepeatable } from "./output.js";

function parseStatusOption(value: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`--status "${value}" is not an integer HTTP status code`);
  }
  return Number(trimmed);
}

/** Registers the row filters `search` and `count` share, so the two can never accept different filters. */
export function withLogFilterOptions(command: Command): Command {
  return command
    .option("--app <name>", "filter by CF app name")
    .option("--log-space <name>", "filter by CF space name (the logs' own space_name field — see --space for which space to connect to)")
    .option("--level <level>", "filter by exact log level (debug, info, warn, error, ...) — APP-log rows only, RTR rows have none")
    .option("--logger <name>", "filter by exact logger name — APP-log rows only")
    .option("--source-type <type>", "filter by source type: RTR, APP/PROC/WEB, CELL, STG, API, or an APP/TASK/<id>")
    .option("--query <text>", "full-text match: every word must appear in the log message, in any order (APP-log rows only; RTR rows have no message field)")
    .option("--exclude-logger <name>", "drop rows from this exact logger, e.g. one noisy logger drowning out the rest (repeatable)", collectRepeatable, [])
    .option("--exclude-query <text>", "drop rows whose message contains every word of <text> (repeatable)", collectRepeatable, [])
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
